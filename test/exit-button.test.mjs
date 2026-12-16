// 「立即返回 / 离开本批」回归：静态落位 / 六帧显隐 / 真实 leave 意图 / 本机清理 / 负向断言
// node test/exit-button.test.mjs    自动取空闲端口，不与 8792 等常驻服务冲突
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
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
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) return; } catch {}
    await sleep(100);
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
function qs(i) { return new URLSearchParams({ batchId: i.batchId, playerId: i.playerId, token: i.token }).toString(); }
async function state(i, batch) {
  const r = await fetch(`${BASE}/api/batches/${batch}/state?${qs(i)}`);
  return { status: r.status, state: r.ok ? (await r.json()).state : null };
}
async function act(i, batch, body) {
  const r = await fetch(`${BASE}/api/batches/${batch}/act?${qs(i)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, json: j, version: r.ok ? j.version : null };
}

// 最小 DOM / 存储 / 事件源桩：断言走真实 render() 与 onclick，不直接调内部函数
// liveApi=true 时把 /api/ 请求转发到临时服务，用来验证点击真的发出意图
function createHarness(seedIdent, liveApi = false) {
  const els = new Map();
  class El {
    constructor(id) {
      this.id = id; this.hidden = false; this.textContent = ''; this.innerHTML = '';
      this.value = ''; this.disabled = false; this.dataset = {};
      this.onclick = null; this.onchange = null;
    }
    querySelectorAll() { return []; }
    querySelector() { return null; }
  }
  const el = id => { if (!els.has(id)) els.set(id, new El(id)); return els.get(id); };
  const store = new Map();
  let removes = 0;
  if (seedIdent) store.set('lc-identity-v1', JSON.stringify(seedIdent));
  const localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => { if (store.has(k)) removes++; store.delete(k); }
  };
  let esCloses = 0;
  const streams = [];
  class EventSourceStub {
    constructor(url) { this.url = url; streams.push(this); }
    addEventListener() {}
    close() { esCloses++; this.closed = true; }
  }
  let seq = 0;
  const intervals = new Set(), cleared = new Set();
  const setIntervalStub = () => { const h = { id: ++seq }; intervals.add(h); return h; };
  const clearIntervalStub = h => { cleared.add(h); intervals.delete(h); };
  const fetches = [];
  // 配置请求不落地：挂起即可，避免异步微任务在断言之后改写界面
  const fetchStub = (url, options = {}) => {
    fetches.push({ url: String(url), options });
    if (liveApi && String(url).startsWith('/api/')) return fetch(BASE + url, options);
    return new Promise(() => {});
  };
  const documentStub = {
    documentElement: { dataset: { theme: 'light', disguise: 'off' } },
    getElementById: el, addEventListener() {}
  };
  const ctx = {
    console, document: documentStub, localStorage, EventSource: EventSourceStub,
    setInterval: setIntervalStub, clearInterval: clearIntervalStub, fetch: fetchStub,
    location: { origin: BASE, search: '', href: '' },
    navigator: { clipboard: { writeText: async () => {} } },
    Date, Math, JSON, URLSearchParams, encodeURIComponent, Promise, setTimeout, clearTimeout
  };
  vm.createContext(ctx);
  const src = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8') +
    '\n;globalThis.__h = { render, connect, getIdent: () => ident, getEs: () => es, getHb: () => hb };';
  vm.runInContext(src, ctx, { filename: 'app.js' });
  // 真实页面里按钮文案来自 HTML，桩里补上，避免把「文案没接线」误判成通过
  const markup = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  for (const id of ['btn-exit', 'btn-return']) {
    el(id).textContent = markup.match(new RegExp(`<button id="${id}"[^>]*>([^<]*)</button>`))?.[1] || '';
  }
  return {
    el, localStorage, fetches, streams, cleared, intervals, h: ctx.__h,
    esCloses: () => esCloses, removes: () => removes
  };
}

function seat(id, alive) {
  return {
    id, name: id, hp: alive ? 3 : 0, alive, handCount: 0, bot: false,
    duty: null, dutyChoice: null, equip: []
  };
}
function frame(phase, alive, opts = {}) {
  const { you = true, host = true, two = true, dutyChoice = null } = opts;
  const seats = two ? [seat('p1', alive), seat('p2', true)] : [seat('p1', alive)];
  return {
    batchId: 'WBTEST', version: 1, phase,
    turnIndex: two && !alive ? 1 : 0, playsLeft: 60,
    pushLeft: 1, pushUnlimited: false, wineLeft: 1,
    winner: null, serverTime: Date.now(),
    hostId: host ? 'p1' : 'p2',
    seats,
    you: you ? {
      id: 'p1', duty: null, dutyChoice, hp: alive ? 3 : 0,
      pushUsed: false, wineUsed: false,
      equip: [], handLimit: 5, hand: []
    } : null,
    log: []
  };
}

await waitReady();

// T1 静态落位：两枚按钮共用 .btn、首帧 hidden、顺序固定、零 CSS 新增
{
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
  const heads = html.match(/<div class="head-actions">([\s\S]*?)<\/div>/)?.[1] || '';
  const exitTag = heads.match(/<button id="btn-exit"([^>]*)>([^<]*)<\/button>/);
  const returnTag = heads.match(/<button id="btn-return"([^>]*)>([^<]*)<\/button>/);
  const startTag = html.match(/<button id="btn-start"([^>]*)>([^<]*)<\/button>/);
  const lobbyExitTag = html.match(/<button id="btn-exit-lobby"([^>]*)>([^<]*)<\/button>/);
  check('T1 #btn-exit 存在于 .head-actions', !!exitTag);
  check('T1 #btn-exit 文案仍为「离开本批」', !!exitTag && exitTag[2] === '离开本批');
  check('T1 #btn-exit 初始带 hidden', !!exitTag && /\bhidden\b/.test(exitTag[1]));
  check('T1 #btn-exit 复用普通 .btn、非 primary', !!exitTag && /class="btn"/.test(exitTag[1]) && !/primary/.test(exitTag[1]));
  check('T1 #btn-return 存在于 .head-actions', !!returnTag);
  check('T1 #btn-return 文案「立即返回」', !!returnTag && returnTag[2] === '立即返回');
  check('T1 #btn-return 初始带 hidden 且为普通 .btn',
    !!returnTag && /\bhidden\b/.test(returnTag[1]) && /class="btn"/.test(returnTag[1]) && !/primary/.test(returnTag[1]));
  check('T1 开始评审与登记页离开本批都在添加人机左侧',
    !!startTag && !!lobbyExitTag
    && html.indexOf('id="btn-start"') > html.indexOf('id="lobby"')
    && html.indexOf('id="btn-start"') < html.indexOf('id="btn-exit-lobby"')
    && html.indexOf('id="btn-exit-lobby"') < html.indexOf('id="btn-add-bot"'));
  check('T1 开始评审仍是 primary',
    !!startTag && /class="btn primary"/.test(startTag[1]) && startTag[2] === '开始评审');
  check('T1 顶部轨道不再放开始评审，仍保留 立即返回 → 离开本批 → 外观',
    !heads.includes('id="btn-start"')
    && heads.indexOf('id="btn-return"') < heads.indexOf('id="btn-exit"')
    && heads.indexOf('id="btn-exit"') < heads.indexOf('id="btn-theme"'));
  check('T1 登记页离开本批为普通 .btn、初始 hidden',
    !!lobbyExitTag && /class="btn"/.test(lobbyExitTag[1]) && !/primary/.test(lobbyExitTag[1])
    && /\bhidden\b/.test(lobbyExitTag[1]) && lobbyExitTag[2] === '离开本批');
  check('T1 #btn-newbatch 仍在登记区内',
    html.indexOf('id="btn-newbatch"') > html.indexOf('id="lobby"') &&
    html.indexOf('id="btn-newbatch"') < html.indexOf('<div id="board"'));
  check('T1 本批席位与邀请地址同卡片、默认隐藏',
    /id="lobby-batch"[^>]*\bhidden\b/.test(html)
    && !!html.match(/id="lobby-join"/)
    && html.indexOf('id="lobby-batch"') > html.indexOf('id="lobby-join"')
    && html.indexOf('id="lobby-batch"') > html.indexOf('id="duty-row"')
    && html.indexOf('id="lobby-seats"') > html.indexOf('id="lobby-batch"')
    && html.indexOf('id="invite-row"') > html.indexOf('id="lobby-batch"')
    && html.indexOf('id="invite-row"') < html.indexOf('<div id="codex"'));
  check('T1 本人席位行编辑不被人机绑定覆盖',
    app.includes("querySelectorAll('.seat-name[data-bot]')")
    && app.includes("querySelectorAll('.seat-duty[data-bot]')"));
}

// T2 六帧显隐：从 hidden=false 起跑，证明是 render() 每帧主动置位
let onSeatVisible = 0, offSeatVisible = 0;
{
  const batch = 'EX' + Math.random().toString(36).slice(2, 6).toUpperCase();
  const A = (await join('甲', batch)).json;
  const B = (await join('乙', batch)).json;
  const started = await act(A, batch, { type: 'start' });
  check('T2 临时服务两人局起局成功', started.status === 200, `status=${started.status}`);
  const live = await state(B, batch);
  check('T2 起局快照可读', live.status === 200 && live.state?.phase === 'playing');

  const h = createHarness({ batchId: batch, playerId: B.playerId, token: B.token, name: '乙' });
  h.el('input-name').value = '工位乙';
  h.el('input-batch').value = batch;
  const conclusion = '评审结论：p1 最后留在处置队列';
  const conclusionLog = [{ text: conclusion, at: Date.now(), actorId: null }];
  const frames = [
    ['lobby 已登记', frame('lobby', true), true, false],
    ['lobby 未登记', frame('lobby', true, { you: false }), true, true],
    ['playing 存活', frame('playing', true), false, true],
    ['playing 已退出', frame('playing', false), false, true],
    ['over 停留', Object.assign(frame('over', true), { winner: 'p1', log: conclusionLog }), false, true],
    ['over 后回 lobby', Object.assign(frame('lobby', true, { dutyChoice: 'design' }), { log: conclusionLog }), true, false]
  ];
  for (const [name, s, expectExitHidden, expectStartHidden] of frames) {
    h.el('btn-exit').hidden = false;
    h.el('btn-exit-lobby').hidden = false;
    h.el('btn-return').hidden = false;
    h.h.render(s);
    const exit = h.el('btn-exit'), lobbyExit = h.el('btn-exit-lobby'), ret = h.el('btn-return');
    const hasSeat = !!s.you;
    check(`T2 ${name}：exit.hidden=${expectExitHidden}`, exit.hidden === expectExitHidden, `实际 ${exit.hidden}`);
    check(`T2 ${name}：lobby exit.hidden=${s.phase === 'lobby' ? !hasSeat : true}`,
      lobbyExit.hidden === (s.phase === 'lobby' ? !hasSeat : true), `实际 ${lobbyExit.hidden}`);
    if (s.phase === 'lobby') {
      check(`T2 ${name}：进入表单.hidden=${hasSeat}`, h.el('lobby-join').hidden === hasSeat,
        `实际 ${h.el('lobby-join').hidden}`);
      const seatsHtml = h.el('lobby-seats').innerHTML;
      check(`T2 ${name}：本人在席位行内可编辑=${hasSeat}`,
        hasSeat
          ? seatsHtml.includes('id="self-name"') && seatsHtml.includes('id="self-duty"')
          : !seatsHtml.includes('id="self-name"'),
        seatsHtml.slice(0, 160));
    }
    check(`T2 ${name}：return.hidden=${s.phase === 'over' && hasSeat ? false : true}`,
      ret.hidden === !(s.phase === 'over' && hasSeat), `实际 ${ret.hidden}`);
    check(`T2 ${name}：start.hidden=${expectStartHidden}`, h.el('btn-start').hidden === expectStartHidden);
    const exitVisible = !exit.hidden || !lobbyExit.hidden;
    if (hasSeat) { if (exitVisible) onSeatVisible++; } else if (exitVisible) offSeatVisible++;
    if (s.phase === 'over') {
      check(`T2 ${name}：页头中性「评审已结束」`, h.el('phase-label').textContent === '评审已结束');
      check(`T2 ${name}：横幅收起且无倒计时`, h.el('notice').hidden === true && h.el('notice').textContent === '');
      check(`T2 ${name}：结论只在最近动态一处`,
        (h.el('activity').innerHTML.match(/评审结论：/g) || []).length === 1);
      check(`T2 ${name}：#btn-start 恒隐藏`, h.el('btn-start').hidden === true);
    }
    if (name === 'over 后回 lobby') {
      check('T2 回 lobby：工位名与批次号未被清空',
        h.el('input-name').value === '工位乙' && h.el('input-batch').value === batch);
      check('T2 回 lobby：职能意向回填', h.el('input-duty').value === 'design');
      check('T2 回 lobby：结论仍在 .arow 且只有一处',
        h.el('activity').innerHTML.includes(conclusion) &&
        (h.el('activity').innerHTML.match(/评审结论：/g) || []).length === 1);
    }
  }
}

