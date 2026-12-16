// 端到端：两人局必须能打到评审结论，且结论非空
// 默认打常驻服务 8792；可用 LC_BASE 指向临时实例（自测时避免依赖常驻进程）
const BASE = process.env.LC_BASE || 'http://127.0.0.1:8792';
const batch = 'W' + Math.random().toString(36).slice(2, 7).toUpperCase();

async function join(name) {
  const r = await fetch(BASE + '/api/join', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, batchId: batch }) });
  return r.json();
}
function q(p) { return new URLSearchParams({ batchId: batch, playerId: p.playerId, token: p.token }); }
async function state(p) {
  const r = await fetch(`${BASE}/api/batches/${batch}/state?${q(p)}`, { headers: { Authorization: 'Bearer ' + p.token } });
  return (await r.json()).state;
}
async function act(p, body) {
  const r = await fetch(`${BASE}/api/batches/${batch}/act?${q(p)}`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + p.token, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  return r.status;
}

const A = await join('工位 A'), B = await join('工位 B');
await act(A, { type: 'start' });
let s = await state(A), steps = 0, lastVer = -1, stuck = 0, over = null;
while (s.phase === 'playing' && steps++ < 240) {
  // 五类窗口：兜底=放弃 / 需求探讨=认输 / 复核驳回=不处理 / 濒死=放弃 / 群体核查=不出
  if (s.pending) {
    const pd = s.pending;
    if (pd.kind === 'harvest') {
      const pool = s.harvest?.pool || [];
      const cardId = pool[0]?.id;
      for (const t of [A, B]) {
        if (cardId && (await act(t, { type: 'respond', action: 'pick', cardId })) === 200) break;
      }
      s = await state(A);
      lastVer = -1; stuck = 0;
      continue;
    }
    const body = pd.kind === 'duel' ? { type: 'respond', action: 'yield' }
      : pd.kind === 'rebut' ? { type: 'respond', action: 'pass' }
        : pd.kind === 'dying' ? { type: 'respond', action: 'pass' }
          : { type: 'respond', use: false };
    for (const t of [A, B]) { if (await act(t, body) === 200) break; }
    s = await state(A);
    if (s.phase === 'over') over = s;
    lastVer = -1; stuck = 0;
    continue;
  }
  // 顺位结束前超上限要先弃牌，否则 end_turn 不会推进
  if (s.discard) {
    const who = s.discard.playerId === A.playerId ? A : B;
    const sw = await state(who);
    const ids = (sw.you?.hand || []).slice(0, s.discard.count).map(c => c.id);
    await act(who, { type: 'discard', cardIds: ids });
    s = await state(A);
    lastVer = -1; stuck = 0;
    continue;
  }
  const cur = s.seats[s.turnIndex];
  const p = cur.id === A.playerId ? A : B;
  const sp = await state(p);
  const target = s.seats.find(x => x.id !== cur.id && x.alive);
  // 有额度就出牌（顺带腾手牌，否则永远摸不到新牌）；兜底与复核驳回不能主动打出，候选里排除
  // 三类「杀」共用每顺位一次，本顺位用过就从候选排除，避免连发 409 空转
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
    await act(p, body);
  } else {
    // 额度归零已由服务端自动推进；仅当顺位仍归属当前协作者时才补发收尾，
    // 否则对旧顺位发 end_turn 只会得到 409 空转
    const fresh = await state(A);
    if (fresh.phase === 'playing' && fresh.seats[fresh.turnIndex]?.id === p.playerId) {
      await act(p, { type: 'end_turn' });
    }
  }
  s = await state(A);
  if (s.phase === 'over') over = s;   // 结论态只停留 5 秒，先留住这一帧再断言
  stuck = s.version === lastVer ? stuck + 1 : 0;
  if (stuck >= 3) throw new Error('连续 3 步状态未变化（空转）：' + JSON.stringify(s));
  lastVer = s.version;
}
const final = over || s;
const survivor = final.seats.find(p => p.alive);
if (final.phase !== 'over' || !survivor || final.winner !== survivor.id)
  throw new Error('两人场次结论未指向唯一存活者：' + JSON.stringify(final));
console.log(`两人局闭环：${steps} 步，结论 ${final.winner}，批次 ${batch}`);
