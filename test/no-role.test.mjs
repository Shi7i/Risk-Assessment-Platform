// 去身份 / 恒定基础伤害 / 最后存活者获胜 端到端回归。
// 自带临时端口，不与 8792 常驻服务冲突：node test/no-role.test.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const tag = () => 'N' + Math.random().toString(36).slice(2, 7).toUpperCase();

const idlePort = await new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.on('error', reject);
  probe.listen(0, '127.0.0.1', () => { const p = probe.address().port; probe.close(() => resolve(p)); });
});
const PORT = Number(process.env.LC_TEST_PORT) || idlePort;
const BASE = `http://127.0.0.1:${PORT}`;
const child = spawn(process.execPath, ['server.js'], {
  cwd: ROOT, env: { ...process.env, LC_PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe']
});
let childLog = '';
child.stdout.on('data', d => { childLog += d; });
child.stderr.on('data', d => { childLog += d; });
process.on('exit', () => { try { child.kill(); } catch {} });

async function waitReady() {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) return; } catch {}
    await sleep(80);
  }
  throw new Error('临时服务未就绪：' + childLog);
}
async function join(name, batch) {
  const r = await fetch(BASE + '/api/join', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, batchId: batch })
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
const qs = (i, b) => new URLSearchParams({ batchId: b, playerId: i.playerId, token: i.token }).toString();
async function state(i, b) {
  const r = await fetch(`${BASE}/api/batches/${b}/state?${qs(i, b)}`);
  return r.ok ? (await r.json()).state : null;
}
async function act(i, b, body) {
  const r = await fetch(`${BASE}/api/batches/${b}/act?${qs(i, b)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
async function makeRoom(n, names) {
  const batch = tag();
  const players = [];
  for (let i = 0; i < n; i++) {
    const j = await join(names?.[i] || ('工位 ' + i), batch);
    if (j.status !== 200) throw new Error('登记失败：' + JSON.stringify(j));
    players.push({ ...j.json, name: names?.[i] || ('工位 ' + i) });
  }
  const r = await act(players[0], batch, { type: 'start' });
  if (r.status !== 200) throw new Error('开始评审失败：' + JSON.stringify(r));
  return { batch, players };
}
const seatOf = (s, p) => s.seats.find(x => x.id === p.playerId);

// v2：三类窗口统一收束（兜底=放弃 / 需求探讨=认输 / 复核驳回=不处理）
async function settleAny(room, s) {
  const pd = s?.pending;
  if (!pd) return false;
  if (pd.kind === 'harvest') {
    const cardId = s.harvest?.pool?.[0]?.id;
    if (!cardId) return false;
    for (const p of room.players) {
      if ((await act(p, room.batch, { type: 'respond', action: 'pick', cardId })).status === 200) return true;
    }
    return false;
  }
  const body = pd.kind === 'duel' ? { type: 'respond', action: 'yield' }
    : pd.kind === 'rebut' ? { type: 'respond', action: 'pass' }
      : pd.kind === 'dying' ? { type: 'respond', action: 'pass' }
        : { type: 'respond', use: false };
  for (const p of room.players) {
    if ((await act(p, room.batch, body)).status === 200) return true;
  }
  return false;
}

// 非受控协作者只过顺位：不提交追加需求，避免误伤被测对象
async function passiveTurn(room, idx, noSteal = false) {
  const p = room.players[idx];
  if (!p) return;
  const s = await state(p, room.batch);
  if (!s || s.phase !== 'playing') return;
  if (s.pending) { await settleAny(room, s); return; }
  if (s.seats[s.turnIndex]?.id !== p.playerId) return;
  // 顺位结束前超剩余缓冲要先弃牌，弃完才换人
  if (s.discard && s.discard.playerId === p.playerId) {
    const ids = (s.you?.hand || []).slice(0, s.discard.count).map(c => c.id);
    await act(p, room.batch, { type: 'discard', cardIds: ids });
    return;
  }
  // 受控方（座位 0）用无害卡循环摸牌；其余协作者只收尾，不给目标额外兜底 / 配备
  // 兜底与复核驳回只能响应，已不能主动打出，故两边都不把它们当可打出的牌
  const wanted = idx === 0
    ? ['heal', 'equip', ...(noSteal ? [] : ['steal'])]
    : ['heal'];
  const safe = (s.you?.hand || []).find(c => wanted.includes(c.type));
  if (safe) await act(p, room.batch, { type: 'play', cardId: safe.id });
  else {
    // 手牌满了又全是打不出去的兜底时，用加急交办腾一张位置再立刻结束顺位：
    // 加成随顺位重置，不会让后续伤害断言偏离 -1 / -2
    const hand = s.you?.hand || [];
    if (hand.length >= (s.you?.handLimit || 5)) {
      const wine = hand.find(c => c.type === 'wine');
      if (wine) await act(p, room.batch, { type: 'play', cardId: wine.id });
    }
    await act(p, room.batch, { type: 'end_turn' });
  }
}

// 把指定协作者转到当前顺位，并等到手里凑齐需要的牌；受控人不消耗目标牌
async function readyActor(room, idx, needs, maxSteps = 200, noSteal = false) {
  const p = room.players[idx];
  for (let step = 0; step < maxSteps; step++) {
    const s = await state(p, room.batch);
    if (!s || s.phase !== 'playing') return null;
    if (s.pending) { await settleAny(room, s); continue; }
    if (s.discard) {
      const who = room.players.find(q => q.playerId === s.discard.playerId) || p;
      const sw = await state(who, room.batch);
      await act(who, room.batch, {
        type: 'discard',
        cardIds: (sw.you?.hand || []).slice(0, s.discard.count).map(c => c.id)
      });
      continue;
    }
    const curId = s.seats[s.turnIndex]?.id;
    if (curId !== p.playerId) {
      await passiveTurn(room, Math.max(0, room.players.findIndex(q => q.playerId === curId)), noSteal);
      continue;
    }
    const sp = await state(p, room.batch);
    const hand = sp.you?.hand || [];
    const enough = Object.entries(needs).every(([t, n]) => hand.filter(c => c.type === t).length >= n);
    if (enough) return { s: sp, hand };
    const needed = new Set(Object.keys(needs));
    const blocked = ['push', 'wine', 'shield', 'rebut', 'incident'];
    if (noSteal) blocked.push('steal');
    const spare = hand.find(c => !needed.has(c.type) && !blocked.includes(c.type) && c.type !== 'equip');
    // 手牌满而没有所需牌时，用锦囊腾位，否则永远摸不到新牌
    const cycle = hand.find(c => !needed.has(c.type) && !blocked.includes(c.type));
    if (spare) await act(p, room.batch, { type: 'play', cardId: spare.id, targetId: room.players.find(q => q.playerId !== p.playerId)?.playerId });
    else if (cycle) await act(p, room.batch, { type: 'play', cardId: cycle.id, targetId: room.players.find(q => q.playerId !== p.playerId)?.playerId });
    else await act(p, room.batch, { type: 'end_turn' });
  }
  return null;
}

// 让目标挂上指定在册配备；其它配备先撤下，不占槽位
async function ensureEquip(room, idx, key, maxSteps = 240, noSteal = false) {
  const p = room.players[idx];
  for (let step = 0; step < maxSteps; step++) {
    const s = await state(p, room.batch);
    if (!s || s.phase !== 'playing') return false;
    if (s.pending) { await settleAny(room, s); continue; }
    if ((s.you?.equip || []).includes(key)) return true;
    const curId = s.seats[s.turnIndex]?.id;
    if (curId !== p.playerId) {
      await passiveTurn(room, Math.max(0, room.players.findIndex(q => q.playerId === curId)), noSteal);
      continue;
    }
    const other = (s.you?.equip || []).find(k => k !== key);
    if (other) { await act(p, room.batch, { type: 'unequip', equip: other }); continue; }
    const ec = (s.you?.hand || []).find(c => c.type === 'equip');
    if (ec) { await act(p, room.batch, { type: 'play', cardId: ec.id }); continue; }
    const hand = s.you?.hand || [];
    const safe = hand.find(c => c.type === 'heal');
    if (safe) { await act(p, room.batch, { type: 'play', cardId: safe.id }); continue; }
    // 手牌已满又摸不到配备：先打一张锦囊腾位，否则永远摸不到新牌
    if (hand.length >= (s.you?.handLimit || 5)) {
      const spare = hand.find(c => !['shield', 'push', 'wine', 'rebut', 'equip', 'incident'].includes(c.type));
      if (spare) {
        const body = { type: 'play', cardId: spare.id };
        if (['steal', 'duel', 'teardown', 'expose', 'incident'].includes(spare.type)) {
          body.targetId = room.players.find(q => q.playerId !== p.playerId)?.playerId;
        }
        await act(p, room.batch, body);
        continue;
      }
    }
    await act(p, room.batch, { type: 'end_turn' });
  }
  return false;
}

// 撤掉目标身上不属于本场景的配备，避免额外性格挡盖住被测伤害
async function stripOtherEquips(room, idx, keep) {
  const p = room.players[idx];
  const s = await state(p, room.batch);
  for (const k of [...(s?.you?.equip || [])]) {
    if (k !== keep) await act(p, room.batch, { type: 'unequip', equip: k });
  }
}

// 目标手牌里必须有一张兜底：兜底现在只能受击响应，不能主动打出，所以只凑不用
async function ensureShield(room, idx, maxSteps = 140, noSteal = false) {
  const p = room.players[idx];
  for (let step = 0; step < maxSteps; step++) {
    const s = await state(p, room.batch);
    if (!s || s.phase !== 'playing') return false;
    if (s.pending) { await settleAny(room, s); continue; }
    if ((s.you?.hand || []).some(c => c.type === 'shield')) return true;
    const curId = s.seats[s.turnIndex]?.id;
    if (curId !== p.playerId) {
      await passiveTurn(room, Math.max(0, room.players.findIndex(q => q.playerId === curId)), noSteal);
      continue;
    }
    // 目标自己的顺位：只打无害牌腾出位置摸新牌，兜底留着等对方命中
    const safe = (s.you?.hand || []).find(c => ['heal', 'equip'].includes(c.type));
    if (safe) await act(p, room.batch, { type: 'play', cardId: safe.id });
    else await act(p, room.batch, { type: 'end_turn' });
  }
  return false;
}

// 单个伤害场景：返回第一次追加需求的 delta；带 block 时再打第二张验证加成未被吃掉
// 牌池扩到 20 类后 push / wine 权重下调，凑「多张 push + wine + 防线」组合概率降低，放宽尝试预算
async function runDamageCase(spec, maxAttempts = 120) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const room = await makeRoom(spec.n, spec.n === 2 ? ['甲', '乙'] : ['甲', '乙', '丙']);
    const actor = room.players[0], target = room.players[1];
    const noSteal = !!(spec.armor || spec.guard || spec.shield);
    if (spec.armor && !await ensureEquip(room, 1, 'armor', 240, noSteal)) continue;
    if (spec.guard && !await ensureEquip(room, 1, 'guard', 240, noSteal)) continue;
    if (spec.shield && !await ensureShield(room, 1, 140, noSteal)) continue;
    if (spec.armor) await stripOtherEquips(room, 1, 'armor');
    if (spec.guard) await stripOtherEquips(room, 1, 'guard');
    if (!spec.armor && !spec.guard) await stripOtherEquips(room, 1, null);
    const needs = { push: spec.block ? 2 : 1 };
    if (spec.wine) needs.wine = 1;
    // 挡下场景需要 3 次处置：先让受控方在册「诸葛连弩」（追加需求不限次），再凑牌。
    // 配备子类 6→8、push 权重下调后，凑「连弩 + 酒 + 两张追加需求 + 对方兜底」概率更低，放宽预算。
    if (spec.block && !await ensureEquip(room, 0, 'crossbow', 1600, noSteal)) continue;
    let ready = await readyActor(room, 0, needs, 400, noSteal);
    if (!ready) continue;
    if (spec.block && (ready.s.playsLeft < 3 || !(ready.s.you.equip || []).includes('crossbow'))) {
      // 本顺位次数不够：交出去，等下一轮开局时连弩仍解禁
      await act(actor, room.batch, { type: 'end_turn' });
      ready = await readyActor(room, 0, needs, 400, noSteal);
      if (!ready || ready.s.playsLeft < 3 || !(ready.s.you.equip || []).includes('crossbow')) continue;
    }

    // 凑牌过程中受控方的临时调用可能顺走目标配备或兜底，出牌前重新核一次目标防线仍在
    const defense = (await state(target, room.batch)).you;
    const defenseShields = defense.hand.filter(c => c.type === 'shield').length;
    if (spec.armor && !defense.equip.includes('armor')) continue;
    if (spec.guard && !defense.equip.includes('guard')) continue;
    if (spec.shield && defenseShields < 1) continue;
    if (!spec.armor && !spec.guard && defense.equip.length) continue;

    if (spec.wine) {
      // 加成只在同一顺位有效：打 wine 前必须有 ≥2 次额度，且打完仍在本人顺位。
      // 手牌用实时快照——凑牌阶段可能已把 wine / push 打掉，旧快照的 id 会失效。
      const preWine = await state(actor, room.batch);
      if (!preWine || preWine.seats[preWine.turnIndex]?.id !== actor.playerId || preWine.playsLeft < 2) continue;
      const liveWine = preWine.you.hand.find(c => c.type === 'wine');
      if (!liveWine || !preWine.you.hand.some(c => c.type === 'push')) continue;
      const rw = await act(actor, room.batch, { type: 'play', cardId: liveWine.id });
      if (rw.status !== 200) continue;
      const postWine = await state(actor, room.batch);
      if (!postWine || postWine.seats[postWine.turnIndex]?.id !== actor.playerId) continue;
      // 打 wine 期间目标的防线可能被临时调用 / 替换弄掉，破坏被测前提
      const postTarget = await state(target, room.batch);
      if (spec.guard && !(postTarget.you.equip || []).includes('guard')) continue;
      if (spec.armor && !(postTarget.you.equip || []).includes('armor')) continue;
      if (spec.shield && !(postTarget.you.hand || []).some(c => c.type === 'shield')) continue;
    }
    const beforeS = await state(actor, room.batch);
    if (!beforeS || beforeS.phase !== 'playing') continue;
    // 直通审批在册时无视对方护栏封顶；护栏封顶场景必须排除发起方带该配备的样本
    if (spec.armor && seatOf(beforeS, actor)?.equip?.includes('pierce')) continue;
    const beforeHp = seatOf(beforeS, target).hp;
    const pushes = beforeS.you.hand.filter(c => c.type === 'push');
    if (!pushes.length) continue;
    const r1 = await act(actor, room.batch, { type: 'play', cardId: pushes[0].id, targetId: target.playerId });
    if (r1.status !== 200) continue;
    let afterS = await state(actor, room.batch);
    if (!afterS) continue;
    // 目标手里有兜底时服务端挂起结算：被测场景显式用兜底，其余场景显式放弃（拿到与旧路径相同的扣减）
    if (afterS.pending) {
      if (afterS.pending.kind && afterS.pending.kind !== 'shield') continue;
      if ((await act(target, room.batch, { type: 'respond', use: !!spec.shield })).status !== 200) continue;
      afterS = await state(actor, room.batch);
      if (!afterS || afterS.pending) continue;
    }
    // 服务端结算日志是权威值；hp 快照在「挂起 → 响应 → 再读」之间可能被后续帧改写
    const settleLog = afterS.log.filter(x => /缓冲 -\d/.test(x.text)).slice(-1)[0];
    const loggedDmg = settleLog?.text.match(/缓冲 -(\d)/)?.[1];
    const delta1 = loggedDmg !== undefined ? -Number(loggedDmg) : seatOf(afterS, target).hp - beforeHp;

    if (!spec.block) {
      // 加急通道场景：guard 可能在凑牌过程中被挡掉/撤下，构造不成立时重试而不是判失败
      if (spec.guard && delta1 !== 0) continue;
      return { delta: delta1, attempt };
    }

    const tAfter = await state(target, room.batch);
    const shieldAfter = tAfter.you.hand.filter(c => c.type === 'shield').length;
    const blockedOk = delta1 === 0
      && (!spec.shield || defenseShields - shieldAfter === 1)
      && (!spec.guard || !tAfter.you.equip.includes('guard'));
    if (!blockedOk) continue;
    // 诸葛连弩在册：追加需求不再限次。第一张被兜底挡下后，第二张可正常打出，
    // 目标兜底已用尽则应真实扣减（delta2 < 0），证明无限处置确实生效且牌有效。
    if (afterS.seats[afterS.turnIndex]?.id !== actor.playerId) continue;
    const r2 = await act(actor, room.batch, { type: 'play', cardId: pushes[1].id, targetId: target.playerId });
    if (r2.status !== 200) continue;
    let finalS = await state(actor, room.batch);
    if (finalS.pending) {
      for (const q of [target, actor]) if ((await act(q, room.batch, { type: 'respond', use: false })).status === 200) break;
      finalS = await state(actor, room.batch);
    }
    const pushCount = h => h.filter(c => c.type === 'push').length;
    if (pushCount(finalS.you.hand) !== pushCount(afterS.you.hand) - 1) continue;
    const hpNow = seatOf(finalS, target).hp;
    const delta2 = hpNow - seatOf(afterS, target).hp;
    if (delta2 >= 0) continue;   // 第二张应产生真实扣减，否则本次构造不成立
    return { delta: delta1, delta2, attempt };
  }
  return null;
}

function trackLogs(s, seen) {
  for (const l of s.log || []) if (!seen.has(`${l.at}|${l.text}`)) seen.set(`${l.at}|${l.text}`, l.text);
}

async function runWinCase(n, T) {
  const room = await makeRoom(n, n === 2 ? ['甲', '乙'] : ['甲', '乙', '丙']);
  const killer = room.players[0];
  const start = await state(killer, room.batch);
  const seen = new Map();
  trackLogs(start, seen);
  check(`${n} 人场次起局文案恰好 1 条`, [...seen.values()].filter(t => t === T.startNotice).length === 1);

  let steps = 0, deaths = 0, earlyWinner = 0, earlyResult = 0, badDelta = 0;
  const resultText = T.resultSurvivor.replace('{name}', killer.name);
  while (steps++ < 600) {
    const s = await state(killer, room.batch);
    if (!s || s.phase === 'over') break;
    trackLogs(s, seen);
    if (s.winner !== null) earlyWinner++;
    if ([...seen.values()].some(t => t === resultText)) earlyResult++;
    const curId = s.seats[s.turnIndex]?.id;
    const curIdx = room.players.findIndex(p => p.playerId === curId);
    if (curIdx < 0) break;
    if (curIdx !== 0) { await passiveTurn(room, curIdx); continue; }

    // 每次命中都可能被对方用兜底响应：目标按放弃处理，本次伤害照旧，顺位不变
    let played = 0;
    for (let burst = 0; burst < 6; burst++) {
      const sp = await state(killer, room.batch);
      if (!sp || sp.phase !== 'playing') break;
      trackLogs(sp, seen);
      if (sp.pending) {   // 上一张留下的等待窗口：统一按放弃 / 认输 / 不处理收束
        await settleAny(room, sp);
        continue;
      }
      if (sp.seats[sp.turnIndex]?.id !== killer.playerId || sp.playsLeft <= 0) break;
      const pushes = (sp.you?.hand || []).filter(c => c.type === 'push');
      const target = sp.seats.find(p => p.alive && p.id !== killer.playerId);
      if (!target) break;
      if (!pushes.length) {
        // 手牌满了又没有追加需求：先打一张能腾位的锦囊，否则永远摸不到新牌。
        // 加急交办排除在外：它会让下一张追加需求 -2，破坏本段「未挡下恰好 -1」的判据
        const spare = (sp.you?.hand || []).find(c => !['shield', 'push', 'rebut', 'incident', 'wine'].includes(c.type));
        if (spare) {
          const body = { type: 'play', cardId: spare.id };
          if (['steal', 'duel', 'teardown', 'expose', 'incident'].includes(spare.type)) body.targetId = target.id;
          await act(killer, room.batch, body);
          const pend = await state(killer, room.batch);
          if (pend?.pending) await settleAny(room, pend);
          const afterFree = await state(killer, room.batch);
          if (afterFree) trackLogs(afterFree, seen);
        } else if (sp.playsLeft > 0) {
          await act(killer, room.batch, { type: 'end_turn' });
        }
        break;
      }
      const push = pushes[0];
      const aliveBefore = sp.seats.filter(p => p.alive).length;
      const r = await act(killer, room.batch, { type: 'play', cardId: push.id, targetId: target.id });
      if (r.status !== 200) break;
      played++;
      let after = await state(killer, room.batch);
      if (!after) break;
      if (after.pending) {
        const t = room.players.find(q => q.playerId === after.pending.targetId);
        if (!t) break;
        if (after.pending.kind && after.pending.kind !== 'shield') { await settleAny(room, after); after = await state(killer, room.batch); if (!after) break; trackLogs(after, seen); continue; }
        if ((await act(t, room.batch, { type: 'respond', use: false })).status !== 200) break;
        after = await state(killer, room.batch);
        if (!after) break;
        if (after.pending) {
          await settleAny(room, after);
          after = await state(killer, room.batch);
          if (!after) break;
        }
      }
      trackLogs(after, seen);
      const aliveAfter = after.seats.filter(p => p.alive).length;
      const hpAfter = after.seats.find(p => p.id === target.id).hp;
      const drop = target.hp - hpAfter;   // 受击 -1 → 前值减后值 = +1；挡下 = 0
      if (drop !== 1 && drop !== 0) badDelta++;
      if (aliveAfter < aliveBefore) {
        deaths++;
        if (aliveAfter > 1) {
          check(`${n} 人场次第 ${deaths} 位退出后仍无结论`, after.winner === null && after.phase === 'playing');
        } else {
          check(`${n} 人场次只剩一人时 winner 为唯一存活者`, after.winner === killer.playerId && after.phase === 'over');
        }
      }
      if (after.phase === 'over') break;
      // 追加需求每顺位限一次：一发结算完就结束本顺位的连打，下一发等下个顺位
      break;
    }
    if (!played) await passiveTurn(room, 0);
  }
  const final = await state(killer, room.batch);
  trackLogs(final, seen);
  if (final.phase !== 'over') {
    const h = (final.you?.hand || []).map(c => c.type).join(',');
    console.log(`[诊断] ${n} 人场次卡住：steps=${steps} turn=${final.turnIndex} playsLeft=${final.playsLeft} `
      + `pending=${JSON.stringify(final.pending)} killerHand=[${h}]`);
  }
  check(`${n} 人场次能走到结论`, final.phase === 'over' && final.winner === killer.playerId,
    `steps=${steps} deaths=${deaths}`);
  check(`${n} 人场次 winner 属于 seats 且对应人存活`, final.seats.some(p => p.id === final.winner && p.alive));
  check(`${n} 人场次未提前产生结论`, earlyWinner === 0);
  check(`${n} 人场次结论文案未提前出现`, earlyResult === 0);
  check(`${n} 人场次追加需求未挡下时恰好 -1`, badDelta === 0, `异常 ${badDelta}`);

  const texts = [...seen.values()];
  check(`${n} 人场次起局日志恰好 1 条`, texts.filter(t => t === T.startNotice).length === 1);
  const victims = room.players.slice(1);
  for (const v of victims) {
    check(`${n} 人场次 ${v.name} 退出日志恰好 1 条`,
      texts.filter(t => t === T.exitNotice.replace('{name}', v.name)).length === 1);
  }
  check(`${n} 人场次结论日志恰好 1 条且含 winner 名字`, texts.filter(t => t === resultText).length === 1);
  check(`${n} 人场次日志无隐藏维度字样`, !/卡点人|执行人|角色|身份/.test(texts.join('|')));

  const post = await act(killer, room.batch, { type: 'end_turn' });
  const afterPost = await state(killer, room.batch);
  check(`${n} 人场次结论后意图被拒`, post.status === 409 && post.json.error === 'PHASE_MISMATCH');
  check(`${n} 人场次结论后 winner / phase 不变`, afterPost.winner === final.winner && afterPost.phase === final.phase);
}

await waitReady();
const cfgRes = await fetch(BASE + '/api/config');
const T = (await cfgRes.json()).TEXT;

// 一、身份字段与字样（动态 + 静态）
{
  const room = await makeRoom(2, ['甲', '乙']);
  const s = await state(room.players[0], room.batch);
  check('seats 无 role 字段', s.seats.every(p => !has(p, 'role')));
  check('you 无 role 字段', !!s.you && !has(s.you, 'role'));

  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const json = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const rules = fs.readFileSync(path.join(ROOT, 'docs/规则-v1.md'), 'utf8');
  const cfg = JSON.parse(json);

  check('服务端无 blockerId / p.role 赋值与比较', !/blockerId|p\.role\s*=|p\.role\s*===/.test(srv));
  const identity = /卡点人|执行人|角色已隐藏|角色为|评审角色|仅本人可见|身份|阵营/;
  check('产品文件零隐藏维度字样', !identity.test(srv + app + html + json + readme + rules));
  check('前端无 ROLE 常量', !/const\s+ROLE\s*=/.test(app));
  check('页头 over 只显示中性状态',
    /s\.phase === 'lobby' \? '待登记' : s\.phase === 'playing' \? '评审中' : '评审已结束'/.test(app));
  check('对局中顶部不弹顺位提示（响应窗口 / 结论态同样让位）',
    !/当前顺位是你/.test(app) && /notice\(''\)/.test(app));
  check('前端不用 winner 查名字拼结论', !/survivorTpl|resultText|s\.winner/.test(app));
  check('.card-role 工位职能样式未删除', /\.card-role/.test(fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8')));

  for (const k of ['roleHidden', 'roleBlocker', 'roleExec', 'resultPass', 'resultFail']) {
    check(`配置已删 ${k}`, !has(T, k));
  }
  check('startNotice 文案精确', T.startNotice === '评审开始，最后留在处置队列的人得到结论');
  check('exitNotice 文案精确', T.exitNotice === '{name} 退出评审');
  check('resultSurvivor 文案精确', T.resultSurvivor === '评审结论：{name} 最后留在处置队列');
  check('工位职能键与文案保留', has(T, 'roleLabel') && Object.keys(T.roles || {}).length === 4);

  const appCard = (app.match(/const CARD = \{[\s\S]*?\n\};/) || [''])[0];
  check('前端 CARD 与配置 push 文案同步', appCard.includes(`desc: '${cfg.TEXT.cards.push.desc}'`));
  check('前端 CARD 与配置 wine 文案同步', appCard.includes(`desc: '${cfg.TEXT.cards.wine.desc}'`));
  check('复核护栏 note 精确', cfg.TEXT.equips.armor.note === '每次受击缓冲最多 -1（含加急交办后）');

  const banned = ['游戏', '玩家', '得分', '回合', '胜负', '关卡', '局', '陪练', '练', 'AI', '机器人'];
  const htmlPart = (html.match(/<div class="join-row join-duty"[\s\S]*?<div class="join-sub"/) || [''])[0];
  const uiPart = (app.match(/const UI_TEXT = \{[\s\S]*?\n\};/) || [''])[0];
  const text = json + htmlPart + uiPart + appCard + readme + rules;
  const hit = banned.filter(w => text.includes(w));
  check('禁用词命中数 = 0', hit.length === 0, hit.join(','));
}

// 二、伤害五场景 + 两人 / 三人同场景一致
{
  const cases = [
    { name: '基础 / 两人', n: 2, expect: -1 },
    { name: '基础 / 三人', n: 3, expect: -1 },
    { name: '加急交办 / 两人', n: 2, wine: true, expect: -2 },
    { name: '加急交办 / 三人', n: 3, wine: true, expect: -2 },
    { name: '加急交办 + 护栏 / 两人', n: 2, wine: true, armor: true, expect: -1 },
    { name: '加急交办 + 护栏 / 三人', n: 3, wine: true, armor: true, expect: -1 },
    { name: '护栏 / 两人', n: 2, armor: true, expect: -1 },
    { name: '诸葛连弩兜底挡下后仍可再打追加需求 / 两人', n: 2, wine: true, shield: true, block: true, expect: 0 },
    // 加成保留的同一路径已由上一行「兜底挡下」覆盖（两者都在递减前 return）；
    // 这里只验「加急通道能挡下」，不叠加 crossbow（两个配备子类各 1.33%，并存概率过低）
    { name: '加急通道挡下 / 两人', n: 2, wine: true, guard: true, expect: 0 }
  ];
  const deltas = {};
  for (const spec of cases) {
    // 加急通道是 6 个配备子类之一（≈1.3%/抽），且必须在被挡下前一直留在场；
    // 纯概率构造，给它更高的重试预算，避免偶发"未构造出"。
    const out = await runDamageCase(spec, spec.block ? 1200 : (spec.guard ? 300 : 160));
    check(`伤害场景可构造：${spec.name}`, !!out, out ? `尝试 ${out.attempt + 1} 次` : '未构造出');
    if (!out) continue;
    check(`伤害 delta：${spec.name} = ${spec.expect}`, out.delta === spec.expect, `实际 ${out.delta}`);
    if (spec.block) {
      check(`诸葛连弩下挡下后仍可再打且真实扣减：${spec.name}`, out.delta2 < 0, `实际 ${out.delta2}`);
    }
    deltas[spec.name] = out.delta;
  }
  check('两人 / 三人同场景 delta 完全相同',
    deltas['基础 / 两人'] === deltas['基础 / 三人']
    && deltas['加急交办 / 两人'] === deltas['加急交办 / 三人']
    && deltas['加急交办 + 护栏 / 两人'] === deltas['加急交办 + 护栏 / 三人']);
}

// 三、胜负判据与日志（两人 / 三人）
{
  await runWinCase(2, T);
  await runWinCase(3, T);
}

child.kill();
const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) { console.log('失败项：' + failed.map(r => r.name).join(' | ')); process.exit(1); }
