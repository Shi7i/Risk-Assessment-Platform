// 工位职能 / 配备 / 常驻能力 端到端回归：服务需已在 8792 启动
// node test/duty-equip.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BASE = process.env.BASE || 'http://127.0.0.1:8792';
const tag = () => 'E' + Math.random().toString(36).slice(2, 8).toUpperCase();
const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
}
async function join(name, batch) {
  const r = await fetch(BASE + '/api/join', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, batchId: batch })
  });
  return r.json();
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

const health = await fetch(BASE + '/api/health').catch(() => null);
if (!health || !health.ok) { console.error('服务未启动：' + BASE); process.exit(1); }

// v2：三类窗口统一收束（兜底=放弃 / 需求探讨=认输 / 复核驳回=不处理），逐个尝试应答方
async function clearPending(b, s, ids) {
  const pd = s?.pending;
  if (!pd) return false;
  if (pd.kind === 'harvest') {
    const cardId = s.harvest?.pool?.[0]?.id;
    if (!cardId) return false;
    for (const i of ids) {
      if ((await act(i, b, { type: 'respond', action: 'pick', cardId })).status === 200) return true;
    }
    return false;
  }
  const body = pd.kind === 'duel' ? { type: 'respond', action: 'yield' }
    : pd.kind === 'rebut' ? { type: 'respond', action: 'pass' }
      : pd.kind === 'dying' ? { type: 'respond', action: 'pass' }
        : { type: 'respond', use: false };
  for (const i of ids) {
    if ((await act(i, b, body)).status === 200) return true;
  }
  return false;
}

// T1 4 人场次：职能非空且互不重复；状态下发不再有身份维度
{
  const b = tag();
  const ids = [];
  for (let k = 0; k < 4; k++) ids.push(await join('工位 ' + k, b));
  await act(ids[0], b, { type: 'start' });
  const s = await state(ids[0], b);
  const duties = s.seats.map(p => p.duty);
  check('T1 每人都有工位职能', duties.every(Boolean), duties.join(','));
  check('T1 4 人场次职能互不重复', new Set(duties).size === 4, `unique=${new Set(duties).size}`);
  check('T1 协作者对他人无身份字段', s.seats.every(p => !Object.prototype.hasOwnProperty.call(p, 'role')));
  check('T1 本人状态下发无身份字段', !Object.prototype.hasOwnProperty.call(s.you, 'role'));
  // 出牌张数不再设限：顺位初始只带「防跑飞硬上限」，不再有「每顺位 2 次」的规则额度
  check('T1 顺位额度为防跑飞上限而非固定次数', s.playsLeft > 2 && s.playsUsed === 0,
    `playsLeft=${s.playsLeft}`);
}

// T2 3 人 / 6 人局的分配规则
{
  const b3 = tag(), ids3 = [];
  for (let k = 0; k < 3; k++) ids3.push(await join('工位 ' + k, b3));
  await act(ids3[0], b3, { type: 'start' });
  const s3 = await state(ids3[0], b3);
  check('T2 3 人局职能非空且不重复', s3.seats.every(p => p.duty) && new Set(s3.seats.map(p => p.duty)).size === 3);

  const b6 = tag(), ids6 = [];
  for (let k = 0; k < 6; k++) ids6.push(await join('工位 ' + k, b6));
  await act(ids6[0], b6, { type: 'start' });
  const s6 = await state(ids6[0], b6);
  check('T2 6 人局每人都有职能（允许重复）', s6.seats.every(p => p.duty) && s6.seats.length === 6);
}