// T3 点击：先发 leave 意图，成功后服务端席位释放 / 凭据失效 / 广播 +1 / 本机清理
{
  const batch = 'EX' + Math.random().toString(36).slice(2, 6).toUpperCase();
  const A = (await join('甲', batch)).json;
  const B = (await join('乙', batch)).json;
  await act(A, batch, { type: 'start' });
  const before = (await state(A, batch)).state;
  const h = createHarness({ batchId: batch, playerId: B.playerId, token: B.token, name: '乙' }, true);
  h.h.render(frame('playing', true));
  check('T3 点击前 exit 可见 / return 隐藏', h.el('btn-exit').hidden === false && h.el('btn-return').hidden === true);
  h.h.connect();
  const hbHandle = h.h.getHb();
  check('T3 SSE 与心跳已建立', !!h.h.getEs() && !!hbHandle);
  const fetchesBefore = h.fetches.length;
  await h.el('btn-exit').onclick();

  const actCalls = h.fetches.slice(fetchesBefore).filter(f => f.url.includes('/act?'));
  check('T3 点击发出 leave 意图', actCalls.length === 1 &&
    JSON.parse(actCalls[0].options.body).type === 'leave', `请求数=${actCalls.length}`);
  const afterA = (await state(A, batch)).state;
  check('T3 席位立即释放', afterA.seats.length === before.seats.length - 1 &&
    !afterA.seats.some(p => p.id === B.playerId));
  check('T3 广播版本号 +1', afterA.version === before.version + 1,
    `前=${before.version} 后=${afterA.version}`);
  check('T3 动态记录退出', afterA.log.some(l => l.text === `乙 退出评审` && l.actorId === B.playerId));
  const afterB = await state(B, batch);
  check('T3 旧凭据 state 失效', afterB.status === 401);
  check('T3 lc-identity-v1 已清除', h.localStorage.getItem('lc-identity-v1') === null && h.removes() >= 1);
  check('T3 内存 ident 已清空', h.h.getIdent() === null);
  check('T3 SSE 已断开', h.esCloses() >= 1 && h.h.getEs() === null,
    `closes=${h.esCloses()} es=${!!h.h.getEs()}`);
  check('T3 心跳已停止', h.cleared.has(hbHandle) && h.h.getHb() === null);
  check('T3 呈现登记区且两枚按钮隐藏',
    h.el('lobby').hidden === false && h.el('board').hidden === true &&
    h.el('btn-exit').hidden === true && h.el('btn-exit-lobby').hidden === true && h.el('btn-return').hidden === true);
  check('T3 顶部批次与状态复位',
    h.el('top-batch').textContent === '批次 —' && h.el('batch-label').textContent === '—'
    && h.el('phase-label').textContent === '待登记');

  const rejoin = await join('乙', batch);
  check('T3 离席后房间已回登记态，同批次可重新登记',
    rejoin.status === 200 && rejoin.json.playerId !== B.playerId && rejoin.json.token !== B.token,
    `status=${rejoin.status} err=${rejoin.json.error || ''}`);
  const afterRejoin = await state(A, batch);
  check('T3 重新登记作为新席位加入', afterRejoin.state?.seats.length === before.seats.length);

  // 失败路径：失效凭据点击 leave，不得清理本机
  const stale = createHarness({ batchId: batch, playerId: B.playerId, token: B.token, name: '乙' }, true);
  stale.h.render(frame('playing', true));
  stale.h.connect();
  const staleSb = stale.h.getEs();
  await stale.el('btn-exit').onclick();
  check('T3 失败不清理本机凭据', stale.localStorage.getItem('lc-identity-v1') !== null && stale.h.getIdent() !== null);
  check('T3 失败不断流、不回登记区', stale.esCloses() === 0 && stale.h.getEs() === staleSb && stale.el('lobby').hidden === true);
  check('T3 失败沿用既有提示', stale.el('notice').textContent.includes('处置未受理'));
}

