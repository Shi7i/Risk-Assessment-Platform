// 陪练开关端到端回归：零依赖，服务需已在 8792 启动
// node test/bots-switch.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BASE = process.env.BASE || 'http://127.0.0.1:8792';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const tag = () => 'B' + Math.random().toString(36).slice(2, 8).toUpperCase();
const results = [];

function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
}

async function join(name, batchId) {
  const r = await fetch(`${BASE}/api/join`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, batchId })
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`join failed ${r.status} ${JSON.stringify(j)}`);
  return { ...j, name };
}

function qs(i) {
  return new URLSearchParams({ batchId: i.batchId, playerId: i.playerId, token: i.token }).toString();
}

async function state(i) {
  const r = await fetch(`${BASE}/api/batches/${encodeURIComponent(i.batchId)}/state?${qs(i)}`);
  if (!r.ok) throw new Error(`state failed ${r.status}`);
  return (await r.json()).state;
}

async function act(i, body) {
  const r = await fetch(`${BASE}/api/batches/${encodeURIComponent(i.batchId)}/act?${qs(i)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + i.token },
    body: JSON.stringify(body)
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

const r0 = await fetch(`${BASE}/api/health`).catch(() => null);
if (!r0 || !r0.ok) { console.error('服务未启动：' + BASE); process.exit(1); }

// T1 默认启用：单人 5s 后 3 人进入 playing，且倒计时下发
{
  const a = await join('T1', tag());
  const s0 = await state(a);
  check('T1 默认启用', s0.botsEnabled === true && s0.phase === 'lobby');
  check('T1 倒计时已下发', s0.soloTimerEndsAt > s0.serverTime && s0.soloTimerEndsAt - s0.serverTime > 4000);
  await sleep(5600);
  const s1 = await state(a);
  check('T1 5s 后自动补齐', s1.phase === 'playing' && s1.seats.length === 3 && s1.seats.filter(p => p.bot).length === 2,
    `phase=${s1.phase} seats=${s1.seats.length}`);
  globalThis.__t1 = a;
}

// T2 停用：取消挂起计时，等 6s 仍单人 lobby，0 补齐
{
  const b = await join('T2', tag());
  const r = await act(b, { type: 'set_bots', enabled: false });
  check('T2 停用受理', r.status === 200);
  const s0 = await state(b);
  check('T2 计时已取消', s0.botsEnabled === false && s0.soloTimerEndsAt === 0);
  await sleep(6200);
  const s1 = await state(b);
  check('T2 6s 后仍停留 lobby 且无补齐', s1.phase === 'lobby' && s1.seats.length === 1,
    `phase=${s1.phase} seats=${s1.seats.length}`);
  globalThis.__t2 = b;
}

// T3 拨回启用：重挂全新完整 5s（3s 时不起局，5.6s 后起局）
{
  const b = globalThis.__t2;
  const r = await act(b, { type: 'set_bots', enabled: true });
  check('T3 拨回启用受理', r.status === 200);
  const s0 = await state(b);
  check('T3 重挂完整 5s', s0.soloTimerEndsAt - s0.serverTime > 4000,
    `remain=${s0.soloTimerEndsAt - s0.serverTime}ms`);
  await sleep(3000);
  const sMid = await state(b);
  check('T3 3s 时仍 lobby（不续残秒）', sMid.phase === 'lobby');
  await sleep(2700);
  const s1 = await state(b);
  check('T3 5.7s 后进入 playing', s1.phase === 'playing' && s1.seats.length === 3,
    `phase=${s1.phase} seats=${s1.seats.length}`);
}

// T4 非房主被拒 + 2 人 lobby 停留窗口 + 0 补齐
{
  const batch = tag();
  const c1 = await join('T4-1', batch);
  const c2 = await join('T4-2', batch);
  const r = await act(c2, { type: 'set_bots', enabled: false });
  check('T4 非房主被拒', r.status === 403 && r.json.error === 'NOT_HOST', `status=${r.status} err=${r.json.error}`);
  const s0 = await state(c1);
  check('T4 state 未被改写', s0.botsEnabled === true && s0.soloTimerEndsAt === 0);
  await sleep(5600);
  const s1 = await state(c1);
  check('T4 2 人 lobby 可停留且不补齐', s1.phase === 'lobby' && s1.seats.length === 2 && s1.seats.every(p => !p.bot),
    `phase=${s1.phase} seats=${s1.seats.length}`);
}

// T5 playing 阶段被拒
{
  const r = await act(globalThis.__t1, { type: 'set_bots', enabled: false });
  check('T5 playing 阶段被拒', r.status === 409 && r.json.error === 'PHASE_MISMATCH', `status=${r.status} err=${r.json.error}`);
  const rBad = await act(globalThis.__t1, { type: 'set_bots', enabled: 'false' });
  check('T5 非布尔值被拒', rBad.status === 400 || rBad.status === 409);
}

// T6 反复拨动幂等：至多一个计时器，只补齐一次
{
  const d = await join('T6', tag());
  for (const v of [false, true, false, true, false, true]) await act(d, { type: 'set_bots', enabled: v });
  const s0 = await state(d);
  check('T6 末态为启用且仅一个完整计时', s0.botsEnabled === true && s0.soloTimerEndsAt - s0.serverTime > 4000);
  await sleep(5600);
  const s1 = await state(d);
  check('T6 只补齐一次（3 人）', s1.phase === 'playing' && s1.seats.length === 3,
    `phase=${s1.phase} seats=${s1.seats.length}`);
}

// T7 新增文案零禁用词（config + HTML 新增片段 + app.js 默认值）
{
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
  const htmlPart = (html.match(/<div class="join-opt"[\s\S]*?<div class="join-sub"/) || [''])[0];
  const appPart = (app.match(/const BOT_TEXT = \{[\s\S]*?\n\};/) || [''])[0];
  const text = JSON.stringify(cfg.TEXT.bots) + cfg.TEXT.botBadge + htmlPart + appPart;
  const banned = ['游戏', '玩家', '得分', '回合', '胜负', '关卡', '陪练', '练', '机器人', 'AI', '局'];
  const hit = banned.filter(w => text.includes(w));
  check('T7 新增文案零禁用词', hit.length === 0, hit.length ? '命中：' + hit.join(',') : '');
  check('T7 四态文案齐备', ['readonly', 'crowded', 'locked', 'waitMain', 'waitSub', 'countdown'].every(k => cfg.TEXT.bots[k]));
}

const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) { console.log('失败项：' + failed.map(r => r.name).join(' | ')); process.exit(1); }
