// 新牌机制回归：重点督办 / 加急审计（属性杀）、关联追责传导、暂停排期判定、资源统筹、
// 直通审批（无视护栏）、合并呈报（两张牌合成一次追加需求）。自带临时端口：node test/new-cards.test.mjs
import { spawn } from 'node:child_process';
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
const tag = () => 'N' + Math.random().toString(36).slice(2, 7).toUpperCase();

const idlePort = await new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.on('error', reject);
  probe.listen(0, '127.0.0.1', () => { const p = probe.address().port; probe.close(() => resolve(p)); });
});
const BASE = `http://127.0.0.1:${idlePort}`;
const child = spawn(process.execPath, ['server.js'], {
  cwd: ROOT, env: { ...process.env, LC_PORT: String(idlePort) }, stdio: ['ignore', 'pipe', 'pipe']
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
  for (const p of room.players) if ((await act(p, room.batch, body)).status === 200) return true;
  return false;
}
async function makeRoom(names) {
  const batch = tag();
  const players = [];
  for (const name of names) {
    const j = await join(name, batch);
    players.push({ ...j.json, name });
  }
  await act(players[0], batch, { type: 'start' });
  return { batch, players };
}
async function idleTurn(room, idx) {
  const p = room.players[idx];
  if (!p) return;
  const s = await state(p, room.batch);
  if (!s || s.phase !== 'playing') return;
  if (s.pending) { await settleAny(room, s); return; }
  if (s.seats[s.turnIndex]?.id !== p.playerId) return;
  if (s.discard && s.discard.playerId === p.playerId) {
    await act(p, room.batch, { type: 'discard', cardIds: myHand(s).slice(0, s.discard.count).map(c => c.id) });
    return;
  }
  await act(p, room.batch, { type: 'end_turn' });
}
// 把 idx 送到当前顺位并凑齐所需牌；新牌型也能作为腾位牌打出（带目标）
async function driveFor(room, idx, need, maxSteps = 240) {
  const p = room.players[idx];
  for (let step = 0; step < maxSteps; step++) {
    const s = await state(p, room.batch);
    if (!s || s.phase !== 'playing') return null;
    if (s.pending) { await settleAny(room, s); continue; }
    if (s.discard) {
      const who = s.discard.playerId === p.playerId ? p : room.players.find(q => q.playerId === s.discard.playerId) || p;
      const sw = await state(who, room.batch);
      await act(who, room.batch, { type: 'discard', cardIds: myHand(sw).slice(0, s.discard.count).map(c => c.id) });
      continue;
    }
    if (s.seats[s.turnIndex]?.id !== p.playerId) {
      await idleTurn(room, room.players.findIndex(q => q.playerId === s.seats[s.turnIndex]?.id));
      continue;
    }
    const hand = myHand(s);
    if (Object.entries(need).every(([t, n]) => countIn(hand, t) >= n)) return { s, hand };
    const keep = new Set([...Object.keys(need), 'shield', 'rebut', 'wine']);
    const spare = hand.find(c => !keep.has(c.type));
    if (spare) {
      const body = { type: 'play', cardId: spare.id };
      if (['push', 'fire_push', 'thunder_push', 'steal', 'duel', 'teardown', 'expose', 'incident', 'suspend', 'chain'].includes(spare.type)) {
        body.targetId = room.players.find(q => q.playerId !== p.playerId)?.playerId;
        if (spare.type === 'chain') body.chainWith = p.playerId;   // 关联追责的另一名取自己
      }
      await act(p, room.batch, body);
    } else await act(p, room.batch, { type: 'end_turn' });
  }
  return null;
}
// 给 idx 装指定配备（靠反复抽配备卡）
async function ensureEquip(room, idx, key, maxSteps = 400) {
  const p = room.players[idx];
  for (let step = 0; step < maxSteps; step++) {
    const s = await state(p, room.batch);
    if (!s || s.phase !== 'playing') return false;
    if (s.pending) { await settleAny(room, s); continue; }
    const mine = seatOf(s, p);
    if (mine?.equip?.includes(key)) return true;
    if (s.seats[s.turnIndex]?.id !== p.playerId) {
      await idleTurn(room, room.players.findIndex(q => q.playerId === s.seats[s.turnIndex]?.id));
      continue;
    }
    const eq = myHand(s).find(c => c.type === 'equip' && c.equip === key);
    if (eq) { await act(p, room.batch, { type: 'play', cardId: eq.id }); continue; }
    const spare = myHand(s).find(c => c.type !== 'equip' && c.type !== 'shield' && c.type !== 'rebut');
    if (spare) {
      const body = { type: 'play', cardId: spare.id };
      if (['push', 'fire_push', 'thunder_push', 'steal', 'duel', 'teardown', 'expose', 'incident', 'suspend', 'chain'].includes(spare.type)) {
        body.targetId = room.players.find(q => q.playerId !== p.playerId)?.playerId;
        if (spare.type === 'chain') body.chainWith = p.playerId;   // 关联追责的另一名取自己
      }
      await act(p, room.batch, body);
    } else await act(p, room.batch, { type: 'end_turn' });
  }
  return false;
}

await waitReady();
const CFG = await (await fetch(BASE + '/api/config')).json();

// ---- 静态：新增牌型 / 配备 / 文案齐备 ----
{
  const fs = await import('node:fs');
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const need = ['fire_push', 'thunder_push', 'suspend', 'cutoff', 'harvest', 'chain'];
  check('N0 六个新牌型都在牌池且文案齐备',
    need.every(t => typeof cfg.DECK[t] === 'number' && typeof cfg.TEXT.cards[t]?.name === 'string'));
  check('N0 两个新配备在册',
    ['pierce', 'twin'].every(k => typeof cfg.TEXT.equips[k]?.name === 'string'));
  check('N0 权重合计 = 1',
    Math.abs(Object.values(cfg.DECK).reduce((a, b) => a + b, 0) - 1) < 1e-9);
  const app = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  check('N0 图鉴 / 图标 / 角标覆盖新牌型',
    need.every(t => app.includes(`${t}:`) && html.includes(`id="i-${t}"`)));
}

// ---- N1 属性杀与追加需求共用每顺位一次额度 ----
{
  let ok = false, detail = '未构造';
  for (let t = 0; t < 260 && !ok; t++) {
    const room = await makeRoom(['甲', '乙']);
    const A = room.players[0], B = room.players[1];
    const d = await driveFor(room, 0, { fire_push: 1, push: 1 });
    if (!d) continue;
    const s = await state(A, room.batch);
    if (s.seats[s.turnIndex]?.id !== A.playerId || s.pushUnlimited) continue;
    const fp = myHand(s).find(c => c.type === 'fire_push');
    const r1 = await act(A, room.batch, { type: 'play', cardId: fp.id, targetId: B.playerId });
    if (r1.status !== 200) continue;
    let s1 = await state(A, room.batch);
    if (s1.pending) { await settleAny(room, s1); s1 = await state(A, room.batch); }
    if (s1.phase !== 'playing') continue;
    const push = myHand(s1).find(c => c.type === 'push');
    if (!push) continue;
    const r2 = await act(A, room.batch, { type: 'play', cardId: push.id, targetId: B.playerId });
    ok = r2.status === 409 && r2.json.error === 'PUSH_USED';
    detail = `打出重点督办后第二张追加需求 ${r2.status}/${r2.json?.error}`;
  }
  check('N1 属性杀与追加需求共用每顺位一次额度', ok, detail);
}

// 关联追责 + 属性杀传导：构造两人关联，A 对关联者B打属性杀，验证传导回A掉血
{
  let ok = false, detail = '未构造';
  for (let t = 0; t < 400 && !ok; t++) {
    const room = await makeRoom(['甲', '乙']);
    const A = room.players[0], B = room.players[1];
    const d = await driveFor(room, 0, { chain: 1, fire_push: 1 });
    if (!d) continue;
    const s = await state(A, room.batch);
    if (s.seats[s.turnIndex]?.id !== A.playerId) continue;
    const ch = myHand(s).find(c => c.type === 'chain');
    // 只给一名对象应被拒：关联追责要场上两名互不相同的角色，发起方不再自动入环
    const rOne = await act(A, room.batch, { type: 'play', cardId: ch.id, targetId: B.playerId });
    const oneRejected = rOne.status === 409 && rOne.json.error === 'BAD_TARGET';
    const rSame = await act(A, room.batch, { type: 'play', cardId: ch.id, targetId: B.playerId, chainWith: B.playerId });
    const sameRejected = rSame.status === 409 && rSame.json.error === 'BAD_TARGET';
    // 被拒的两次不能有任何副作用：牌仍在手（第三次才真正打出）
    const sKeep = await state(A, room.batch);
    if (!myHand(sKeep).some(c => c.id === ch.id)) continue;
    const rc = await act(A, room.batch, { type: 'play', cardId: ch.id, targetId: B.playerId, chainWith: A.playerId });
    if (!oneRejected || !sameRejected || rc.status !== 200) continue;
    let s1 = await state(A, room.batch);
    if (s1.pending) { await settleAny(room, s1); s1 = await state(A, room.batch); }
    if (s1.phase !== 'playing' || s1.seats[s1.turnIndex]?.id !== A.playerId) continue;
    if (!seatOf(s1, A).chainedWith || !seatOf(s1, B).chainedWith) continue;
    const fp = myHand(s1).find(c => c.type === 'fire_push');
    if (!fp) continue;
    // 目标B若手上有兜底会开窗，放弃响应后照常扣减并传导
    const hpA0 = seatOf(s1, A).hp, hpB0 = seatOf(s1, B).hp;
    const rf = await act(A, room.batch, { type: 'play', cardId: fp.id, targetId: B.playerId });
    if (rf.status !== 200) continue;
    let s2 = await state(A, room.batch);
    if (s2.pending) { await settleAny(room, s2); s2 = await state(A, room.batch); }
    const dropB = hpB0 - seatOf(s2, B).hp, dropA = hpA0 - seatOf(s2, A).hp;
    const cleared = !seatOf(s2, A).chainedWith && !seatOf(s2, B).chainedWith;
    ok = dropB === 1 && dropA === 1 && cleared;
    detail = `关联后属性杀：目标 -${dropB} / 传导另一名 -${dropA} / 关联解除=${cleared} / 缺第二名被拒=${oneRejected} / 同人被拒=${sameRejected}`;
  }
  check('N2 关联追责：属性扣减同等传导且传导后解除', ok, detail);
}

// ---- N3 直通审批无视复核护栏：酒 + 追加需求，护栏本应封顶 1，带 pierce 后为 2 ----
{
  let ok = false, detail = '未构造';
  for (let t = 0; t < 900 && !ok; t++) {
    const room = await makeRoom(['甲', '乙']);
    const A = room.players[0], B = room.players[1];
    if (!await ensureEquip(room, 0, 'pierce', 300)) continue;
    // 目标装护栏
    if (!await ensureEquip(room, 1, 'armor', 240)) continue;
    const d = await driveFor(room, 0, { push: 1, wine: 1 });
    if (!d) continue;
    const s = await state(A, room.batch);
    if (s.seats[s.turnIndex]?.id !== A.playerId) continue;
    const tb = await state(B, room.batch);
    if (!seatOf(tb, B).equip.includes('armor')) continue;
    if (myHand(tb).some(c => c.type === 'shield')) continue;   // 无兜底，直扣
    const wine = myHand(s).find(c => c.type === 'wine');
    let cur = s;
    if (wine) { await act(A, room.batch, { type: 'play', cardId: wine.id }); cur = await state(A, room.batch); }
    const push = myHand(cur).find(c => c.type === 'push');
    if (!push) continue;
    const hp0 = seatOf(tb, B).hp;
    const r = await act(A, room.batch, { type: 'play', cardId: push.id, targetId: B.playerId });
    if (r.status !== 200) continue;
    const after = await state(B, room.batch);
    const drop = hp0 - seatOf(after, B).hp;
    ok = drop === 2;
    detail = `带直通审批 + 酒 + 护栏，实扣 -${drop}`;
  }
  check('N3 直通审批无视复核护栏封顶', ok, detail);
}

// ---- N4 合并呈报：装备 twin 后两张牌合成一次追加需求 ----
{
  let ok = false, detail = '未构造';
  for (let t = 0; t < 900 && !ok; t++) {
    const room = await makeRoom(['甲', '乙']);
    const A = room.players[0], B = room.players[1];
    if (!await ensureEquip(room, 0, 'twin', 300)) continue;
    const d = await driveFor(room, 0, { heal: 2 });   // 凑两张非响应牌
    if (!d) continue;
    const s = await state(A, room.batch);
    if (s.seats[s.turnIndex]?.id !== A.playerId || s.pushUnlimited) continue;
    const hand = myHand(s);
    const main = hand.find(c => c.type === 'heal');
    const other = hand.find(c => c.id !== main?.id && !['shield', 'rebut'].includes(c.type));
    if (!main || !other) continue;
    const tb = await state(B, room.batch);
    if (myHand(tb).some(c => c.type === 'shield')) continue;
    const hp0 = seatOf(tb, B).hp;
    const n0 = hand.length;
    const r = await act(A, room.batch, { type: 'merge_push', cardId: main.id, targetId: B.playerId });
    if (r.status !== 200) continue;
    const after = await state(A, room.batch);
    const tb2 = await state(B, room.batch);
    const consumed = myHand(after).length === n0 - 2;
    const drop = hp0 - seatOf(tb2, B).hp;
    const usedPush = !!after.you?.pushUsed;
    ok = consumed && drop === 1 && usedPush;
    detail = `合并提交消耗 ${n0 - myHand(after).length} 张 / 目标 -${drop} / 占额度=${usedPush}`;
  }
  check('N4 合并呈报：两张牌合成一次追加需求并占额度', ok, detail);
}

// ---- N5 资源统筹：亮出存活人数张公共牌，从发起者起逐个自选 ----
{
  let ok = false, detail = '未构造';
  for (let t = 0; t < 500 && !ok; t++) {
    const room = await makeRoom(['甲', '乙']);
    const A = room.players[0];
    const d = await driveFor(room, 0, { harvest: 1 });
    if (!d) continue;
    const s = await state(A, room.batch);
    if (s.seats[s.turnIndex]?.id !== A.playerId) continue;
    const h = myHand(s).find(c => c.type === 'harvest');
    const before = s.seats.map(x => x.handCount);
    const r = await act(A, room.batch, { type: 'play', cardId: h.id });
    if (r.status !== 200) continue;
    // 逐个结算可能出现的驳回 / 选牌窗口
    let after = await state(A, room.batch);
    for (let k = 0; k < 20 && after?.pending; k++) {
      await settleAny(room, after);
      after = await state(A, room.batch);
    }
    if (!after || after.pending) continue;
    const grew = after.seats.every((x, i) => x.handCount >= before[i]);
    const someoneGrew = after.seats.some((x, i) => x.handCount > before[i]);
    ok = grew && someoneGrew;
    detail = `手牌 ${before.join('/')} → ${after.seats.map(x => x.handCount).join('/')}`;
  }
  check('N5 资源统筹按座位逐个自选并发放条目', ok, detail);
}

// ---- N6 暂停排期：目标下个顺位判定，命中则跳过摸牌与处置 ----
{
  let ok = false, detail = '未构造';
  for (let t = 0; t < 500 && !ok; t++) {
    const room = await makeRoom(['甲', '乙']);
    const A = room.players[0], B = room.players[1];
    const d = await driveFor(room, 0, { suspend: 1 });
    if (!d) continue;
    const s = await state(A, room.batch);
    if (s.seats[s.turnIndex]?.id !== A.playerId) continue;
    const h = myHand(s).find(c => c.type === 'suspend');
    const r = await act(A, room.batch, { type: 'play', cardId: h.id, targetId: B.playerId });
    if (r.status !== 200) continue;
    const s1 = await state(A, room.batch);
    if (s1.pending) { await settleAny(room, s1); }
    const mid = await state(A, room.batch);
    if (!seatOf(mid, B).suspended) continue;
    // 交给 B 的顺位，观察是否出现判定日志
    await act(A, room.batch, { type: 'end_turn' });
    const s2 = await state(A, room.batch);
    const judged = s2.log.some(l => l.text.includes('排期暂停判定'));
    const cleared = !seatOf(s2, B).suspended;
    ok = judged && cleared;
    detail = `判定日志=${judged} / 标记清除=${cleared}`;
  }
  check('N6 暂停排期下个顺位判定并清除标记', ok, detail);
}


// ---- N7 资料断供：下个顺位判定，未通过则该顺位不补查阅但照常处置 ----
{
  let ok = false, detail = '未构造';
  for (let t = 0; t < 600 && !ok; t++) {
    const room = await makeRoom(['甲', '乙']);
    const A = room.players[0], B = room.players[1];
    const d = await driveFor(room, 0, { cutoff: 1 });
    if (!d) continue;
    const s = await state(A, room.batch);
    if (s.seats[s.turnIndex]?.id !== A.playerId) continue;
    const card = myHand(s).find(c => c.type === 'cutoff');
    const r1 = await act(A, room.batch, { type: 'play', cardId: card.id, targetId: B.playerId });
    if (r1.status !== 200) continue;
    let s1 = await state(A, room.batch);
    if (s1.pending) { await settleAny(room, s1); s1 = await state(A, room.batch); }
    if (!seatOf(s1, B).cutoff) continue;
    // 手里恰好还有第二张时顺带验叠挂拒绝（摸不到不判失败）
    const dup = myHand(s1).find(c => c.type === 'cutoff');
    let dupNote = '未凑到第二张';
    if (dup) {
      const r2 = await act(A, room.batch, { type: 'play', cardId: dup.id, targetId: B.playerId });
      const s2 = await state(A, room.batch);
      const kept = myHand(s2).some(c => c.id === dup.id) && s2.playsUsed === s1.playsUsed;
      dupNote = r2.status === 409 && r2.json.error === 'DELAY_TAKEN' && kept ? '叠挂被拒且零副作用' : `叠挂 ${r2.status}/${r2.json?.error}`;
      if (!dupNote.startsWith('叠挂被拒')) continue;
    }
    const handB0 = seatOf(s1, B).handCount;
    await act(A, room.batch, { type: 'end_turn' });
    const s3 = await state(A, room.batch);
    const judged = s3.log.filter(l => l.text.includes('资料断供判定'));
    if (!judged.length) continue;
    const hit = judged.some(l => l.text.includes('不补查阅'));
    const grew = seatOf(s3, B).handCount - handB0;
    // 命中：该顺位一张都没补到手；未命中：至少补到一张
    const drawOk = hit ? grew === 0 : grew >= 1;
    const stillB = s3.seats[s3.turnIndex]?.id === B.playerId;   // 断供不跳处置，顺位仍归乙
    ok = !seatOf(s3, B).cutoff && drawOk && stillB;
    detail = `命中=${hit} 手牌增 ${grew} / 顺位仍归乙=${stillB} / 标记清除=${!seatOf(s3, B).cutoff} / ${dupNote}`;
  }
  check('N7 资料断供判定后不补查阅但照常处置', ok, detail);
}

child.kill();
const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) { console.log('失败项：' + failed.map(r => r.name).join(' | ')); process.exit(1); }
