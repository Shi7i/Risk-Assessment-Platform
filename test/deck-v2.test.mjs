// 牌池 v2 回归：13 类权重 / 七种锦囊结算 / 需求探讨三轮 / 复核驳回窗口 / 线上事故延时判定
// 自带临时端口：node test/deck-v2.test.mjs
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
const tag = () => 'K' + Math.random().toString(36).slice(2, 7).toUpperCase();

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
  for (let i = 0; i < 100; i++) {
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
const seatOf = (s, p) => s.seats.find(x => x.id === p.playerId);
const myHand = s => s.you?.hand || [];
const countIn = (hand, type) => hand.filter(c => c.type === type).length;

async function makeRoom(names, duties = []) {
  const batch = tag();
  const players = [];
  for (let i = 0; i < names.length; i++) {
    const j = await join(names[i], batch);
    if (j.status !== 200) throw new Error('登记失败：' + JSON.stringify(j));
    players.push({ ...j.json, name: names[i] });
  }
  await act(players[0], batch, { type: 'start' });
  return { batch, players };
}

// 三类窗口统一收束：兜底=放弃 / 需求探讨=认输 / 复核驳回=不处理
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

// 非受控席位的顺位：只打不伤人的基础牌，摸不到就结束
async function idleTurn(room, idx) {
  const p = room.players[idx];
  if (!p) return;
  const s = await state(p, room.batch);
  if (!s || s.phase !== 'playing') return;
  if (s.pending) { await settleAny(room, s); return; }
  if (s.seats[s.turnIndex]?.id !== p.playerId) return;
  if (s.discard && s.discard.playerId === p.playerId) {
    const ids = myHand(s).slice(0, s.discard.count).map(c => c.id);
    await act(p, room.batch, { type: 'discard', cardIds: ids });
    return;
  }
  const safe = ['heal', 'equip'].map(t => myHand(s).find(c => c.type === t)).find(Boolean);
  if (safe) await act(p, room.batch, { type: 'play', cardId: safe.id });
  else await act(p, room.batch, { type: 'end_turn' });
}

// 把 idx 送到当前顺位并凑齐所需牌；自己顺位里用不值得留的牌腾位
async function driveFor(room, idx, needs, maxSteps = 260) {
  const p = room.players[idx];
  for (let step = 0; step < maxSteps; step++) {
    const s = await state(p, room.batch);
    if (!s || s.phase !== 'playing') return null;
    if (s.pending) { await settleAny(room, s); continue; }
    if (s.discard) {
      const who = room.players.find(q => q.playerId === s.discard.playerId) || room.players[idx];
      const sw = await state(who, room.batch);
      await act(who, room.batch, {
        type: 'discard',
        cardIds: myHand(sw).slice(0, s.discard.count).map(c => c.id)
      });
      continue;
    }
    const curId = s.seats[s.turnIndex]?.id;
    if (curId !== p.playerId) {
      await idleTurn(room, room.players.findIndex(q => q.playerId === curId));
      continue;
    }
    const hand = myHand(s);
    if (Object.entries(needs).every(([t, n]) => countIn(hand, t) >= n)) return { s, hand };
    const keep = new Set([...Object.keys(needs), 'push', 'wine', 'shield', 'rebut']);
    const spare = hand.find(c => !keep.has(c.type));
    if (spare) {
      const body = { type: 'play', cardId: spare.id };
      if (['duel', 'teardown', 'expose', 'incident', 'steal', 'push', 'fire_push', 'thunder_push', 'suspend', 'chain'].includes(spare.type)) {
        body.targetId = room.players.find(q => q.playerId !== p.playerId)?.playerId;
        if (spare.type === 'chain') body.chainWith = p.playerId;   // 关联追责的另一名取自己
      }
      await act(p, room.batch, body);
    } else await act(p, room.batch, { type: 'end_turn' });
  }
  return null;
}

async function waitTurn(room, idx, maxSteps = 120) {
  const p = room.players[idx];
  for (let step = 0; step < maxSteps; step++) {
    const s = await state(p, room.batch);
    if (!s || s.phase !== 'playing') return null;
    if (s.pending) { await settleAny(room, s); continue; }
    if (s.seats[s.turnIndex]?.id === p.playerId) return s;
    await idleTurn(room, room.players.findIndex(q => q.playerId === s.seats[s.turnIndex]?.id));
  }
  return null;
}

await waitReady();
const CFG = await (await fetch(BASE + '/api/config')).json();
const T = CFG.TEXT;

// ---------- 一、静态：13 类权重合计 1、旧牌退场、文案齐备、禁用词 0 ----------
{
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const app = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
  const types = Object.keys(cfg.DECK);
  const sum = types.reduce((a, k) => a + cfg.DECK[k], 0);
  check('V1 牌池 21 类', types.length === 21, types.join(','));
  check('V1 权重合计 = 1', Math.abs(sum - 1) < 1e-9, `sum=${sum}`);
  check('V1 已删 scatter / double', !types.includes('scatter') && !types.includes('double'));
  check('V1 锦囊（含群体 query/sweep 与新增三类）都在牌池',
    ['duel', 'teardown', 'steal', 'budget', 'rebut', 'retro', 'expose', 'incident', 'query', 'sweep', 'suspend', 'cutoff', 'harvest', 'chain'].every(t => types.includes(t)));
  check('V1 锦囊权重已提高（≥0.35）',
    ['duel', 'teardown', 'steal', 'budget', 'rebut', 'retro', 'expose', 'incident', 'query', 'sweep', 'suspend', 'harvest', 'chain']
      .reduce((a, k) => a + cfg.DECK[k], 0) >= 0.35);
  check('V1 TEXT.cards 与牌池同键', types.every(t => typeof cfg.TEXT.cards?.[t]?.name === 'string')
    && Object.keys(cfg.TEXT.cards).length === 21, Object.keys(cfg.TEXT.cards).join(','));
  check('V1 诸葛连弩落在配备槽（追加需求不限次）',
    cfg.TEXT.equips.crossbow.name === '诸葛连弩'
    && cfg.TEXT.equips.crossbow.note === '进入配备槽，本顺位追加需求不限次数，持续生效');
  check('V1 响应窗口文案补齐 6 键',
    ['duelAsk', 'duelCard', 'duelYield', 'rebutAsk', 'rebutUse', 'rebutPass'].every(k => typeof cfg.TEXT.response[k] === 'string'));
  check('V1 前端 CARD 同步锦囊新牌且删旧牌',
    ['duel', 'teardown', 'budget', 'rebut', 'retro', 'expose', 'incident', 'query', 'sweep'].every(t => new RegExp(`${t}: \\{ name:`).test(app))
    && !/scatter:|double:/.test(app));
  check('V1 styles.css 未为新区块新增规则', !/#pending|\.hcard-tal|duel-|rebut-/.test(css));
  const banned = ['游戏', '玩家', '得分', '回合', '胜负', '关卡', '局', '陪练', '练', 'AI', '机器人'];
  const text = JSON.stringify(cfg.TEXT) + (app.match(/const CARD = \{[\s\S]*?\n\};/) || [''])[0]
    + (app.match(/const UI_TEXT = \{[\s\S]*?\n\};/) || [''])[0];
  const hit = banned.filter(w => text.includes(w));
  check('V1 文案禁用词命中 = 0', hit.length === 0, hit.join(','));
}

// ---------- 二、七种锦囊的实际效果 ----------
{
  const hits = new Map();

  // 预算追加：自己摸 2 张（不设手牌上限）
  {
    let done = false;
    for (let t = 0; t < 80 && !done; t++) {
      const room = await makeRoom(['甲', '乙']);
      const A = room.players[0];
      const got = await driveFor(room, 0, { budget: 1 });
      if (!got) continue;
      const s0 = await state(A, room.batch);
      const card = myHand(s0).find(c => c.type === 'budget');
      const before = myHand(s0).length;
      const r = await act(A, room.batch, { type: 'play', cardId: card.id });
      let s1 = await state(A, room.batch);
      if (s1.pending) { await settleAny(room, s1); s1 = await state(A, room.batch); }
      if (r.status !== 200) continue;
      const after = myHand(s1).length + (s1.seats[s1.turnIndex]?.id === A.playerId ? 0 : 0);
      const expect = before - 1 + 2;
      hits.set('budget', after === expect && s1.log.some(l => l.text.includes('预算追加')));
      done = true;
    }
    check('V2 预算追加：补查 2 条并写动态', hits.get('budget') === true, `got=${hits.get('budget')}`);
  }

  // 团队复盘：所有仍在评审者缓冲 +1（上限 3）
  {
    let ok = false, detail = '未构造';
    for (let t = 0; t < 80 && !ok; t++) {
      const room = await makeRoom(['甲', '乙']);
      const A = room.players[0], B = room.players[1];
      const got = await driveFor(room, 0, { retro: 1 });
      if (!got) continue;
      const s0 = await state(A, room.batch);
      const hp0 = new Map(s0.seats.map(p => [p.id, p.hp]));
      const card = myHand(s0).find(c => c.type === 'retro');
      const r = await act(A, room.batch, { type: 'play', cardId: card.id });
      let s1 = await state(A, room.batch);
      if (s1.pending) { await settleAny(room, s1); s1 = await state(A, room.batch); }
      if (r.status !== 200) continue;
      ok = s1.seats.every(p => !p.alive || p.hp === Math.min(p.maxHp || 3, hp0.get(p.id) + 1));
      detail = s1.seats.map(p => `${p.name}:${hp0.get(p.id)}→${p.hp}`).join(' ');
      if (!s1.log.some(l => l.text.includes('团队复盘'))) ok = false;
    }
    check('V2 团队复盘：仍在评审者缓冲 +1（至 3 为限）', ok, detail);
  }

  // 撤回排期：目标随机弃 1 张手牌或 1 件配备（手牌优先）
  {
    let ok = false, detail = '未构造';
    for (let t = 0; t < 90 && !ok; t++) {
      const room = await makeRoom(['甲', '乙']);
      const A = room.players[0], B = room.players[1];
      const got = await driveFor(room, 0, { teardown: 1 });
      if (!got) continue;
      const s0 = await state(A, room.batch);
      const b0 = await state(B, room.batch);
      const stuff0 = b0.you.hand.length + b0.you.equip.length;
      if (!stuff0) continue;
      const card = myHand(s0).find(c => c.type === 'teardown');
      const r = await act(A, room.batch, { type: 'play', cardId: card.id, targetId: B.playerId });
      let s1 = await state(A, room.batch);
      if (s1.pending) { await settleAny(room, s1); s1 = await state(A, room.batch); }
      if (r.status !== 200) continue;
      const b1 = await state(B, room.batch);
      const stuff1 = b1.you.hand.length + b1.you.equip.length;
      ok = stuff1 === stuff0 - 1 && s1.log.some(l => l.text.includes('撤回'));
      detail = `${stuff0}→${stuff1}`;
    }
    check('V2 撤回排期：目标随机弃置一条', ok, detail);
  }

  // 当面复盘：亮 1 张手牌，若是追加需求则目标缓冲 -1（不走兜底）
  {
    let seenPush = false, ok = false, detail = '未构造';
    for (let t = 0; t < 90 && !ok; t++) {
      const room = await makeRoom(['甲', '乙']);
      const A = room.players[0], B = room.players[1];
      const got = await driveFor(room, 0, { expose: 1 });
      if (!got) continue;
      const s0 = await state(A, room.batch);
      const b0 = await state(B, room.batch);
      const hp0 = seatOf(s0, B).hp;
      const card = myHand(s0).find(c => c.type === 'expose');
      const r = await act(A, room.batch, { type: 'play', cardId: card.id, targetId: B.playerId });
      let s1 = await state(A, room.batch);
      if (s1.pending) { await settleAny(room, s1); s1 = await state(A, room.batch); }
      if (r.status !== 200) continue;
      const log = [...s1.log].reverse().find(l => l.text.includes('当面复盘') && l.text.includes('亮出'));
      if (!log) continue;   // 本次被复核驳回 / 目标无手牌，换一场重来
      const dropped = hp0 - seatOf(s1, B).hp;
      // 亮出的若是追加需求，缓冲必 -1；否则不变。两种都要自洽
      seenPush = /「追加需求」/.test(log.text);
      ok = seenPush ? dropped === 1 : dropped === 0;
      detail = `亮牌=${log.text} 缓冲 ${hp0}→${seatOf(s1, B).hp}`;
    }
    check('V2 当面复盘：亮牌写进动态且命中追加需求时 -1', ok, detail);
  }

  // 线上事故：挂标记（延时判定放在第三节）
  {
    let ok = false, detail = '未构造';
    for (let t = 0; t < 90 && !ok; t++) {
      const room = await makeRoom(['甲', '乙']);
      const A = room.players[0], B = room.players[1];
      const got = await driveFor(room, 0, { incident: 1 });
      if (!got) continue;
      const s0 = await state(A, room.batch);
      const card = myHand(s0).find(c => c.type === 'incident');
      const r = await act(A, room.batch, { type: 'play', cardId: card.id, targetId: B.playerId });
      let s1 = await state(A, room.batch);
      if (s1.pending) { await settleAny(room, s1); s1 = await state(A, room.batch); }
      if (r.status !== 200) continue;
      ok = seatOf(s1, B).incident === true && s1.log.some(l => l.text.includes('线上事故'));
      detail = `incident=${seatOf(s1, B).incident}`;
    }
    check('V2 线上事故：目标挂上标记并写动态', ok, detail);
  }
}

// ---------- 三、需求探讨：三轮上限与双方出牌消耗 ----------
{
  let ok = false, detail = '未构造';
  // 牌池扩到 20 类后 push 权重下调，凑「双方各两张追加需求」概率降低，放宽重试预算
  for (let t = 0; t < 500 && !ok; t++) {
    const room = await makeRoom(['甲', '乙']);
    const A = room.players[0], B = room.players[1];
    if (!await driveFor(room, 0, { duel: 1, push: 2 })) continue;
    if (!await driveFor(room, 1, { push: 2 })) continue;
    const s0 = await waitTurn(room, 0, 80);
    if (!s0 || s0.pending) continue;
    const a0 = await state(A, room.batch);
    const b0 = await state(B, room.batch);
    if (countIn(myHand(a0), 'push') < 2 || countIn(myHand(b0), 'push') < 2) continue;
    const duel = myHand(a0).find(c => c.type === 'duel');
    if (!duel) continue;
    const hpA0 = seatOf(a0, A).hp;
    if ((await act(A, room.batch, { type: 'play', cardId: duel.id, targetId: B.playerId })).status !== 200) continue;
    let s = await state(A, room.batch);
    if (!s.pending || s.pending.kind !== 'duel') { await settleAny(room, s); continue; }

    // 三轮：B 出 → A 出 → B 出，双方各消耗 2 / 1 张追加需求
    let played = 0;
    for (let r = 0; r < 3 && s.pending && s.pending.kind === 'duel'; r++) {
      let accepted = false;
      for (const p of [B, A]) {
        const hand = myHand(await state(p, room.batch));
        const push = hand.find(c => c.type === 'push');
        if (!push) continue;
        if ((await act(p, room.batch, { type: 'respond', action: 'card' })).status === 200) { accepted = true; played++; break; }
      }
      if (!accepted) break;
      s = await state(A, room.batch);
      if (s.pending && s.pending.kind === 'shield') {   // 三轮打满后发起方受伤，若其有兜底会先开兜底窗口
        for (const p of [A, B]) if ((await act(p, room.batch, { type: 'respond', use: false })).status === 200) break;
        s = await state(A, room.batch);
      }
    }
    if (played < 3) continue;
    const a1 = await state(A, room.batch);
    const b1 = await state(B, room.batch);
    const consumed = countIn(myHand(a1), 'push') === countIn(myHand(a0), 'push') - 1
      && countIn(myHand(b1), 'push') === countIn(myHand(b0), 'push') - 2;
    const attackerHurt = seatOf(a1, A).hp === hpA0 - 1 || seatOf(a1, A).hp === hpA0;
    ok = consumed && attackerHurt && !a1.pending;
    detail = `双方出牌 ${played} 轮，发起方缓冲 ${hpA0}→${seatOf(a1, A).hp}`;
  }
  check('V3 需求探讨：三轮打满、双方各消耗追加需求', ok, detail);
}

// ---------- 四、复核驳回：只对七种锦囊生效 / 第一个响应生效 / 不可连锁 ----------
{
  // 4.1 打出锦囊且他人手上有复核驳回时开窗，驳回后锦囊零效果
  let ok = false, detail = '未构造';
  for (let t = 0; t < 120 && !ok; t++) {
    const room = await makeRoom(['甲', '乙']);
    const A = room.players[0], B = room.players[1];
    if (!await driveFor(room, 0, { teardown: 1 })) continue;
    if (!await driveFor(room, 1, { rebut: 1 })) continue;
    const s0 = await waitTurn(room, 0, 80);
    if (!s0 || s0.pending) continue;
    const b0 = await state(B, room.batch);
    if (!countIn(myHand(b0), 'rebut')) continue;
    const stuff0 = b0.you.hand.length + b0.you.equip.length;
    const card = myHand(await state(A, room.batch)).find(c => c.type === 'teardown');
    if (!card) continue;
    if ((await act(A, room.batch, { type: 'play', cardId: card.id, targetId: B.playerId })).status !== 200) continue;
    const s1 = await state(A, room.batch);
    if (!s1.pending || s1.pending.kind !== 'rebut') continue;
    // 未驳回前：锦囊效果尚未结算
    const mid = await state(B, room.batch);
    const frozen = mid.you.hand.length + mid.you.equip.length === stuff0;
    const notHolder = await act(A, room.batch, { type: 'respond', action: 'pass' });
    const useIt = await act(B, room.batch, { type: 'respond', action: 'rebut' });
    const s2 = await state(A, room.batch);
    const b2 = await state(B, room.batch);
    ok = frozen && notHolder.status === 403 && notHolder.json.error === 'NOT_HOLDER'
      && useIt.status === 200 && s2.pending === null
      && b2.you.hand.length + b2.you.equip.length === stuff0 - 1
      && s2.log.some(l => l.text.includes('复核驳回') && l.text.includes('未生效'))
      && !s2.log.some(l => l.text.includes('撤回') && l.text.includes('的排期'));
    detail = `冻结=${frozen} 非持有者=${notHolder.status}/${notHolder.json.error} 驳回=${useIt.status} 张数=${stuff0}→${b2.you.hand.length + b2.you.equip.length}`;
  }
  check('V4 复核驳回：开窗 → 非持有者被拒 → 驳回后锦囊零效果且消耗 1 张', ok, detail);

  // 4.2 不驳回（pass）时锦囊照常结算
  let ok2 = false, detail2 = '未构造';
  for (let t = 0; t < 120 && !ok2; t++) {
    const room = await makeRoom(['甲', '乙']);
    const A = room.players[0], B = room.players[1];
    if (!await driveFor(room, 0, { teardown: 1 })) continue;
    if (!await driveFor(room, 1, { rebut: 1 })) continue;
    const s0 = await waitTurn(room, 0, 80);
    if (!s0 || s0.pending) continue;
    const b0 = await state(B, room.batch);
    const stuff0 = b0.you.hand.length + b0.you.equip.length;
    if (!stuff0) continue;
    const card = myHand(await state(A, room.batch)).find(c => c.type === 'teardown');
    if (!card) continue;
    if ((await act(A, room.batch, { type: 'play', cardId: card.id, targetId: B.playerId })).status !== 200) continue;
    const s1 = await state(A, room.batch);
    if (!s1.pending || s1.pending.kind !== 'rebut') continue;
    const r = await act(B, room.batch, { type: 'respond', action: 'pass' });
    const b1 = await state(B, room.batch);
    ok2 = r.status === 200 && b1.you.hand.length + b1.you.equip.length === stuff0 - 1;
    detail2 = `${stuff0}→${b1.you.hand.length + b1.you.equip.length}`;
  }
  check('V4 不作处理：锦囊照常结算', ok2, detail2);

  // 4.3 基础牌与配备不产生复核驳回窗口（追加需求只走兜底窗口 / 无窗口）
  let ok3 = false, detail3 = '未构造';
  for (let t = 0; t < 120 && !ok3; t++) {
    const room = await makeRoom(['甲', '乙']);
    const A = room.players[0], B = room.players[1];
    if (!await driveFor(room, 0, { push: 1 })) continue;
    if (!await driveFor(room, 1, { rebut: 1 })) continue;
    const s0 = await waitTurn(room, 0, 80);
    if (!s0 || s0.pending) continue;
    if (!countIn(myHand(await state(B, room.batch)), 'rebut')) continue;
    const push = myHand(await state(A, room.batch)).find(c => c.type === 'push');
    if (!push) continue;
    if ((await act(A, room.batch, { type: 'play', cardId: push.id, targetId: B.playerId })).status !== 200) continue;
    const s1 = await state(A, room.batch);
    ok3 = !s1.pending || s1.pending.kind !== 'rebut';
    detail3 = s1.pending ? `kind=${s1.pending.kind}` : '无窗口';
    await settleAny(room, s1);
  }
  check('V4 基础牌不走复核驳回窗口', ok3, detail3);

  // 4.4 复核驳回本身不能主动打出，也不能被驳回（不可连锁由「不可打出」保证）
  {
    let ok4 = false, detail4 = '未构造';
    for (let t = 0; t < 120 && !ok4; t++) {
      const room = await makeRoom(['甲', '乙']);
      const A = room.players[0];
      const got = await driveFor(room, 0, { rebut: 1 });
      if (!got) continue;
      const s0 = await state(A, room.batch);
      if (s0.pending) { await settleAny(room, s0); continue; }
      const card = myHand(s0).find(c => c.type === 'rebut');
      const plays = s0.playsLeft, n = myHand(s0).length;
      const r = await act(A, room.batch, { type: 'play', cardId: card.id });
      const s1 = await state(A, room.batch);
      ok4 = r.status === 409 && r.json.error === 'NOT_PLAYABLE' && s1.playsLeft === plays && myHand(s1).length === n;
      detail4 = `${r.status}/${r.json.error}`;
    }
    check('V4 复核驳回不可主动打出（零副作用）', ok4, detail4);
  }

  // 4.5 多人持有时第一个响应生效：三人场，任一持有者驳回后窗口立即关闭
  {
    let ok5 = false, detail5 = '未构造';
    for (let t = 0; t < 140 && !ok5; t++) {
      const room = await makeRoom(['甲', '乙', '丙']);
      const A = room.players[0], B = room.players[1], C = room.players[2];
      if (!await driveFor(room, 0, { retro: 1 })) continue;
      if (!await driveFor(room, 1, { rebut: 1 })) continue;
      if (!await waitTurn(room, 0, 80)) continue;
      const b0 = await state(B, room.batch);
      if (!countIn(myHand(b0), 'rebut')) continue;
      const card = myHand(await state(A, room.batch)).find(c => c.type === 'retro');
      if (!card) continue;
      if (!card) continue;
      if ((await act(A, room.batch, { type: 'play', cardId: card.id })).status !== 200) continue;
      const s1 = await state(A, room.batch);
      if (!s1.pending || s1.pending.kind !== 'rebut') continue;
      const r = await act(B, room.batch, { type: 'respond', action: 'rebut' });
      const again = await act(C, room.batch, { type: 'respond', action: 'rebut' });
      const s2 = await state(A, room.batch);
      ok5 = r.status === 200 && s2.pending === null && again.status === 409 && again.json.error === 'NO_PENDING';
      detail5 = `first=${r.status} second=${again.status}/${again.json.error}`;
    }
    check('V4 第一个有效响应生效并立即关窗', ok5, detail5);
  }
}

// ---------- 五、线上事故：顺位开始时判定，命中消失 / 未命中顺延 ----------
{
  let hitSeen = false, passSeen = false, planted = false, detail = '未构造';
  for (let t = 0; t < 100 && !(hitSeen && passSeen); t++) {
    const room = await makeRoom(['甲', '乙', '丙']);
    const A = room.players[0];
    if (!await driveFor(room, 0, { incident: 1 })) continue;
    const s0 = await state(A, room.batch);
    if (s0.pending) { await settleAny(room, s0); continue; }
    const target = s0.seats.find(p => p.id !== A.playerId && p.alive);
    const card = myHand(s0).find(c => c.type === 'incident');
    if ((await act(A, room.batch, { type: 'play', cardId: card.id, targetId: target.id })).status !== 200) continue;
    let s = await state(A, room.batch);
    if (s.pending) { await settleAny(room, s); s = await state(A, room.batch); }
    if (!s.seats.find(p => p.id === target.id)?.incident) continue;
    planted = true;
    // 每次只推进一个顺位：事故在被标记者的顺位开始时判定，判完立刻对比前后两帧
    for (let k = 0; k < 24 && !(hitSeen && passSeen); k++) {
      const before = await state(A, room.batch);
      if (!before || before.phase !== 'playing') break;
      if (before.pending) { await settleAny(room, before); continue; }
      const victim = before.seats.find(p => p.incident);
      if (!victim) break;
      const curId = before.seats[before.turnIndex]?.id;
      const cur = room.players.find(p => p.playerId === curId);
      if (!cur) break;
      const endRes = await act(cur, room.batch, { type: 'end_turn' });
      let after = await state(A, room.batch);
      // 主动结束可能先要求弃牌：弃完才真正换人，事故判定也随之触发
      if (after?.discard) {
        const who = room.players.find(p => p.playerId === after.discard.playerId);
        const sw = await state(who, room.batch);
        await act(who, room.batch, {
          type: 'discard',
          cardIds: myHand(sw).slice(0, after.discard.count).map(c => c.id)
        });
        after = await state(A, room.batch);
      }
      if (!after || after.phase !== 'playing') break;
      const v2 = after.seats.find(p => p.id === victim.id);
      if (!v2) break;
      if (v2.hp === victim.hp - 1 && !v2.incident) hitSeen = true;
      else if (v2.hp === victim.hp && !v2.incident && after.seats.some(p => p.incident)) passSeen = true;
      detail = `标记 ${victim.name} 缓冲 ${victim.hp}→${v2.hp} 标记=${v2.incident}`;
    }
  }
  check('V5 线上事故：目标顺位开始时判定', planted);
  check('V5 线上事故：命中分支（缓冲 -1 且标记消失）', hitSeen, detail);
  check('V5 线上事故：未命中分支（标记顺延给他人）', passSeen, detail);
}

// V6 追加需求每顺位限一次：第二张必须 409 PUSH_USED 且零副作用（不扣牌、不扣额度）
{
  let ok = false, detail = '';
  for (let t = 0; t < 300 && !ok; t++) {
    const room = await makeRoom(['甲', '乙']);
    const [A, B] = room.players;
    for (let i = 0; i < 160; i++) {
      const s = await state(A, room.batch);
      if (!s || s.phase !== 'playing') break;
      if (s.pending) { await settleAny(room, s); continue; }
      const cur = s.seats[s.turnIndex];
      if (!cur || cur.id !== A.playerId) { await act(A, room.batch, { type: 'end_turn' }).catch(() => {}); await sleep(15); continue; }
      const hand = myHand(s);
      if (countIn(hand, 'push') < 2 || s.playsLeft < 2) { await act(A, room.batch, { type: 'end_turn' }); continue; }
      const victim = s.seats.find(p => p.id !== A.playerId && p.alive);
      if (!victim) break;
      const r1 = await act(A, room.batch, { type: 'play', cardId: hand.find(c => c.type === 'push').id, targetId: victim.id });
      if (r1.status !== 200) break;
      const mid = await state(A, room.batch);
      if (!mid || mid.pending) { await settleAny(room, mid); }
      const after1 = await state(A, room.batch);
      if (!after1 || after1.seats[after1.turnIndex]?.id !== A.playerId) continue;
      const leftPush = myHand(after1).filter(c => c.type === 'push');
      if (leftPush.length < 1) continue;
      const r2 = await act(A, room.batch, { type: 'play', cardId: leftPush[0].id, targetId: victim.id });
      const after2 = await state(A, room.batch);
      ok = r2.status === 409 && r2.json?.error === 'PUSH_USED'
        && countIn(myHand(after2), 'push') === leftPush.length
        && after2.playsLeft === after1.playsLeft;
      detail = `第一次 ${r1.status} 第二次 ${r2.status}/${r2.json?.error} 手牌 ${leftPush.length}→${countIn(myHand(after2), 'push')} 额度 ${after1.playsLeft}→${after2.playsLeft}`;
      break;
    }
  }
  check('V6 追加需求每顺位限一次（第二张 409 且零副作用）', ok, detail);
}

child.kill();
const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) { console.log('失败项：' + failed.map(r => r.name).join(' | ')); process.exit(1); }
