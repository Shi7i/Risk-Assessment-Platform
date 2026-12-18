import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUB = path.join(ROOT, 'public');
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const G = CFG.GAME;
const T = CFG.TEXT;
const PORT = Number(process.env.LC_PORT) || CFG.port;
const SEAT_TTL = (Number(process.env.LC_SEAT_TTL_SEC) || G.seatTtlSec || 60) * 1000;
const RESET_DELAY_MS = 5000;   // 结论停留窗口：服务端权威，不进配置、不下发倒计时
const CODE = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const rooms = new Map();
let cardSeq = 0;
let playerSeq = 0;

const now = () => Date.now();
const pick = a => a[Math.floor(Math.random() * a.length)];
const randCode = (n = 5) => Array.from({ length: n }, () => CODE[Math.floor(Math.random() * CODE.length)]).join('');

const CARD_TYPES = Object.keys(CFG.DECK);
// 带属性的追加需求：与 push 共用「每顺位一次」额度与兜底响应窗口，额外携带 element 用于关联传导
const ELEMENT_PUSH = { fire_push: 'fire', thunder_push: 'thunder' };
const PUSH_TYPES = new Set(['push', ...Object.keys(ELEMENT_PUSH)]);
// 单体锦囊：结算前开一次复核驳回窗口。配备与基础牌不走窗口。
// 对照官网卡牌说明重写驳回规则：
//   - 群体锦囊 query/sweep（逐目标核查）与增益锦囊 harvest/retro（逐目标生效）改为「一人一份」，
//     每个目标生效前单独开驳回窗口，一张驳回只抵消这一份，其余目标照常结算。
//   - 延时锦囊 suspend/incident 改为目标判定时（翻开判定前）才开驳回窗口，打出时不再驳回。
const REBUTTABLE = new Set(['duel', 'teardown', 'steal', 'budget', 'expose', 'chain']);
// 群体锦囊逐个核查时用来抵扣的那张牌：集中质询要追加需求，全域排查要风险兜底
const MASS_NEED = { query: 'push', sweep: 'shield' };
// 全员增益锦囊：按座位逐个目标生效，每张驳回只抵消其中一份
const GROUP_BUFF = new Set(['harvest', 'retro']);
// 延时锦囊：目标顺位开始判定时才可被驳回
const DELAY_TRICK = new Set(['suspend', 'incident', 'cutoff']);
// 延时判定生效概率：对齐原型牌堆（乐不思蜀 / 兵粮寸断约 3/4，闪电为黑桃 2~9 共 8 张 / 标准 108 张）
const DELAY_RATE = { suspend: 0.75, cutoff: 0.75, incident: 8 / 108 };
const DUTY_KEYS = Object.keys(T.roles || {});
const EQUIP_KEYS = Object.keys(T.equips || {});

// 抽牌：手里某一类条目越多，再摸到它的权重越低。保留随机性，但避免一手全是同一种。
function drawCard(p) {
  const hand = p?.hand || [];
  const pool = CARD_TYPES.map(type => {
    const base = Number(CFG.DECK[type]) || 0;
    const same = hand.reduce((n, c) => n + (c.type === type ? 1 : 0), 0);
    // 同类已有 2 张时几乎不再发第 3 张，避免一手牌被同一种条目占满
    const weight = same >= 2 ? base * 0.06 : base / (1 + 1.6 * same);
    return { type, weight: Math.max(0.005, weight) };
  });
  const total = pool.reduce((s, x) => s + x.weight, 0);
  let r = Math.random() * total;
  let type = pool[pool.length - 1].type;
  for (const x of pool) { r -= x.weight; if (r <= 0) { type = x.type; break; } }
  const card = { id: 'c' + (++cardSeq), type };
  if (type === 'equip') card.equip = pick(EQUIP_KEYS.length ? EQUIP_KEYS : ['extra_slot']);
  return card;
}

const eqName = k => T.equips?.[k]?.name || k;
const dutyName = k => T.roles?.[k]?.name || k;
const cardName = c => c?.type === 'equip' ? eqName(c.equip) : (T.cards?.[c?.type]?.name || c?.type || '条目');
const validDuty = v => (typeof v === 'string' && DUTY_KEYS.includes(v)) ? v : null;
// 顺位结束弃牌时的可留张数：当前缓冲 + 外借设备 1 格。仅约束顺位结束，不再限制摸牌
function turnEndHandLimit(p) {
  return p.hp + ((p.equip || []).includes('extra_slot') ? 1 : 0);
}
// 缓冲上限按职能派生：行政 4 点（多承受一次），其余沿用全局 3 点。
// 唯一的派生入口，起手 / 治疗 / 复盘 / 判出局都走这里，避免写死 3 造成漂移。
function maxHpFor(p) {
  return G.maxHp + (p?.duty === 'admin' ? 1 : 0);
}
// 诸葛连弩：在册即追加需求不再受「每顺位 1 次」限制。唯一判据入口，出牌校验与补齐席位都读它。
// 注意：连弩只解「杀」的次数限制，不解加急交办（酒）的每顺位一次。
function crossbowOn(p) {
  return !!(p?.equip || []).includes('crossbow');
}
// 追加需求额度判据：三类「杀」共用每顺位一次；诸葛连弩对三类一并解禁。
// 所有涉及「这是不是杀 / 额度是否已用」的判断都走这里，避免新牌型漏判。
const isPush = t => PUSH_TYPES.has(t);
const pushSpent = p => !!(p?.turnFlags?.pushUsed);
// 关联追责：在册时两座互为关联。一名角色同时只在一环里，改连与传导后都要成对解除，
// 不留半截脏状态（原型即「属性伤害传导后处于连环的角色重置」）。
function linkPair(room, a, b) {
  breakChain(room, a);
  breakChain(room, b);
  a.chainedWith = b.id;
  b.chainedWith = a.id;
}
function breakChain(room, p) {
  const prev = p?.chainedWith ? room.players.get(p.chainedWith) : null;
  if (prev && prev.chainedWith === p.id) prev.chainedWith = null;
  if (p) p.chainedWith = null;
}
// 无懈可击「一份一窗」该问谁（唯一判据，开窗与响应共用，前端只读服务端算好的 canRebut）：
//   · 存活且手里有复核驳回
//   · 不是这一份的受益者本人（没人该被问要不要抵消自己的好处）
//   · 第一层不含发起方（不能无懈自家锦囊）；自第二层起放开，来源者可反无懈让锦囊落地
//   · 上一层刚出过驳回的人本层不重复响应，避免同一人连翻奇偶
function rebutParties(room, pd) {
  const stack = pd.rebutStack || 0;
  // 受益者本人只在第一层不进：那时问的是「要不要抵消自己的好处」，没有意义。
  // 进入连锁后他反而是最想把这份救回来的人，不该被排除。
  const beneficiary = !stack && GROUP_BUFF.has(pd.cardType) ? pd.targetId : null;
  return [...room.players.values()].filter(q => q.alive
    && q.id !== beneficiary && q.id !== pd.lastActor
    // 资源统筹的每一份都允许出牌者驳回（本人正在选牌时仍按受益者排除）；
    // 其余群体增益保持原口径：第一层排除发起方，第二层起放开
    && (pd.scope === 'harvest' || stack > 0 || q.id !== pd.attackerId)
    && q.hand.some(c => c.type === 'rebut'));
}
// 合并呈报：把两张待处置卡合成一次追加需求时用；挑第二张不能是第一张、也不能是响应专用牌
function mergePartner(p, excludeId) {
  return (p?.hand || []).find(c => c.id !== excludeId && c.type !== 'shield' && c.type !== 'rebut') || null;
}
function shuffled(a) {
  const r = a.slice();
  for (let i = r.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [r[i], r[j]] = [r[j], r[i]]; }
  return r;
}

function makeRoom(id) {
  return {
    id, players: new Map(), seats: [], phase: 'lobby', turnIndex: 0,
    playsLeft: 0, playsUsed: 0, winner: null, version: 0, log: [],
    streams: new Set(), createdAt: now(), startedAt: 0,
    resetTimer: null,
    // 受击响应窗口：房间级唯一状态 + 唯一句柄，不并存
    pending: null, pendingTimer: null, pendingDeadline: 0,
    dying: null,     // 濒死队列：{ queue, onDone }
    harvest: null,   // 资源统筹牌池：{ attackerId, pool, queue }
    discard: null,   // 顺位结束前的弃牌待选：{ playerId, count }
    chat: []   // 房间内协作聊天，只存内存，保留最近 100 条
  };
}

// actorId 只用于前端给「最近动态」按协作者分配字体颜色，不下发任何额外维度
function log(room, text, actorId = null) {
  room.log.push({ text, at: now(), actorId: actorId || null });
  // 保留一整局：上限放到 600 条，正常一局（含三人场）远到不了；只防内存失控
  if (room.log.length > 600) room.log.shift();
}

// 房主恒为第一个在册真人：补齐席位没有凭据，挂上房主会把房间锁死
function hostIdOf(room) {
  for (const id of room.seats) {
    const p = room.players.get(id);
    if (p && !p.bot) return id;
  }
  return null;
}

// 大厅里把首位真人旋回 seats[0]（保持其余相对环序），避免人机占据房主位
function seatHostFirst(room) {
  if (room.phase !== 'lobby') return;
  const i = room.seats.findIndex(id => {
    const p = room.players.get(id);
    return p && !p.bot;
  });
  if (i > 0) room.seats = room.seats.slice(i).concat(room.seats.slice(0, i));
}

function publicState(room, viewerId) {
  const me = room.players.get(viewerId);
  const isMine = !!(me && me.id === room.seats[room.turnIndex]);
  const crossbow = isMine && crossbowOn(me);
  return {
    batchId: room.id, version: room.version, phase: room.phase,
    turnIndex: room.turnIndex,
    // 出牌张数不设限（原规则：除追加需求外不限次）。playsLeft 只是防跑飞的硬上限余量，
    // 正常顺位远到不了，客户端不再据此拦出牌。
    playsLeft: isMine ? Math.max(0, room.playsLeft) : 0,
    playsUsed: isMine ? room.playsUsed : 0,
    // 本顺位真正的额度：追加需求（含重点督办 / 加急审计三种「杀」）1 次、加急交办 1 次；连弩解禁
    pushLeft: isMine ? (crossbow ? 0 : (pushSpent(me) ? 0 : 1)) : 0,
    pushUnlimited: crossbow,
    wineLeft: isMine ? (me.turnFlags?.wineUsed ? 0 : 1) : 0,
    winner: room.winner,
    serverTime: now(),
    hostId: hostIdOf(room),
    // 资源统筹公共牌池：牌面对所有人公开，当前由谁选牌也一并下发
    harvest: room.harvest ? {
      pool: room.harvest.pool.map(c => ({ id: c.id, type: c.type, equip: c.equip })),
      current: room.harvest.queue[0] || null
    } : null,
    // 受击响应窗口：只下发归属、本次扣减点数与截止时刻；serverTime 用顶层既有字段
    pending: room.pending
      ? {
        kind: room.pending.kind,
        attackerId: room.pending.attackerId,
        targetId: room.pending.targetId,
        cardType: room.pending.cardType,
        // 一份一窗的场景：card / mass / group / delay；affects = 这一份作用在谁身上
        scope: room.pending.scope,
        affects: room.pending.affects,
        // 连锁层数与「这一份可由我表态」都由服务端算，前端不复制规则、不自行推断
        stack: room.pending.kind === 'rebut' ? (room.pending.rebutStack || 0) : undefined,
        // 上一张复核驳回是谁打的：连锁问句要说清「谁把这份压下去的」，不能只报层数
        byId: room.pending.kind === 'rebut' ? (room.pending.lastActor || null) : undefined,
        canRebut: room.pending.kind === 'rebut'
          ? rebutParties(room, room.pending).some(q => q.id === viewerId) : undefined,
        dmg: room.pending.dmg,
        endsAt: room.pending.endsAt,
        // 需求探讨当前轮由谁应战：奇数轮目标、偶数轮发起方。前端据此只给应战方显示动作按钮
        round: room.pending.kind === 'duel' ? room.pending.round : undefined
      }
      : null,
    seats: room.seats.map(id => {
      const p = room.players.get(id);
      return {
        id: p.id, name: p.name, hp: p.hp, maxHp: maxHpFor(p), alive: p.alive,
        handCount: p.hand.length, bot: p.bot,
        duty: p.duty || null, dutyChoice: p.dutyChoice || null,
        equip: (p.equip || []).slice(),
        incident: !!p.incident,
        suspended: !!p.suspended,
        cutoff: !!p.cutoff,
        chainedWith: p.chainedWith || null
      };
    }),
    you: me ? {
      id: me.id, duty: me.duty || null, dutyChoice: me.dutyChoice || null,
      hp: me.hp,
      pushUsed: !!me.turnFlags?.pushUsed,   // 本顺位是否已用过追加需求
      wineUsed: !!me.turnFlags?.wineUsed,   // 本顺位是否已用过加急交办
      equip: (me.equip || []).slice(), handLimit: turnEndHandLimit(me),
      hand: me.hand.map(c => ({ id: c.id, type: c.type, equip: c.equip }))
    } : null,
    discard: room.discard ? { playerId: room.discard.playerId, count: room.discard.count } : null,
    log: room.log.slice(),   // 全量下发：动态栏要能回溯整局，前端自己滚动
    chat: room.chat.slice(-100)
  };
}

