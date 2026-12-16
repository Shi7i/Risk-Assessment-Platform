// 官网规则对齐锁定：复核驳回（原型无懈可击）三处机制的结构断言 + 服务健康检查
//   R1 连锁：驳回可被再驳回，层数奇偶裁定最终归属
//   R2 群体锦囊 / 增益锦囊：一人一份，一张驳回只抵一名目标
//   R3 延时锦囊：打出时不开窗，判定时才驳回
// 端到端行为由 deck-v2 的 V4 系列动态用例覆盖；本文件锁定实现结构，防止回归漂移。
// 自带临时端口：node test/rebut-rules.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
}

const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const rules = fs.readFileSync(path.join(ROOT, 'docs/规则-v1.md'), 'utf8');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));

// ---------- R0 配置不变量：驳回仍是锦囊，文案键数不变 ----------
check('R0 驳回牌仍在牌池', Object.prototype.hasOwnProperty.call(cfg.DECK, 'rebut'));
check('R0 TEXT.response 仍为 38 键', Object.keys(cfg.TEXT.response).length === 38,
  `keys=${Object.keys(cfg.TEXT.response).length}`);

// ---------- R1 连锁：集合、层数奇偶、重开窗、发起方排除 ----------
{
  const m = src.match(/const REBUTTABLE = new Set\(\[([^\]]*)\]\)/);
  const set = m ? [...m[1].matchAll(/'(\w+)'/g)].map(x => x[1]) : [];
  check('R1 单体驳回集合仅含 6 种锦囊',
    ['duel', 'teardown', 'steal', 'budget', 'expose', 'chain'].every(t => set.includes(t)) && set.length === 6,
    set.join(','));
  check('R1 延时/群体/增益牌不走单体驳回集合',
    !set.some(t => ['suspend', 'incident', 'query', 'sweep', 'retro', 'harvest'].includes(t)));
  check('R1 连锁层数奇偶裁定（奇数层抵消 / 偶数层恢复）',
    /const negated = stack % 2 === 1/.test(src) && /rebutStack: 0/.test(src));
  check('R1 驳回后重开窗续链（rebutStack 递增）',
    /pd\.rebutStack = next/.test(src) && /more\.length\)/.test(src));
  check('R1 人群判据单一来源：受益者本人与上一层出过驳回的人都不可应，资源统筹允许发起方驳回他人，其余第二层起可反无懈',
    /function rebutParties\(room, pd\)/.test(src)
    && /q\.id !== beneficiary && q\.id !== pd\.lastActor/.test(src)
    && /const beneficiary = !stack && GROUP_BUFF\.has\(pd\.cardType\)/.test(src)
    && /\(pd\.scope === 'harvest' \|\| stack > 0 \|\| q\.id !== pd\.attackerId\)/.test(src));
  check('R1 响应入口按同一人群判据拒绝无关玩家（堵掉发起方自驳自家锦囊）',
    /if \(!rebutParties\(room, pd\)\.some\(q => q\.id === p\.id\)\) return \{ status: 403, error: 'NOT_HOLDER' \}/.test(src));
  check('R1 开窗 / 响应 / 下发 / 人机四处不再各写一份持驳回过滤',
    (src.match(/rebutParties\(room, pd\)/g) || []).length >= 6
    && !/x\.id !== attacker\.id && x\.hand\.some\(c => c\.type === 'rebut'\)/.test(src));
}

// ---------- R2 一人一份：群体与增益各自的 scope 分派 ----------
{
  check('R2 群体一人一份：mass scope → 抵消则跳过该目标、队列继续',
    /pd\.scope === 'mass'/.test(src) && /function advanceMass/.test(src) && /function startMassCheck/.test(src));
  check('R2 增益一人一份：group scope → 抵消则跳过该目标、其余受益',
    /pd\.scope === 'group'/.test(src) && /function startGroupBuff/.test(src)
      && /function advanceGroupBuff/.test(src) && /function applyGroupBuffOne/.test(src));
  check('R2 两份集合齐备（harvest/retro 增益，query/sweep 群体）',
    /const GROUP_BUFF = new Set\(\['harvest', 'retro'\]\)/.test(src)
      && /t === 'query' \|\| t === 'sweep'/.test(src));
  check('R2 单体 scope=card，抵消则整张不生效',
    /scope: 'card'/.test(src) && /本次未生效/.test(src));
}

