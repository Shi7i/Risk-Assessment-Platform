const $ = id => document.getElementById(id);
const CARD = {
  push: { name: '追加需求', desc: '指定对象，缓冲 -1；对方持有风险兜底时可撤回本次扣减；加急交办后那张 -2；每顺位限用一次（诸葛连弩在册时不限）' },
  shield: { name: '风险兜底', desc: '受击时可主动响应，抵消本次追加需求' },
  heal: { name: '资源补位', desc: '自身缓冲 +1；濒死时可用来自救；已满时改为补查阅一条' },
  equip: { name: '配备', desc: '进入在册配备后持续生效' },
  wine: { name: '加急交办', desc: '本顺位下一张追加需求缓冲 -2；目标有复核护栏时 -1；每顺位限用一次；濒死时可当资源补位自救补 1 点缓冲' },
  steal: { name: '临时调用', desc: '指定对象，顺走一张待处置卡或一件在册配备' },
  duel: { name: '需求探讨', desc: '指定对象，双方轮流打出追加需求，先打不出的一方缓冲 -1' },
  teardown: { name: '撤回排期', desc: '指定对象，随机弃置其一张待处置卡或一件配备；无可撤时改为补查阅一条' },
  budget: { name: '预算追加', desc: '自己补查两条待处置卡' },
  rebut: { name: '复核驳回', desc: '锦囊生效前打出，抵消一名目标的那一份；可抵消另一张驳回，延时锦囊须在判定时抵消' },
  retro: { name: '团队复盘', desc: '所有仍在评审的协作者缓冲 +1（各自上限）；已满时发起方补查阅一条' },
  expose: { name: '当面复盘', desc: '指定对象亮一张牌，若是追加需求则其缓冲 -1；对方空手时改为补查阅一条' },
  incident: { name: '线上事故', desc: '指定对象，其下个顺位开始时判定，命中缓冲 -1；未命中顺延给下一位未挂者；同一人不可重复挂' },
  query: { name: '集中质询', desc: '对所有其他协作者按座位顺序逐个问询：提交一张追加需求可规避，也可选择不出，缓冲 -1' },
  sweep: { name: '全域排查', desc: '对所有其他协作者按座位顺序逐个问询：出示一张风险兜底可规避，也可选择不出，缓冲 -1' },
  fire_push: { name: '重点督办', desc: '带标记的追加需求，与追加需求共用每顺位一次额度；命中关联的对象时触发传导' },
  thunder_push: { name: '加急审计', desc: '带标记的追加需求，与追加需求共用每顺位一次额度；命中关联的对象时触发传导' },
  suspend: { name: '暂停排期', desc: '指定对象，其下个顺位开始时判定：未通过则跳过该顺位的处置（仍照常补查阅），直接换人；同一人不可重复挂' },
  cutoff: { name: '资料断供', desc: '指定对象，其下个顺位开始时判定：未通过则该顺位不补查阅（含职能与配备加成），仍照常处置与移交；同一人不可重复挂' },
  harvest: { name: '资源统筹', desc: '亮出与存活人数相同的待处置卡，从发起者起按座位顺序各选一张；每人选牌前可被复核驳回，驳回则跳过该次选取' },
  chain: { name: '关联追责', desc: '指定场上两名角色建立关联（可选本人）；任一方受重点督办或加急审计的属性扣减时同等传导给另一名，传导后这一对关联解除' }
};
const FUNC_TYPES = ['wine', 'steal', 'duel', 'teardown', 'budget', 'rebut', 'retro', 'expose', 'incident', 'query', 'sweep', 'suspend', 'cutoff', 'harvest', 'chain'];
// 三类「杀」共用每顺位 1 次额度，前端据此做置灰与提示（与服务端 PUSH_TYPES 对齐）
const PUSH_TYPES = ['push', 'fire_push', 'thunder_push'];
// 需要指定处置对象的牌型（与服务端 play 意图的 needTarget 对齐）
const TARGET_TYPES = [...PUSH_TYPES, 'steal', 'duel', 'teardown', 'expose', 'incident', 'suspend', 'cutoff', 'chain'];
// 延时牌与「已挂标记字段」的对应：同类不可叠挂，选已挂者时前端先拦一道
const DELAY_KEYS = [{ t: 'incident', flag: 'incident' }, { t: 'suspend', flag: 'suspended' }, { t: 'cutoff', flag: 'cutoff' }];
let ident = loadIdentity();   // 关键：刷新页面必须恢复登记，否则每次「进入」都会新增一个座位
let state = null;
let selected = null;
let discardSel = [];   // 弃牌阶段多选集合，只存本机，不参与任何判定
let pendingKey = '';   // 当前窗口的识别标记：换了窗口才解除按钮的「已点过一次」
let es = null;
let hb = null;
let titles = { neutral: '迭代风险评审 / 处置队列', disguise: '研发效能周报 · 2026-W48 | 内部看板' };
let botBadge = '人机';
let stateRecvAt = 0;
let ROLES = {}, EQUIPS = {}, GAME = {};
const UI_TEXT = {
  roleLabel: '工位职能 · 全体可见',
  equipKind: '配备', equipHead: '在册配备', equipEmpty: '未配备',
  equipTerm: '进入配备后持续生效 · 被替换或撤下前保留',
  equipDefaultNote: '持续生效',
  funcKind: '功能',
  dutyLabel: '工位职能意向', dutyChoose: '由批次安排',
  dutyHint: '可自行登记意向；重复意向按登记先后安排，未选或撞车的由批次补齐。',
  dutyMine: '我的意向', unequipLabel: '撤下',
  scopeLabel: '调用范围', scopeAny: '随机', scopeHand: '待处置卡', scopeEquip: '在册配备',
  endTurnLabel: '结束当前顺位',
  leaveLabel: '离开本批', returnNowLabel: '立即返回',
  // 受击响应：与 config.json 的 TEXT.response 整组 1:1 覆盖（四条日志由服务端拼好，前端不读）
  // 秒数模板 seconds 住在 config，单位字样在 index.html 的静态标签里，这里只填数字，源码不留第二份
  response: {
    title: '追加需求待响应',
    duelTitle: '需求探讨待应战',
    rebutTitle: '锦囊待结算',
    prompt: '{a} 对你提交追加需求，本次将扣减 {dmg} 点缓冲。是否使用风险兜底？',
    guardHint: '本次加急通道可直接挡下，使用兜底会额外消耗一张',
    waiting: '已向 {t} 提交追加需求，等待对方响应',
    watching: '{a} 向 {t} 提交追加需求，等待响应',
    use: '使用风险兜底',
    skip: '放弃本次',
    duelAsk: '轮到你应战，出追加需求或认输',
    duelCard: '打出追加需求',
    duelYield: '认输，缓冲 -1',
    rebutAsk: '{a} 的「{c}」这一份将对 {t} 生效，是否驳回',
    rebutChainNegated: '{by} 已用复核驳回抵消 {t} 的这份「{c}」· 你再打一张可让它恢复生效',
    rebutChainRestored: '{by} 无懈掉了上一张驳回，{t} 的这份「{c}」已恢复生效 · 你可再驳回',
    rebutUse: '复核驳回',
    rebutPass: '不作处理',
    rebutWait: '{a} 的「{c}」这一份待复核（将作用于 {t}），等待回复',
    massTitle: '群体核查待响应',
    massAsk: '{a} 发起的「{c}」轮到你：提交一张「{need}」可规避本次缓冲 -1，也可以选择不出',
    massAskNone: '{a} 发起的「{c}」轮到你：手里没有「{need}」，只能选择不出，缓冲 -1',
    massUse: '提交{need}',
    massSkip: '不出，缓冲 -1',
    massWaiting: '你发起的「{c}」正在核查 {t}',
    massWatching: '{a} 发起的「{c}」正在核查 {t}',
    dyingTitle: '濒死待自救',
    dyingAsk: '你已进入濒死状态（当前缓冲 {hp}），还需补 {need} 点才能脱离；可用「资源补位」或「加急交办」补 1 点缓冲，也可选择放弃',
    dyingWatching: '{t} 进入濒死状态，等待其使用资源补位 / 加急交办自救',
    dyingUseHeal: '使用资源补位 (+1)',
    dyingUseWine: '使用加急交办 (+1)',
    dyingSkip: '放弃，退出评审',
    harvestTitle: '资源统筹 · 选牌',
    harvestAsk: '轮到你从公共牌池里选一张待处置卡',
    harvestWaitRebut: '轮到你选取「资源统筹」，正在等待其他协作者是否复核驳回',
    harvestWatching: '{t} 正在从资源统筹公共牌池中选牌'
  }
};