function broadcast(room) {
  room.version++;
  for (const s of room.streams) {
    try {
      s.res.write(`event: state\ndata: ${JSON.stringify(publicState(room, s.playerId))}\n\n`);
    } catch { room.streams.delete(s); }
  }
}

// 结论停留计时器：任何入口先清后挂，同一房间至多一个；回调只做阶段回收，不碰顺位
function cancelResetTimer(room) {
  if (room.resetTimer) { clearTimeout(room.resetTimer); room.resetTimer = null; }
}

function armResetTimer(room) {
  cancelResetTimer(room);
  room.resetTimer = setTimeout(() => {
    room.resetTimer = null;
    if (room.phase !== 'over') return;
    resetToLobby(room);
  }, RESET_DELAY_MS);
}

// 回登记态：逐字段重置处置状态，保留席位、职能意向与动态；末尾恰好广播一次
function resetToLobby(room) {
  cancelResetTimer(room);
  cancelPending(room);     // 回登记态前清窗口，防止跨阶段残留
  room.phase = 'lobby';
  room.winner = null;
  room.turnIndex = 0;
  room.playsLeft = 0;
  room.playsUsed = 0;
  room.startedAt = 0;
  room.dying = null;
  room.harvest = null;
  room.discard = null;     // 待弃状态不跨局残留
  seatHostFirst(room);
  const stamp = now();
  for (const p of room.players.values()) {
    p.alive = true;
    p.hp = G.maxHp;
    p.hand = [];
    p.equip = [];
    p.turnFlags = {};
    p.duty = null;
    p.incident = false;
    p.suspended = false;
    p.cutoff = false; p.cutoffFrom = null; p.skipDraw = false; p.skipPlay = false;
    p.chainedWith = null;
    if (!p.bot) p.lastSeen = stamp;   // 给全场一个完整回收窗口，回登记页同帧不误踢
  }
  broadcast(room);
}

function closeStreams(room) {
  for (const s of room.streams) {
    try { clearInterval(s.ping); } catch {}
    try { s.res.end(); } catch {}
  }
  room.streams.clear();
}

function currentPlayer(room) {
  return room.players.get(room.seats[room.turnIndex]);
}

// 顺位结束前的弃牌检查：手牌必须弃到不超过当前可留张数（缓冲 + 外借设备），超出部分由本人选
function requestDiscard(room) {
  const p = currentPlayer(room);
  if (!p || !p.alive || room.phase !== 'playing') return false;
  const over = p.hand.length - turnEndHandLimit(p);
  if (over <= 0) { room.discard = null; return false; }
  // 幂等：同一人同一张数重复请求不再记日志、不再广播，避免把动态刷满
  if (room.discard && room.discard.playerId === p.id && room.discard.count === over) return true;
  room.discard = { playerId: p.id, count: over };
  log(room, `${p.name} 需弃置 ${over} 条待处置卡（手牌 ${p.hand.length} · 可留 ${turnEndHandLimit(p)}）`, p.id);
  broadcast(room);
  if (p.bot) scheduleBotDiscard(room, p);
  return true;
}

// 主动结束顺位的唯一入口：先过弃牌，未超限才真正推进
function endTurnOrDiscard(room) {
  if (requestDiscard(room)) return;
  advanceTurn(room);
}

function advanceTurn(room) {
  if (room.phase !== 'playing') return;
  room.discard = null;   // 任何一次推进都不继承上一顺位的待弃状态
  let guard = 0;
  do {
    room.turnIndex = (room.turnIndex + 1) % room.seats.length;
    guard++;
  } while (guard <= room.seats.length && !currentPlayer(room)?.alive);
  beginTurn(room);
}

// 不因时间推进：不设顺位时限，额度 > 0 时由本人主动结束或继续处置；额度归零由服务端在结算末尾直接推进
// 只准备状态、不广播：离席钳制时需要「换人 + 一次广播」原子完成
function prepareTurn(room) {
  if (room.phase !== 'playing') return null;
  const p = currentPlayer(room);
  if (!p || !p.alive) return null;
  p.turnFlags = {};                        // 「本顺位首次」类常驻能力的计数归零
  // 出牌张数不设限：只留一个防跑飞的硬上限，正常顺位远到不了。
  // 单纯异常自愈，不再充当「每顺位只能打 N 张」的规则。
  room.playsLeft = G.maxPlaysPerTurn;
  room.playsUsed = 0;                      // 仅用于观测：本顺位实际打出了多少张
  // 经理职能：缓冲 ≤2 且手里没有兜底时补一张手牌，用不用仍由响应方决定；已有兜底不补
  if (p.duty === 'manager' && p.hp <= 2
    && !p.hand.some(c => c.type === 'shield')) {
    p.hand.push({ id: 'c' + (++cardSeq), type: 'shield' });
    log(room, `${p.name} 依职能「${dutyName('manager')}」补一张风险兜底`, p.id);
  }
  // 资料断供命中：整次补查阅作废，含设计职能与「旁听席位」的加量
  const draw = G.drawPerTurn + (p.duty === 'design' ? 1 : 0) + (p.equip?.includes('insight') ? 1 : 0);
  if (p.skipDraw) p.skipDraw = false;
  else for (let i = 0; i < draw; i++) p.hand.push(drawCard(p));
  log(room, `${p.name} 取得当前顺位`, p.id);
  return p;
}

// 线上事故：顺位开始时判定一次。命中 -1 并清标记；未命中顺延给下一位存活者（无人可顺延则解除）
// free 传入时只找还能承接该标记的人（同类延时标记不可叠加）
function nextAliveAfter(room, from, free) {
  const list = room.seats.map(id => room.players.get(id)).filter(Boolean);
  const i = list.findIndex(q => q.id === from.id);
  for (let k = 1; k <= list.length; k++) {
    const q = list[(i + k) % list.length];
    if (q && q.alive && q.id !== from.id && (!free || free(q))) return q;
  }
  return null;
}

function resolveIncident(room, me) {
  const fromId = me.incidentFrom;
  me.incident = false;
  me.incidentFrom = null;
  if (Math.random() < DELAY_RATE.incident) {
    me.hp -= 1;
    log(room, `线上事故在 ${me.name} 的顺位开始命中，缓冲 -1`, me.id);
    return true;
  }
  const next = nextAliveAfter(room, me, q => !q.incident);
  if (next) {
    next.incident = true;
    next.incidentFrom = fromId;   // 顺延只转移标记，发起方不变，判定时驳回判据随之沿用
    log(room, `线上事故未命中 ${me.name}，标记顺延至 ${next.name}`, me.id);
  } else {
    log(room, `线上事故未命中 ${me.name}，且无人可顺延，标记解除`, me.id);
  }
  return false;
}

// 顺位开始：先过延时判定区（含判定前的复核驳回窗口），再摸牌进入处置
function beginTurn(room) {
  if (room.phase !== 'playing') return;
  const me = currentPlayer(room);
  if (!me || !me.alive) { advanceTurn(room); return; }
  enterDelayStage(room, me);
}

// 延时判定区入口：还有标记就先判，若场上（除发起方外）持驳回则开窗等裁定；没有则直接判定
function enterDelayStage(room, me) {
  if (room.phase !== 'playing' || !me || !me.alive) return;
  const t = me.incident ? 'incident' : me.cutoff ? 'cutoff' : me.suspended ? 'suspend' : null;
  if (!t) { startPlayingTurn(room, me); return; }
  const fromId = t === 'incident' ? me.incidentFrom : t === 'cutoff' ? me.cutoffFrom : me.suspendFrom;
  const pd = {
    kind: 'rebut', scope: 'delay', cardType: t,
    attackerId: fromId || null, targetId: me.id, affects: me.id, dmg: 0, rebutStack: 0
  };
  const parties = rebutParties(room, pd);
  if (parties.length) {
    log(room, `${me.name} 的「${cardName({ type: t })}」进入判定，等待复核驳回`, me.id);
    openWindow(room, pd);
    if (parties.some(h => h.bot)) scheduleBotResponse(room, pd);
    return;
  }
  resolveOneDelay(room, me, t);
}

// 判定一个延时标记；判定完成（含出局 / 跳过）返回 false，否则继续检查下一标记 / 摸牌
function resolveOneDelay(room, me, t) {
  if (t === 'incident') {
    const hit = resolveIncident(room, me);
    if (hit && me.hp <= 0) {
      beginDying(room, [me], () => {
        if (!me.alive) {
          const w = checkWin(room);
          if (w) finish(room, w);
          else advanceTurn(room);
          return;
        }
        enterDelayStage(room, me);
      });
      return false;
    }
  } else if (t === 'cutoff') {
    me.cutoff = false;
    me.cutoffFrom = null;
    if (Math.random() < DELAY_RATE.cutoff) {
      // 只断本顺位的补查阅，处置照常；标记留在顺位级由 prepareTurn 消费，
      // 之后再判同人身上的其余延时标记，不因断供而跳过判定链
      me.skipDraw = true;
      log(room, T.notes.cutoffHit.replace(/\{name\}/g, me.name), me.id);
    } else {
      log(room, T.notes.cutoffPass.replace(/\{name\}/g, me.name), me.id);
    }
  } else if (t === 'suspend') {
    me.suspended = false;
    me.suspendFrom = null;
    if (Math.random() < DELAY_RATE.suspend) {
      // 对齐原型乐不思蜀：只跳过处置阶段，补查阅照常进行，随后由 startPlayingTurn 收尾
      me.skipPlay = true;
      log(room, T.notes.suspendHit.replace(/\{name\}/g, me.name), me.id);
    } else {
      log(room, T.notes.suspendPass.replace(/\{name\}/g, me.name), me.id);
    }
  }
  enterDelayStage(room, me);   // 继续检查下一个标记，全部过完再摸牌
  return true;
}

// 延时判定区全部通过：摸牌并进入处置
function startPlayingTurn(room, me) {
  const p = prepareTurn(room);
  if (!p) return;
  if (p.skipPlay) {
    // 暂停排期命中：补查阅已照常完成，跳过本顺位处置，直接进入弃牌检查 / 移交
    p.skipPlay = false;
    endTurnOrDiscard(room);
    return;
  }
  broadcast(room);
  if (p.bot) scheduleBot(room, p);
}

// 唯一胜负判据：只剩 1 位存活者时返回其 id；n=0 / n≥2 一律 null，不产生结论
function checkWin(room) {
  const alive = room.seats.map(id => room.players.get(id)).filter(p => p && p.alive);
  return alive.length === 1 ? alive[0].id : null;
}

function finish(room, winner) {
  if (room.phase === 'over') return;   // 结论态重复调用不重挂计时、不重复记动态
  cancelPending(room);                 // 结论态不允许残留等待窗口
  room.dying = null;
  room.harvest = null;
  room.phase = 'over';
  room.winner = winner;
  const name = room.players.get(winner)?.name || '—';
  log(room, T.resultSurvivor.replace(/\{name\}/g, name));
  broadcast(room);
  armResetTimer(room);                 // 先让在场席位看到结论，再起算停留窗口
}

// ---------- 受击响应窗口：挂起 → 响应 / 超时 / 离席作废 → 唯一收尾 ----------

// 清句柄：幂等、不广播，由调用方负责广播；少清一处房间就会永久卡在等待态
function cancelPending(room) {
  if (room.pendingTimer) { clearTimeout(room.pendingTimer); room.pendingTimer = null; }
  room.pending = null;
  room.pendingDeadline = 0;
}

// 先清后挂：一个房间任意时刻至多一个回调登记在册；旧窗口回调晚到一律退化为 no-op
// 三类窗口共用同一套设施，超时语义各自不同：兜底=放弃、需求探讨=认输、复核驳回=不驳回
function armResponseTimer(room) {
  if (room.pendingTimer) { clearTimeout(room.pendingTimer); room.pendingTimer = null; }
  const pd = room.pending;
  if (!pd) return;
  room.pendingTimer = setTimeout(() => {
    room.pendingTimer = null;
    if (room.pending !== pd) return;
    if (pd.kind === 'duel') settleWindow(room, pd, { action: 'yield' }, 'timeout');
    else if (pd.kind === 'rebut') settleWindow(room, pd, { action: 'pass' }, 'timeout');
    else if (pd.kind === 'dying') settleWindow(room, pd, { action: 'pass' }, 'timeout');
    else if (pd.kind === 'harvest') settleWindow(room, pd, { action: 'pick' }, 'timeout');
    else settleWindow(room, pd, { use: false }, 'timeout');
  }, Math.max(0, (pd.endsAt || now()) - now()));
}