// ---------- R3 延时判定时驳回 ----------
{
  check('R3 延时集合齐备（suspend/incident）',
    /const DELAY_TRICK = new Set\(\['suspend', 'incident', 'cutoff'\]\)/.test(src));
  check('R3 打出时不开窗（延时牌不在单体驳回集合，走独立 resolveCard 分支）',
    /t === 'incident'/.test(src) && /t === 'suspend'/.test(src)
      && /target\.incidentFrom = p\.id/.test(src) && /target\.suspendFrom = p\.id/.test(src));
  check('R3 顺位开始进延时判定区（beginTurn → enterDelayStage）',
    /function beginTurn[\s\S]{0,160}enterDelayStage\(room, me\)/.test(src)
      && /scope: 'delay'/.test(src));
  check('R3 判定时驳回：清标记 + 跳过本次判定',
    /function afterDelayRebut/.test(src) && /me\.incident = false; me\.incidentFrom = null/.test(src)
      && /me\.suspended = false; me\.suspendFrom = null/.test(src));
}

// ---------- R4 文档口径同步 ----------
{
  check('R4 文档写明「连锁 / 一人一份 / 判定时驳回」',
    /连锁/.test(rules) && /一人一份/.test(rules) && /判定时/.test(rules));
  check('R4 文档已清除旧口径（不支持连锁 / 整张作废）',
    !/不支持连锁/.test(rules) && !/整张作废/.test(rules));
}

// ---------- R5 一份一窗的可见性与关联追责两名对象 ----------
{
  const app = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  check('R5 pending 下发 scope / affects / stack / canRebut，前端不复制判据',
    /scope: room\.pending\.scope/.test(src) && /affects: room\.pending\.affects/.test(src)
    && /stack: room\.pending\.kind === 'rebut'/.test(src) && /canRebut: room\.pending\.kind === 'rebut'/.test(src));
  check('R5 四个开窗点都带 affects（这份作用在谁身上）',
    (src.match(/affects: /g) || []).length >= 4);
  check('R5 等待句同样带牌名与作用对象', /rebutWait[\s\S]{0,40}这一份待复核/.test(app) && /\{c\}[\s\S]{0,40}\{t\}/.test(app));
  check('R5 pending 另下发 byId（上一张复核驳回是谁打的）',
    /byId: room\.pending\.kind === 'rebut'/.test(src));
  check('R5 驳回问句带牌名与作用对象',
    /rebutAsk: '\{a\} 的「\{c\}」这一份将对 \{t\} 生效/.test(app)
    && /c: pendCardName/.test(app) && /t: pAffects\?\.name/.test(app));
  check('R5 连锁问句改为动作导向：点名上一张是谁、说清当前是抵消还是恢复，不再只报层数',
    /rebutChainNegated: '\{by\} 已用复核驳回抵消 \{t\} 的这份「\{c\}」/.test(app)
    && /rebutChainRestored: '\{by\} 无懈掉了上一张驳回/.test(app)
    && /pd\.stack % 2 \? UI_TEXT\.response\.rebutChainNegated : UI_TEXT\.response\.rebutChainRestored/.test(app)
    && !/\{turn\}/.test(app));
  check('R5 关联追责需两名互不相同的角色（服务端校验 chainWith）',
    /if \(card\.type === 'chain'\) \{[\s\S]{0,200}second\.id === target\.id[\s\S]{0,60}BAD_TARGET/.test(src)
    && /linkPair\(room, target, other\)/.test(src) && !/linkPair\(room, p, target\)/.test(src));
  check('R5 前端出牌带 chainWith 且两名不同才可提交',
    /body\.chainWith = \$\('chain2-select'\)\.value/.test(app)
    && /\$\('chain2-select'\)\.value !== \$\('target-select'\)\.value/.test(app)
    && /id="chain2-select"/.test(html));
  check('R5 传导后只解除本对（不再全场清空关联）',
    /breakChain\(room, target\);\s*breakChain\(room, linked\)/.test(src) && !/clearChains\(/.test(src));
  check('R5 人机在驳回窗里不抢真人表态机会',
    /if \(!use && parties\.some\(q => !q\.bot\)\) return;/.test(src));
}

// ---------- 服务健康：确保改动后的 server.js 能正常启动 ----------
const idlePort = await new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.on('error', reject);
  probe.listen(0, '127.0.0.1', () => { const p = probe.address().port; probe.close(() => resolve(p)); });
});
const PORT = Number(process.env.LC_TEST_PORT) || idlePort;
const child = spawn(process.execPath, ['server.js'], {
  cwd: ROOT, env: { ...process.env, LC_PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe']
});
let childLog = '';
child.stdout.on('data', d => { childLog += d; });
child.stderr.on('data', d => { childLog += d; });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let healthy = false, healthBody = '';
for (let i = 0; i < 100; i++) {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/health`);
    if (r.ok) { healthy = true; healthBody = await r.text(); break; }
  } catch {}
  await sleep(80);
}
check('服务可启动且 /api/health 正常', healthy, healthBody || childLog.slice(0, 120));
try { child.kill(); } catch {}

const pass = results.filter(r => r.ok).length;
console.log(`\n${pass}/${results.length} 通过`);
if (pass < results.length) console.log('失败项：' + results.filter(r => !r.ok).map(r => r.name).join('、'));