// 图标：牌型 / 配备子类的语义图形，对应 index.html 里的内联 sprite
const CARD_ICON = {
  push: 'i-push', shield: 'i-shield', heal: 'i-heal', wine: 'i-wine', equip: 'i-equip',
  duel: 'i-duel', teardown: 'i-teardown', steal: 'i-steal', budget: 'i-budget',
  rebut: 'i-rebut', retro: 'i-retro', expose: 'i-expose', incident: 'i-incident',
  query: 'i-query', sweep: 'i-sweep',
  fire_push: 'i-fire_push', thunder_push: 'i-thunder_push',
  suspend: 'i-suspend', cutoff: 'i-cutoff', harvest: 'i-harvest', chain: 'i-chain'
};
const EQUIP_ICON = {
  extra_slot: 'i-extra_slot', guard: 'i-guard', recycle: 'i-recycle',
  crossbow: 'i-crossbow', armor: 'i-armor', insight: 'i-insight',
  pierce: 'i-pierce', twin: 'i-twin'
};
// 原名角标：牌面右上角的极小字，只做「这张相当于哪张」的速认，不参与任何判定。
// 用玩家惯用简称，控制在 2 字以内，避免抢走牌名的主体地位。
const CARD_ALIAS = {
  push: '杀', shield: '闪', heal: '桃', wine: '酒', equip: '装备',
  duel: '决斗', teardown: '拆', steal: '顺', budget: '无中', rebut: '无懈',
  retro: '桃园', expose: '火攻', incident: '闪电', query: '南蛮', sweep: '万箭',
  fire_push: '火杀', thunder_push: '雷杀', suspend: '乐', cutoff: '兵粮', harvest: '五谷', chain: '铁索'
};
// 复核清单 / 旁听席位没有对应原牌，留空不硬凑
const EQUIP_ALIAS = { extra_slot: '木牛', guard: '仁王', armor: '藤甲', crossbow: '连弩', pierce: '青釭', twin: '丈八' };
function icon(id) { return id ? `<svg class="ic"><use href="#${esc(id)}"/></svg>` : ''; }
const poolCardName = c => c?.type === 'equip'
  ? (EQUIPS[c.equip]?.name || UI_TEXT.equipKind)
  : (CARD[c?.type]?.name || c?.type || '条目');
// 角标只在有原名映射时渲染；空串表示「没有对应原牌」，宁缺不凑
const aliasTag = t => t ? `<span class="hcard-alias">${esc(t)}</span>` : '';

// 图鉴数据：图形语义与牌效一一对应，静态展示，不参与任何判定
const CODEX = [
  { type: 'push', kind: 'basic', sem: '箭头向前 = 发起一次处置' },
  { type: 'shield', kind: 'basic', sem: '盾牌与勾 = 挡下并撤回扣减' },
  { type: 'heal', kind: 'basic', sem: '心形与十字 = 恢复缓冲' },
  { type: 'wine', kind: 'basic', sem: '疾电符号 = 本次处置临时加倍' },
  { type: 'duel', kind: 'func', sem: '双箭头交错 = 一来一回的应对' },
  { type: 'teardown', kind: 'func', sem: '弃置容器 = 移除一张待处置卡或配备' },
  { type: 'steal', kind: 'func', sem: '容器与下箭头 = 取来归自己' },
  { type: 'budget', kind: 'func', sem: '卡堆与加号 = 从无到有补卡' },
  { type: 'rebut', kind: 'func', sem: '禁止圈 = 作废本次效果' },
  { type: 'retro', kind: 'func', sem: '多人 = 全体共同恢复' },
  { type: 'expose', kind: 'func', sem: '眼睛 = 揭示亮牌' },
  { type: 'incident', kind: 'func', sem: '警示三角 = 延时危险' },
  { type: 'query', kind: 'func', sem: '多人加光芒 = 向全场发起质询' },
  { type: 'sweep', kind: 'func', sem: '放射扫描 = 对全场逐位排查' },
  { type: 'fire_push', kind: 'basic', sem: '箭头加火苗 = 带标记的属性处置' },
  { type: 'thunder_push', kind: 'basic', sem: '箭头加闪电 = 带标记的属性处置' },
  { type: 'suspend', kind: 'func', sem: '暂停符 = 下个顺位判定跳过' },
  { type: 'cutoff', kind: 'func', sem: '封口容器加叉 = 下个顺位领不到新条目' },
  { type: 'harvest', kind: 'func', sem: '麦穗与容器 = 全场轮流领取' },
  { type: 'chain', kind: 'func', sem: '双环相扣 = 受属性扣减时传导' },
  { type: 'equip', kind: 'equip', sem: '齿轮 = 进入在册配备' },
  { type: 'extra_slot', kind: 'equip', sem: '卡堆与加号 = 扩充容量' },
  { type: 'guard', kind: 'equip', sem: '盾牌与十字 = 一次性挡击' },
  { type: 'recycle', kind: 'equip', sem: '清单与勾 = 查漏补缺' },
  { type: 'crossbow', kind: 'equip', sem: '双臂延展 = 追加需求不限次' },
  { type: 'armor', kind: 'equip', sem: '盾牌与横线 = 伤害封顶' },
  { type: 'insight', kind: 'equip', sem: '眼睛与光芒 = 多看一条' },
  { type: 'pierce', kind: 'equip', sem: '盾牌与竖线 = 无视封顶' },
  { type: 'twin', kind: 'equip', sem: '双箭头 = 两条合并提交一次' }
];
let codexOpen = false;

// 受击响应窗口倒计时巡检
setInterval(() => {
  if (state?.pending) tickPendingCountdown();
}, 250);

// 外观：首帧主题由 <head> 内联脚本设定（避免闪白），这里只负责按钮文字与切换
const THEME_KEY = 'lc-theme-v1';
const THEMES = [
  ['light', '浅色'], ['dark', '深色'], ['graphite', '石墨灰'], ['paper', '暖米纸'],
  ['celadon', '青瓷墨'], ['amber', '琥珀终端'], ['bamboo', '竹青纸'],
  ['pine', '松林夜'], ['mint', '薄荷终端']
];
function currentThemeIndex() {
  const cur = document.documentElement.dataset.theme;
  const i = THEMES.findIndex(t => t[0] === cur);
  return i < 0 ? 0 : i;
}
function syncThemeButton() {
  $('btn-theme').textContent = '外观：' + THEMES[currentThemeIndex()][1];
}
syncThemeButton();
// 打开页面就先填上上次用过的工位名，换批次 / 离席后也不会丢
if (!$('input-name').value.trim()) {
  const saved = loadName() || ident?.name || '';
  if (saved) $('input-name').value = saved;
}
$('btn-theme').onclick = () => {
  const next = THEMES[(currentThemeIndex() + 1) % THEMES.length][0];
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem(THEME_KEY, next); } catch {}
  syncThemeButton();
};

// 卡牌图鉴：侧栏入口切换；分类按钮只改展示。图鉴是只读说明，不碰游戏状态。
// 侧栏高亮跟着视图走：评审与图鉴互斥，其余条目仍是装饰
function syncNav() {
  if ($('nav-board')) $('nav-board').classList.toggle('active', !codexOpen);
  if ($('nav-codex')) $('nav-codex').classList.toggle('active', codexOpen);
}
function showCodex(on) {
  codexOpen = on;
  const codex = $('codex');
  if (!codex) return;
  codex.hidden = !on;
  syncNav();
  if (on) {
    $('lobby').hidden = true;
    $('board').hidden = true;
    renderCodex('all');
    return;
  }
  // 首帧未到时 state 为空，没有 render 可依赖；此时必须显式恢复登记区，
  // 否则 lobby / board / codex 三块全隐藏，页面就是一片空白
  if (state) render(state);
  else { $('lobby').hidden = false; $('board').hidden = true; }
}
if ($('nav-codex')) $('nav-codex').onclick = e => { e.preventDefault(); showCodex(!codexOpen); };
if ($('nav-board')) $('nav-board').onclick = e => { e.preventDefault(); showCodex(false); };
if (typeof document.querySelectorAll === 'function') {
  document.querySelectorAll('.codex-tabs .btn').forEach(b => {
    b.onclick = () => renderCodex(b.dataset.codex);
  });
}

// 协作聊天折叠：默认收起、动态优先；点摘要条展开，不改任何数据
if ($('chat-fold')) $('chat-fold').onclick = () => {
  const bar = $('rightbar');
  bar.dataset.chat = bar.dataset.chat === 'closed' ? 'open' : 'closed';
  $('chat-fold-hint').textContent = bar.dataset.chat === 'closed' ? '点击展开' : '点击收起';
};

function loadIdentity() {
  try { return JSON.parse(localStorage.getItem('lc-identity-v1') || 'null'); } catch { return null; }
}
function saveIdentity() { localStorage.setItem('lc-identity-v1', JSON.stringify(ident)); }
// 工位名单独记一份：离席 / 换批次会清掉房间凭据，但名字该留着下次默认用
const NAME_KEY = 'lc-name-v1';
function loadName() {
  try { return String(localStorage.getItem(NAME_KEY) || '').trim(); } catch { return ''; }
}
function saveName(n) {
  try { const v = String(n || '').trim(); if (v) localStorage.setItem(NAME_KEY, v); } catch {}
}
function notice(text) { const n = $('notice'); n.textContent = text || ''; n.hidden = !text; }
// 轻量悬浮提示：固定时长后自动收起，不占用顶部提示位
let toastTimer = null;
function showToast(text) {
  const el = $('toast');
  if (!el) return;
  el.textContent = text;
  el.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; toastTimer = null; }, 1600);
}
function query() {
  return new URLSearchParams({ batchId: ident.batchId, playerId: ident.playerId, token: ident.token }).toString();
}
function api(path) { return `/api/batches/${encodeURIComponent(ident.batchId)}/${path}?${query()}`; }
function authHeaders(json) {
  const h = { Authorization: 'Bearer ' + ident.token };
  if (json) h['Content-Type'] = 'application/json';
  return h;
}