// 唯一开窗入口：写状态 + 挂句柄 + 广播；牌与额度由调用方在此之前结算
function openWindow(room, pd) {
  pd.endsAt = pd.endsAt || (now() + G.responseWindowMs);
  room.pending = pd;
  room.pendingDeadline = pd.endsAt;
  armResponseTimer(room);
  broadcast(room);
  return pd;
}

// 唯一伤害预测：与结算共用同一份规则，禁止别处另算（否则补齐方判据与真实结算必然漂移）
function predictDmg(room, pd) {
  const attacker = room.players.get(pd.attackerId);
  const target = room.players.get(pd.targetId);
  if (!target) return 0;
  if ((target.equip || []).includes('guard')) return 0;
  let dmg = 1;   // 基础伤害与人数、职能、座位无关
  if ((attacker?.turnFlags?.wine || 0) > 0) dmg += 1;
  // 复核护栏封顶；直通审批在册时无视该封顶（直接作为追加需求的发起方，不依赖具体牌）
  const pierce = !!(attacker?.equip || []).includes('pierce');
  if (!pierce && (target.equip || []).includes('armor')) dmg = Math.min(dmg, 1);
  return dmg;
}

// 收尾唯一路径：结论优先，其次额度归零推进，否则广播并让补齐席位续跑
function afterPushSettled(room) {
  const w = checkWin(room);
  if (w) { finish(room, w); return; }
  if (room.playsLeft <= 0) { endTurnOrDiscard(room); return; }
  const cur = currentPlayer(room);
  if (cur && !cur.alive) { advanceTurn(room); return; }
  broadcast(room);
  if (cur?.bot) scheduleBot(room, cur);
}

// 结算唯一入口：先清后判，保证同一窗口只结算一次（重复调用在步 1 直接 no-op）
// 按 pd.kind 分派：shield / duel / rebut 三条路径各自结算，收尾只由各自路径调一次
function settleWindow(room, pd, resp, reason) {
  if (room.pending !== pd) return;
  cancelPending(room);
  if (pd.kind === 'dying') { resolveDyingResponse(room, pd, resp, reason); return; }
  if (pd.kind === 'harvest') { resolveHarvestPick(room, pd, resp, reason); return; }
  if (pd.kind === 'duel') { resolveDuel(room, pd, resp, reason); return; }
  if (pd.kind === 'rebut') { resolveRebuttal(room, pd, resp, reason); return; }
  if (pd.kind === 'mass') { resolveMass(room, pd, resp, reason); return; }
  resolvePush(room, pd, !!(resp && resp.use), reason, () => afterPushSettled(room));
}

// 濒死队列：所有致伤路径在扣完缓冲后统一走这里；按座位顺序逐个开窗，
// 全部处理完再调用 onDone 继续原结算。补回 1 点以上即存活，放弃或超时才出局。
function beginDying(room, victims, onDone) {
  const ids = room.seats.filter(id => victims.some(v => v && v.id === id)
    && room.players.get(id)?.alive && room.players.get(id).hp <= 0);
  if (!ids.length) { onDone(); return; }
  for (const id of ids) {
    const p = room.players.get(id);
    log(room, `${p.name} 缓冲归零，进入濒死状态（缓冲 ${p.hp}）`, p.id);
  }
  room.dying = { queue: ids, onDone };
  openDyingWindow(room);
}

// 开当前归零者的濒死窗口；没有可用桃/酒则直接出局并继续队列
function openDyingWindow(room) {
  const d = room.dying;
  if (!d) return;
  while (d.queue.length) {
    const p = room.players.get(d.queue[0]);
    if (!p || !p.alive || p.hp > 0) { d.queue.shift(); continue; }
    if (!p.hand.some(c => c.type === 'heal' || c.type === 'wine')) {
      d.queue.shift();
      p.alive = false;
      log(room, T.exitNotice.replace(/\{name\}/g, p.name), p.id);
      continue;
    }
    const pd = { kind: 'dying', targetId: p.id, endsAt: now() + G.responseWindowMs };
    openWindow(room, pd);
    if (p.bot) scheduleBotResponse(room, pd);
    return;
  }
  const done = d.onDone;
  room.dying = null;
  done();
}

// 濒死响应：本人用一张桃/酒 +1 缓冲；未回到 1 点以上继续开窗；放弃/超时则退出
function resolveDyingResponse(room, pd, resp, reason) {
  const d = room.dying;
  if (!d) return;
  const p = room.players.get(pd.targetId);
  if (!p || !p.alive) {
    d.queue.shift();
    openDyingWindow(room);
    return;
  }
  if (reason === 'void') {
    d.queue.shift();
    openDyingWindow(room);
    return;
  }
  const cardType = resp?.cardType;
  if (resp?.action === 'use' && (cardType === 'heal' || cardType === 'wine')) {
    const i = p.hand.findIndex(c => c.type === cardType);
    if (i >= 0) {
      p.hand.splice(i, 1);
      p.hp += 1;
      const revived = p.hp > 0;
      log(room, `${p.name} 在濒死状态使用「${cardName({ type: cardType })}」补充 1 点缓冲（当前缓冲 ${p.hp}）${revived ? '，脱离濒死' : ''}`, p.id);
      if (revived) d.queue.shift();
      openDyingWindow(room);
      return;
    }
  }
  d.queue.shift();
  p.alive = false;
  log(room, T.exitNotice.replace(/\{name\}/g, p.name), p.id);
  openDyingWindow(room);
}

// 兜底窗口的旧签名保留：离席作废与补齐席位自动响应都走这里
function settlePush(room, pd, use, reason) {
  settleWindow(room, pd, { use }, reason);
}

// 需求探讨：奇数轮目标应战、偶数轮发起方应战；打出追加需求推进一轮，认输 / 超时 / 第三轮后发起方各掉 1 点
function duelResponderId(pd) {
  return pd.round % 2 === 1 ? pd.targetId : pd.attackerId;
}

function resolveDuel(room, pd, resp, reason) {
  const A = room.players.get(pd.attackerId);
  const B = room.players.get(pd.targetId);
  if (!A || !B) { afterPushSettled(room); return; }
  const responder = room.players.get(duelResponderId(pd));
  const action = resp?.action;
  if (action === 'card' && responder && responder.alive) {
    const i = responder.hand.findIndex(c => c.type === 'push');
    if (i >= 0) {
      responder.hand.splice(i, 1);   // 打出的追加需求移出手牌，不回手
      log(room, `${responder.name} 在需求探讨中打出追加需求${pd.round >= 3 ? '，三轮已满' : `，进入第 ${pd.round + 1} 轮`}`, responder.id);
      if (pd.round >= 3) { hurtByDuel(room, pd, pd.attackerId, 'limit'); return; }
      pd.round += 1;
      pd.endsAt = now() + G.responseWindowMs;
      openWindow(room, pd);
      const next = room.players.get(duelResponderId(pd));
      if (next?.bot) scheduleBotResponse(room, pd);
      return;
    }
  }
  hurtByDuel(room, pd, duelResponderId(pd), reason === 'timeout' ? 'timeout' : 'yield');
}

// 需求探讨的伤害：先开兜底窗口（dmg 恒为 1），无兜底则直接结算
function hurtByDuel(room, pd, victimId, why) {
  const victim = room.players.get(victimId);
  if (!victim) { afterPushSettled(room); return; }
  const otherId = victimId === pd.targetId ? pd.attackerId : pd.targetId;
  const whyText = why === 'timeout' ? '未在时限内应战' : why === 'limit' ? '三轮已满，讨论收束' : '认输';
  log(room, `${victim.name} 在需求探讨中${whyText}，本次缓冲 -1`, victim.id);
  // 探讨已有结果：失败方直接结算，不开兜底窗口（避免停在等待态、也不给翻盘）
  resolvePush(room, { attackerId: otherId, targetId: victim.id, dmg: 1 }, false, 'duel', () => afterPushSettled(room));
}

// 复核驳回：官网卡牌说明——每张驳回只抵消「一名目标」的那一份，且驳回本身可再被驳回（连锁）。
// 连锁层数 stack：每打出一张驳回 +1。层数奇偶决定原始那一份是否生效——
//   奇数（1/3/5…层）：最后一张有效驳回落在「生效」侧，该份被抵消；
//   偶数（2/4…层）：最后一张驳回了上一张，该份恢复生效。
// 窗口每次有人驳回后重新开窗，让下一人继续；超时 / 不作处理视为当前链停止在此人之后。
function resolveRebuttal(room, pd, resp, reason) {
  const actor = room.players.get(resp?.actorId);
  const stack = pd.rebutStack || 0;
  if (resp?.action === 'rebut' && actor && actor.alive) {
    const i = actor.hand.findIndex(c => c.type === 'rebut');
    if (i >= 0) {
      actor.hand.splice(i, 1);
      const next = stack + 1;
      log(room, `${actor.name} 打出复核驳回（第 ${next} 层），「${cardName({ type: pd.cardType })}」${next % 2 ? '本次未生效' : '恢复待结算'}`, actor.id);
      // 连锁：按同一人群判据继续开窗。自第二层起发起方也在场内（可反无懈让自家锦囊落地），
      // 只排除刚出这张驳回的人，避免同一人连翻奇偶
      pd.rebutStack = next;
      pd.lastActor = actor.id;
      const more = rebutParties(room, pd);
      if (more.length) {
        pd.endsAt = now() + G.responseWindowMs;
        openWindow(room, pd);
        if (more.some(h => h.bot)) scheduleBotResponse(room, pd);
        return;
      }
      finishRebuttal(room, pd, next);
      return;
    }
  }
  // 超时 / 不作处理：链停在 stack 层
  if (reason === 'timeout' && stack === 0) {
    log(room, `「${cardName({ type: pd.cardType })}」未在时限内被驳回，照常结算`, pd.attackerId);
  }
  finishRebuttal(room, pd, stack);
}

// 驳回链结束：按层数奇偶裁定这一份的命运，再按窗口 scope 分派到各自的结算路径。
function finishRebuttal(room, pd, stack) {
  const negated = stack % 2 === 1;   // 奇数层 → 这一份被抵消
  const attacker = room.players.get(pd.attackerId);
  if (pd.scope === 'mass') {
    // 群体锦囊：这一目标被抵消则跳过，否则继续为它开核查窗口
    if (negated) {
      log(room, `${room.players.get(pd.targetId)?.name || '某协作者'} 的这一份「${cardName({ type: pd.cardType })}」被复核驳回`, pd.attackerId);
      if (attacker) advanceMass(room, attacker, pd.cardType, pd.queue);
      else afterPushSettled(room);
    } else {
      openMassTarget(room, attacker, pd.cardType, pd.targetId, pd.queue);
    }
    return;
  }
  if (pd.scope === 'harvest') {
    const h = room.harvest;
    const chooser = room.players.get(pd.targetId);
    if (!h) { if (attacker) settleCardTail(room, attacker, 'harvest'); else afterPushSettled(room); return; }
    if (!chooser || !chooser.alive) { h.queue.shift(); advanceHarvest(room); return; }
    if (negated) {
      log(room, `${chooser.name} 的这一份「资源统筹」被复核驳回，跳过本次选牌`, pd.attackerId);
      h.queue.shift();
      advanceHarvest(room);
    } else {
      openHarvestPick(room, pd.targetId);
    }
    return;
  }
  if (pd.scope === 'group') {
    // 增益锦囊：这一份被抵消则跳过该目标，否则为它落一份增益，再推进队列
    applyGroupBuffOne(room, attacker, pd.cardType, pd.targetId, !negated, pd.ctx);
    if (attacker) advanceGroupBuff(room, attacker, pd.cardType, pd.queue, pd.ctx);
    else afterPushSettled(room);
    return;
  }
  if (pd.scope === 'delay') {
    // 延时锦囊判定时：被驳回则标记不生效并跳过判定，否则执行判定
    afterDelayRebut(room, pd, negated);
    return;
  }
  // 单体锦囊：默认 scope，抵消则整张不生效，否则照常结算
  if (negated) {
    log(room, `「${cardName({ type: pd.cardType })}」本次未生效`, pd.attackerId);
    if (attacker) settleCardTail(room, attacker, pd.cardType);
    else afterPushSettled(room);
  } else {
    if (!attacker || !attacker.alive) { afterPushSettled(room); return; }
    resolveCard(room, attacker, pd);
  }
}

// 为群体锦囊的单个目标开核查窗口（从 advanceMass 抽出，供驳回链恢复后复用）
function openMassTarget(room, attacker, t, targetId, queue) {
  if (!attacker || !attacker.alive) { afterPushSettled(room); return; }
  const pd = { kind: 'mass', attackerId: attacker.id, targetId, cardType: t, dmg: 1, queue };
  openWindow(room, pd);
  const q = room.players.get(targetId);
  if (q?.bot) scheduleBotResponse(room, pd);
}