// T3–T6 多批次跑动：装备能打出、槽位不超 2、替换有记录、全程不变量成立
{
  let equipPlays = 0, maxEquip = 0, replacedLog = 0, overLimit = 0, badHp = 0, badHand = 0, noDuty = 0, badPlays = 0, leaked = 0, badPlaysSample = null;
  for (let round = 0; round < 14; round++) {
    const b = tag();
    const ids = [await join('工位 A', b), await join('工位 B', b)];
    await act(ids[0], b, { type: 'start' });
    let dropped = false;   // 每桌允许一次主动撤下，用于确定性覆盖"撤下有记录"
    // 配备出现与否随机，多跑几桌以稳定覆盖「槽满 2 件」的状态（撤下由上面的分支确定性触发）。
    for (let step = 0; step < 400; step++) {
      const s = await state(ids[0], b);
      if (s.phase !== 'playing') break;
      if (s.pending) { await clearPending(b, s, ids); continue; }
      if (s.discard) {
        const who = ids.find(i => i.playerId === s.discard.playerId) || ids[0];
        const sw = await state(who, b);
        const hand = sw.you?.hand || [];
        // 本用例要验证装备替换，弃牌时尽量留住装备，先弃别的
        const keep = hand.filter(x => x.type !== 'equip');
        const pool = keep.length >= s.discard.count ? keep : hand;
        await act(who, b, {
          type: 'discard',
          cardIds: pool.slice(0, s.discard.count).map(x => x.id)
        });
        continue;
      }
      for (const p of s.seats) {
        if (p.hp > (p.maxHp || 3)) badHp++;
        if (p.handCount < 0) badHand++;
        if (!p.duty) noDuty++;
      }
      // 出牌张数不设限后，playsLeft 只剩「防跑飞上限余量」：开局满值、随处置递减、永不为负。
      // 上界用 60（config 的 maxPlaysPerTurn）+ 缓冲，下界 0。
      if (s.playsLeft < 0 || s.playsLeft > 60) { badPlays++; if (!badPlaysSample) badPlaysSample = { v: s.playsLeft, turn: s.seats[s.turnIndex]?.name, eq: s.seats[s.turnIndex]?.equip, unlimited: s.pushUnlimited }; }
      if (s.seats.some(p => Object.prototype.hasOwnProperty.call(p, 'role'))) leaked++;
      if (s.seats.some(l => l.text?.includes('已撤下') || l.text?.includes('替换'))) { /* log 在 state 里 */ }
      // 撤下的日志文案是「主动撤下」；替换是「…已撤下，由新配备替换」；两者都算撤下记录
      for (const l of s.log) {
        if (l.text.includes('已撤下') || l.text.includes('替换') || l.text.includes('主动撤下')) replacedLog++;
      }

      const cur = s.seats[s.turnIndex];
      const me = ids.find(i => i.playerId === cur.id) || ids[0];
      const sp = await state(me, b);
      const eqLen = (sp.you?.equip || []).length;
      maxEquip = Math.max(maxEquip, eqLen);
      // 「替换 / 撤下有记录」的两个来源里，撤下可确定性触发：只要有 1 件在册就主动撤下。
      // 只靠随机凑到第 3 张配备牌才会写"替换"，单桌概率过低，无法稳定覆盖。
      if (!dropped && eqLen >= 1) {
        const r = await act(me, b, { type: 'unequip', equip: sp.you.equip[0] });
        if (r.status === 200) { dropped = true; continue; }
      }
      if (eqLen > 2) overLimit++;
      const target = sp.seats.find(x => x.id !== cur.id && x.alive);
      const eq = sp.you?.hand?.find(c => c.type === 'equip');
      const push = sp.you?.hand?.find(c => c.type === 'push');
      const any = sp.you?.hand?.[0];
      if (sp.playsLeft > 0 && eq) {
        const r = await act(me, b, { type: 'play', cardId: eq.id });
        if (r.status === 200) equipPlays++;
      } else if (sp.playsLeft > 0 && push && target) {
        await act(me, b, { type: 'play', cardId: push.id, targetId: target.id });
      } else if (sp.playsLeft > 0 && any) {
        const body = { type: 'play', cardId: any.id };
        if (any.type === 'push' && target) body.targetId = target.id;
        await act(me, b, body);
      } else {
        // 额度归零已由服务端自动推进，不再对旧顺位发 end_turn（会得到 409 空转）；
        // 仅当顺位仍归属当前协作者、且只是无牌可出时才主动收尾
        const fresh = await state(ids[0], b);
        if (fresh.phase === 'playing' && fresh.seats[fresh.turnIndex]?.id === me.playerId) {
          await act(me, b, { type: 'end_turn' });
        }
      }
    }
  }
  check('T3 配备卡可打出', equipPlays >= 3, `打出 ${equipPlays} 次`);
  check('T4 在册配备恒不超 2 件（负向）', overLimit === 0, `max=${maxEquip}`);
  check('T5 替换 / 撤下有记录', replacedLog > 0, `记录 ${replacedLog} 条`);
  check('T6 缓冲恒不超各自上限（负向，行政 4 点）', badHp === 0, `越界 ${badHp}`);
  check('T6 待处置卡数量恒非负（负向）', badHand === 0, `越界 ${badHand}`);
  check('T6 职能恒非空（负向）', noDuty === 0, `缺失 ${noDuty}`);
  check('T6 顺位额度恒在 0–60（负向）', badPlays === 0, `越界 ${badPlays} 样本=${JSON.stringify(badPlaysSample)}`);
  check('T6 身份字段零下发（负向）', leaked === 0, `下发 ${leaked}`);
}

// T7 文案与样式静态自检
{
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const app = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
  const uiPart = (app.match(/const UI_TEXT = \{[\s\S]*?\n\};/) || [''])[0];
  const text = JSON.stringify(cfg.TEXT) + uiPart;
  const banned = ['游戏', '玩家', '得分', '回合', '胜负', '关卡', '陪练', '练', '机器人', 'AI', '局'];
  const hit = banned.filter(w => text.includes(w));
  check('T7 新增文案零禁用词', hit.length === 0, hit.length ? '命中：' + hit.join(',') : '');
  const newCss = (css.match(/\/\* 工位职能[\s\S]*?\.hint \{/) || [''])[0];
  check('T7 新增 CSS 无硬编码色值 / 动效', !/#hex|#[0-9a-fA-F]{3,8}\b|transition|animation/.test(newCss));
  check('T7 职能与配备配置齐备', Object.keys(cfg.TEXT.roles).length === 4 && Object.keys(cfg.TEXT.equips).length >= 6);
  check('T7 牌类配置齐备', Object.keys(cfg.DECK).length >= 8 && Object.keys(cfg.TEXT.cards).length >= 8);
}

const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) { console.log('失败项：' + failed.map(r => r.name).join(' | ')); process.exit(1); }