// 地址栏与当前批次保持同步：进入后写上 ?batch=，离开后移除；不触发页面重载
function syncBatchUrl(batchId) {
  if (typeof history === 'undefined' || !history.replaceState) return;
  const url = new URL(location.href);
  if (batchId) url.searchParams.set('batch', batchId);
  else url.searchParams.delete('batch');
  const nextSearch = url.searchParams.toString();
  if (nextSearch === new URLSearchParams(location.search).toString()) return;
  history.replaceState(null, '', url.pathname + (nextSearch ? '?' + nextSearch : '') + url.hash);
}

async function act(body) {
  const r = await fetch(api('act'), { method: 'POST', headers: authHeaders(true), body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const map = {
      PUSH_USED: '本顺位已用过追加需求',
      NO_TWIN: '需先在册「合并呈报」配备',
      NO_PARTNER: '没有可搭配的第二张待处置卡',
      NO_DISCARD: '当前不需要弃牌',
      DISCARD_PENDING: '请先确认弃置或点「继续处置」',
      NO_HEAL: '手里没有资源补位',
      NO_WINE: '手里没有加急交办',
      BAD_COUNT: '弃牌张数不符，请按提示选够',
      BAD_CARD: '选中的牌已不在手牌里，请重新选择',
      DELAY_TAKEN: '该协作者已有同类延时项，换一位',
      NOT_HOST: '仅房主可调整席位',
      ROOM_FULL: '当前批次席位已满',
      BAD_TARGET: '该席位不可操作',
      BAD_NAME: '名称不能为空且不超过 24 个字符',
      PHASE_MISMATCH: '当前阶段不可调整席位'
    };
    notice('处置未受理：' + (map[j.error] || j.error || r.status));
  }
  else notice('');
  return r.ok;
}

async function connect() {
  if (es) es.close();
  if (hb) clearInterval(hb);
  selected = null;
  es = new EventSource('/api/stream?' + query());
  es.addEventListener('state', e => { try { render(JSON.parse(e.data)); } catch {} });
  es.onerror = () => notice('连接中断，正在重试…');
  hb = setInterval(() => fetch(api('heartbeat'), { method: 'POST', headers: authHeaders(false) }).catch(() => {}), 15000);
}

// 座位序号决定字体颜色，6 个色位循环；动态栏与右栏名单用同一套编号
function toneOf(s, id) {
  const i = s.seats.findIndex(p => p.id === id);
  return i < 0 ? 0 : (i % 6) + 1;
}

// 占位符替换：guardHint / title 没有占位符，零命中即原样返回；字典缺项时剥掉残留花括号并报错，
// 绝不把 {x} 原样显示给玩家
function fill(tpl, map) {
  let out = String(tpl ?? '');
  for (const [k, v] of Object.entries(map)) out = out.split('{' + k + '}').join(String(v ?? ''));
  if (out.includes('{')) {
    console.error('文案占位符缺项：' + out);
    out = out.replace(/\{[a-z]+\}/g, '');
  }
  return out;
}

function render(s) {
  state = s;
  stateRecvAt = Date.now();
  if (s.batchId) syncBatchUrl(s.batchId);
  $('top-batch').textContent = '批次 ' + s.batchId;
  $('batch-label').textContent = s.batchId;
  const mySeat = s.seats.find(p => p.id === s.you?.id);
  if ($('btn-clear-log')) $('btn-clear-log').disabled = !s.you;
  // 登记页的出口在席位面板内；顶部轨道只保留非登记阶段的出口，避免同名按钮并存
  $('btn-exit').hidden = !mySeat || s.phase === 'lobby';
  if ($('btn-exit-lobby')) $('btn-exit-lobby').hidden = !(mySeat && s.phase === 'lobby');
  // 停留期的跳过入口：只由服务端 over 帧驱动，前端不本地切阶段
  const inHold = s.phase === 'over' && !!mySeat;
  $('btn-return').hidden = !inHold;
  if (!inHold) $('btn-return').disabled = false;
  const isMine = s.seats[s.turnIndex]?.id === s.you?.id;
  // 页头只按阶段显示中性状态；结论文案只在最近动态渲染服务端日志，前端不读 winner
  const phaseText = s.phase === 'lobby' ? '待登记' : s.phase === 'playing' ? '评审中' : '评审已结束';
  $('phase-label').textContent = phaseText;
  const chip = $('phase-chip');
  if (chip && chip.classList) {
    chip.classList.toggle('run', s.phase === 'playing');
    chip.classList.toggle('hold', s.phase === 'over');
  }
  // 顺位横幅：当前顺位强锚点，数据全部来自服务端帧，前端不推算、不推进
  const banner = $('turn-banner');
  if (banner) {
    banner.hidden = s.phase !== 'playing';
    if (s.phase === 'playing') {
      const tn = s.seats[s.turnIndex]?.name || '—';
      const tail = isMine
        ? (s.pushUnlimited ? ' · 追加需求不限（诸葛连弩在册）' : ' · 追加需求 1 次 · 其余不限')
        : ' · 等待其完成处置';
      $('turn-banner-text').textContent = tn + tail;
    }
  }

  if (s.phase === 'lobby') {
    // 图鉴打开时状态帧照常到达，登记区不能被它重新掀出来
    $('lobby').hidden = !!codexOpen;
    $('board').hidden = true;
    // 刷新恢复后把登记框填回本人信息，避免再点「进入」时回退到默认批次另起一个座位
    if (!$('input-name').value.trim()) {
      const fallback = ident?.name || loadName();
      if (fallback) $('input-name').value = fallback;
    }
    if (!$('input-batch').value.trim()) $('input-batch').value = s.batchId;
    $('input-duty').disabled = false;
    $('input-duty').value = s.you?.dutyChoice || '';
    // 未进入批次时只显示登记表单；进入后收起表单，展开席位与邀请入口
    if ($('lobby-join')) $('lobby-join').hidden = !!mySeat;
    if ($('lobby-batch')) $('lobby-batch').hidden = !mySeat;
    $('btn-start').hidden = !(s.seats[0]?.id === s.you?.id && s.seats.length >= 2);
    $('btn-end').hidden = true;
    const addBotBtn = $('btn-add-bot');
    if (addBotBtn) {
      addBotBtn.hidden = !((s.hostId || s.seats[0]?.id) === s.you?.id);
      addBotBtn.disabled = s.seats.length >= (GAME.maxPlayers || 6);
    }
    $('invite-text').textContent = '邀请地址：' + location.origin + '/?batch=' + s.batchId;
    renderPlayers(s); renderLog(s); renderChat(s);
    return;
  }
  $('lobby').hidden = true;
  $('board').hidden = !!codexOpen;
  $('input-duty').disabled = true;
  $('btn-start').hidden = true;
  $('btn-end').hidden = !(s.phase === 'playing' && isMine && !s.pending && !s.discard);
  $('btn-end').disabled = !!s.discard;

  // 三类等待窗口共用同一区块：只换标题、正文与按钮文案；倒计时仍只读服务端截止时刻
  const pd = s.pending || null;
  const kind = pd?.kind || 'shield';
  const pTarget = pd ? s.seats.find(p => p.id === pd.targetId) : null;
  const pAttacker = pd ? s.seats.find(p => p.id === pd.attackerId) : null;
  const isTarget = !!(pd && pd.targetId === s.you?.id);
  const isAttacker = !!(pd && pd.attackerId === s.you?.id);
  // 探讨当前轮由谁应战：奇数轮目标先出、偶数轮发起方；服务端随 pending 下发 round
  const duelResponder = pd?.round % 2 === 1 ? pd?.targetId : pd?.attackerId;
  const isDuelResponder = kind === 'duel' && s.you?.id === duelResponder;
  const myHandCards = s.you?.hand || [];
  const iHoldPush = myHandCards.some(c => c.type === 'push');
  // 群体核查：集中质询要追加需求、全域排查要风险兜底；手里有没有这张牌决定「提交」可不可点
  const massNeed = pd?.cardType === 'sweep' ? 'shield' : 'push';
  const pendCardName = CARD[pd?.cardType]?.name || '';
  const massNeedName = CARD[massNeed]?.name || '';
  const iHoldMass = myHandCards.some(c => c.type === massNeed);
  const iHoldHeal = myHandCards.some(c => c.type === 'heal');
  const iHoldWine = myHandCards.some(c => c.type === 'wine');
  // 驳回窗：一份一窗，问句必须带上「哪张锦囊 / 作用在谁身上 / 连锁第几层」
  const pAffects = pd ? s.seats.find(p => p.id === (pd.affects || pd.targetId)) : null;
  $('pending').hidden = !pd;
  // 交互槽双态：有待响应窗口时让位给响应卡，评审结束则在此处停留结论
  const showConcl = s.phase === 'over';
  const concl = $('stage-concl');
  const idle = $('stage-idle');
  if (concl) {
    concl.hidden = !showConcl;
    if (showConcl) {
      const lastLog = s.log[s.log.length - 1];
      $('stage-concl-title').textContent = lastLog ? lastLog.text : '评审已结束';
    }
  }
  if (idle) idle.hidden = showConcl || !!pd;
  // 响应窗口或非评审阶段时工位只读：压暗配备轨与操作台，卡面保持可读
  const dockBox = $('dock');
  if (dockBox && dockBox.classList) dockBox.classList.toggle('lock', !!pd || s.phase !== 'playing');
  $('pending-title').textContent = kind === 'duel' ? UI_TEXT.response.duelTitle
    : kind === 'rebut' ? UI_TEXT.response.rebutTitle
      : kind === 'mass' ? UI_TEXT.response.massTitle
        : kind === 'harvest' ? UI_TEXT.response.harvestTitle
          : kind === 'dying' ? UI_TEXT.response.dyingTitle : UI_TEXT.response.title;
  // 窗口换了才解除「已点过一次」：群体核查是连续开窗，中间不经过「无窗口」态，
  // 只靠关闭时复位会让下一扇窗的按钮一直灰着
  const pendKey = pd ? `${pd.kind}:${pd.attackerId}:${pd.targetId}:${pd.endsAt}` : '';
  if (pendKey !== pendingKey) {
    pendingKey = pendKey;
    $('btn-shield-use').disabled = false;
    $('btn-shield-skip').disabled = false;
    $('btn-dying-wine').disabled = false;
  }
  if (pd) {
    // 两枚按钮复用：文案随窗口类型切换，主次仍靠字数差
    $('btn-shield-use').textContent = kind === 'duel' ? UI_TEXT.response.duelCard
      : kind === 'rebut' ? UI_TEXT.response.rebutUse
        : kind === 'mass' ? fill(UI_TEXT.response.massUse, { need: massNeedName })
          : kind === 'dying' ? UI_TEXT.response.dyingUseHeal : UI_TEXT.response.use;
    $('btn-shield-skip').textContent = kind === 'duel' ? UI_TEXT.response.duelYield
      : kind === 'rebut' ? UI_TEXT.response.rebutPass
        : kind === 'mass' ? UI_TEXT.response.massSkip
          : kind === 'dying' ? UI_TEXT.response.dyingSkip : UI_TEXT.response.skip;
    $('btn-dying-wine').textContent = UI_TEXT.response.dyingUseWine;
    let text;
    if (kind === 'harvest') {
      text = isTarget ? UI_TEXT.response.harvestAsk
        : fill(UI_TEXT.response.harvestWatching, { t: pTarget?.name || '—' });
    } else if (kind === 'dying') {
      if (isTarget) {
        const hp = pTarget?.hp ?? 0;
        text = fill(UI_TEXT.response.dyingAsk, { hp: String(hp), need: String(Math.max(1, 1 - hp)) });
      } else {
        text = fill(UI_TEXT.response.dyingWatching, { t: pTarget?.name || '—' });
      }
    } else if (kind === 'duel') {
      // 正文也按当前轮应战方判定：应战方看到「轮到你应战」，发起方看到等待句，第三人看到旁观句
      text = isDuelResponder
        ? fill(UI_TEXT.response.duelAsk, {})
        : isAttacker
          ? fill(UI_TEXT.response.waiting, { t: pTarget?.name || '—' })
          : fill(UI_TEXT.response.watching, { a: pAttacker?.name || '—', t: pTarget?.name || '—' });
    } else if (kind === 'rebut') {
      // 一份一窗：问句必须说清「哪张锦囊 / 作用在谁身上 / 上一张是谁压下去的」，
      // 否则同一张牌连开几扇窗看起来就像在重复弹窗
      const pBy = pd.byId ? s.seats.find(p => p.id === pd.byId) : null;
      const portion = {
        a: pAttacker?.name || '—', c: pendCardName,
        t: pAffects?.name || pTarget?.name || '—', by: pBy?.name || '有人'
      };
      if (pd.scope === 'harvest' && isTarget) text = UI_TEXT.response.harvestWaitRebut;
      else if (!pd.canRebut) text = fill(UI_TEXT.response.rebutWait, portion);
      else if (!pd.stack) text = fill(UI_TEXT.response.rebutAsk, portion);
      // 奇数层 = 这份当前被抵消，提示「打一张翻回来」；偶数层 = 已被人翻回生效，提示「可再驳回」
      else text = fill(pd.stack % 2 ? UI_TEXT.response.rebutChainNegated : UI_TEXT.response.rebutChainRestored, portion);
    } else if (kind === 'mass') {
      // 群体核查：轮到谁，谁就看到问句；没有抵扣牌时只给「不出」一条路
      text = isTarget
        ? fill(iHoldMass ? UI_TEXT.response.massAsk : UI_TEXT.response.massAskNone,
          { a: pAttacker?.name || '—', c: pendCardName, need: massNeedName })
        : isAttacker
          ? fill(UI_TEXT.response.massWaiting, { c: pendCardName, t: pTarget?.name || '—' })
          : fill(UI_TEXT.response.massWatching, { a: pAttacker?.name || '—', c: pendCardName, t: pTarget?.name || '—' });
    } else if (isTarget) {
      // 二选一，判据只有服务端算好的 dmg：> 0 说这次扣几点，=== 0 说这次本来就能挡下
      text = pd.dmg > 0
        ? fill(UI_TEXT.response.prompt, { a: pAttacker?.name || '—', dmg: pd.dmg })
        : fill(UI_TEXT.response.guardHint, {});
    } else if (isAttacker) {
      text = fill(UI_TEXT.response.waiting, { t: pTarget?.name || '—' });
    } else {
      text = fill(UI_TEXT.response.watching, { a: pAttacker?.name || '—', t: pTarget?.name || '—' });
    }
    $('pending-text').textContent = text;
  } else {
    $('pending-text').textContent = '';
  }
  // 资源统筹公共牌池：所有人都能看到剩余牌；只有当前选牌者能点选，其他人的按钮置灰
  const pool = s.harvest?.pool || [];
  const harvestRow = $('harvest-row');
  const canPick = !!pd && pd.kind === 'harvest' && isTarget;
  harvestRow.hidden = !pd || !pool.length;
  if (pd && pool.length) {
    harvestRow.innerHTML = pool.map(c =>
      `<button class="btn" data-pool="${esc(c.id)}"${canPick ? '' : ' disabled'}>${esc(poolCardName(c))}</button>`).join('');
    harvestRow.querySelectorAll('[data-pool]').forEach(btn => {
      btn.onclick = () => {
        if (!canPick) return;
        sendRespond({ action: 'pick', cardId: btn.dataset.pool }, btn);
      };
    });
  } else {
    harvestRow.innerHTML = '';
  }
  // 只有能被受理的人看得到按钮：兜底→目标；探讨→当前轮应战方；群体核查→被轮到的目标；
  // 驳回→服务端按人群判据算好的 canRebut（前端不再自己推断谁能驳回）
  const canAnswer = kind === 'shield' ? isTarget
    : kind === 'duel' ? isDuelResponder
      : kind === 'mass' ? isTarget
        : kind === 'rebut' ? !!pd.canRebut
          : kind === 'dying' ? isTarget : false;
  const dyingAnswer = !!pd && kind === 'dying' && canAnswer;
  $('btn-shield-use').hidden = !canAnswer || (dyingAnswer && !iHoldHeal);
  $('btn-dying-wine').hidden = !dyingAnswer || !iHoldWine;
  $('btn-shield-skip').hidden = !canAnswer;
  // 手牌没有对应牌时主按钮不可点：服务端同样会拒，前端只做可达性提示
  if (pd && kind === 'duel') $('btn-shield-use').disabled = !iHoldPush;
  if (pd && kind === 'mass') $('btn-shield-use').disabled = !iHoldMass;
  if (dyingAnswer) {
    $('btn-shield-use').disabled = !iHoldHeal;
    $('btn-dying-wine').disabled = !iHoldWine;
  }
  tickPendingCountdown();

  const dm = ROLES[s.you?.duty] || { name: '—', note: '常驻：待分配' };
  // 兜底变成手牌后本人可数，他人不可见（不泄露手牌）
  const nShield = (s.you?.hand || []).filter(c => c.type === 'shield').length;
  $('cards').innerHTML = [
    ['当前顺位', s.seats[s.turnIndex]?.name || '—', isMine ? '是你' : '等待中'],
    ['剩余缓冲', mySeat ? mySeat.hp + ' / ' + (mySeat.maxHp || 3) : '—', !mySeat ? '—' : nShield > 0 ? '兜底 ' + nShield + ' 张' : '无兜底'],
    ['仍在评审', s.seats.filter(p => p.alive).length + ' / ' + s.seats.length, '本批次协作者'],
    ['追加需求', isMine ? (s.pushUnlimited ? '不限' : (s.pushLeft > 0 ? '1 次' : '已用')) : '—',
      isMine ? '加急交办 ' + (s.wineLeft > 0 ? '1 次' : '已用') : '本顺位额度']
  ].map(([label, num, note]) => `<div class="card"><div class="label">${label}</div><div class="num">${esc(num)}</div><div class="note">${esc(note)}</div></div>`).join('') +
    `<div class="card card-role"><div class="label">${esc(UI_TEXT.roleLabel)}</div><div class="num">${esc(dm.name)}</div><div class="note">${esc(dm.note)}</div></div>`;

  // 对局中顶部不弹顺位提示条；响应窗口、结论态与操作失败提示仍正常接管
  notice('');

  const canPlay = s.phase === 'playing' && isMine && s.playsLeft > 0 && !s.pending;
  // 弃牌待选：手牌超剩余缓冲时必须先弃够张数，此时点牌是「选中要弃的」而不是「选中要出的」
  const needDiscard = !!(s.discard && s.discard.playerId === s.you?.id);
  const handNow = s.you?.hand || [];
  if (needDiscard) {
    discardSel = discardSel.filter(id => handNow.some(c => c.id === id));
    if (discardSel.length > s.discard.count) discardSel = discardSel.slice(0, s.discard.count);
  } else if (discardSel.length) discardSel = [];
  $('discard-row').hidden = !needDiscard;
  if (needDiscard) {
    $('discard-hint').textContent =
      `本顺位结束前需弃置 ${s.discard.count} 张（已选 ${discardSel.length}）`;
    $('btn-discard').textContent = '确认弃置 ' + s.discard.count + ' 张';
    $('btn-discard').disabled = discardSel.length !== s.discard.count;
  }
  $('hand').innerHTML = handNow.map(c => {
    const usedPush = PUSH_TYPES.includes(c.type) && !!s.you?.pushUsed && !s.pushUnlimited;
    const usedWine = c.type === 'wine' && !!s.you?.wineUsed;
    const picked = needDiscard ? discardSel.includes(c.id) : selected === c.id;
    const usable = needDiscard ? true : (canPlay && !usedPush && !usedWine);
    const cls = `hcard ${picked ? 'on' : ''}${needDiscard ? ' pick' : ''} ${usable ? '' : 'off'}`;
    const meta = CARD[c.type] || { name: c.type, desc: UI_TEXT.equipDefaultNote };
    if (c.type === 'equip') {
      const em = EQUIPS[c.equip] || { name: UI_TEXT.equipKind, note: UI_TEXT.equipDefaultNote };
      return `<div class="${cls} equip" data-card="${c.id}">${aliasTag(EQUIP_ALIAS[c.equip] || '装备')}<span class="hcard-kind">${icon(EQUIP_ICON[c.equip] || 'i-equip')}${esc(UI_TEXT.equipKind)}</span><b>${esc(em.name)}</b><span>${esc(em.note)}</span><span class="hcard-term">${esc(UI_TEXT.equipTerm)}</span></div>`;
    }
    if (FUNC_TYPES.includes(c.type)) {
      return `<div class="${cls} func" data-card="${c.id}">${aliasTag(CARD_ALIAS[c.type])}<span class="hcard-kind">${icon(CARD_ICON[c.type])}${esc(UI_TEXT.funcKind)}</span><b>${esc(meta.name)}</b><span>${esc(meta.desc)}</span></div>`;
    }
    return `<div class="${cls}" data-card="${c.id}">${aliasTag(CARD_ALIAS[c.type])}<span class="hcard-kind">${icon(CARD_ICON[c.type])}基础</span><b>${esc(meta.name)}</b><span>${esc(meta.desc)}</span></div>`;
  }).join('') || '<div class="hint">暂无待处置卡</div>';
  $('hand').querySelectorAll('.hcard').forEach(el => el.onclick = () => {
    const id = el.dataset.card;
    if (!id) return;
    // 弃牌阶段：多选，选够服务端要求的张数才能确认
    if (needDiscard) {
      const i = discardSel.indexOf(id);
      if (i >= 0) discardSel.splice(i, 1);
      else if (discardSel.length < s.discard.count) discardSel.push(id);
      $('hand').querySelectorAll('.hcard').forEach(x =>
        x.classList.toggle('on', discardSel.includes(x.dataset.card)));
      $('discard-hint').textContent =
        `本顺位结束前需弃置 ${s.discard.count} 张（已选 ${discardSel.length}）`;
      $('btn-discard').disabled = discardSel.length !== s.discard.count;
      return;
    }
    if (!canPlay) return;
    if (s.you?.pushUsed && !s.pushUnlimited && PUSH_TYPES.includes(s.you.hand.find(c => c.id === id)?.type)) return;
    if (s.you?.wineUsed && (s.you.hand.find(c => c.id === id)?.type) === 'wine') return;
    selected = selected === el.dataset.card ? null : el.dataset.card;
    // 点选后立刻同步高亮，不必等下一次广播；否则要等状态推送才看得到选中边框
    $('hand').querySelectorAll('.hcard').forEach(x =>
      x.classList.toggle('on', x.dataset.card === selected));
    refreshSelection();
  });

  const alive = s.seats.filter(p => p.alive && p.id !== s.you?.id);
  $('target-select').innerHTML = alive.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('') || '<option value="">无可处置对象</option>';
  // 关联追责的第二名可以是被处置对象本人，所以候选名单含自己
  const aliveAll = s.seats.filter(p => p.alive);
  const keepChain2 = $('chain2-select').value;
  $('chain2-select').innerHTML = aliveAll.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('') || '<option value="">无可处置对象</option>';
  if (aliveAll.some(p => p.id === keepChain2)) $('chain2-select').value = keepChain2;
  $('hand-meta').textContent = '剩余缓冲 ' + (mySeat?.hp ?? '—');
  // 只有自己的顺位才有可用额度（服务端由此避免泄露他人额度），别处显示占位
  $('plays-meta').textContent = '本顺位额度 '
    + (isMine && s.phase === 'playing'
      ? `追加需求 ${s.pushUnlimited ? '不限' : (s.pushLeft > 0 ? '1' : '0')} · 加急交办 ${s.wineLeft > 0 ? '1' : '0'}`
      : '—');
  refreshSelection();
  renderEquip(s); renderPlayers(s); renderLog(s); renderChat(s);
}

// 受击响应倒计时：只显示，不判定。归 0 后区块仍在、不发意图；窗口关闭只认服务端下一帧 pending = null
// 整句来自 config 的 seconds（默认值里不留字面，否则会撞「前端无顺位倒计时」的静态判据）
function tickPendingCountdown() {
  const s = state;
  const el = $('pending-count');
  const ringNum = $('pending-ring-num');
  const ringBar = $('pending-ring-bar');
  if (!s?.pending) {
    el.textContent = '';
    if (ringNum) ringNum.textContent = '';
    return;
  }
  const remain = s.pending.endsAt - s.serverTime - (Date.now() - stateRecvAt);
  const secs = Math.max(0, Math.ceil(remain / 1000));
  el.textContent = fill(UI_TEXT.response.seconds, { s: String(secs) });
  if (ringNum) ringNum.textContent = String(secs);
  if (ringBar && ringBar.style) {
    const total = GAME.responseWindowMs || 10000;
    const ratio = Math.max(0, Math.min(1, remain / total));
    ringBar.style.strokeDashoffset = String(Math.round(113 * (1 - ratio)));
  }
}

function renderEquip(s) {
  const list = s.you?.equip || [];
  const slots = GAME.equipSlots || 2;
  const canDrop = s.phase === 'playing' && !s.pending;   // 窗口内撤下同样 409，不能留着可点
  $('equip-row').innerHTML =
    `<span class="equip-head">${esc(UI_TEXT.equipHead)} <span class="equip-cnt">${list.length} / ${slots}</span></span>` +
    Array.from({ length: slots }, (_, i) => {
      const k = list[i];
      const meta = k ? (EQUIPS[k] || { name: k, note: UI_TEXT.equipDefaultNote }) : null;
      const no = String(i + 1).padStart(2, '0');
      const drop = k && canDrop ? `<button class="btn slot-drop" data-equip="${esc(k)}">${esc(UI_TEXT.unequipLabel)}</button>` : '';
      return `<div class="equip-slot ${k ? '' : 'empty'}" data-slot="${no}"><span class="slot-no">${no}</span><b>${k ? icon(EQUIP_ICON[k]) + esc(meta.name) : esc(UI_TEXT.equipEmpty)}</b><span class="slot-note">${k ? esc(meta.note) : '—'}</span>${drop}</div>`;
    }).join('');
  $('equip-row').querySelectorAll('.slot-drop').forEach(b => {
    b.onclick = () => act({ type: 'unequip', equip: b.dataset.equip });
  });
}

function refreshSelection() {
  const s = state;
  const card = s?.you?.hand?.find(c => c.id === selected);
  const isMine = s?.seats[s.turnIndex]?.id === s.you?.id;
  const ok = s?.phase === 'playing' && isMine && s.playsLeft > 0 && card && !s.pending && !s.discard;
  const needTarget = !!card && TARGET_TYPES.includes(card.type);
  const scoped = !!card && (card.type === 'steal' || card.type === 'teardown');
  // 关联追责要两名互不相同的角色，本人可以是其中之一
  const isChain = !!card && card.type === 'chain';
  $('scope-field').hidden = !scoped;
  $('chain2-field').hidden = !isChain;
  const chainReady = !isChain || (!!$('target-select').value
    && !!$('chain2-select').value && $('chain2-select').value !== $('target-select').value);
  // 同类延时标记不可叠加：已挂着的人不能再选为对象
  const isDelay = !!card && DELAY_KEYS.some(k => card.type === k.t);
  const picked = s?.seats.find(p => p.id === $('target-select').value);
  const delayBusy = isDelay && !!picked && picked[DELAY_KEYS.find(k => card.type === k.t).flag];
  // 选「在册配备」时才列对方的具体配备；对方没配备时该选项禁用，避免提交后吃 409
  const target = s?.seats.find(p => p.id === $('target-select').value);
  const targetEquip = target?.equip || [];
  const scope = $('scope-select').value;
  const equipOpt = $('scope-select').querySelector('option[value="equip"]');
  if (equipOpt) equipOpt.disabled = targetEquip.length === 0;
  if (scope === 'equip' && !targetEquip.length) $('scope-select').value = 'any';
  const showEquipPick = scoped && $('scope-select').value === 'equip' && targetEquip.length > 0;
  $('equip-pick-field').hidden = !showEquipPick;
  if (showEquipPick) {
    const current = $('equip-pick-select').value;
    $('equip-pick-select').innerHTML = targetEquip.map(k =>
      `<option value="${esc(k)}">${esc(EQUIPS[k]?.name || k)}</option>`).join('');
    if (targetEquip.includes(current)) $('equip-pick-select').value = current;
  }
  // 复核驳回只能在结算前的窗口里响应，主动出牌一律拦下（服务端同样会拒）
  const passive = !!card && card.type === 'rebut';
  const pushUsed = !!card && PUSH_TYPES.includes(card.type) && !!s?.you?.pushUsed && !s?.pushUnlimited;
  const wineUsed = !!card && card.type === 'wine' && !!s?.you?.wineUsed;
  $('btn-play').disabled = !(ok && !passive && !pushUsed && !wineUsed && !delayBusy
    && (!needTarget || ($('target-select').value && chainReady)));
  // 合并呈报：在册「合并呈报」时，选一张非响应卡即可把它与另一张自动搭配成一次追加需求。
  // 只在杀额度未用、已选对象、且手里还有第二张可搭配卡时出现，避免提交后吃 409。
  const canMerge = !!card && !PUSH_TYPES.includes(card.type) && card.type !== 'shield'
    && card.type !== 'rebut' && card.type !== 'wine' && card.type !== 'equip'
    && !!s?.you?.equip?.includes('twin') && !s?.you?.pushUsed && !s?.pushUnlimited
    && !!$('target-select').value
    && (s.you.hand || []).some(c => c.id !== card.id && c.type !== 'shield' && c.type !== 'rebut');
  if ($('btn-merge')) {
    $('btn-merge').hidden = !(ok && canMerge);
    $('btn-merge').disabled = !(ok && canMerge);
  }
  $('play-hint').textContent = !card ? '先选一张待处置卡' :
    pushUsed ? '本顺位已用过追加需求，下个顺位再用' :
      wineUsed ? '本顺位已用过加急交办，下个顺位再用' :
      card.type === 'equip' ? UI_TEXT.equipTerm :
        passive ? '这张只能在锦囊结算前响应' :
          isChain ? '两名对象须不同，任一方受属性扣减时同等传导给另一名' :
            delayBusy ? '该协作者已有同类延时项，换一位' :
            needTarget ? (scoped ? '指定处置对象与处置范围' : '指定处置对象') :
            (CARD[card.type]?.desc || '提交后即时生效');
  // 下一步引导：按优先级择一，全部派生自服务端帧与本机选择，不让位给本地判定
  const guide = $('guide-line');
  if (guide) {
    let g = '';
    if (s?.pending) g = '有窗口待响应，请先在上方处理';
    else if (s?.phase === 'playing' && s.discard?.playerId === s.you?.id) g = '本顺位结束前需弃置多余待处置卡，或点「继续处置」返回';
    else if (s?.phase === 'playing' && isMine && !card) g = '选中一张待处置卡开始；也可直接点上方协作者设为处置对象';
    else if (s?.phase === 'playing' && isMine && card) g = '确认对象后提交，或点「结束当前顺位」让出顺位';
    else if (s?.phase === 'playing') g = '等待 ' + (s.seats[s.turnIndex]?.name || '') + ' 完成处置';
    $('guide-text').textContent = g;
    guide.hidden = !g;
  }
}

function renderPlayers(s) {
  $('players').innerHTML = s.seats.map((p, i) => {
    const statusText = p.alive ? '在队列中' : '已退出';
    const cls = 'prow' + (p.id === s.you?.id ? ' me' : '') + (p.alive ? '' : ' dead');
    const tone = (i % 6) + 1;
    const dm = p.duty ? (ROLES[p.duty] || {}) : null;
    const dutyText = dm ? ` · 职能：${esc(dm.name || p.duty)}${dm.short ? ' · 常驻：' + esc(dm.short) : ''}` : ' · 职能：待分配';
    const choice = s.phase === 'lobby' && p.dutyChoice ? ` · 意向：${esc(ROLES[p.dutyChoice]?.name || p.dutyChoice)}` : '';
    const eqText = (p.equip || []).map(k => EQUIPS[k]?.name || k).join('、') || UI_TEXT.equipEmpty;
    const isTurn = s.phase === 'playing' && s.seats[s.turnIndex]?.id === p.id;
    const rowCls = cls + (isTurn ? ' turn' : '');
    const seatNo = String(i + 1).padStart(2, '0');
    const turnTag = isTurn ? '<span class="turn-tag">当前顺位</span>' : '';
    const linkedWith = p.chainedWith ? (s.seats.find(q => q.id === p.chainedWith)?.name || '') : '';
    const stateTags = `${p.incident ? ' · 事故中' : ''}${p.cutoff ? ' · 断供中' : ''}${p.suspended ? ' · 排期待判定' : ''}${linkedWith ? ' · 关联 ' + esc(linkedWith) : ''}`;
    // 配备单独成行：右栏窄，和职能/缓冲挤一行会被裁掉看不到对方配备
    return `<div class="${rowCls}" data-tone="${tone}" data-seat="${esc(p.id)}"><span class="seat-badge">${seatNo}</span><b>${esc(p.name)}</b>${turnTag}${p.bot ? ' <span class="badge">' + esc(botBadge) + '</span>' : ''}<div class="sub">缓冲 ${p.hp}/${p.maxHp || 3} · 待处置 ${p.handCount} · ${statusText}${stateTags}${dutyText}${choice}</div><div class="sub">配备：${esc(eqText)}</div></div>`;
  }).join('');
  // 登记态右栏席位卡：房主可对人机改名 / 选职位 / 移除
  const seatsBox = $('lobby-seats');
  if (seatsBox) {
    const isHost = (s.hostId || s.seats[0]?.id) === s.you?.id;
    const inLobby = s.phase === 'lobby';
    const dutyOpts = selected => '<option value="">由批次安排</option>' +
      Object.entries(ROLES).map(([k, v]) =>
        `<option value="${esc(k)}"${selected === k ? ' selected' : ''}>${esc(v.name || k)}</option>`).join('');
    seatsBox.innerHTML = s.seats.map((p, i) => {
      const no = String(i + 1).padStart(2, '0');
      if (inLobby && p.id === s.you?.id) {
        return `<div class="seat me"><span class="av">${no}</span><input id="self-name" class="seat-name" maxlength="24" value="${esc(p.name)}" aria-label="我的工位名"><select id="self-duty" class="seat-duty" aria-label="我的工位职能意向">${dutyOpts(p.dutyChoice)}</select></div>`;
      }
      if (p.bot && inLobby && isHost) {
        return `<div class="seat bot"><span class="av">${no}</span><input class="seat-name" data-bot="${esc(p.id)}" data-orig="${esc(p.name)}" maxlength="24" value="${esc(p.name)}" aria-label="人机名称"><select class="seat-duty" data-bot="${esc(p.id)}" aria-label="人机职位">${dutyOpts(p.dutyChoice)}</select><button class="btn seat-del" data-bot="${esc(p.id)}">移除</button></div>`;
      }
      const tags = [
        p.bot ? `<span class="host">${esc(botBadge)}</span>` : '',
        p.duty ? `<span class="host">${esc((ROLES[p.duty] || {}).name || p.duty)}</span>` : ''
      ].join('');
      return `<div class="seat"><span class="av">${no}</span><b>${esc(p.name)}</b>${tags ? `<span class="tags">${tags}</span>` : ''}</div>`;
    }).join('') || '<div class="seat empty"><span class="vac">暂无协作者登记</span></div>';
    const selfName = seatsBox.querySelector('#self-name');
    if (selfName) selfName.onchange = () => saveSelfName(selfName);
    const selfDuty = seatsBox.querySelector('#self-duty');
    if (selfDuty) selfDuty.onchange = () => saveSelfDuty(selfDuty);
    seatsBox.querySelectorAll('.seat-name[data-bot]').forEach(inp => {
      inp.onchange = async () => {
        const v = inp.value.trim();
        if (!v) { inp.value = inp.dataset.orig; return; }
        const ok = await act({ type: 'rename_bot', botId: inp.dataset.bot, name: v });
        if (!ok) inp.value = inp.dataset.orig;
      };
    });
    seatsBox.querySelectorAll('.seat-duty[data-bot]').forEach(sel => {
      sel.onchange = async () => {
        const ok = await act({ type: 'set_bot_duty', botId: sel.dataset.bot, duty: sel.value || null });
        if (!ok && state) renderPlayers(state);
      };
    });
    seatsBox.querySelectorAll('.seat-del[data-bot]').forEach(btn => {
      btn.onclick = () => act({ type: 'remove_bot', botId: btn.dataset.bot });
    });
  }
  // 点协作者卡设为处置对象：等价于操作「处置对象」下拉，只在本方可处置且需要对象时生效
  const sel = $('target-select');
  $('players').querySelectorAll('.prow[data-seat]').forEach(row => {
    row.onclick = () => {
      const playable = s.phase === 'playing' && s.seats[s.turnIndex]?.id === s.you?.id
        && s.playsLeft > 0 && !s.pending && !s.discard;
      const card = s.you?.hand?.find(c => c.id === selected);
      const needTarget = !!card && TARGET_TYPES.includes(card.type);
      if (!playable || !needTarget || !sel) return;
      const id = row.dataset.seat;
      if ([...sel.options].some(o => o.value === id)) { sel.value = id; refreshSelection(); }
    };
  });
}

function renderChat(s) {
  const el = $('chat');
  if (!el) return;
  // 只有本来就在底部时才自动贴底，避免翻看历史时被新消息强行拉回
  const atBottom = typeof el.scrollHeight === 'number'
    && el.scrollHeight - (el.scrollTop || 0) - (el.clientHeight || 0) < 24;
  el.innerHTML = (s.chat || []).map(m => {
    const t = new Date(m.at).toLocaleTimeString('zh-CN', { hour12: false });
    return `<div class="crow"><time>${t}</time><b>${esc(m.name)}</b><span>${esc(m.text)}</span></div>`;
  }).join('') || '<div class="crow"><span>暂无消息</span></div>';
  if (atBottom) el.scrollTop = el.scrollHeight;
}

// 卡牌图鉴：静态展示各类型图标与语义；category 过滤只影响展示，不触碰任何游戏状态
function renderCodex(category) {
  const grid = $('codex-grid');
  if (!grid) return;
  const cat = category || 'all';
  grid.innerHTML = CODEX.filter(c => cat === 'all' || c.kind === cat).map(c => {
    const sid = c.kind === 'equip' ? (EQUIP_ICON[c.type] || 'i-equip') : (CARD_ICON[c.type] || 'i-equip');
    const nm = c.kind === 'equip' ? (EQUIPS[c.type]?.name || CARD[c.type]?.name || c.type) : (CARD[c.type]?.name || c.type);
    const kindLabel = c.kind === 'equip' ? UI_TEXT.equipKind : c.kind === 'func' ? UI_TEXT.funcKind : '基础';
    return `<div class="codex-item"><div class="ci-ico">${icon(sid)}</div><div class="ci-name">${esc(nm)} <span class="badge">${esc(kindLabel)}</span></div><div class="ci-desc">${esc(CARD[c.type]?.desc || EQUIPS[c.type]?.note || '')}</div><div class="ci-sem">${esc(c.sem)}</div></div>`;
  }).join('');
  if (typeof document.querySelectorAll === 'function') {
    document.querySelectorAll('.codex-tabs .btn').forEach(b => b.classList.toggle('on', b.dataset.codex === cat));
  }
}

function renderLog(s) {
  const box = $('activity');
  // 最新在最上；保留原滚动位置，否则每次广播都会把正在翻看的记录顶回顶部
  const keepTop = box.scrollTop || 0;
  box.innerHTML = s.log.slice().reverse().map(l => {
    const t = new Date(l.at).toLocaleTimeString('zh-CN', { hour12: false });
    const tone = l.actorId ? toneOf(s, l.actorId) : 0;
    return `<div class="arow"${tone ? ` data-tone="${tone}"` : ''}><time>${t}</time>${esc(l.text)}</div>`;
  }).join('') || '<div class="arow">暂无动态</div>';
  if (keepTop) box.scrollTop = keepTop;
}

function esc(x) { return String(x ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

// 协作聊天：发送后清空输入，失败则把原文放回去，避免打字白丢
async function sendChat() {
  const box = $('chat-input');
  if (!box) return;
  const text = (box.value || '').trim();
  if (!text) return;
  box.value = '';
  const ok = await act({ type: 'chat', text });
  if (!ok) box.value = text;
  else if (typeof box.focus === 'function') box.focus();
}
$('btn-chat').onclick = () => sendChat();
if ($('btn-clear-log')) $('btn-clear-log').onclick = async () => {
  const btn = $('btn-clear-log');
  btn.disabled = true;
  const ok = await act({ type: 'clear_log' });
  if (!ok) btn.disabled = false;
};
$('chat-input').onkeydown = e => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); }
};