// 全员增益锦囊：按座位逐个目标落效果，每张驳回只抵消其中一名目标的那一份。
// ctx.healed 记录实际受益人数：全员满缓冲时由发起方补查阅一条（保留原有零收益兜底）。
function startGroupBuff(room, p, t) {
  const queue = room.seats.filter(id => room.players.get(id)?.alive);
  const ctx = { healed: 0 };
  log(room, `${p.name} 发起「${cardName({ type: t })}」`, p.id);
  advanceGroupBuff(room, p, t, queue, ctx);
}

function advanceGroupBuff(room, attacker, t, queue, ctx) {
  const winner = checkWin(room);
  if (winner) { finish(room, winner); return; }
  while (queue.length) {
    const q = room.players.get(queue.shift());
    if (!q || !q.alive) continue;
    const pd = {
      kind: 'rebut', scope: 'group', attackerId: attacker.id, targetId: q.id, affects: q.id,
      cardType: t, dmg: 0, queue, ctx, rebutStack: 0
    };
    // 受益者本人不进人群：增益冲谁来都不会被问「要不要驳回自己的好处」
    const parties = rebutParties(room, pd);
    if (parties.length) {
      openWindow(room, pd);
      if (parties.some(h => h.bot)) scheduleBotResponse(room, pd);
      return;
    }
    applyGroupBuffOne(room, attacker, t, q.id, true, ctx);
  }
  // 全部落完：无人受益时发起方补查阅一条，避免整张零收益
  if (!ctx.healed && attacker.alive) {
    attacker.hand.push(drawCard(attacker));
    log(room, `${attacker.name} 发起的「${cardName({ type: t })}」无人受益，发起方补查阅一条`, attacker.id);
  }
  settleCardTail(room, attacker, t);
}

// 单个目标的一份增益：effective=false 表示被驳回，只记日志不落效果
function applyGroupBuffOne(room, attacker, t, targetId, effective, ctx) {
  const q = room.players.get(targetId);
  if (!q || !q.alive) return;
  if (!effective) {
    log(room, `${q.name} 的这一份「${cardName({ type: t })}」被复核驳回`, attacker?.id);
    return;
  }
  if (t === 'retro') {
    if (q.hp < maxHpFor(q)) { q.hp = Math.min(maxHpFor(q), q.hp + 1); if (ctx) ctx.healed++; }
  }
}

// 资源统筹：先亮出与存活人数相同的公共牌池，再从发起方座位起逐个自选；
// 每份选牌前可被复核驳回，驳回则跳过该次选取，牌留池中，后续玩家继续。
function startHarvest(room, p) {
  const alive = room.seats.map(id => room.players.get(id)).filter(q => q && q.alive);
  const pool = alive.map(() => drawCard(p));
  const start = Math.max(0, room.seats.indexOf(p.id));
  const queue = [];
  for (let k = 0; k < room.seats.length; k++) {
    const q = room.players.get(room.seats[(start + k) % room.seats.length]);
    if (q?.alive) queue.push(q.id);
  }
  room.harvest = { attackerId: p.id, pool, queue };
  log(room, `${p.name} 发起「资源统筹」，亮出 ${pool.length} 张待处置卡，从本人起按座位顺序自选`, p.id);
  advanceHarvest(room);
}

function advanceHarvest(room) {
  const h = room.harvest;
  if (!h) return;
  while (h.queue.length) {
    const q = room.players.get(h.queue[0]);
    if (!q || !q.alive) { h.queue.shift(); continue; }
    if (!h.pool.length) { h.queue.shift(); continue; }
    const pd = {
      kind: 'rebut', scope: 'harvest', attackerId: h.attackerId, targetId: q.id, affects: q.id,
      cardType: 'harvest', dmg: 0, rebutStack: 0
    };
    // 受益者本人不进人群：选牌者不会被问「要不要驳回自己的收益」
    const parties = rebutParties(room, pd);
    if (parties.length) {
      openWindow(room, pd);
      if (parties.some(x => x.bot)) scheduleBotResponse(room, pd);
      return;
    }
    openHarvestPick(room, q.id);
    return;
  }
  const attacker = room.players.get(h.attackerId);
  const leftover = h.pool.length;
  room.harvest = null;
  log(room, `「资源统筹」选牌结束${leftover ? `，剩余 ${leftover} 张未选` : ''}`, attacker?.id || null);
  if (attacker && attacker.alive) settleCardTail(room, attacker, 'harvest');
  else afterPushSettled(room);
}

function openHarvestPick(room, targetId) {
  const h = room.harvest;
  const q = room.players.get(targetId);
  if (!h) return;
  if (!q || !q.alive || !h.pool.length) { h.queue.shift(); advanceHarvest(room); return; }
  log(room, `轮到 ${q.name} 从资源统筹牌池中选取一张`, q.id);
  const pd = { kind: 'harvest', attackerId: h.attackerId, targetId, cardType: 'harvest' };
  openWindow(room, pd);
  if (q.bot) scheduleBotResponse(room, pd);
}

// 选牌结果：本人点选优先；超时或无效选择由服务端从剩余牌中随机代选，然后推进下一位
function resolveHarvestPick(room, pd, resp, reason) {
  const h = room.harvest;
  if (!h) return;
  const q = room.players.get(pd.targetId);
  if (!q || !q.alive || reason === 'void') { h.queue.shift(); advanceHarvest(room); return; }
  let card = resp?.cardId ? h.pool.find(c => c.id === resp.cardId) : null;
  const timeout = reason === 'timeout';
  if (!card && h.pool.length) card = pick(h.pool);
  if (card) {
    h.pool.splice(h.pool.indexOf(card), 1);
    q.hand.push(card);
    log(room, `${q.name} 从资源统筹中选取「${cardName(card)}」${timeout ? '（超时，由批次随机代选）' : ''}`, q.id);
  }
  h.queue.shift();
  advanceHarvest(room);
}

// 延时判定前的驳回收尾：negated 则清标记跳过判定，否则走正常判定本体。
// 与 beginTurn 的判定区共用 resolveOneDelay，避免两处各写一份判定规则而漂移。
function afterDelayRebut(room, pd, negated) {
  const me = room.players.get(pd.targetId);
  if (!me || !me.alive) { afterPushSettled(room); return; }
  const t = pd.cardType;
  if (negated) {
    if (t === 'suspend') { me.suspended = false; me.suspendFrom = null; }
    if (t === 'incident') { me.incident = false; me.incidentFrom = null; }
    if (t === 'cutoff') { me.cutoff = false; me.cutoffFrom = null; }
    log(room, `${me.name} 的「${cardName({ type: t })}」判定被复核驳回，本次不生效`, me.id);
    enterDelayStage(room, me);   // 标记已清，继续检查同一顺位其余延时项 / 摸牌
    return;
  }
  resolveOneDelay(room, me, t);
}

// 群体锦囊：按座位顺序逐个目标结算，每张驳回只抵其中一份。
function startMassCheck(room, p, t) {
  const queue = room.seats.filter(id => id !== p.id && room.players.get(id)?.alive);
  log(room, `${p.name} 发起「${cardName({ type: t })}」，按座位顺序逐个核查`, p.id);
  advanceMass(room, p, t, queue);
}

// 队列推进：跳过已离席 / 已出局者；每个目标生效前若有他人持驳回则先开一条一人一份的驳回窗口。
// 中途分出胜负就立刻收束，不再给剩下的人开窗。
function advanceMass(room, attacker, t, queue) {
  const winner = checkWin(room);
  if (winner) { finish(room, winner); return; }
  while (queue.length) {
    const q = room.players.get(queue.shift());
    if (!q || !q.alive) continue;
    const pd = {
      kind: 'rebut', scope: 'mass', attackerId: attacker.id, targetId: q.id, affects: q.id,
      cardType: t, dmg: 0, queue, rebutStack: 0
    };
    const parties = rebutParties(room, pd);
    if (parties.length) {
      openWindow(room, pd);
      if (parties.some(h => h.bot)) scheduleBotResponse(room, pd);
      return;
    }
    openMassTarget(room, attacker, t, q.id, queue);
    return;
  }
  log(room, `${attacker.name} 发起的「${cardName({ type: t })}」全场核查完成`, attacker.id);
  settleCardTail(room, attacker, t);
}

// 单个目标的核查结果：出牌抵扣 / 不出或超时扣缓冲 / 离席作废，之后交给队列推进
function resolveMass(room, pd, resp, reason) {
  const attacker = room.players.get(pd.attackerId);
  const t = pd.cardType;
  const need = MASS_NEED[t];
  const needName = cardName({ type: need });
  const tname = cardName({ type: t });
  const q = room.players.get(pd.targetId);
  if (!attacker) { afterPushSettled(room); return; }

  if (!q || !q.alive || reason === 'void') {
    if (q) log(room, `${q.name} 已离席，本次核查作废`, q.id);
  } else if (resp?.use && q.hand.some(c => c.type === need)) {
    q.hand.splice(q.hand.findIndex(c => c.type === need), 1);
    log(room, `${q.name} 提交「${needName}」应对「${tname}」，缓冲未扣减`, q.id);
  } else {
    q.hp -= 1;
    log(room, `${q.name} ${reason === 'timeout' ? '未在时限内响应，' : ''}未提交${needName}，「${tname}」命中缓冲 -1`, q.id);
    // 行政受击补查阅：与追加需求共用同一语义，每顺位 1 次
    if (q.duty === 'admin' && !q.turnFlags?.adminDraw) {
      q.turnFlags = q.turnFlags || {};
      q.turnFlags.adminDraw = true;
      q.hand.push(drawCard(q));
      log(room, `${q.name} 依职能「${dutyName('admin')}」补查阅一条`, q.id);
    }
    if (q.hp <= 0) {
      beginDying(room, [q], () => advanceMass(room, attacker, t, pd.queue));
      return;
    }
  }
  advanceMass(room, attacker, t, pd.queue);
}

