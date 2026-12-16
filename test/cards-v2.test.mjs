// v2 端到端回归：职能自选 / 无顺位时限 / 主动撤下 / 临时调用 / 交叉复核 /
// 防一手同类型 / 动态栏字体色元数据。服务需已在 8792 启动。
// node test/cards-v2.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BASE = process.env.BASE || 'http://127.0.0.1:8792';
const tag = () => 'V' + Math.random().toString(36).slice(2, 8).toUpperCase();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
}

async function join(name, batchId, dutyChoice) {
  const body = { name, batchId };
  if (dutyChoice !== undefined) body.dutyChoice = dutyChoice;
  const r = await fetch(BASE + '/api/join', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
const qs = (i, b) => new URLSearchParams({ batchId: b, playerId: i.playerId, token: i.token }).toString();
async function state(i, b) {
  const r = await fetch(`${BASE}/api/batches/${b}/state?${qs(i, b)}`);
  return (await r.json()).state;
}
async function act(i, b, body) {
  const r = await fetch(`${BASE}/api/batches/${b}/act?${qs(i, b)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
// 起一个纯真人 2 人批次（不引入自动补齐方，保证无计时断言干净）
async function room2(b) {
  const a = (await join('甲', b)).json;
  const c = (await join('乙', b)).json;
  await act(a, b, { type: 'start' });
  return { a, c };
}

// v2：三类窗口统一收束（兜底=放弃 / 需求探讨=认输 / 复核驳回=不处理）
async function clearPending(b, s, ids) {
  const pd = s?.pending;
  if (!pd) return false;
  if (pd.kind === 'harvest') {
    const cardId = s.harvest?.pool?.[0]?.id;
    if (!cardId) return false;
    for (const x of ids) {
      if ((await act(x, b, { type: 'respond', action: 'pick', cardId })).status === 200) return true;
    }
    return false;
  }
  const body = pd.kind === 'duel' ? { type: 'respond', action: 'yield' }
    : pd.kind === 'rebut' ? { type: 'respond', action: 'pass' }
      : pd.kind === 'dying' ? { type: 'respond', action: 'pass' }
        : { type: 'respond', use: false };
  for (const x of ids) {
    const r = await act(x, b, body);
    if (r.status === 200) return true;
  }
  return false;
}

const health = await fetch(BASE + '/api/health').catch(() => null);
if (!health || !health.ok) { console.error('服务未启动：' + BASE); process.exit(1); }

// T1 职能自选：登记时带上意向、大厅可改、起局后生效、非法值与阶段外改动被拒
{
  const b = tag();
  const a = (await join('甲', b, 'design')).json;
  const c = (await join('乙', b, 'admin')).json;
  const s0 = await state(a, b);
  check('T1 登记意向写入本人状态', s0.you.dutyChoice === 'design');
  check('T1 他人意向全体可见', s0.seats.find(p => p.id === c.playerId).dutyChoice === 'admin');
  const clearedLog = await act(a, b, { type: 'clear_log' });
  const sc = await state(a, b);
  check('T1 大厅可清空最近动态', clearedLog.status === 200 && sc.log.length === 0);
  const renamed = await act(a, b, { type: 'rename_self', name: '甲改' });
  const sr = await state(a, b);
  check('T1 大厅可改本人工位名',
    renamed.status === 200 && sr.seats.find(p => p.id === a.playerId).name === '甲改'
    && sr.log.some(l => l.text.includes('工位名改为「甲改」')),
    `status=${renamed.status}/${renamed.json?.error} name=${sr.seats.find(p => p.id === a.playerId).name}`);
  const badName = await act(a, b, { type: 'rename_self', name: '   ' });
  check('T1 空白工位名被拒', badName.status === 400 && badName.json.error === 'BAD_NAME');
  const changed = await act(a, b, { type: 'set_duty', duty: 'manager' });
  check('T1 大厅可改意向', changed.status === 200 && (await state(a, b)).you.dutyChoice === 'manager');
  const bad = await act(a, b, { type: 'set_duty', duty: 'nope' });
  check('T1 非法意向被拒', bad.status === 400 && bad.json.error === 'BAD_VALUE');
  const cleared = await act(c, b, { type: 'set_duty', duty: null });
  check('T1 可改回由批次安排', cleared.status === 200 && (await state(c, b)).you.dutyChoice === null);
  await act(c, b, { type: 'set_duty', duty: 'admin' });
  await act(a, b, { type: 'start' });
  const s1 = await state(a, b);
  check('T1 自选职能起局后生效', s1.seats.find(p => p.id === a.playerId).duty === 'manager'
    && s1.seats.find(p => p.id === c.playerId).duty === 'admin');
  const late = await act(a, b, { type: 'set_duty', duty: 'design' });
  check('T1 评审中不可改意向', late.status === 409 && late.json.error === 'PHASE_MISMATCH');
  const lateRename = await act(a, b, { type: 'rename_self', name: '甲再改' });
  check('T1 评审中不可改工位名', lateRename.status === 409 && lateRename.json.error === 'PHASE_MISMATCH');
  check('T1 自选后状态下发无身份字段', s1.seats.every(p => !Object.prototype.hasOwnProperty.call(p, 'role'))
    && !Object.prototype.hasOwnProperty.call(s1.you, 'role'));
}

// T2 撞车：按登记先后先到先得，后登记者由批次安排其它职能
{
  const b = tag();
  const r = await room2(b);   // 不带意向，先验证默认分配
  const sd = await state(r.a, b);
  check('T2 不选时仍随机分配且不重复',
    sd.seats.every(p => p.duty) && new Set(sd.seats.map(p => p.duty)).size === 2);
  const b2 = tag();
  const a = (await join('甲', b2, 'design')).json;
  const c = (await join('乙', b2, 'design')).json;
  await act(a, b2, { type: 'start' });
  const s = await state(a, b2);
  check('T2 撞车时先登记者拿到意向', s.seats[0].duty === 'design');
  check('T2 后登记者被安排为其它职能', s.seats[1].duty && s.seats[1].duty !== 'design',
    `second=${s.seats[1].duty}`);
}

// T3 时间维度：无顺位时限、静置不推进；本用例不出牌，额度恒 > 0，仅主动结束才换人
{
  const b = tag();
  const { a } = await room2(b);
  const s0 = await state(a, b);
  check('T3 状态不再下发顺位时限', s0.turnEndsAt === undefined);
  await sleep(2600);
  const s1 = await state(a, b);
  check('T3 静置 2.6 秒顺位不自动推进',
    s1.phase === 'playing' && s1.turnIndex === s0.turnIndex && s1.version === s0.version,
    `v ${s0.version}→${s1.version}, turn ${s0.turnIndex}→${s1.turnIndex}`);
  const r = await act(a, b, { type: 'end_turn' });
  let s2 = await state(a, b);
  // 设计职能起手可能就超剩余缓冲，主动结束后要先弃牌才真正换人
  if (s2.discard) {
    const ids = (s2.you?.hand || []).slice(0, s2.discard.count).map(c => c.id);
    await act(a, b, { type: 'discard', cardIds: ids });
    s2 = await state(a, b);
  }
  check('T3 仅主动结束才换顺位', r.status === 200 && s2.turnIndex !== s1.turnIndex);
  check('T3 提示里不再出现秒数', !/剩余\s*\d+\s*秒/.test(JSON.stringify(s2.log)));
}

// T3b 负向：额度 > 0 时不会自动推进（推进只由额度归零触发，与静置时长无关）
{
  const b = tag();
  const { a, c } = await room2(b);
  const s0 = await state(a, b);
  // 兜底与复核驳回不能主动打出，取牌时必须排除，否则会拿 409 误判成「没推进」
  const playable = s0.you.hand.filter(x => !['shield', 'rebut'].includes(x.type));
  const card = playable.find(x => !['push', 'steal'].includes(x.type))
    || playable.find(x => x.type === 'heal')
    || playable[0];
  if (card) {
    const body = { type: 'play', cardId: card.id };
    if (['push', 'fire_push', 'thunder_push', 'steal', 'duel', 'teardown', 'expose', 'incident', 'suspend', 'chain'].includes(card.type)) body.targetId = c.playerId;
    if (card.type === 'chain') body.chainWith = a.playerId;   // 关联追责的另一名取自己
    const r = await act(a, b, body);
    const s1 = await state(a, b);
    check('T3b 额度 > 0 时不会自动推进',
      r.status === 200 && s1.phase === 'playing' && s1.playsLeft > 0 && s1.turnIndex === s0.turnIndex,
      `playsLeft=${s1.playsLeft}, turn ${s0.turnIndex}→${s1.turnIndex}`);
  } else {
    check('T3b 额度 > 0 时不会自动推进', false, '起手无可用条目');
  }
}

// A1 牌池 v2：旧牌 double / scatter 已删；任何一张牌都只扣 1 次额度（不再有净 +2 的牌）
{
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  check('A1 牌池已删 double / scatter',
    !Object.prototype.hasOwnProperty.call(cfg.DECK, 'double')
    && !Object.prototype.hasOwnProperty.call(cfg.DECK, 'scatter')
    && !Object.prototype.hasOwnProperty.call(cfg.TEXT.cards, 'double')
    && !Object.prototype.hasOwnProperty.call(cfg.TEXT.cards, 'scatter'));
  let ok = false, detail = '未构造出可安全打出的牌';
  for (let tries = 0; tries < 40 && !ok; tries++) {
    const b = tag();
    const { a, c } = await room2(b);
    const s0 = await state(a, b);
    // 配备（并行处置）会改写本顺位额度，追加需求 / 临时调用要看对象，都跳过
    const card = s0.you.hand.find(x => !['push', 'steal', 'rebut', 'equip'].includes(x.type));
    if (!card) continue;
    const before = s0.playsLeft;
    const r = await act(a, b, { type: 'play', cardId: card.id });
    if (r.status !== 200) continue;
    let s1 = await state(a, b);
    if (s1.pending) { await clearPending(b, s1, [a, c]); s1 = await state(a, b); }
    if (s1.phase !== 'playing') continue;
    ok = s1.playsLeft === before - 1 && s1.turnIndex === s0.turnIndex;
    detail = `${card.type}: before=${before} after=${s1.playsLeft}, turn ${s0.turnIndex}→${s1.turnIndex}`;
  }
  check('A1 单张牌只扣 1 次额度', ok, detail);
}

// A2 端到端：同一顺位可连打超过 2 张（原规则：除追加需求外不限次），turnIndex 不得自动变化
{
  let ok = false, detail = '未构造出同顺位连打 3 张的场景';
  for (let tries = 0; tries < 24 && !ok; tries++) {
    const b = tag();
    const { a, c } = await room2(b);
    let played = 0, sameTurn = true;
    for (let step = 0; step < 24; step++) {
      const s = await state(a, b);
      if (s.phase !== 'playing' || s.pending || s.discard) break;
      const cur = s.seats[s.turnIndex];
      const me = cur.id === a.playerId ? a : c;
      const sp = await state(me, b);
      if (!sp?.you || sp.seats[sp.turnIndex]?.id !== sp.you.id) break;
      const other = sp.seats.find(q => q.id !== sp.you.id && q.alive);
      // 只测「其余牌不限次」：追加需求与加急交办各限 1 次，留给 A3
      const card = sp.you.hand.find(x => !['push', 'wine', 'rebut'].includes(x.type)
        && (!['steal', 'duel', 'teardown', 'expose', 'incident'].includes(x.type) || !!other));
      if (!card) break;
      const body = { type: 'play', cardId: card.id };
      if (['steal', 'duel', 'teardown', 'expose', 'incident'].includes(card.type)) body.targetId = other.id;
      const r = await act(me, b, body);
      if (r.status !== 200) break;
      played++;
      let after = await state(a, b);
      if (after.pending) { await clearPending(b, after, [a, c]); after = await state(a, b); }
      if (after.phase !== 'playing' || after.turnIndex !== s.turnIndex) { sameTurn = false; break; }
    }
    if (played >= 3 && sameTurn) { ok = true; detail = `同顺位连打 ${played} 张，turnIndex 未变`; }
  }
  check('A2 同顺位可连打超过 2 张且不自动换人', ok, detail);
}

// A3 追加需求仍是每顺位 1 次：两张杀只能落下第一张（诸葛连弩不在册时）
{
  let ok = false, detail = '未构造出两张追加需求同时在手';
  for (let tries = 0; tries < 80 && !ok; tries++) {
    const b = tag();
    const { a, c } = await room2(b);
    const s0 = await state(a, b);
    if (s0.seats[s0.turnIndex]?.id !== a.playerId) { await act(a, b, { type: 'end_turn' }); continue; }
    const pushes = s0.you.hand.filter(x => x.type === 'push');
    if (pushes.length < 2 || s0.pushUnlimited) continue;
    const r1 = await act(a, b, { type: 'play', cardId: pushes[0].id, targetId: c.playerId });
    if (r1.status !== 200) continue;
    let s1 = await state(a, b);
    if (s1.pending) { await clearPending(b, s1, [a, c]); s1 = await state(a, b); }
    if (s1.phase !== 'playing') continue;
    const r2 = await act(a, b, { type: 'play', cardId: pushes[1].id, targetId: c.playerId });
    ok = r2.status === 409 && r2.json.error === 'PUSH_USED';
    detail = `第二次 ${r2.status}/${r2.json?.error}`;
  }
  check('A3 追加需求每顺位限 1 次（PUSH_USED）', ok, detail);
}

// T4 主动撤下：真实牌堆里打出一件配备，再自己撤下；重复撤下被拒
{
  let done = false;
  for (let tries = 0; tries < 24 && !done; tries++) {
    const b = tag();
    const { a } = await room2(b);
    const s = await state(a, b);
    const eq = s.you.hand.find(c => c.type === 'equip');
    if (!eq) continue;
    if ((await act(a, b, { type: 'play', cardId: eq.id })).status !== 200) continue;
    const s1 = await state(a, b);
    if (!s1.you.equip.length) continue;
    const key = s1.you.equip[0];
    const u = await act(a, b, { type: 'unequip', equip: key });
    const s2 = await state(a, b);
    check('T4 主动撤下在册配备', u.status === 200 && !s2.you.equip.includes(key));
    check('T4 撤下写进最近动态', s2.log.some(l => l.text.includes('主动撤下')));
    const again = await act(a, b, { type: 'unequip', equip: key });
    check('T4 重复撤下被拒', again.status === 409 && again.json.error === 'NO_SUCH_EQUIP');
    done = true;
  }
  check('T4 真实牌堆里能走通主动撤下', done);
}

// T5 临时调用：顺走一张待处置卡 / 一件在册配备，且对方数量减少
{
  let handDone = false;
  for (let tries = 0; tries < 30 && !handDone; tries++) {
    const b = tag();
    const { a, c } = await room2(b);
    const s = await state(a, b);
    const st = s.you.hand.find(x => x.type === 'steal');
    if (!st) continue;
    const target = s.seats.find(p => p.id === c.playerId);
    const before = (await state(c, b)).you.hand.length;
    const r = await act(a, b, { type: 'play', cardId: st.id, targetId: target.id, stealFrom: 'hand' });
    if (r.status === 200) { const pend = await state(a, b); if (pend.pending) await clearPending(b, pend, [a, c]); }
    const after = (await state(c, b)).you.hand.length;
    const mine = (await state(a, b));
    check('T5 可顺走他人一张待处置卡', r.status === 200 && after === before - 1,
      `before=${before} after=${after}`);
    check('T5 顺走写入最近动态', mine.log.some(l => l.text.includes('临时调用')));
    check('T5 顺走不泄露对方具体卡面', !Object.prototype.hasOwnProperty.call(target, 'role'));
    handDone = true;
  }
  check('T5 真实牌堆里能走通顺走手牌', handDone);

  let eqDone = false;
  for (let tries = 0; tries < 120 && !eqDone; tries++) {
    const b = tag();
    const { a, c } = await room2(b);
    const s = await state(a, b);
    const eq = s.you.hand.find(x => x.type === 'equip');
    if (!eq) continue;
    if ((await act(a, b, { type: 'play', cardId: eq.id })).status !== 200) continue;
    // 配备也可能被复核驳回挡在窗口里：先收束再结束顺位，否则 end_turn 吃 409 白跑一轮
    const afterEquip = await state(a, b);
    if (afterEquip?.pending) await clearPending(b, afterEquip, [a, c]);
    if ((await act(a, b, { type: 'end_turn' })).status !== 200) continue;
    // 主动结束可能先要求弃牌，弃完才轮到乙
    const afterEnd = await state(a, b);
    if (afterEnd?.discard) {
      await act(a, b, {
        type: 'discard',
        cardIds: (afterEnd.you?.hand || []).slice(0, afterEnd.discard.count).map(x => x.id)
      });
    }
    const sc = await state(c, b);
    const st = sc.you.hand.find(x => x.type === 'steal');
    if (!st) continue;
    const beforeA = (await state(a, b)).you.equip.length;
    const r = await act(c, b, { type: 'play', cardId: st.id, targetId: a.playerId, stealFrom: 'equip' });
    if (r.status === 200) { const pend = await state(c, b); if (pend.pending) await clearPending(b, pend, [a, c]); }
    const afterA = (await state(a, b)).you.equip.length;
    const afterC = (await state(c, b)).you.equip.length;
    check('T5 可顺走他人一件在册配备',
      r.status === 200 && beforeA === 1 && afterA === 0 && afterC === 1,
      `A ${beforeA}→${afterA}, C=${afterC}`);
    eqDone = true;
  }
  check('T5 真实牌堆里能走通顺走配备', eqDone);

  // T5c 负向：明确指定「在册配备」，但对方一件也没有时必须被拒，不能静默吞牌
  let negDone = false;
  for (let tries = 0; tries < 30 && !negDone; tries++) {
    const b = tag();
    const { a, c } = await room2(b);
    const s = await state(a, b);
    const st = s.you.hand.find(x => x.type === 'steal');
    if (!st) continue;
    const r = await act(a, b, { type: 'play', cardId: st.id, targetId: c.playerId, stealFrom: 'equip' });
    check('T5c 指定空配备范围被拒', r.status === 409 && r.json.error === 'NOTHING_TO_TAKE', `status=${r.status}`);
    negDone = true;
  }
  check('T5c 负向路径可构造', negDone);
}

// T6 v2：六种可主动打出的锦囊都能打出并结算（需求探讨 / 撤回排期 / 预算追加 / 团队复盘 / 当面复盘 / 线上事故）
{
  const hit = new Set();
  const kinds = ['duel', 'teardown', 'budget', 'retro', 'expose', 'incident'];
  for (let tries = 0; tries < 90 && hit.size < kinds.length; tries++) {
    const b = tag();
    const { a, c } = await room2(b);
    let s = await state(a, b);
    for (const t of kinds) {
      if (hit.has(t) || s.phase !== 'playing' || s.playsLeft <= 0) continue;
      if (s.pending) { await clearPending(b, s, [a, c]); s = await state(a, b); }
      const card = s.you.hand.find(x => x.type === t);
      if (!card) continue;
      const body = { type: 'play', cardId: card.id };
      if (['duel', 'teardown', 'expose', 'incident'].includes(t)) body.targetId = c.playerId;
      const r = await act(a, b, body);
      if (r.status === 200) hit.add(t);
      s = await state(a, b);
      if (s.pending) { await clearPending(b, s, [a, c]); s = await state(a, b); }
    }
  }
  check('T6 六种锦囊均可打出并结算', hit.size === kinds.length, `命中 ${[...hit].join(',')}`);
}

// T7 防一手同类型：60 次起手统计分布
{
  let total = 0, maxSameSum = 0, typeSum = 0, over3 = 0;
  for (let i = 0; i < 60; i++) {
    const b = tag();
    const { a } = await room2(b);
    const s = await state(a, b);
    const hand = s.you?.hand || [];
    if (hand.length < 2) continue;
    const counts = {};
    hand.forEach(c => { counts[c.type] = (counts[c.type] || 0) + 1; });
    const mx = Math.max(...Object.values(counts));
    total++;
    maxSameSum += mx;
    typeSum += Object.keys(counts).length;
    if (mx >= 4) over3++;
  }
  check('T7 60 次起手均有样本', total >= 55, `n=${total}`);
  check('T7 一手牌平均最大同类数 ≤ 2.3', maxSameSum / total <= 2.3, `avg=${(maxSameSum / total).toFixed(2)}`);
  check('T7 起手平均类型数 ≥ 3.0', typeSum / total >= 3.0, `avg=${(typeSum / total).toFixed(2)}`);
  check('T7 几乎不出现 4 张同类', over3 <= 2, `count=${over3}`);
}

// T8 动态栏玩家颜色元数据
{
  const b = tag();
  const { a } = await room2(b);
  const s = await state(a, b);
  const ids = new Set(s.seats.map(p => p.id));
  // 开局会清空上一局记录，本局只剩「取得当前顺位」等带发起者的条目，1 条即证明元数据存在
  check('T8 动态带 actorId', s.log.filter(l => l.actorId).length >= 1);
  check('T8 actorId 均指向在册协作者', s.log.every(l => !l.actorId || ids.has(l.actorId)));
  check('T8 系统记录保持中性（无 actorId）', s.log.some(l => !l.actorId));
}

// T9 静态自检：按钮位置、无计时残留、色板、禁用词
{
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');

  const head = (html.match(/<div class="head-actions">[\s\S]*?<\/div>/) || [''])[0];
  // 页面里现在有两处 .play-row（受击响应区块在前），要取带「提交处置」的那一行
  const play = [...html.matchAll(/<div class="play-row">[\s\S]*?<\/div>/g)]
    .map(m => m[0]).find(x => x.includes('id="btn-play"')) || '';
  check('T9 结束顺位紧邻提交处置', play.includes('id="btn-end"')
    && play.indexOf('id="btn-play"') < play.indexOf('id="btn-end"') && !head.includes('id="btn-end"'));
  check('T9 服务端无顺位时限残留', !/turnSec|turnEndsAt/.test(srv));
  check('T9 前端无顺位倒计时提示', !/turnEndsAt|turnSec|剩余 .*秒/.test(app));
  check('T9 配置里不再有 turnSec', !Object.prototype.hasOwnProperty.call(cfg.GAME, 'turnSec'));

  const light = (css.match(/:root \{[\s\S]*?\n\}/) || [''])[0];
  const dark = (css.match(/html\[data-theme="dark"\] \{[\s\S]*?\n\}/) || [''])[0];
  check('T9 浅深色各有 6 个字体色位', [1, 2, 3, 4, 5, 6].every(i => light.includes(`--lp-${i}:`) && dark.includes(`--lp-${i}:`)));
  check('T9 记录配色规则只用语义变量', !/\.arow\[data-tone[^\n]*#[0-9a-fA-F]{3,8}/.test(css));
  check('T9 配备与牌类配置齐备', Object.keys(cfg.TEXT.equips).length >= 6 && Object.keys(cfg.DECK).length >= 8);

  const htmlPart = (html.match(/<div class="join-row join-duty"[\s\S]*?<div class="join-sub"/) || [''])[0];
  const appUI = (app.match(/const UI_TEXT = \{[\s\S]*?\n\};/) || [''])[0];
  const appCard = (app.match(/const CARD = \{[\s\S]*?\n\};/) || [''])[0];
  const text = JSON.stringify(cfg.TEXT) + htmlPart + appUI + appCard;
  const banned = ['游戏', '玩家', '得分', '回合', '胜负', '关卡', '陪练', '练', '机器人', 'AI', '局'];
  const hitWords = banned.filter(w => text.includes(w));
  check('T9 新增界面文案零禁用词', hitWords.length === 0, hitWords.length ? '命中：' + hitWords.join(',') : '');
}

const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) { console.log('失败项：' + failed.map(r => r.name).join(' | ')); process.exit(1); }