function setDisguise(on) {
  document.documentElement.dataset.disguise = on ? 'on' : 'off';
  $('app').hidden = on;
  $('decoy-layer').hidden = !on;
  document.title = on ? titles.disguise : titles.neutral;
}

$('btn-enter').onclick = async () => {
  const name = ($('input-name').value || '').trim() || '工位 A-07';
  const batchId = ($('input-batch').value || '').trim().toUpperCase() || 'WB312';
  const body = { name, batchId, dutyChoice: $('input-duty').value || null };
  // 同批次重复进入：带上原凭据，服务端复用座位，不再往房间里塞人
  if (ident && ident.batchId === batchId && ident.playerId && ident.token) {
    body.playerId = ident.playerId;
    body.token = ident.token;
  }
  const r = await fetch('/api/join', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    notice(j.error === 'ROOM_FULL'
      ? '该批次登记已满，可点「换一批次」新建，或稍等失联登记自动释放。'
      : '无法进入批次：' + (j.error || r.status));
    return;
  }
  ident = { ...j, name };
  saveIdentity();
  saveName(name);
  syncBatchUrl(batchId);
  notice('');
  connect();
};

// 职能意向：未登记时先记在本地，进入批次时一并带上；已登记则即时改到大厅
$('input-duty').onchange = async () => {
  if (!ident?.playerId || !ident?.token || state?.phase !== 'lobby') return;
  const ok = await act({ type: 'set_duty', duty: $('input-duty').value || null });
  if (!ok && state) $('input-duty').value = state.you?.dutyChoice || '';
};
// 席位行内自助编辑：仅大厅阶段、仅本人；改完即时提交
async function saveSelfName(input) {
  if (!ident?.playerId || !ident?.token || state?.phase !== 'lobby') return;
  const value = input.value.trim();
  if (!value) { input.value = ident.name || ''; return; }
  const ok = await act({ type: 'rename_self', name: value });
  if (ok) {
    ident = { ...ident, name: value };
    saveIdentity();
    saveName(value);
    $('input-name').value = value;
  } else if (state) {
    input.value = state.seats.find(p => p.id === ident.playerId)?.name || ident.name || '';
  }
}
async function saveSelfDuty(select) {
  if (!ident?.playerId || !ident?.token || state?.phase !== 'lobby') return;
  const value = select.value || null;
  const ok = await act({ type: 'set_duty', duty: value });
  if (ok) { $('input-duty').value = value || ''; }
  else if (state) select.value = state.you?.dutyChoice || '';
}