// 单张牌的效果本体：需求探讨在开窗处返回（收尾等窗口关闭），其余结算后统一收尾
function resolveCard(room, p, info) {
  const t = info.cardType;
  const target = info.targetId ? room.players.get(info.targetId) : null;

  if (t === 'equip') {
    const key = info.equipKey || pick(EQUIP_KEYS);
    equipTo(room, p, key);
  } else if (isPush(t)) {
    resolvePush(room, { attackerId: p.id, targetId: info.targetId, cardType: t }, false, 'sync',
      () => settleCardTail(room, p, t));
    return;
  } else if (t === 'heal') {
    // 满缓冲时这张牌原本零效果；改为补查阅一条，保证打出的每张牌都有收益
    if (p.hp < maxHpFor(p)) {
      p.hp = Math.min(maxHpFor(p), p.hp + 1);
      log(room, `${p.name} 申请资源补位，缓冲 +1`, p.id);
    } else {
      p.hand.push(drawCard(p));
      log(room, `${p.name} 缓冲已满，资源补位转为补查阅一条`, p.id);
    }
  } else if (t === 'wine') {
    p.turnFlags = p.turnFlags || {};
    p.turnFlags.wine = (p.turnFlags.wine || 0) + 1;
    log(room, `${p.name} 登记加急交办，本顺位下一张追加需求效果 +1`, p.id);
  } else if (t === 'duel') {
    if (!target) { settleCardTail(room, p, t); return; }
    const pd = { kind: 'duel', attackerId: p.id, targetId: target.id, cardType: 'duel', dmg: 1, round: 1 };
    log(room, `${p.name} 对 ${target.name} 发起需求探讨，等待应战`, p.id);
    openWindow(room, pd);
    const first = room.players.get(duelResponderId(pd));
    if (first?.bot) scheduleBotResponse(room, pd);
    return;
  } else if (t === 'teardown') {
    if (target) {
      const handOk = target.hand.length > 0;
      const eqOk = (target.equip || []).length > 0;
      const from = ['hand', 'equip'].includes(info.stealFrom) ? info.stealFrom : 'any';
      // 指定配备时按 key 精确撤下；未指定时在允许的范围里随机
      const eqIndex = from === 'equip' && info.equipKey
        ? target.equip.indexOf(info.equipKey)
        : Math.floor(Math.random() * target.equip.length);
      if ((from === 'any' || from === 'hand') && handOk) {
        const i = Math.floor(Math.random() * target.hand.length);
        const gone = target.hand.splice(i, 1)[0];
        log(room, `${p.name} 撤回 ${target.name} 的一条排期，其待处置卡「${cardName(gone)}」已弃置`, p.id);
      } else if (eqOk && eqIndex >= 0) {
        const key = target.equip.splice(eqIndex, 1)[0];
        log(room, `${p.name} 撤回 ${target.name} 的排期，其配备「${eqName(key)}」已撤下`, p.id);
      } else {
        // 目标空手空配备时原本零效果；改为发起方补查阅一条，牌不白打
        p.hand.push(drawCard(p));
        log(room, `${p.name} 对 ${target.name} 撤回排期时暂无可撤回条目，改由批次补查阅一条`, p.id);
      }
    }
  } else if (t === 'budget') {
    for (let k = 0; k < 2; k++) p.hand.push(drawCard(p));
    log(room, `${p.name} 申请预算追加，补查 2 条待处置卡`, p.id);
  } else if (t === 'retro') {
    // 团队复盘：全员增益，按座位逐个目标生效，每张驳回只抵其中一份
    startGroupBuff(room, p, t);
    return;
  } else if (t === 'expose') {
    if (target) {
      if (target.hand.length) {
        const i = Math.floor(Math.random() * target.hand.length);
        const shown = target.hand[i];
        log(room, `${p.name} 对 ${target.name} 当面复盘，亮出待处置卡「${cardName(shown)}」`, p.id);
        if (shown.type === 'push') {
          target.hp -= 1;
          log(room, `${target.name} 被亮出追加需求，缓冲 -1`, target.id);
          if (target.hp <= 0) {
            beginDying(room, [target], () => settleCardTail(room, p, t));
            return;
          }
        }
      } else {
        // 对方空手时原本零效果；改为发起方补查阅一条
        p.hand.push(drawCard(p));
        log(room, `${p.name} 对 ${target.name} 当面复盘时对方没有待处置卡，改由批次补查阅一条`, p.id);
      }
    }
  } else if (t === 'incident') {
    if (target) {
      target.incident = true;
      target.incidentFrom = p.id;   // 记录发起方：判定时驳回的窗口排除他自己
      log(room, `${p.name} 给 ${target.name} 登记线上事故，其下个顺位开始时判定`, p.id);
    }
  } else if (t === 'suspend' || t === 'cutoff') {
    if (target) {
      if (t === 'suspend') { target.suspended = true; target.suspendFrom = p.id; }
      else { target.cutoff = true; target.cutoffFrom = p.id; }
      log(room, `${p.name} 给 ${target.name} ${t === 'suspend' ? '提交暂停排期' : '登记资料断供'}，其下个顺位开始时判定`, p.id);
    }
  } else if (t === 'harvest') {
    startHarvest(room, p);
    return;
  } else if (t === 'chain') {
    // 被连的是选定的两名角色，发起方不自动入环（本人可被选中）
    const other = info.chainWith ? room.players.get(info.chainWith) : null;
    if (target && other && other.alive && other.id !== target.id) {
      linkPair(room, target, other);
      log(room, `${target.name} 与 ${other.name} 建立关联追责，任一方受属性扣减时同等传导`, p.id);
    }
  } else if (t === 'query' || t === 'sweep') {
    // 群体锦囊：不在这里一次算完，改为按座位顺序逐个开窗，由本人决定是否出牌抵扣
    startMassCheck(room, p, t);
    return;
  } else if (t === 'steal') {
    if (target) {
      const handOk = target.hand.length > 0, eqOk = (target.equip || []).length > 0;
      let from = ['any', 'hand', 'equip'].includes(info.stealFrom) ? info.stealFrom : 'any';
      if (from === 'any') from = handOk && eqOk ? pick(['hand', 'equip']) : handOk ? 'hand' : 'equip';
      if (!handOk && !eqOk) {
        p.hand.push(drawCard(p));
        log(room, `${p.name} 对 ${target.name} 临时调用时暂无可调用条目，改由批次补查阅一条`, p.id);
      } else if (from === 'hand') {
        const i = Math.floor(Math.random() * target.hand.length);
        const taken = target.hand.splice(i, 1)[0];
        p.hand.push(taken);
        log(room, `${p.name} 从 ${target.name} 临时调用一张待处置卡「${cardName(taken)}」`, p.id);
      } else {
        // 指定配备时按 key 精确顺走；未指定才随机
        const i = from === 'equip' && info.equipKey
          ? target.equip.indexOf(info.equipKey)
          : Math.floor(Math.random() * target.equip.length);
        const key = target.equip.splice(i, 1)[0];
        log(room, `${target.name} 的「${eqName(key)}」被 ${p.name} 临时调用`, p.id);
        equipTo(room, p, key);
      }
    }
  }
  settleCardTail(room, p, t);
}

// 每张牌结算后的统一收尾：复核清单补查阅 → 结论优先 → 额度归零推进 → 否则广播
function settleCardTail(room, p, cardType) {
  if (!p) { afterPushSettled(room); return; }
  if (cardType !== 'equip' && p.equip?.includes('recycle') && p.hand.length <= 1) {
    p.hand.push(drawCard(p));
    log(room, `${p.name} 依「${eqName('recycle')}」补查阅一条`, p.id);
  }
  const winner = checkWin(room);
  if (winner) { finish(room, winner); return; }
  if (room.playsLeft <= 0) { endTurnOrDiscard(room); return; }
  const cur = currentPlayer(room);
  if (cur && !cur.alive) { advanceTurn(room); return; }
  broadcast(room);
  if (cur?.bot) scheduleBot(room, cur);
}

// 结算本体（不含收尾）：响应路径与「目标无兜底」的同步路径共用同一份次序
function resolvePush(room, pd, use, reason, onDone) {
  const attacker = room.players.get(pd.attackerId);
  const target = room.players.get(pd.targetId);
  if (!target) { onDone(); return; }

  // 0 离席作废：人已不在队列，无缓冲可扣，也不做出局判定
  if (reason === 'void') {
    log(room, T.response.voidLog.replace(/\{name\}/g, target.name), target.id);
    onDone();
    return;
  }

  // 1 兜底响应：玩家显式选择压过一切自动效果
  if (use && target.hand.some(c => c.type === 'shield')) {
    const si = target.hand.findIndex(c => c.type === 'shield');
    target.hand.splice(si, 1);    // 恰好 -1 张，取首位保证可复现
    log(room, T.response.usedLog.replace(/\{name\}/g, target.name), target.id);
    // 经理职能：用兜底抵消成功后补查阅一条（每顺位 1 次）
    if (target.duty === 'manager' && !target.turnFlags?.managerCounterDraw) {
      target.turnFlags = target.turnFlags || {};
      target.turnFlags.managerCounterDraw = true;
      target.hand.push(drawCard(target));
      log(room, `${target.name} 依职能「${dutyName('manager')}」抵消成功后补查阅一条`, target.id);
    }
    onDone();
    return;
  }

  // 2 加急通道：兜底未使用才轮到它；加急交办不因此递减
  const gi = (target.equip || []).indexOf('guard');
  if (gi >= 0) {
    target.equip.splice(gi, 1);
    log(room, `${target.name} 的「${eqName('guard')}」已撤下，本次追加需求未扣减缓冲`, target.id);
    onDone();
    return;
  }

  // 3-6 扣缓冲（加急交办 +1 与复核护栏封顶由 predictDmg 统一给出）
  // 响应路径用创建时算好的 pd.dmg，同步路径现算：两条都出自同一个 predictDmg，禁止另写一份
  const dmg = typeof pd.dmg === 'number' ? pd.dmg : predictDmg(room, pd);
  if ((attacker?.turnFlags?.wine || 0) > 0) attacker.turnFlags.wine--;
  target.hp -= dmg;

  // 9 结算日志：此刻才写得出扣几点，不是事前预测（写在连带动态之前，读起来是先因后果）
  if (reason === 'sync') {
    log(room, `${attacker ? attacker.name + ' 对 ' : ''}${target.name} 追加需求，缓冲 -${dmg}`, attacker?.id || target.id);
  } else if (reason === 'duel') {
    // 探讨失败的原因（认输 / 超时 / 三轮满）已由 hurtByDuel 记过一条，这里不重复写
  } else {
    const tpl = reason === 'timeout' ? T.response.timeoutLog : T.response.skippedLog;
    log(room, tpl.replace(/\{name\}/g, target.name).replace(/\{dmg\}/g, String(dmg)), target.id);
  }

  // 6 开发攻坚回报：每次由自己打出且实际扣减对方缓冲的追加需求，都补查阅一条
  //   （发起方侧，本顺位至多 2 次；与行政的受击侧补查阅互为攻防对位）
  const devDraws = attacker?.turnFlags?.devDraws || 0;
  if (attacker?.duty === 'dev' && devDraws < 2) {
    attacker.turnFlags = attacker.turnFlags || {};
    attacker.turnFlags.devDraws = devDraws + 1;
    attacker.hand.push(drawCard(attacker));
    log(room, `${attacker.name} 依职能「${dutyName('dev')}」补查阅一条（本顺位第 ${devDraws + 1} 次）`, attacker.id);
  }

  // 7 行政补查阅：只在实际扣了缓冲的分支触发
  if (target.duty === 'admin' && !target.turnFlags?.adminDraw) {
    target.turnFlags = target.turnFlags || {};
    target.turnFlags.adminDraw = true;
    target.hand.push(drawCard(target));
    log(room, `${target.name} 依职能「${dutyName('admin')}」补查阅一条`, target.id);
  }

  // 7.5 关联传导：仅火 / 雷属性的追加需求触发，同等扣减给关联者，传导后解除这一对的关联。
  // 传导伤害固定为本次主目标实际扣减 dmg，不再递归传导（原版传导后即重置，且只传一层）。
  const element = ELEMENT_PUSH[pd.cardType];
  const linkedId = element ? target.chainedWith : null;
  const linked = linkedId ? room.players.get(linkedId) : null;
  if (linked && linked.alive && linked.id !== target.id) {
    // 关联者身上的加急通道同样挡一次；护栏封顶对传导伤害生效
    const gi = (linked.equip || []).indexOf('guard');
    if (gi >= 0) {
      linked.equip.splice(gi, 1);
      log(room, `${linked.name} 的「${eqName('guard')}」已撤下，关联传导未扣减缓冲`, linked.id);
    } else {
      let ldmg = dmg;
      if ((linked.equip || []).includes('armor')) ldmg = Math.min(ldmg, 1);
      linked.hp -= ldmg;
      log(room, T.notes.chainHit.replace(/\{name\}/g, target.name)
        .replace(/\{t\}/g, linked.name).replace(/\{dmg\}/g, String(ldmg)), target.id);
    }
    breakChain(room, target);
    breakChain(room, linked);   // 传导结束只重置参与传导的这一对，场上其余关联不受牵连
  }

  // 8 濒死判定：主目标与关联者按座位顺序逐个处理，全部结算完再继续原收尾
  beginDying(room, [target, linked], onDone);
}

// 在册配备的唯一入口：打出配备、顺走别人配备都走这里，保证槽位上限与替换记录一致
function equipTo(room, p, key) {
  p.equip = p.equip || [];
  const slots = G.equipSlots || 2;
  let replaced = null;
  if (p.equip.length >= slots) replaced = p.equip.shift();
  p.equip.push(key);
  log(room, `${p.name} 配备「${eqName(key)}」${replaced ? `，原「${eqName(replaced)}」已撤下，由新配备替换` : ''}`, p.id);
}

