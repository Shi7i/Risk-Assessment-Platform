// 人机席位管理端到端回归：零依赖，服务需已在 8792 启动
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

// T1 单人不再自动补齐：等 5.6s 仍停留大厅且仅 1 席
{
  const a = await join('T1', tag());
  const s0 = await state(a);
  check('T1 单人进入大厅', s0.phase === 'lobby' && s0.seats.length === 1);
  check('T1 已移除自动补齐字段', !('botsEnabled' in s0) && !('soloTimerEndsAt' in s0));
  await sleep(5600);
  const s1 = await state(a);
  check('T1 5.6s 后仍为单人 lobby、0 补齐',
    s1.phase === 'lobby' && s1.seats.length === 1 && s1.seats.every(p => !p.bot),
    `phase=${s1.phase} seats=${s1.seats.length}`);
  globalThis.__t1 = a;
}

// T2 旧开关意图已移除
{
  const a = globalThis.__t1;
  const r = await act(a, { type: 'set_bots', enabled: true });
  check('T2 set_bots 意图已移除', r.status === 400 && r.json.error === 'BAD_INTENT', `${r.status}/${r.json.error}`);
}

// T3 房主手动添加 / 改名 / 选职位 / 移除
{
  const a = globalThis.__t1;
  const add = await act(a, { type: 'add_bot' });
  let s = await state(a);
  const bot = s.seats.find(p => p.bot);
  check('T3 添加人机', add.status === 200 && s.seats.length === 2 && !!bot);
  const ren = await act(a, { type: 'rename_bot', botId: bot.id, name: ' 测试人机 ' });
  s = await state(a);
  check('T3 改名成功并去空格', ren.status === 200 && s.seats.find(p => p.id === bot.id)?.name === '测试人机');
  const badRen = await act(a, { type: 'rename_bot', botId: bot.id, name: '   ' });
  check('T3 空名被拒', badRen.status === 400 && badRen.json.error === 'BAD_NAME');
  const duty = await act(a, { type: 'set_bot_duty', botId: bot.id, duty: 'design' });
  s = await state(a);
  check('T3 选择职位', duty.status === 200 && s.seats.find(p => p.id === bot.id)?.dutyChoice === 'design');
  const badDuty = await act(a, { type: 'set_bot_duty', botId: bot.id, duty: 'bogus' });
  check('T3 非法职位被拒', badDuty.status === 400 && badDuty.json.error === 'BAD_VALUE');
  const rm = await act(a, { type: 'remove_bot', botId: bot.id });
  s = await state(a);
  check('T3 移除人机', rm.status === 200 && s.seats.length === 1 && s.seats.every(p => !p.bot));
}

// T3b 房主离席后，剩余真人顺延为房主且不被前面的人机占据首位
{
  const b = tag();
  const host = await join('T3b-房主', b);
  await act(host, { type: 'add_bot' });
  const other = await join('T3b-协作者', b);
  await act(host, { type: 'leave' });
  const s = await state(other);
  check('T3b 房主离席后顺延给剩余真人并回到首位',
    s.hostId === other.playerId && s.seats[0]?.id === other.playerId && !s.seats[0]?.bot,
    `hostId=${s.hostId} first=${s.seats[0]?.id}/${s.seats[0]?.bot}`);
  const st = await act(other, { type: 'start' });
  check('T3b 新房主可开始评审', st.status === 200, `${st.status}/${st.json?.error || ''}`);
}

// T4 权限与目标校验
{
  const batch = tag();
  const host = await join('T4-1', batch);
  const other = await join('T4-2', batch);
  const add = await act(other, { type: 'add_bot' });
  check('T4 非房主被拒', add.status === 403 && add.json.error === 'NOT_HOST', `${add.status}/${add.json.error}`);
  await act(host, { type: 'add_bot' });
  const bot = (await state(host)).seats.find(p => p.bot);
  check('T4 非房主不能改名 / 移除',
    (await act(other, { type: 'rename_bot', botId: bot.id, name: 'x' })).status === 403
    && (await act(other, { type: 'remove_bot', botId: bot.id })).status === 403);
  const rmHuman = await act(host, { type: 'remove_bot', botId: other.playerId });
  check('T4 不能移除真人', rmHuman.status === 400 && rmHuman.json.error === 'BAD_TARGET');
}

// T5 playing 阶段管理被拒
{
  const batch = tag();
  const host = await join('T5', batch);
  await act(host, { type: 'add_bot' });
  const bot = (await state(host)).seats.find(p => p.bot);
  await act(host, { type: 'set_bot_duty', botId: bot.id, duty: 'dev' });
  const st = await act(host, { type: 'start' });
  const sp = await state(host);
  check('T5 单真人 + 手动人机可开局并保留职位',
    st.status === 200 && sp.phase === 'playing' && sp.seats.find(p => p.id === bot.id)?.duty === 'dev',
    `phase=${sp.phase} duty=${sp.seats.find(p => p.id === bot.id)?.duty}`);
  const r = await act(host, { type: 'add_bot' });
  check('T5 playing 阶段管理被拒', r.status === 409 && r.json.error === 'PHASE_MISMATCH', `${r.status}/${r.json.error}`);
}

// T6 静态自检：自动补齐配置 / 文案 / 前端代码已清理
{
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
  check('T6 配置已移除自动补齐字段与开关文案',
    !('soloDelaySec' in cfg.GAME) && !('soloBots' in cfg.GAME) && !('botsEnabled' in cfg.GAME)
    && !('bots' in cfg.TEXT));
  check('T6 前端已移除自动补齐逻辑与控件',
    !html.includes('input-bots') && !app.includes('renderBots') && !app.includes('tickBotCountdown')
    && !app.includes('BOT_TEXT') && !app.includes("type: 'set_bots'"));
}

const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) { console.log('失败项：' + failed.map(r => r.name).join(' | ')); process.exit(1); }