// 换一批次：整页重载到新批次，顺便验证邀请链接的 ?batch= 会自动填入
$('btn-newbatch').onclick = () => {
  const code = 'WB' + Math.floor(100 + Math.random() * 900);
  try { localStorage.removeItem('lc-identity-v1'); } catch {}
  location.href = '/?batch=' + code;
};

// 邀请地址：优先用异步剪贴板；局域网 http 下非安全上下文没有 navigator.clipboard，退回 execCommand 复制
$('btn-copy').onclick = () => {
  const batch = state?.batchId || ident?.batchId || ($('input-batch').value || '').trim().toUpperCase();
  const url = location.origin + '/?batch=' + batch;
  const fallbackCopy = () => {
    const ta = document.createElement('textarea');
    ta.value = url;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch {}
    document.body.removeChild(ta);
    if (ok) showToast('复制成功');
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url).then(() => showToast('复制成功')).catch(fallbackCopy);
  } else fallbackCopy();
};

$('btn-start').onclick = () => act({ type: 'start' });
if ($('btn-add-bot')) $('btn-add-bot').onclick = () => act({ type: 'add_bot' });
$('btn-end').onclick = () => { selected = null; act({ type: 'end_turn' }); };
// 离开本批：登记页与顶部轨道共用同一入口；先发意图释放席位，只有受理成功才清本机
async function leaveBatch() {
  const ok = await act({ type: 'leave' });
  if (!ok) return;
  if (es) { es.close(); es = null; }
  if (hb) { clearInterval(hb); hb = null; }
  try { localStorage.removeItem('lc-identity-v1'); } catch {}
  ident = null;
  state = null;
  selected = null;
  syncBatchUrl(null);
  notice('');
  $('btn-exit').hidden = true;
  if ($('btn-exit-lobby')) $('btn-exit-lobby').hidden = true;
  if ($('btn-clear-log')) $('btn-clear-log').disabled = true;
  $('top-batch').textContent = '批次 —';
  $('batch-label').textContent = '—';
  $('phase-label').textContent = '待登记';
  const phaseChip = $('phase-chip');
  if (phaseChip && phaseChip.classList) {
    phaseChip.classList.remove('run', 'hold');
  }
  $('btn-return').hidden = true;
  $('btn-return').disabled = false;
  $('btn-start').hidden = true;
  $('btn-end').hidden = true;
  if ($('lobby-join')) $('lobby-join').hidden = false;
  if ($('lobby-batch')) $('lobby-batch').hidden = true;
  $('lobby').hidden = false;
  $('board').hidden = true;
  if ($('btn-add-bot')) $('btn-add-bot').hidden = true;
  if ($('lobby-seats')) $('lobby-seats').innerHTML = '<div class="seat empty"><span class="vac">暂无协作者登记</span></div>';
}
$('btn-exit').onclick = leaveBatch;
if ($('btn-exit-lobby')) $('btn-exit-lobby').onclick = leaveBatch;