function applyIntent(room, p, intent) {
  const type = intent?.type;

  // 协作聊天：在册真人任一阶段都可发；内容只进聊天记录，不写最近动态
  if (type === 'chat') {
    if (!p) return { status: 401, error: 'UNAUTHORIZED' };
    const text = String(intent.text ?? '').trim().slice(0, 100);
    if (!text) return { status: 400, error: 'EMPTY_TEXT' };
    room.chat.push({ id: 'm' + (++cardSeq), name: p.name, text, at: now() });
    if (room.chat.length > 100) room.chat = room.chat.slice(-100);
    broadcast(room);
    return { status: 200, ok: true };
  }

  // 清空最近动态：房间级操作，在册协作者均可清；之后的新动态照常记录
  if (type === 'clear_log') {
    if (!p) return { status: 401, error: 'UNAUTHORIZED' };
    room.log = [];
    broadcast(room);
    return { status: 200, ok: true };
  }

  // 人机席位管理：仅大厅、仅房主；手动添加、改名、选职位、移除
  if (type === 'add_bot') {
    if (!p) return { status: 401, error: 'UNAUTHORIZED' };
    if (room.phase !== 'lobby') return { status: 409, error: 'PHASE_MISMATCH' };
    if (hostIdOf(room) !== p.id) return { status: 403, error: 'NOT_HOST' };
    if (room.players.size >= G.maxPlayers) return { status: 409, error: 'ROOM_FULL' };
    const bot = addBot(room);
    log(room, `${p.name} 添加人机「${bot.name}」`, p.id);
    broadcast(room);
    return { status: 200, ok: true };
  }

  if (type === 'rename_bot' || type === 'set_bot_duty' || type === 'remove_bot') {
    if (!p) return { status: 401, error: 'UNAUTHORIZED' };
    if (room.phase !== 'lobby') return { status: 409, error: 'PHASE_MISMATCH' };
    if (hostIdOf(room) !== p.id) return { status: 403, error: 'NOT_HOST' };
    const bot = room.players.get(intent.botId);
    if (!bot || !bot.bot) return { status: 400, error: 'BAD_TARGET' };
    if (type === 'rename_bot') {
      const name = String(intent.name ?? '').trim();
      if (!name || name.length > 24) return { status: 400, error: 'BAD_NAME' };
      if (bot.name !== name) {
        const old = bot.name;
        bot.name = name;
        log(room, `${p.name} 将人机「${old}」改名为「${name}」`, p.id);
        broadcast(room);
      }
      return { status: 200, ok: true };
    }
    if (type === 'set_bot_duty') {
      if (intent.duty !== null && intent.duty !== undefined && intent.duty !== '' && !DUTY_KEYS.includes(intent.duty))
        return { status: 400, error: 'BAD_VALUE' };
      const want = validDuty(intent.duty);
      if (bot.dutyChoice !== want) {
        bot.dutyChoice = want;
        log(room, want
          ? `${p.name} 将人机「${bot.name}」的职位设为「${dutyName(want)}」`
          : `人机「${bot.name}」的职位改为由批次安排`, p.id);
        broadcast(room);
      }
      return { status: 200, ok: true };
    }
    const old = bot.name;
    const oldIdx = room.seats.indexOf(bot.id);
    room.players.delete(bot.id);
    if (oldIdx >= 0) room.seats.splice(oldIdx, 1);
    log(room, `${p.name} 移除人机「${old}」`, p.id);
    broadcast(room);
    return { status: 200, ok: true };
  }

  // 工位职能意向：仅大厅、仅本人、值必须来自 roles；null / 空串 = 由批次安排
  if (type === 'set_duty') {
    if (!p) return { status: 401, error: 'UNAUTHORIZED' };
    if (room.phase !== 'lobby') return { status: 409, error: 'PHASE_MISMATCH' };
    if (intent.duty !== null && intent.duty !== undefined && intent.duty !== '' && !DUTY_KEYS.includes(intent.duty))
      return { status: 400, error: 'BAD_VALUE' };
    const want = validDuty(intent.duty);
    if (p.dutyChoice !== want) {
      p.dutyChoice = want;
      log(room, want
        ? `${p.name} 将工位职能意向登记为「${dutyName(want)}」`
        : `${p.name} 的工位职能意向改为由批次安排`, p.id);
      broadcast(room);
    }
    return { status: 200, ok: true };
  }

  // 本人工位名：仅大厅可改；改名后席位、动态与前端身份缓存同步更新
  if (type === 'rename_self') {
    if (!p) return { status: 401, error: 'UNAUTHORIZED' };
    if (room.phase !== 'lobby') return { status: 409, error: 'PHASE_MISMATCH' };
    const name = String(intent.name ?? '').trim();
    if (!name || name.length > 24) return { status: 400, error: 'BAD_NAME' };
    if (p.name !== name) {
      const old = p.name;
      p.name = name;
      log(room, `${old} 将工位名改为「${name}」`, p.id);
      broadcast(room);
    }
    return { status: 200, ok: true };
  }

  // 立即返回：结论停留期任一在册真人可用，出局者同样可点；重复点击幂等空操作
  if (type === 'return_now') {
    if (!p) return { status: 401, error: 'UNAUTHORIZED' };
    if (room.phase !== 'over' || !room.resetTimer) return { status: 200, ok: true };
    cancelResetTimer(room);
    resetToLobby(room);
    return { status: 200, ok: true };
  }

  // 离开本批：任何阶段、任何在册真人；必须先过这道守卫，出局者才拿得到出口
  if (type === 'leave') {
    if (!p) return { status: 401, error: 'UNAUTHORIZED' };
    const oldIdx = room.seats.indexOf(p.id);
    if (oldIdx < 0) return { status: 401, error: 'UNAUTHORIZED' };
    // 响应窗口：发起方必须等结算（防「打出就退」抵赖）；响应方离席视为放弃，本次追加需求作废
    if (room.pending) {
      if (room.pending.attackerId === p.id) return { status: 409, error: 'PENDING' };
      // 濒死窗口期间当前顺位者（非濒死者本人）须等待结算，避免带着 pending 切顺位
      if (room.pending.kind === 'dying' && room.pending.targetId !== p.id
        && room.seats[room.turnIndex] === p.id) return { status: 409, error: 'PENDING' };
      if (room.pending.kind === 'shield' && room.pending.targetId === p.id) settleWindow(room, room.pending, { use: false }, 'void');
      // 群体核查被轮到的人离席：本次核查作废，队列里剩下的自己一并剔除
      else if (room.pending.kind === 'mass' && room.pending.targetId === p.id) {
        room.pending.queue = room.pending.queue.filter(id => id !== p.id);
        settleWindow(room, room.pending, { use: false }, 'void');
      }
      // 需求探讨的被指定方离席：窗口连同讨论一起作废，不折算伤害
      else if (room.pending.kind === 'duel' && room.pending.targetId === p.id) cancelPending(room);
      // 濒死者离席：视为放弃救助，先推进濒死队列，随后 leave 正常释放席位
      else if (room.pending.kind === 'dying' && room.pending.targetId === p.id) {
        settleWindow(room, room.pending, { action: 'pass' }, 'void');
      }
      // 资源统筹选牌者离席：跳过本次选牌，继续下一位
      else if (room.pending.kind === 'harvest' && room.pending.targetId === p.id) {
        settleWindow(room, room.pending, { action: 'pick' }, 'void');
      }
    }
    const phase = room.phase;
    log(room, T.exitNotice.replace(/\{name\}/g, p.name), p.id);
    room.players.delete(p.id);
    room.seats.splice(oldIdx, 1);
    if (phase === 'lobby') seatHostFirst(room);
    cancelResetTimer(room);
    if (!hostIdOf(room)) {   // 已无真人：即时回收，不等 250ms 巡检
      cancelPending(room);
      closeStreams(room);
      rooms.delete(room.id);
      return { status: 200, ok: true };
    }
    const alive = room.seats.map(id => room.players.get(id)).filter(q => q && q.alive).length;
    if (phase === 'over' || (phase === 'playing' && alive < 2)) {
      resetToLobby(room);   // 主动离席不折算成结论；整次只在这里广播一次
      return { status: 200, ok: true };
    }
    if (phase === 'playing') {
      let freshHolder = false;
      if (oldIdx < room.turnIndex) room.turnIndex--;
      else if (oldIdx === room.turnIndex) {
        const from = Math.min(oldIdx, room.seats.length - 1);
        let next = -1;
        for (let k = 0; k < room.seats.length; k++) {
          const at = (from + k) % room.seats.length;
          if (room.players.get(room.seats[at])?.alive) { next = at; break; }
        }
        if (next < 0) { resetToLobby(room); return { status: 200, ok: true }; }
        room.turnIndex = next;
        const holder = prepareTurn(room);
        if (!holder) { resetToLobby(room); return { status: 200, ok: true }; }
        freshHolder = !!holder.bot;
      } else if (!currentPlayer(room)?.alive) {
        resetToLobby(room); return { status: 200, ok: true };
      }
      broadcast(room);      // 新顺位与席位释放合并成一帧，不出现中间态
      if (freshHolder) scheduleBot(room, currentPlayer(room));
      return { status: 200, ok: true };
    }
    broadcast(room);        // lobby：房主权随 seats 自然顺延，整次只广播一次
    return { status: 200, ok: true };
  }

  // 三类窗口的响应入口：只由界面按钮提交。校验顺序即错误码优先级，不能并入下面的 INACTIVE 守卫
  if (type === 'respond') {
    if (room.phase !== 'playing') return { status: 409, error: 'PHASE_MISMATCH' };
    if (!p || !p.alive) return { status: 403, error: 'INACTIVE' };
    const pd = room.pending;
    if (!pd) return { status: 409, error: 'NO_PENDING' };

    if (pd.kind === 'dying') {
      if (p.id !== pd.targetId) return { status: 403, error: 'NOT_TARGET' };
      if (intent.action === 'pass') {
        settleWindow(room, pd, { action: 'pass' }, 'skipped');
        return { status: 200, ok: true };
      }
      if (intent.action !== 'use') return { status: 400, error: 'BAD_VALUE' };
      const cardType = intent.cardType;
      if (cardType !== 'heal' && cardType !== 'wine') return { status: 400, error: 'BAD_VALUE' };
      if (!p.hand.some(c => c.type === cardType)) {
        return { status: 409, error: cardType === 'heal' ? 'NO_HEAL' : 'NO_WINE' };
      }
      settleWindow(room, pd, { action: 'use', cardType }, 'used');
      return { status: 200, ok: true };
    }

    if (pd.kind === 'harvest') {
      if (p.id !== pd.targetId) return { status: 403, error: 'NOT_TARGET' };
      if (intent.action !== 'pick') return { status: 400, error: 'BAD_VALUE' };
      const h = room.harvest;
      if (!h || !h.pool.some(c => c.id === intent.cardId)) return { status: 409, error: 'BAD_CARD' };
      settleWindow(room, pd, { action: 'pick', cardId: intent.cardId }, 'picked');
      return { status: 200, ok: true };
    }

    if (pd.kind === 'duel') {
      if (p.id !== duelResponderId(pd)) return { status: 403, error: 'NOT_TARGET' };
      const action = intent.action;
      if (action !== 'card' && action !== 'yield') return { status: 400, error: 'BAD_VALUE' };
      if (action === 'card' && !p.hand.some(c => c.type === 'push')) return { status: 409, error: 'NO_PUSH' };
      settleWindow(room, pd, { action, actorId: p.id }, action);
      return { status: 200, ok: true };
    }

    if (pd.kind === 'rebut') {
      const action = intent.action;
      if (action !== 'rebut' && action !== 'pass') return { status: 400, error: 'BAD_VALUE' };
      // 人群判据与开窗同源：受益者本人、第一层的发起方、上一层刚出过牌的人都不可响应
      if (!rebutParties(room, pd).some(q => q.id === p.id)) return { status: 403, error: 'NOT_HOLDER' };
      settleWindow(room, pd, { action, actorId: p.id }, action === 'rebut' ? 'used' : 'skipped');
      return { status: 200, ok: true };
    }

    if (pd.kind === 'mass') {
      if (p.id !== pd.targetId) return { status: 403, error: 'NOT_TARGET' };
      if (typeof intent.use !== 'boolean') return { status: 400, error: 'BAD_VALUE' };
      const need = MASS_NEED[pd.cardType];
      if (intent.use && !p.hand.some(c => c.type === need)) {
        return { status: 409, error: need === 'push' ? 'NO_PUSH' : 'NO_SHIELD' };
      }
      settleWindow(room, pd, { use: intent.use }, intent.use ? 'used' : 'skipped');
      return { status: 200, ok: true };
    }

    if (p.id !== pd.targetId) return { status: 403, error: 'NOT_TARGET' };
    if (typeof intent.use !== 'boolean') return { status: 400, error: 'BAD_VALUE' };
    if (intent.use && !p.hand.some(c => c.type === 'shield')) return { status: 409, error: 'NO_SHIELD' };
    settleWindow(room, pd, { use: intent.use }, intent.use ? 'used' : 'skipped');
    return { status: 200, ok: true };
  }

  if (!p || !p.alive) return { status: 403, error: 'INACTIVE' };

  if (type === 'start') {
    if (room.phase !== 'lobby') return { status: 409, error: 'PHASE_MISMATCH' };
    if (hostIdOf(room) !== p.id) return { status: 403, error: 'NOT_HOST' };
    if (room.players.size < 2) return { status: 409, error: 'NEED_MORE' };
    return start(room);
  }

  // 顺位结束前的弃牌：必须由本人选够张数，数量由服务端定，客户端只能挑选
  if (type === 'discard') {
    if (room.phase !== 'playing') return { status: 409, error: 'PHASE_MISMATCH' };
    if (room.pending) return { status: 409, error: 'PENDING' };
    const d = room.discard;
    if (!d || d.playerId !== p.id) return { status: 409, error: 'NO_DISCARD' };
    const ids = [...new Set(Array.isArray(intent.cardIds) ? intent.cardIds : [])];
    if (ids.length !== d.count) return { status: 400, error: 'BAD_COUNT' };
    const owned = p.hand.filter(c => ids.includes(c.id));
    if (owned.length !== d.count) return { status: 400, error: 'BAD_CARD' };
    p.hand = p.hand.filter(c => !ids.includes(c.id));
    log(room, `${p.name} 弃置 ${d.count} 条待处置卡，结束本顺位`, p.id);
    room.discard = null;
    advanceTurn(room);
    return { status: 200, ok: true };
  }

  // 弃置环节可返回继续处置：只清本人待弃状态，不推进顺位
  if (type === 'resume_play') {
    if (room.phase !== 'playing') return { status: 409, error: 'PHASE_MISMATCH' };
    if (room.pending) return { status: 409, error: 'PENDING' };
    if (room.seats[room.turnIndex] !== p.id) return { status: 409, error: 'NOT_YOUR_TURN' };
    if (!room.discard || room.discard.playerId !== p.id) return { status: 409, error: 'NO_DISCARD' };
    room.discard = null;
    broadcast(room);
    return { status: 200, ok: true };
  }

  if (type === 'end_turn') {
    if (room.phase !== 'playing') return { status: 409, error: 'PHASE_MISMATCH' };
    if (room.pending) return { status: 409, error: 'PENDING' };
    if (room.seats[room.turnIndex] !== p.id) return { status: 409, error: 'NOT_YOUR_TURN' };
    endTurnOrDiscard(room);
    return { status: 200, ok: true };
  }

  // 主动撤下在册配备：playing 阶段随时可撤，不占本顺位额度
  if (type === 'unequip') {
    if (room.phase !== 'playing') return { status: 409, error: 'PHASE_MISMATCH' };
    if (room.pending) return { status: 409, error: 'PENDING' };
    const idx = (p.equip || []).indexOf(intent.equip);
    if (idx < 0) return { status: 409, error: 'NO_SUCH_EQUIP' };
    const key = p.equip.splice(idx, 1)[0];
    log(room, `${p.name} 主动撤下「${eqName(key)}」`, p.id);
    broadcast(room);
    return { status: 200, ok: true };
  }

  // 合并呈报：在册「合并呈报」时把两张待处置卡合成一次追加需求（占杀额度，无属性）。
  // 服务端权威：装备、杀额度、两张牌归属、目标合法性全部在此校验，客户端只能提交主卡 id。
  if (type === 'merge_push') {
    if (room.phase !== 'playing') return { status: 409, error: 'PHASE_MISMATCH' };
    if (room.pending) return { status: 409, error: 'PENDING' };
    if (room.discard) return { status: 409, error: 'DISCARD_PENDING' };
    if (room.seats[room.turnIndex] !== p.id) return { status: 409, error: 'NOT_YOUR_TURN' };
    if (!(p.equip || []).includes('twin')) return { status: 409, error: 'NO_TWIN' };
    if (pushSpent(p) && !crossbowOn(p)) return { status: 409, error: 'PUSH_USED' };
    const main = p.hand.find(c => c.id === intent.cardId);
    if (!main || ['shield', 'rebut'].includes(main.type)) return { status: 409, error: 'BAD_CARD' };
    const partner = mergePartner(p, main.id);
    if (!partner) return { status: 409, error: 'NO_PARTNER' };
    const target = room.players.get(intent.targetId);
    if (!target || !target.alive || target.id === p.id) return { status: 409, error: 'BAD_TARGET' };

    p.hand = p.hand.filter(c => c.id !== main.id && c.id !== partner.id);
    room.playsLeft--;
    room.playsUsed++;
    p.turnFlags.pushUsed = true;
    log(room, `${p.name} 将「${cardName(main)}」与「${cardName(partner)}」合并呈报一次追加需求`, p.id);
    const pd = { kind: 'shield', attackerId: p.id, targetId: target.id, cardType: 'push' };
    pd.dmg = predictDmg(room, pd);
    if (target.hand.some(c => c.type === 'shield')) {
      log(room, `${p.name} 对 ${target.name} 合并呈报，等待对方响应`, p.id);
      openWindow(room, pd);
      if (target.bot) scheduleBotResponse(room, pd);
      return { status: 200, ok: true };
    }
    resolvePush(room, pd, false, 'sync', () => afterPushSettled(room));
    return { status: 200, ok: true };
  }

  if (type === 'play') {
    if (room.phase !== 'playing') return { status: 409, error: 'PHASE_MISMATCH' };
    if (room.pending) return { status: 409, error: 'PENDING' };
    if (room.discard) return { status: 409, error: 'DISCARD_PENDING' };
    if (room.seats[room.turnIndex] !== p.id) return { status: 409, error: 'NOT_YOUR_TURN' };
    if (room.playsLeft <= 0) return { status: 409, error: 'NO_PLAY_LEFT' };
    const card = p.hand.find(c => c.id === intent.cardId);
    if (!card) return { status: 409, error: 'NO_SUCH_CARD' };
    if (!CARD_TYPES.includes(card.type)) return { status: 400, error: 'BAD_CARD' };
    // 兜底只能在对方案件命中时响应，不能主动打出：拦在扣牌 / 扣额度之前，保证零副作用
    if (card.type === 'shield') return { status: 409, error: 'NOT_PLAYABLE' };
    // 复核驳回同理：只在锦囊结算前的窗口里响应，不进主动出牌路径
    if (card.type === 'rebut') return { status: 409, error: 'NOT_PLAYABLE' };
    // 原规则：除追加需求（杀）与加急交办（酒）外，出牌张数不限。
    // 三类「杀」（追加需求 / 重点督办 / 加急审计）共用每顺位 1 次，诸葛连弩解禁；
    // 需求探讨应战、集中质询提交、合并呈报都走独立路径，不重复占此额度。
    if (isPush(card.type) && pushSpent(p) && !crossbowOn(p)) return { status: 409, error: 'PUSH_USED' };
    // 加急交办每顺位 1 次（连弩不解禁）：它只改下一张追加需求的数值，叠多层会直接崩盘
    if (card.type === 'wine' && p.turnFlags?.wineUsed) return { status: 409, error: 'WINE_USED' };

    // 需要指定对象的条目；临时调用在未选对象时由服务端随机挑一个可调用者兜底
    const needTarget = [...PUSH_TYPES, 'steal', 'duel', 'teardown', 'expose', 'incident', 'suspend', 'cutoff', 'chain'].includes(card.type);
    let target = null;
    let chainWith = null;
    if (needTarget) {
      target = room.players.get(intent.targetId);
      if ((!target || !target.alive || target.id === p.id) && card.type === 'steal') {
        const cands = [...room.players.values()].filter(q => q.alive && q.id !== p.id);
        const withStuff = cands.filter(q => q.hand.length || (q.equip || []).length);
        target = pick(withStuff.length ? withStuff : cands);
      }
      // 关联追责选的是场上两名角色，本人可以是其中之一；其余条目仍须指定他人
      if (!target || !target.alive || (card.type !== 'chain' && target.id === p.id)) {
        return { status: 409, error: 'BAD_TARGET' };
      }
      // 同一人身上不能同时存在同类型的延时锦囊：已挂者直接拒，牌与额度都不扣
      if ((card.type === 'incident' && target.incident) || (card.type === 'suspend' && target.suspended)
        || (card.type === 'cutoff' && target.cutoff)) {
        return { status: 409, error: 'DELAY_TAKEN' };
      }
      if (card.type === 'chain') {
        const second = room.players.get(intent.chainWith);
        if (!second || !second.alive || second.id === target.id) return { status: 409, error: 'BAD_TARGET' };
        chainWith = second.id;
      }
      if (card.type === 'steal' || card.type === 'teardown') {
        // 只有玩家明确指定范围时才拒绝；默认「随机」遇到空手对象会回退为补查阅，不卡住顺位
        const from = ['any', 'hand', 'equip'].includes(intent.stealFrom) ? intent.stealFrom : 'any';
        const handOk = target.hand.length > 0, eqOk = (target.equip || []).length > 0;
        if (from === 'hand' && !handOk) return { status: 409, error: 'NOTHING_TO_TAKE' };
        if (from === 'equip' && !eqOk) return { status: 409, error: 'NOTHING_TO_TAKE' };
        // 指定配备时必须确实在对方在册配备里，防止凭空撤下 / 顺走
        if (from === 'equip' && intent.equipKey && !(target.equip || []).includes(intent.equipKey)) {
          return { status: 409, error: 'NO_SUCH_EQUIP' };
        }
      }
    }

    // 受击响应：目标手牌里有兜底就挂起结算（判定必须在扣牌 / 扣额度之前，二者只在此发生一次）
    if (isPush(card.type) && target.alive && target.hand.some(c => c.type === 'shield')) {
      p.hand = p.hand.filter(c => c.id !== card.id);
      room.playsLeft--;
      room.playsUsed++;
      p.turnFlags.pushUsed = true;   // 三类「杀」在此统一记账，每顺位恰好一次
      const pd = { kind: 'shield', attackerId: p.id, targetId: target.id, cardType: card.type };
      pd.dmg = predictDmg(room, pd);   // 只在创建时算一次：窗口内无意图可改数值，与结算恒等
      log(room, `${p.name} 对 ${target.name} 追加需求，等待对方响应`, p.id);
      openWindow(room, pd);
      if (target.bot) scheduleBotResponse(room, pd);
      return { status: 200, ok: true };
    }

    p.hand = p.hand.filter(c => c.id !== card.id);
    room.playsLeft--;
    room.playsUsed++;
    if (isPush(card.type)) p.turnFlags.pushUsed = true;
    if (card.type === 'wine') p.turnFlags.wineUsed = true;

    const info = {
      cardType: card.type, targetId: target?.id || null,
      stealFrom: intent.stealFrom,
      // 配备牌自身带的子类 key 与「指定调用/撤回哪件配备」是两回事，后者只在 steal/teardown 用
      equipKey: (card.type === 'steal' || card.type === 'teardown') ? intent.equipKey : card.equip,
      chainWith
    };

    // 单体锦囊生效前：有「该表态的人」持复核驳回才开窗；驳回可连锁，按层数奇偶裁定
    if (REBUTTABLE.has(card.type)) {
      const pd = {
        kind: 'rebut', scope: 'card', attackerId: p.id, targetId: info.targetId,
        affects: info.targetId || p.id, cardType: card.type, dmg: 0,
        stealFrom: info.stealFrom, equipKey: info.equipKey, chainWith: info.chainWith, rebutStack: 0
      };
      const parties = rebutParties(room, pd);
      if (parties.length) {
        log(room, `${p.name} 打出「${cardName(card)}」，等待复核驳回`, p.id);
        openWindow(room, pd);
        if (parties.some(h => h.bot)) scheduleBotResponse(room, pd);
        return { status: 200, ok: true };
      }
    }

    resolveCard(room, p, info);
    return { status: 200, ok: true };
  }

  return { status: 400, error: 'BAD_INTENT' };
}