// T4 负向断言
{
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const heads = html.match(/<div class="head-actions">([\s\S]*?)<\/div>/)?.[1] || '';
  const labels = ['btn-exit', 'btn-return'].map(id =>
    heads.match(new RegExp(`<button id="${id}"[^>]*>([^<]*)</button>`))?.[1] || '');
  const banned = ['游戏', '玩家', '得分', '回合', '胜负', '关卡', '局', '陪练', '练', 'AI', '机器人'];
  const hits = banned.filter(w => labels.join('').includes(w));
  check('T4 新增界面文案禁用词命中数 = 0', hits.length === 0, hits.join(','));
  const identity = /卡点人|执行人|角色已隐藏|角色为|评审角色|仅本人可见|身份/;
  check('T4 新增界面文案无隐藏维度字样', !identity.test(labels.join('')));

  const css = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
  const blocks = (css.replace(/\/\*[\s\S]*?\*\//g, '').match(/[^{}]+\{/g) || []).length;
  // 基线随样式演进更新（当前 193：UI 重设计 + 原名角标 + 新增 7 套主题）
  check('T4 CSS 规则数与基线一致（本轮无计划外新增）', blocks === 282, `规则块=${blocks} / 基线 282`);
  check('T4 无两枚按钮的专属 CSS', !/#btn-exit|#btn-return|\.exit-button/.test(css));

  check('T4 在场帧 exit 可见次数 = 5', onSeatVisible === 5, `可见=${onSeatVisible}`);
  check('T4 未登记帧 exit 可见次数 = 0', offSeatVisible === 0, `可见=${offSeatVisible}`);
  const app = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
  check('T4 旧判据 mySeat.alive === false 已清零', !/mySeat\.alive === false/.test(app));
  check('T4 前端不本地切阶段', !/phase\s*=\s*['"]lobby['"]/.test(app));
}

child.kill();
const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) { console.log('失败项：' + failed.map(r => r.name).join(' | ')); process.exit(1); }
