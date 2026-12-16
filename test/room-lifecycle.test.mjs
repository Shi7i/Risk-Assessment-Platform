// 房间生命周期回归：5 秒停留回登记 / 立即返回 / 房主重开 / 主动离席 / 全链路与负向清单
// node test/room-lifecycle.test.mjs   自带临时端口，不与 8792 常驻服务冲突
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
}
const tag = () => 'L' + Math.random().toString(36).slice(2, 7).toUpperCase();
const idlePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.on('error', reject);
  probe.listen(0, '127.0.0.1', () => { const p = probe.address().port; probe.close(() => resolve(p)); });
});

async function startServer(extraEnv = {}) {
  const port = await idlePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT, env: { ...process.env, LC_PORT: String(port), ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  process.on('exit', () => { try { child.kill(); } catch {} });
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/health'); if (r.ok) return { base, child }; } catch {}
    await sleep(100);
  }
  throw new Error('临时服务未就绪：' + log);
}

function qs(i) { return new URLSearchParams({ batchId: i.batchId, playerId: i.playerId, token: i.token }).toString(); }
async function join(s, name, batch, ident) {
  const body = { name, batchId: batch };
  if (ident) { body.playerId = ident.playerId; body.token = ident.token; body.dutyChoice = ident.dutyChoice || null; }
  const r = await fetch(s.base + '/api/join', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
async function call(s, i, batch, route, body) {
  const url = `${s.base}/api/batches/${encodeURIComponent(batch)}/${route}?${qs(i)}`;
  const r = body === undefined ? await fetch(url) : await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, json: j };
}
async function state(s, i, batch) { return call(s, i, batch, 'state'); }
async function act(s, i, batch, body) { return call(s, i, batch, 'act', body); }
async function rooms(s) { return (await (await fetch(s.base + '/api/health')).json()).rooms; }

// 黑盒推进到结论：只从 act 入口进，不直接改服务端状态
async function playToOver(s, A, B, batch) {
  const started = await act(s, A, batch, { type: 'start' });
  if (started.status !== 200) throw new Error('起局失败：' + JSON.stringify(started));
  let snap = (await state(s, A, batch)).json.state, over = null, steps = 0;
  while (snap.phase === 'playing' && steps++ < 500) {
    // 目标手里有兜底时结算会挂起 10 秒：黑盒推进统一按「放弃 / 认输 / 不处理」响应，让顺位继续走
    if (snap.pending) {
      const pd = snap.pending;
      if (pd.kind === 'harvest') {
        const cardId = snap.harvest?.pool?.[0]?.id;
        if (cardId) {
          for (const who of [A, B]) {
            if ((await act(s, who, batch, { type: 'respond', action: 'pick', cardId })).status === 200) break;
          }
        }
        snap = (await state(s, A, batch)).json.state;
        continue;
      }
      const body = pd.kind === 'duel' ? { type: 'respond', action: 'yield' }
        : pd.kind === 'rebut' ? { type: 'respond', action: 'pass' }
          : pd.kind === 'dying' ? { type: 'respond', action: 'pass' }
            : { type: 'respond', use: false };
      for (const who of [A, B]) {
        if ((await act(s, who, batch, body)).status === 200) break;
      }
      snap = (await state(s, A, batch)).json.state;
      if (snap.phase === 'over') over = snap;   // 响应结算本身可能直接出结论
      continue;
    }
    if (snap.discard) {   // 顺位结束前超剩余缓冲：先弃牌才推进
      const who = snap.discard.playerId === A.playerId ? A : B;
      const sw = (await state(s, who, batch)).json.state;
      await act(s, who, batch, {
        type: 'discard',
        cardIds: (sw.you?.hand || []).slice(0, snap.discard.count).map(c => c.id)
      });
      snap = (await state(s, A, batch)).json.state;   // 必须刷新，否则下一轮仍读到旧待弃状态
      if (snap.phase === 'over') over = snap;
      continue;
    }
    const curId = snap.seats[snap.turnIndex]?.id;
    const p = curId === A.playerId ? A : B;
    const sp = (await state(s, p, batch)).json.state;
    const target = snap.seats.find(x => x.id !== curId && x.alive);
    // 兜底与复核驳回只能在窗口里响应，主动出牌一律排除；三类「杀」共用每顺位一次
    const PUSH = ['push', 'fire_push', 'thunder_push'];
    const NEED_TARGET = [...PUSH, 'steal', 'duel', 'teardown', 'expose', 'incident', 'suspend', 'chain'];
    const cand = sp.you.hand.filter(c =>
      c.type !== 'shield' && c.type !== 'rebut' && !(PUSH.includes(c.type) && sp.you.pushUsed));
    const card = sp.playsLeft > 0
      ? (cand.find(c => PUSH.includes(c.type)) || cand.find(c => c.type === 'heal') || cand[0])
      : null;
    if (card) {
      const body = { type: 'play', cardId: card.id };
      if (NEED_TARGET.includes(card.type) && target) body.targetId = target.id;
      // 关联追责要两名互不相同的角色：另一名取自己（两人场里只有这一种连法）
      if (card.type === 'chain' && target) body.chainWith = p.playerId;
      await act(s, p, batch, body);
    } else {
      const fresh = (await state(s, A, batch)).json.state;
      if (fresh.phase === 'playing' && fresh.seats[fresh.turnIndex]?.id === p.playerId)
        await act(s, p, batch, { type: 'end_turn' });
    }
    snap = (await state(s, A, batch)).json.state;
    if (snap.phase === 'over') over = snap;
  }
  if (snap.phase === 'over') over = over || snap;
  if (!over) throw new Error('未能走到结论：' + JSON.stringify(snap));
  return over;
}
const resultText = s => (s.log || []).filter(l => l.text.includes('评审结论：')).length;

// ---------- T0 静态定位：计时唯一性、意图顺序、清理判据 ----------
{
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  check('T0 停留窗口常量写在服务端顶部且为 5000',
    /const RESET_DELAY_MS = 5000;/.test(srv) && !/RESET_DELAY_MS/.test(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')));
  check('T0 finish 仅首次进入结论态挂计时', /function finish\(room, winner\) \{\s*if \(room\.phase === 'over'\) return;/.test(srv));
  const arm = (srv.match(/function armResetTimer\(room\) \{[\s\S]*?\n\}/) || [''])[0];
  check('T0 计时器先清后挂', arm.indexOf('cancelResetTimer(room)') >= 0 &&
    arm.indexOf('cancelResetTimer(room)') < arm.indexOf('setTimeout('));
  check('T0 计时回调先清句柄再判阶段', /room\.resetTimer = null;\s*if \(room\.phase !== 'over'\) return;/.test(srv));
  const reset = (srv.match(/function resetToLobby\(room\) \{[\s\S]*?\n\}/) || [''])[0];
  check('T0 resetToLobby 逐字段复位',
    ["phase = 'lobby'", 'winner = null', 'turnIndex = 0', 'playsLeft = 0', 'startedAt = 0',
      'alive = true', 'hp = G.maxHp', 'hand = []', 'equip = []',
      'turnFlags = {}', 'duty = null', 'p.lastSeen = stamp'].every(x => reset.includes(x)));
  check('T0 resetToLobby 不调 finish / checkWin / armSoloTimer',
    !/finish\(|checkWin\(|armSoloTimer\(/.test(reset));
  const inactive = srv.indexOf("if (!p || !p.alive) return { status: 403, error: 'INACTIVE' };");
  check('T0 leave 与 return_now 都在 INACTIVE 守卫之前',
    inactive > 0 && srv.indexOf("type === 'leave'") < inactive && srv.indexOf("type === 'return_now'") < inactive);
  check('T0 start 清残留计时', /function start\(room\) \{[\s\S]*?cancelResetTimer\(room\);/.test(srv));
  check('T0 空房回收清两个计时并结束连接',
    /closeStreams\(room\);\s*rooms\.delete\(room\.id\);/.test(srv));
  const app = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
  check('T0 前端只消费广播、不本地切阶段', !/phase\s*=\s*['"]lobby['"]/.test(app) && !/mySeat\.alive === false/.test(app));
  check('T0 两枚按钮各自发不同意图',
    /type: 'leave'/.test(app) && /type: 'return_now'/.test(app));
}

const S = await startServer();
const T = await startServer({ LC_SEAT_TTL_SEC: '1' });

// ---------- §6.1 全链路：结论 → 停留 5 秒 → 回登记 → 重开 → 离席 → 空房回收 ----------
{
  const b = tag();
  const A = (await join(S, '甲', b)).json;
  const B = (await join(S, '乙', b)).json;
  check('L1 两人登记成功', !!A.playerId && !!B.playerId);
  const over = await playToOver(S, A, B, b);
  const winner = A.playerId === over.winner ? A : B;
  check('L1 结论态 phase=over 且 winner 非空', over.phase === 'over' && !!over.winner);
  check('L1 结论文案恰好一条', resultText(over) === 1, `count=${resultText(over)}`);

  const forbidden = [
    { type: 'play', cardId: 'none' }, { type: 'end_turn' }, { type: 'unequip', equip: 'guard' },
    { type: 'start' }, { type: 'set_duty', duty: null }
  ];
  let rejected = 0;
  for (const body of forbidden) {
    const r = await act(S, winner, b, body);
    if (r.status === 409 && r.json.error === 'PHASE_MISMATCH') rejected++;
  }
  check('L1 停留期处置类意图全部 PHASE_MISMATCH', rejected === forbidden.length, `${rejected}/${forbidden.length}`);
  const stillOver = (await state(S, winner, b)).json.state;
  check('L1 拒绝后 phase / winner 不变且结论仍一条',
    stillOver.phase === 'over' && stillOver.winner === over.winner && resultText(stillOver) === 1);
  check('L1 停留期内尚未回到登记态', stillOver.phase === 'over');

  await sleep(5400);
  const lobby = (await state(S, winner, b)).json.state;
  check('L1 5 秒后自动回登记态', lobby.phase === 'lobby', `phase=${lobby.phase}`);
  check('L1 广播恰好一次（version +1）', lobby.version === over.version + 1,
    `前=${over.version} 后=${lobby.version}`);
  check('L1 房间级字段逐项复位',
    lobby.winner === null && lobby.turnIndex === 0 && lobby.playsLeft === 0);
  check('L1 成员级字段逐项复位',
    lobby.seats.length === 2 && lobby.seats.every(p => p.alive && p.hp === 3 && !p.shield && !('shield' in p) &&
      p.handCount === 0 && p.equip.length === 0 && p.duty === null));
  check('L1 席位与职能意向保留',
    lobby.seats.map(p => p.id).join(',') === over.seats.map(p => p.id).join(',') &&
    lobby.seats.every((p, i) => p.dutyChoice === over.seats[i].dutyChoice));
  check('L1 结论动态未被清空', resultText(lobby) === 1);
  await sleep(5200);
  const later = (await state(S, winner, b)).json.state;
  check('L1 同一生命周期计时只触发一次', later.version === lobby.version && later.phase === 'lobby',
    `version=${later.version}`);

  const restarted = await act(S, A, b, { type: 'start' });
  check('L1 房主可再点开始评审重开', restarted.status === 200, `status=${restarted.status}`);
  const replay = (await state(S, A, b)).json.state;
  // 满缓冲按职能派生：行政 4 点，其余 3 点（重开时职能随机分配，不能写死 3）
  check('L1 重开首帧服务端广播且全员满缓冲',
    replay.phase === 'playing' && replay.seats.every(p => p.alive && p.hp === (p.maxHp || 3) && p.equip.length === 0) &&
    replay.version === lobby.version + 1);
  await sleep(5400);
  const afterReplay = (await state(S, A, b)).json.state;
  check('L1 重开后残留回调触发次数 = 0',
    afterReplay.phase === 'playing' && afterReplay.version === replay.version,
    `phase=${afterReplay.phase} version=${afterReplay.version}`);

  const leaver = winner.playerId === A.playerId ? B : A;
  const beforeLeave = (await state(S, winner, b)).json.state;
  const left = await act(S, leaver, b, { type: 'leave' });
  check('L1 处置中任一在册真人可离席', left.status === 200, `status=${left.status}`);
  const afterLeave = (await state(S, winner, b)).json.state;
  check('L1 存活不足 2 人回登记态且不新增结论',
    afterLeave.phase === 'lobby' && afterLeave.winner === null &&
    resultText(afterLeave) === resultText(beforeLeave));
  check('L1 离席广播恰好一次', afterLeave.version === beforeLeave.version + 1,
    `前=${beforeLeave.version} 后=${afterLeave.version}`);

  for (const route of ['state', 'act', 'heartbeat']) {
    const r = await call(S, leaver, b, route, route === 'act' ? { type: 'leave' } : undefined);
    check(`L1 离席后 ${route} 凭据失效`, r.status === 401, `status=${r.status}`);
  }
  const stream = await fetch(`${S.base}/api/stream?${qs(leaver)}`).catch(() => null);
  check('L1 离席后 stream 凭据失效', !!stream && stream.status === 401);

  const beforeEmpty = await rooms(S);
  const last = await act(S, winner, b, { type: 'leave' });
  check('L1 最后一人离席成功', last.status === 200);
  check('L1 空房即时回收（不等巡检）', (await rooms(S)) === beforeEmpty - 1,
    `前=${beforeEmpty} 后=${await rooms(S)}`);
  const rejoin = await join(S, '新登记', b);
  check('L1 同批次再进入视为新登记', rejoin.status === 200 && rejoin.json.playerId !== winner.playerId &&
    rejoin.json.token !== winner.token, `status=${rejoin.status}`);
}

// ---------- §2.2 立即返回：出局者可点、幂等、旧计时器触发 0 ----------
{
  const b = tag();
  const A = (await join(S, '甲', b)).json;
  const B = (await join(S, '乙', b)).json;
  const over = await playToOver(S, A, B, b);
  const loser = A.playerId === over.winner ? B : A;
  const loserSeat = over.seats.find(p => p.id === loser.playerId);
  check('L2 结论态存在缓冲归零者', loserSeat && loserSeat.alive === false);
  const first = await act(S, loser, b, { type: 'return_now' });
  check('L2 出局者可立即返回（不被 INACTIVE 拦截）', first.status === 200, `status=${first.status}`);
  const back = (await state(S, A, b)).json.state;
  check('L2 立即返回同步回登记态并广播一次',
    back.phase === 'lobby' && back.version === over.version + 1,
    `phase=${back.phase} version=${back.version}`);
  const second = await act(S, loser, b, { type: 'return_now' });
  check('L2 重复点击为 200 空操作', second.status === 200);
  const twice = (await state(S, A, b)).json.state;
  check('L2 空操作不改版本号', twice.version === back.version);
  await sleep(5400);
  const settled = (await state(S, A, b)).json.state;
  check('L2 被清掉的旧计时器触发次数 = 0',
    settled.phase === 'lobby' && settled.version === back.version,
    `phase=${settled.phase} version=${settled.version}`);
  await act(S, loser, b, { type: 'leave' });
  const stale = await act(S, loser, b, { type: 'return_now' });
  check('L2 失效凭据不能提交意图', stale.status === 401);
}

// ---------- §2.3 离席：房主顺延 / 持顺位钳制 / 结论态离席 / 不重入 ----------
{
  const b = tag();
  const A = (await join(S, '甲', b)).json;
  const B = (await join(S, '乙', b)).json;
  const C = (await join(S, '丙', b)).json;
  const v0 = (await state(S, A, b)).json.state.version;
  const outA = await act(S, A, b, { type: 'leave' });
  const s1 = (await state(S, B, b)).json.state;
  check('L3 房主离席后顺延到新首位真人', outA.status === 200 && s1.hostId === B.playerId,
    `hostId=${s1.hostId}`);
  const addByHost = await act(S, B, b, { type: 'add_bot' });
  const botId = (await state(S, B, b)).json.state.seats.find(p => p.bot)?.id;
  const rmByHost = await act(S, B, b, { type: 'remove_bot', botId });
  check('L3 房主权限同帧生效', addByHost.status === 200 && rmByHost.status === 200);
  check('L3 离席广播一次', s1.version === v0 + 1, `前=${v0} 后=${s1.version}`);
  const outB = await act(S, B, b, { type: 'leave' });
  const s2 = (await state(S, C, b)).json.state;
  check('L3 二次顺延到下一真人且补齐席位不担任房主',
    outB.status === 200 && s2.hostId === C.playerId && s2.seats.length === 1);
}

{
  const b = tag();
  const ids = [];
  for (const n of ['甲', '乙', '丙']) ids.push((await join(S, n, b)).json);
  await act(S, ids[0], b, { type: 'start' });
  const before = (await state(S, ids[0], b)).json.state;
  const curId = before.seats[before.turnIndex].id;
  const leaver = ids.find(i => i.playerId === curId);
  const oldIdx = before.seats.findIndex(p => p.id === curId);
  const expectedSeats = before.seats.filter(p => p.id !== curId).map(p => p.id);
  let from = Math.min(oldIdx, expectedSeats.length - 1), next = -1;
  for (let k = 0; k < expectedSeats.length; k++) {
    const at = (from + k) % expectedSeats.length;
    const p = before.seats.find(q => q.id === expectedSeats[at]);
    if (p && p.alive) { next = at; break; }
  }
  const r = await act(S, leaver, b, { type: 'leave' });
  const after = (await state(S, ids.find(i => i.playerId === expectedSeats[0]), b)).json.state;
  check('L3 持顺位者离席受理', r.status === 200, `status=${r.status}`);
  check('L3 顺位钳制到钳制点起第一位在场者（不跳过）',
    after.phase === 'playing' && after.turnIndex === next &&
    after.seats[after.turnIndex]?.id === expectedSeats[next], `turnIndex=${after.turnIndex} 期望=${next}`);
  // 出牌张数不设限后，顺位重置的标志是「防跑飞上限回到满值 + 手牌已补」
  const maxPlays = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')).GAME.maxPlaysPerTurn;
  check('L3 新持顺位者拿到完整新顺位状态',
    after.playsLeft === maxPlays && after.seats[after.turnIndex].handCount > 0,
    `playsLeft=${after.playsLeft} 期望=${maxPlays}`);
  check('L3 钳制整次只广播一次', after.version === before.version + 1,
    `前=${before.version} 后=${after.version}`);
  check('L3 主动离席不折算结论', after.winner === null && resultText(after) === 0);
}

{
  const b = tag();
  const ids = [];
  for (const n of ['甲', '乙', '丙']) ids.push((await join(S, n, b)).json);
  await act(S, ids[0], b, { type: 'start' });
  await act(S, ids[1], b, { type: 'leave' });
  const before = (await state(S, ids[0], b)).json.state;
  const r = await act(S, ids[2], b, { type: 'leave' });
  const after = (await state(S, ids[0], b)).json.state;
  check('L3 剩余人离席后不接手、不裁定', r.status === 200 && after.phase === 'lobby' &&
    after.winner === null && after.seats.length === 1 && resultText(after) === 0);
  check('L3 该路径广播一次', after.version === before.version + 1);
}

{
  const b = tag();
  const A = (await join(S, '甲', b)).json;
  const B = (await join(S, '乙', b)).json;
  const over = await playToOver(S, A, B, b);
  const before = (await state(S, A, b)).json.state.version;
  const r = await act(S, A, b, { type: 'leave' });   // 房主在结论态离席
  const after = (await state(S, B, b)).json.state;
  check('L3 结论态离席立即回登记态', r.status === 200 && after.phase === 'lobby',
    `status=${r.status} phase=${after.phase}`);
  check('L3 结论态离席后房主顺延', after.hostId === B.playerId);
  check('L3 结论态离席广播一次', after.version === before + 1);
  const dup = await act(S, A, b, { type: 'leave' });
  const dupState = (await state(S, B, b)).json.state;
  check('L3 重复离席 401 且不改版本', dup.status === 401 && dupState.version === after.version);
  await sleep(5400);
  const settled = (await state(S, B, b)).json.state;
  check('L3 离席清掉的计时器触发次数 = 0',
    settled.phase === 'lobby' && settled.version === after.version);
  const beforeEmpty = await rooms(S);
  await act(S, B, b, { type: 'leave' });
  check('L3 空房无残留回调与连接', (await rooms(S)) === beforeEmpty - 1);
}

// ---------- §6.2 失联回收与主动离席不重入（短 TTL 独立服务） ----------
{
  const b = tag();
  const A = (await join(T, '甲', b)).json;
  const B = (await join(T, '乙', b)).json;
  const C = (await join(T, '丙', b)).json;
  await act(T, A, b, { type: 'leave' });
  for (let k = 0; k < 5; k++) {
    await state(T, B, b); await state(T, C, b);
    await sleep(300);
  }
  const s1 = (await state(T, B, b)).json.state;
  const exitLogs = s1.log.filter(l => l.text === '甲 退出评审').length;
  const staleLogs = s1.log.filter(l => l.text.includes('已释放')).length;
  check('L4 主动离席只记一条动态', exitLogs === 1, `count=${exitLogs}`);
  check('L4 离席者不会被失联回收重复记动态', staleLogs === 0, `count=${staleLogs}`);
  check('L4 两条路径并存时在场者仍登记', s1.seats.some(p => p.id === B.playerId) &&
    s1.seats.some(p => p.id === C.playerId));

  for (let k = 0; k < 6; k++) { await state(T, B, b); await sleep(300); }
  const s2 = (await state(T, B, b)).json.state;
  const stale2 = s2.log.filter(l => l.text.includes('已释放')).length;
  check('L4 失联回收独立可达且只记一次', stale2 === 1, `count=${stale2}`);
  check('L4 失联回收只移除超时席位',
    !s2.seats.some(p => p.id === C.playerId) && s2.seats.some(p => p.id === B.playerId));
}

// ---------- §6.2 禁用词 / 旧语义 / 零新增 CSS ----------
{
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const rules = fs.readFileSync(path.join(ROOT, 'docs/规则-v1.md'), 'utf8');
  const exitTest = fs.readFileSync(path.join(ROOT, 'test/exit-button.test.mjs'), 'utf8');
  const banned = ['游戏', '玩家', '得分', '回合', '胜负', '关卡', '局', '陪练', '练', 'AI', '机器人'];
  const uiPart = (app.match(/const UI_TEXT = \{[\s\S]*?\n\};/) || [''])[0];
  const cardPart = (app.match(/const CARD = \{[\s\S]*?\n\};/) || [''])[0];
  const botPart = (app.match(/const BOT_TEXT = \{[\s\S]*?\n\};/) || [''])[0];
  const logLines = srv.split('\n').filter(l => l.includes('log(room')).join('\n');
  const text = JSON.stringify(cfg.TEXT) + uiPart + cardPart + botPart + logLines + readme + rules;
  const hit = banned.filter(w => text.includes(w));
  check('L5 禁用词命中 = 0', hit.length === 0, hit.join(','));
  const identity = /卡点人|执行人|角色已隐藏|角色为|评审角色|仅本人可见|身份|阵营/;
  check('L5 身份字样命中 = 0', !identity.test(srv + app + html + JSON.stringify(cfg) + readme + rules));
  check('L5 旧语义残留 = 0',
    !/纯本机动作|服务端座位保留/.test(readme + rules) &&
    !/mySeat\.alive === false/.test(app) &&
    !/点击零请求|纯本机动作/.test(exitTest));
  check('L5 新增文案键值精确', cfg.TEXT.leaveLabel === '离开本批' && cfg.TEXT.returnNowLabel === '立即返回' &&
    uiPart.includes("leaveLabel: '离开本批'") && uiPart.includes("returnNowLabel: '立即返回'"));
  check('L5 停留说明文字未落位', !Object.prototype.hasOwnProperty.call(cfg.TEXT, 'overHint') &&
    !app.includes('overHint'));
  const blocks = (css.replace(/\/\*[\s\S]*?\*\//g, '').match(/[^{}]+\{/g) || []).length;
  check('L5 CSS 规则数与基线一致（本轮无计划外新增）', blocks === 279, `规则块=${blocks}`);
}

S.child.kill();
T.child.kill();
const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) { console.log('失败项：' + failed.map(r => r.name).join(' | ')); process.exit(1); }