function start(room) {
  cancelResetTimer(room);   // 防御性：重开后任何残留的回登记回调都必须失效
  cancelPending(room);      // 防御性：重开必须从零状态起，不继承上一次的等待窗口
  const ids = room.seats.slice();
  // 先尊重自选意向，按登记先后先到先得；未选 / 撞车的从剩余职能里洗牌补齐
  const used = new Set(), assigned = new Map();
  ids.forEach(id => {
    const want = validDuty(room.players.get(id)?.dutyChoice);
    if (want && !used.has(want)) { assigned.set(id, want); used.add(want); }
  });
  const rest = shuffled(DUTY_KEYS.filter(k => !used.has(k)));
  ids.forEach(id => {
    if (assigned.has(id)) return;
    assigned.set(id, rest.length ? rest.shift() : (DUTY_KEYS.length ? pick(DUTY_KEYS) : null));
  });
  ids.forEach(id => {
    const p = room.players.get(id);
    p.duty = assigned.get(id) || null;                // 工位职能，全体可见
    p.equip = [];
    p.turnFlags = {};
    p.incident = false;
    p.suspended = false;
    p.cutoff = false; p.cutoffFrom = null; p.skipDraw = false; p.skipPlay = false;
    p.chainedWith = null;
    p.hp = maxHpFor(p);   // 行政起始缓冲 4 点，其余 3 点
    p.hand = [];
    for (let k = 0; k < G.initialHand; k++) p.hand.push(drawCard(p));
    p.alive = true;
  });
  room.phase = 'playing';
  room.startedAt = now();
  room.turnIndex = 0;
  room.winner = null;
  room.dying = null;
  room.harvest = null;
  room.discard = null;
  room.log = [];   // 新一局从零计：动态栏只保留本局，避免上一局记录混进来
  log(room, T.startNotice);
  beginTurn(room);
  return { status: 200, ok: true };
}

function addBot(room) {
  const id = 'bot' + (++playerSeq);
  const p = {
    id, name: '工位 ' + CODE[Math.floor(Math.random() * CODE.length)] + '-' + (10 + Math.floor(Math.random() * 89)),
    token: null, duty: null, dutyChoice: null, equip: [], turnFlags: {},
    hp: G.maxHp, hand: [], alive: true,
    incident: false, suspended: false, cutoff: false, cutoffFrom: null, skipDraw: false, skipPlay: false, chainedWith: null,
    connected: true, bot: true, lastSeen: now()
  };
  room.players.set(id, p);
  room.seats.push(id);
  return p;
}

// 补齐席位弃牌：先弃最不保命的（兜底 / 复核驳回留到最后再弃）
function scheduleBotDiscard(room, p) {
  setTimeout(() => {
    if (room.phase !== 'playing' || !p.alive) return;
    if (!room.discard || room.discard.playerId !== p.id) return;
    const over = p.hand.length - turnEndHandLimit(p);
    if (over <= 0) { room.discard = null; advanceTurn(room); return; }
    const keep = t => (t === 'shield' || t === 'rebut') ? 1 : 0;
    const drop = p.hand.slice().sort((a, b) => keep(a.type) - keep(b.type)).slice(0, over).map(c => c.id);
    p.hand = p.hand.filter(c => !drop.includes(c.id));
    log(room, `${p.name} 弃置 ${over} 条待处置卡，结束本顺位`, p.id);
    room.discard = null;
    advanceTurn(room);
  }, 420);
}