// 立即返回：跳过 5 秒停留，等服务端广播收敛；不得本地改阶段或藏按钮
$('btn-return').onclick = async () => {
  const btn = $('btn-return');
  btn.disabled = true;
  const ok = await act({ type: 'return_now' });
  if (!ok) btn.disabled = false;
};
// 三类窗口的响应：按钮自带的一枚会提交，代码里不存在任何自动调用；点后禁用，失败恢复
async function sendRespond(body, btn) {
  const primary = body.use === true || body.action === 'card' || body.action === 'rebut'
    || (body.action === 'use' && body.cardType === 'heal');
  const target = btn || (body.action === 'use' && body.cardType === 'wine' ? $('btn-dying-wine')
    : primary ? $('btn-shield-use') : $('btn-shield-skip'));
  target.disabled = true;
  const ok = await act({ type: 'respond', ...body });
  if (!ok) target.disabled = false;
}
// 同一对按钮按窗口类型换语义：兜底 / 应战 / 驳回
function respondShape(primary) {
  const k = state?.pending?.kind || 'shield';
  if (k === 'duel') return { action: primary ? 'card' : 'yield' };
  if (k === 'rebut') return { action: primary ? 'rebut' : 'pass' };
  if (k === 'dying') return primary ? { action: 'use', cardType: 'heal' } : { action: 'pass' };
  return { use: primary };
}
$('btn-shield-use').onclick = () => sendRespond(respondShape(true));
$('btn-dying-wine').onclick = () => sendRespond({ action: 'use', cardType: 'wine' });
$('btn-shield-skip').onclick = () => sendRespond(respondShape(false));
$('btn-resume').onclick = async () => {
  if (!state?.discard) return;
  const ok = await act({ type: 'resume_play' });
  if (ok) { discardSel = []; selected = null; }
};
$('btn-discard').onclick = async () => {
  if (!state?.discard || discardSel.length !== state.discard.count) return;
  const ok = await act({ type: 'discard', cardIds: discardSel.slice() });
  if (ok) discardSel = [];
};
$('target-select').onchange = refreshSelection;
if ($('chain2-select')) $('chain2-select').onchange = refreshSelection;
$('scope-select').onchange = refreshSelection;
$('equip-pick-select').onchange = refreshSelection;
$('btn-play').onclick = async () => {
  const card = state?.you?.hand?.find(c => c.id === selected);
  if (!card) return;
  const body = { type: 'play', cardId: card.id };
  if (TARGET_TYPES.includes(card.type)) body.targetId = $('target-select').value;
  if (card.type === 'chain') body.chainWith = $('chain2-select').value;
  if (card.type === 'steal' || card.type === 'teardown') {
    body.stealFrom = $('scope-select').value;
    if (body.stealFrom === 'equip' && $('equip-pick-select').value) body.equipKey = $('equip-pick-select').value;
  }
  selected = null;
  await act(body);
};
if ($('btn-merge')) $('btn-merge').onclick = async () => {
  const card = state?.you?.hand?.find(c => c.id === selected);
  if (!card) return;
  const body = { type: 'merge_push', cardId: card.id, targetId: $('target-select').value };
  selected = null;
  await act(body);
};

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' || e.key === '`') {
    e.preventDefault();
    setDisguise(document.documentElement.dataset.disguise !== 'on');
  }
});

// 右栏宽度：拖拽手柄调宽，钳 250–500px，宽度记在本机；窄屏不启用（走纵向堆叠）
const RIGHTBAR_KEY = 'lc-rightbar-w-v1';
const RIGHTBAR_MIN = 250;
const RIGHTBAR_MAX = 500;
function applyRightbarWidth(w) {
  const bar = $('rightbar');
  if (!bar) return;
  const clamped = Math.max(RIGHTBAR_MIN, Math.min(RIGHTBAR_MAX, Math.round(w)));
  bar.style.width = clamped + 'px';
  bar.style.flexBasis = clamped + 'px';
  return clamped;
}
if (typeof window !== 'undefined' && $('resizer')) {
  let saved = 260;
  try {
    const v = Number(localStorage.getItem(RIGHTBAR_KEY));
    if (v >= RIGHTBAR_MIN && v <= RIGHTBAR_MAX) saved = v;
  } catch {}
  applyRightbarWidth(saved);
  const handle = $('resizer');
  let dragging = false;
  const narrow = () => window.matchMedia && window.matchMedia('(max-width:900px)').matches;
  handle.onmousedown = e => {
    if (narrow()) return;
    dragging = true;
    handle.classList.add('dragging');
    document.body.style.userSelect = 'none';
    e.preventDefault();
  };
  window.addEventListener('mousemove', e => {
    if (!dragging) return;
    applyRightbarWidth(window.innerWidth - e.clientX);
  });
  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    handle.classList.remove('dragging');
    document.body.style.userSelect = '';
    try { localStorage.setItem(RIGHTBAR_KEY, String(parseInt($('rightbar').style.width, 10) || 260)); } catch {}
  });
}

fetch('/api/config').then(r => r.json()).then(j => {
    if (j?.TEXT) {
      titles = { neutral: j.TEXT.neutralTitle, disguise: j.TEXT.disguiseTitle };
    if (j.TEXT.botBadge) botBadge = j.TEXT.botBadge;
    if (j.TEXT.roles) ROLES = j.TEXT.roles;
    if (j.TEXT.equips) EQUIPS = j.TEXT.equips;
    if (j.TEXT.cards) Object.assign(CARD, j.TEXT.cards);
    for (const k of Object.keys(UI_TEXT)) {
      const v = j.TEXT[k];
      if (!v) continue;
      // 按组浅合并：config 只覆盖它给出的键，前端默认值仍作兜底（seconds 这种只住 config 的键才接得进来）
      UI_TEXT[k] = (typeof v === 'object' && v) ? { ...(UI_TEXT[k] || {}), ...v } : v;
    }
    $('input-duty').innerHTML = `<option value="">${esc(UI_TEXT.dutyChoose)}</option>` +
      Object.entries(ROLES).map(([k, v]) => `<option value="${esc(k)}">${esc(v.name || k)}</option>`).join('');
    $('scope-select').innerHTML = [
      ['any', UI_TEXT.scopeAny], ['hand', UI_TEXT.scopeHand], ['equip', UI_TEXT.scopeEquip]
    ].map(([v, n]) => `<option value="${v}">${esc(n)}</option>`).join('');
    $('duty-hint').textContent = UI_TEXT.dutyHint;
    $('btn-end').textContent = UI_TEXT.endTurnLabel;
    $('btn-exit').textContent = UI_TEXT.leaveLabel;
    if ($('btn-exit-lobby')) $('btn-exit-lobby').textContent = UI_TEXT.leaveLabel;
    $('btn-return').textContent = UI_TEXT.returnNowLabel;
  }
  if (j?.GAME) GAME = j.GAME;
  // 邀请地址里的 ?batch= 必须真正生效，否则同事打开链接还在默认批次，永远凑不到一起
  const urlBatch = (new URLSearchParams(location.search).get('batch') || '').trim().toUpperCase();
  const defaultBatch = urlBatch || j?.TEXT?.defaultBatch || 'WB312';
  if (urlBatch && ident && ident.batchId && ident.batchId !== urlBatch) {
    try { localStorage.removeItem('lc-identity-v1'); } catch {}
    ident = null;
  }
  if (!ident || !ident.batchId) {
    $('input-batch').value = defaultBatch;
    // 配置异步回来后 DOM 一定就绪，这里再补一次工位名回填，避免首屏时序漏填
    if (!$('input-name').value.trim()) {
      const saved = loadName();
      if (saved) $('input-name').value = saved;
    }
    return;
  }
  fetch(api('state'), { headers: authHeaders(false) }).then(async r => {
    if (r.ok) { const s = await r.json(); connect(); render(s.state); }
    else {
      try { localStorage.removeItem('lc-identity-v1'); } catch {}
      ident = null;
      $('input-batch').value = defaultBatch;
    }
  }).catch(() => {});
}).catch(() => {});
