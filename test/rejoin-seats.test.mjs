// 座位复用 / 失联回收 / 房主顺延回归：自带一个 8793 临时服务，TTL 压到 2 秒
// node test/rejoin-seats.test.mjs
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.LC_TEST_PORT) || 8793;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];

function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
}

const child = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, LC_PORT: String(PORT), LC_SEAT_TTL_SEC: '2' },
  stdio: ['ignore', 'pipe', 'pipe']
});
let childLog = '';
child.stdout.on('data', d => { childLog += d; });
child.stderr.on('data', d => { childLog += d; });
process.on('exit', () => { try { child.kill(); } catch {} });

async function waitReady() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) return; } catch {}
    await sleep(120);
  }
  throw new Error('临时服务未就绪：' + childLog);
}

async function join(name, batch, ident) {
  const body = { name, batchId: batch };
  if (ident) { body.playerId = ident.playerId; body.token = ident.token; }
  const r = await fetch(BASE + '/api/join', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
function qs(i, batch) { return new URLSearchParams({ batchId: batch, playerId: i.playerId, token: i.token }).toString(); }
async function state(i, batch) {
  const r = await fetch(`${BASE}/api/batches/${batch}/state?${qs(i, batch)}`);
  return { status: r.status, state: r.ok ? (await r.json()).state : null };
}
async function act(i, batch, body) {
  const r = await fetch(`${BASE}/api/batches/${batch}/act?${qs(i, batch)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
async function hb(i, batch) {
  await fetch(`${BASE}/api/batches/${batch}/heartbeat?${qs(i, batch)}`, { method: 'POST' }).catch(() => {});
}

await waitReady();

// T1 同一身份反复「进入」不新增座位（修复 loadIdentity 未调用 + 服务端凭据复用）
{
  const b = 'R1' + Math.random().toString(36).slice(2, 6).toUpperCase();
  const first = await join('甲', b);
  check('T1 首次登记成功', first.status === 200);
  const i = first.json;
  let allResumed = true;
  for (let k = 0; k < 5; k++) {
    const r = await join('甲', b, i);
    if (r.status !== 200 || r.json.resumed !== true || r.json.playerId !== i.playerId) allResumed = false;
  }
  check('T1 重复进入均复用原座位', allResumed);
  const s = await state(i, b);
  check('T1 房间仍只有 1 个座位', s.state?.seats.length === 1, `seats=${s.state?.seats.length}`);
}

// T2 满员时先回收失联登记，再判满（用户遇到的 ROOM_FULL）
{
  const b = 'R2' + Math.random().toString(36).slice(2, 6).toUpperCase();
  const ids = [];
  for (let k = 0; k < 6; k++) ids.push(await join('登记' + k, b));
  check('T2 前 6 人登记成功', ids.every(r => r.status === 200));
  const full = await join('第七人', b);
  check('T2 第 7 人判满', full.status === 409 && full.json.error === 'ROOM_FULL', `status=${full.status}`);
  await sleep(2400);
  const again = await join('第七人', b);
  check('T2 失联释放后可进入', again.status === 200, `status=${again.status} err=${again.json.error || ''}`);
  const s = await state(again.json, b);
  check('T2 释放后房间只剩新登记 1 人', s.state?.seats.length === 1, `seats=${s.state?.seats.length}`);
  check('T2 动态里有释放记录', (s.state?.log || []).some(l => l.text.includes('已释放')));
}

// T3 房主失联后顺延，剩下的人能真正起局（回应「是不是两个人不行」）
{
  const b = 'R3' + Math.random().toString(36).slice(2, 6).toUpperCase();
  const A = (await join('甲', b)).json;
  const B = (await join('乙', b)).json;
  const C = (await join('丙', b)).json;
  for (let k = 0; k < 6; k++) { await hb(B, b); await hb(C, b); await sleep(450); } // A 故意不发心跳
  const sB = await state(B, b);
  check('T3 房主失联后顺延给在场首位', sB.state?.hostId === B.playerId, `hostId=${sB.state?.hostId}`);
  check('T3 只剩 2 位在场协作者', sB.state?.seats.length === 2, `seats=${sB.state?.seats.length}`);
  const sA = await state(A, b);
  check('T3 失联者凭据已失效', sA.status === 401);
  const r = await act(B, b, { type: 'start' });
  check('T3 新房主可开始评审', r.status === 200, `status=${r.status} err=${r.json.error || ''}`);
  const s2 = await state(B, b);
  check('T3 两人局成功进入评审中', s2.state?.phase === 'playing', `phase=${s2.state?.phase}`);
}

// T4 房主失联只剩人机时房间回收，新进入者不继承旧人机、直接成为首位房主
{
  const b = 'R4' + Math.random().toString(36).slice(2, 6).toUpperCase();
  const A = (await join('甲', b)).json;
  await act(A, b, { type: 'add_bot' });
  await sleep(2600);
  const B = (await join('乙', b)).json;
  const sB = await state(B, b);
  check('T4 人机空壳房间被回收，新进入者成为首位房主',
    sB.state?.seats.length === 1 && sB.state?.hostId === B.playerId && !sB.state?.seats[0]?.bot,
    `seats=${sB.state?.seats.length} host=${sB.state?.hostId} firstBot=${sB.state?.seats[0]?.bot}`);
}

child.kill();
const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) { console.log('失败项：' + failed.map(r => r.name).join(' | ')); process.exit(1); }