function scheduleBot(room, p) {
  setTimeout(() => {
    if (room.phase !== 'playing' || !p.alive || currentPlayer(room)?.id !== p.id) return;
    let guard = 0;
    const step = () => {
      if (room.phase !== 'playing' || !p.alive || currentPlayer(room)?.id !== p.id) return;
      if (room.pending) return;   // 等待对方响应期间不尝试出牌，避免连吃 409 空转
      // 出牌张数不再由额度限制，这里按步数自限：24 步足够把一手牌加补查阅打完，纯防死循环
      if (room.playsLeft > 0 && guard++ < 24) {
        const targets = room.seats.map(id => room.players.get(id)).filter(q => q.alive && q.id !== p.id);
        // 兜底与复核驳回都只能在窗口里响应，补齐席位不从手牌里主动打出
        const playable = p.hand.filter(c => c.type !== 'shield' && c.type !== 'rebut');
        // 本顺位额度已用完的牌不再列入候选：三类「杀」（连弩在册除外）与加急交办各 1 次
        const usable = playable.filter(c =>
          !(isPush(c.type) && pushSpent(p) && !crossbowOn(p)) &&
          !(c.type === 'wine' && p.turnFlags?.wineUsed));
        const wine = usable.find(c => c.type === 'wine');
        const cands = [
          p.hp < maxHpFor(p) - 1 ? usable.find(c => c.type === 'heal') : null,
          wine && usable.some(c => isPush(c.type)) ? wine : null,
          usable.find(c => isPush(c.type) && targets.length),
          usable.find(c => c.type === 'steal' && targets.length),
          usable.find(c => !isPush(c.type) && c.type !== 'steal' && c.type !== 'wine'),
          usable[0]
        ].filter(Boolean);
        let acted = false;
        for (const c of cands) {
          const body = { type: 'play', cardId: c.id };
          if (c.type === 'chain') {
            // 关联追责要两名互不相同的角色，本人可以是其中之一（两人场里只能连「自己 + 对方」）
            const pool = [p, ...targets];
            if (pool.length >= 2) {
              const a = pick(pool);
              body.targetId = a.id;
              body.chainWith = pick(pool.filter(q => q.id !== a.id)).id;
            }
          } else if (DELAY_TRICK.has(c.type)) {
            // 同类延时标记不可叠加：只在还有人未挂时出手，且随机选一位未挂的
            const free = targets.filter(q => !(c.type === 'incident' ? q.incident
              : c.type === 'suspend' ? q.suspended : q.cutoff));
            const t = free.length ? pick(free) : null;
            if (t) body.targetId = t.id;
          } else if ([...PUSH_TYPES, 'steal', 'duel', 'teardown', 'expose'].includes(c.type)) {
            // 目标在所有存活者里等概率随机，不偏向真人也不偏向人机
            const t = targets.length ? pick(targets) : null;
            if (t) body.targetId = t.id;
          }
          if (applyIntent(room, p, body).status === 200) { acted = true; break; }
        }
        // 一张都打不出去（额度用尽 / 只剩响应牌）：直接收尾，不再空转到步数上限
        if (acted && room.phase === 'playing' && currentPlayer(room)?.id === p.id) setTimeout(step, 700);
        else if (room.phase === 'playing' && currentPlayer(room)?.id === p.id) applyIntent(room, p, { type: 'end_turn' });
        return;
      }
      // 仅当顺位仍归属本补齐方（额度未用尽但手牌打空）才主动收尾；
      // 自动推进后 currentPlayer 已易主，补发 end_turn 只会得到 409，直接跳过，保持无害
      if (room.phase === 'playing' && currentPlayer(room)?.id === p.id) {
        applyIntent(room, p, { type: 'end_turn' });
      }
    };
    step();
  }, 900);
}

// 补齐方作为响应方：四类窗口各有一套判据，命中即止；延迟与出牌节奏同档，窗口早就留好余量
function scheduleBotResponse(room, pd) {
  setTimeout(() => {
    if (room.phase !== 'playing' || room.pending !== pd) return;   // 窗口可能已被放弃 / 离席 / 重置清掉

    if (pd.kind === 'dying') {
      const p = room.players.get(pd.targetId);
      if (!p || !p.bot || !p.alive) return;
      const cardType = p.hand.some(c => c.type === 'heal') ? 'heal'
        : p.hand.some(c => c.type === 'wine') ? 'wine' : null;
      if (cardType) settleWindow(room, pd, { action: 'use', cardType }, 'used');
      else settleWindow(room, pd, { action: 'pass' }, 'skipped');
      return;
    }

    if (pd.kind === 'harvest') {
      const p = room.players.get(pd.targetId);
      if (!p || !p.bot || !p.alive) return;
      settleWindow(room, pd, { action: 'pick' }, 'picked');
      return;
    }

    if (pd.kind === 'duel') {
      const p = room.players.get(duelResponderId(pd));
      if (!p || !p.bot || !p.alive) return;
      const canCard = p.hand.some(c => c.type === 'push');
      settleWindow(room, pd, { action: canCard ? 'card' : 'yield', actorId: p.id }, canCard ? 'card' : 'yield');
      return;
    }

    if (pd.kind === 'rebut') {
      // 只在「这一份冲着自己来」时自保；受益者本人已被人群判据排除，不会问自己驳回自己的好处。
      // 窗内还有真人能表态时保持沉默，不抢先 pass 把别人的机会一起结掉。
      const parties = rebutParties(room, pd);
      const holder = parties.find(q => q.bot);
      if (!holder) return;
      const use = pd.targetId === holder.id;
      if (!use && parties.some(q => !q.bot)) return;
      settleWindow(room, pd, { action: use ? 'rebut' : 'pass', actorId: holder.id }, use ? 'used' : 'skipped');
      return;
    }

    if (pd.kind === 'mass') {
      // 群体核查：补齐席位与原自动结算同判据——有抵扣牌就出，没有就硬吃
      const q = room.players.get(pd.targetId);
      if (!q || !q.bot || !q.alive) return;
      const use = q.hand.some(c => c.type === MASS_NEED[pd.cardType]);
      settleWindow(room, pd, { use }, use ? 'used' : 'skipped');
      return;
    }

    const target = room.players.get(pd.targetId);
    if (!target || !target.alive) return;
    const guarded = (target.equip || []).includes('guard');        // 加急通道本来会挡下，烧兜底是纯亏
    // 手里有兜底就出，不留到下次；只有加急通道在场时才省下来
    const use = !guarded && target.hand.some(c => c.type === 'shield');
    settleWindow(room, pd, { use }, use ? 'used' : 'skipped');
  }, 900);
}

// 大厅里超过 SEAT_TTL 没有心跳的登记视为失联（关页面 / 换浏览器留下的僵尸座位）。
// 只在 lobby 回收，playing/over 不踢人，避免 SSE 抖动误伤正在处置的人。
function reapStaleSeats(room, t = now()) {
  if (room.phase !== 'lobby') return 0;
  const stale = [...room.players.values()].filter(p => !p.bot && t - p.lastSeen > SEAT_TTL);
  if (!stale.length) return 0;
  for (const p of stale) room.players.delete(p.id);
  room.seats = room.seats.filter(id => room.players.has(id));
  seatHostFirst(room);
  log(room, `已释放 ${stale.length} 个失联登记`);
  broadcast(room);
  return stale.length;
}

function joinRoom(name, batchId, dutyChoice = null) {
  const id = batchId || randCode();
  let room = rooms.get(id);
  // 只剩人机的空壳房间直接回收，新进入者拿到干净房间；完全空房保留动态沿用旧日志
  if (room && !hostIdOf(room) && room.players.size > 0) {
    cancelPending(room);
    closeStreams(room);
    rooms.delete(id);
    room = null;
  }
  if (!room) { room = makeRoom(id); rooms.set(id, room); }
  if (room.phase !== 'lobby') return { status: 409, error: 'IN_PROGRESS' };
  if (room.players.size >= G.maxPlayers) reapStaleSeats(room); // 满员时先清失联登记，再判满
  if (room.players.size >= G.maxPlayers) return { status: 409, error: 'ROOM_FULL' };
  const playerId = 'p' + (++playerSeq);
  const token = crypto.randomBytes(16).toString('hex');
  const p = {
    id: playerId, name, token, duty: null, dutyChoice: validDuty(dutyChoice), equip: [], turnFlags: {},
    hp: G.maxHp,
    hand: [], alive: true, connected: true, bot: false, lastSeen: now()
  };
  room.players.set(playerId, p);
  room.seats.push(playerId);
  seatHostFirst(room);
  log(room, `${name} 加入协作`, p.id);
  broadcast(room);
  return { status: 200, body: { batchId: id, playerId, token } };
}

function auth(room, playerId, token) {
  const p = room.players.get(playerId);
  return p && !p.bot && p.token === token ? p : null;
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise(resolve => {
    let buf = '';
    req.on('data', c => { buf += c; if (buf.length > 4096) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(buf || '{}')); } catch { resolve({}); } });
  });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.ico': 'image/x-icon' };

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const pathname = u.pathname;
  if (pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }

  if (pathname === '/api/health') return send(res, 200, { ok: true, rooms: rooms.size, protocol: 1 });
  if (pathname === '/api/config') return send(res, 200, { port: CFG.port, GAME: G, TEXT: T });
  if (pathname === '/api/network') {
    const list = [];
    for (const vals of Object.values(os.networkInterfaces())) {
      for (const v of vals || []) if (v.family === 'IPv4' && !v.internal) list.push(v.address);
    }
    return send(res, 200, { addresses: list, recommend: list[0] || null });
  }

  if (pathname === '/api/join' && req.method === 'POST') {
    const b = await readBody(req);
    if (!b.name || typeof b.name !== 'string' || b.name.length > 24) return send(res, 400, { error: 'BAD_NAME' });
    // 同一浏览器刷新 / 重复点「进入」：凭原凭据复用原座位，不新增成员
    if (b.playerId && b.token) {
      const prev = rooms.get(b.batchId);
      const p = prev && auth(prev, b.playerId, b.token);
      if (p) {
        p.lastSeen = now();
        p.name = b.name.trim();
        if (Object.prototype.hasOwnProperty.call(b, 'dutyChoice')) p.dutyChoice = validDuty(b.dutyChoice);
        broadcast(prev);
        return send(res, 200, { batchId: prev.id, playerId: p.id, token: p.token, resumed: true });
      }
    }
    const r = joinRoom(b.name.trim(), b.batchId, b.dutyChoice);
    return send(res, r.status, r.body || { error: r.error });
  }

  if (pathname === '/api/stream') {
    const room = rooms.get(u.searchParams.get('batchId'));
    const p = room && auth(room, u.searchParams.get('playerId'), u.searchParams.get('token'));
    if (!p) return send(res, 401, { error: 'UNAUTHORIZED' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const stream = { res, playerId: p.id, ping: null };
    room.streams.add(stream);
    res.write(`event: state\ndata: ${JSON.stringify(publicState(room, p.id))}\n\n`);
    stream.ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 15000);
    req.on('close', () => { clearInterval(stream.ping); room.streams.delete(stream); });
    return;
  }

  const m = pathname.match(/^\/api\/batches\/([^/]+)\/(state|act|heartbeat)$/);
  if (m) {
    const room = rooms.get(m[1]);
    const p = room && auth(room, u.searchParams.get('playerId'), u.searchParams.get('token'));
    if (!p) return send(res, 401, { error: 'UNAUTHORIZED' });
    p.lastSeen = now();
    if (m[2] === 'state') return send(res, 200, { state: publicState(room, p.id) });
    if (m[2] === 'heartbeat') { res.writeHead(204); res.end(); return; }
    if (req.method === 'POST') {
      const b = await readBody(req);
      const r = applyIntent(room, p, b);
      return send(res, r.status, r.ok ? { ok: true, version: room.version } : { error: r.error });
    }
  }

  if (pathname.startsWith('/api/')) return send(res, 404, { error: 'ROUTE_NOT_FOUND' });

  let file = pathname === '/' ? '/index.html' : pathname;
  if (!['/index.html', '/styles.css', '/app.js'].includes(file)) return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
  const full = path.join(PUB, path.basename(file));
  if (!fs.existsSync(full)) return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
  return send(res, 200, fs.readFileSync(full), MIME[path.extname(full)] || 'text/plain; charset=utf-8');
});

// 只做大厅失联回收与空房间清理；顺位推进由服务端结算驱动，此处不设时间计时器
setInterval(() => {
  const t = now();
  for (const room of rooms.values()) {
    if (room.phase === 'lobby') {
      reapStaleSeats(room, t);
      if (!hostIdOf(room) && room.players.size > 0) {
        cancelPending(room);
        closeStreams(room);
        rooms.delete(room.id);
      } else if (t - room.createdAt > 30 * 60 * 1000 && room.players.size === 0) {
        rooms.delete(room.id);
      }
    }
  }
}, 250).unref();

server.listen(PORT, CFG.host, () => console.log(`[review] ready on http://${CFG.host}:${PORT}/`));
