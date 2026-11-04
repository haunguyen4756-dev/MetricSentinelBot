// Metric Sentinel Telegram bot (một file duy nhất).
// Người dùng nhắn /start cho bot là được đăng ký, sau đó bot tự nhắn mỗi khi một pool trên Metric thay đổi.
//
// CÁCH CHẠY (cần Node 20 trở lên):
//   1. Chat với @BotFather trong Telegram, gửi /newbot, lấy TOKEN.
//   2. Chạy:   TELEGRAM_BOT_TOKEN=token_của_bạn node bot.mjs
//   3. Mở bot trong Telegram, gửi /start. Xong.
//
// Biến môi trường tùy chọn: POLL_MS (3000), CONFIRM_MS (8000), DATA_DIR (.// Metric Sentinel Telegram bot (một file duy nhất).
// Người dùng nhắn /start cho bot là được đăng ký, sau đó bot tự nhắn mỗi khi một pool trên Metric thay đổi.
//
// CÁCH CHẠY (cần Node 20 trở l// Metric Sentinel Telegram bot (một file duy nhất).
// Người dùng nhắn /start cho bot là được đăng ký, sau đó bot tự nhắn mỗi khi một pool trên Metric thay đổi.
//
// CÁCH CHẠY (cần Node 20 trở lên):
//   1. Chat với @BotFather trong Telegram, gửi /newbot, lấy TOKEN.
//   2. Chạy:   TELEGRAM_BOT_TOKEN=token_của_bạn node bot.mjs
//   3. Mở bot trong Telegram, gửi /start. Xong.
//
// Biến môi trường tùy chọn: POLL_MS (3000), CONFIRM_MS (8000), DATA_DIR (./data), DASHBOARD_URL,
// FIREBASE_SERVICE_ACCOUNT (lưu người đăng ký vào Firestore thay cho file, cần khi chạy trên Render miễn phí).
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';

/* ================= logic phát hiện thay đổi ================= */
const REASON={curator_unverified:'curator not verified',stop_loss_mutable:'stop-loss can be changed',app_missing:'pool missing from the Metric app',anchored_feed_unmatched:'anchored feed does not match expected setup'};
const STATUS={healthy:'Quotable',feed_down:'Feed down',pool_refused:'Pool refused',pool_paused:'Paused',unknown:'Unknown'};
const RANK={green:3,yellow:2,red:1};

function nf(v,d=2){return (v==null||!isFinite(v))?'—':v.toLocaleString('en-US',{minimumFractionDigits:d,maximumFractionDigits:d})}
function cu(v){if(v==null||!isFinite(v))return '—';const a=Math.abs(v);const s=a>=1e9?nf(a/1e9,2)+'B':a>=1e6?nf(a/1e6,2)+'M':a>=1e3?nf(a/1e3,1)+'K':nf(a,0);return (v<0?'-':'')+'$'+s}
function short(a){return a?String(a).slice(0,6)+'…'+String(a).slice(-4):'—'}
function toNum(v){if(v==null||v==='')return null;const n=Number(v);return isFinite(n)?n:null}
function hash(s){let h=2166136261;for(let i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619)}return h>>>0}

function score(o){let t={green:40,yellow:25,red:5}[o.tier];if(t===undefined)t=10;
  return Math.min(100,t+(o.status==='healthy'?25:0)+(o.locked?10:0)+(o.verified?10:0)+(!o.paused?10:0)+(o.stop?5:0))}

function norm(p,chainId){
  const cs=p.classificationSummary||{},ad=p.analytics24h||{},ed=p.extensionDetails||{};
  let cool=null;try{cool=BigInt(p.priceProviderCooldownSecs)}catch(e){}
  const never=p.lockedPricing===true||(cool!==null&&cool>=BigInt('9007199254740992'));
  const o={chainId,id:chainId+':'+String(p.poolAddress).toLowerCase(),addr:p.poolAddress,
    pair:p.pair||((p.token0Symbol||'?')+'/'+(p.token1Symbol||'?')),
    tvl:toNum(p.tvlFiat!=null?p.tvlFiat:ad.tvlFiat),
    tier:cs.tierQualification||'unclassified',reasons:cs.reasonCodes||[],status:p.priceProviderStatus||'unknown',
    locked:never,verified:!!p.verifiedAdmin,admin:p.admin||p.creator||'',adminName:p.adminUsername||null,
    paused:(p.pauseLevel||0)>0,pend:!!p.priceProviderChange,
    adminPct:p.spreadAdminFeeE6!=null?p.spreadAdminFeeE6/1e4:null,protoPct:p.spreadProtocolFeeE6!=null?p.spreadProtocolFeeE6/1e4:null,
    stop:ed.stopLoss||null};
  o.curName=o.adminName||short(o.admin);
  o.score=score(o);
  return o;
}

function mkEv(now,type,sev,p,detail){
  return {id:Math.random().toString(36).slice(2),ts:now,type,sev,pid:p.id,pair:p.pair,chain:p.chainId,cur:p.curName,detail};
}
function snapOf(p){return {st:p.status,pz:p.paused,tier:p.tier,rs:p.reasons.slice(),ap:p.adminPct,pp:p.protoPct,pend:p.pend,tvl:p.tvl||0}}

function diffPool(p,o,n,now){
  var ev=[];
    if(o.st!==n.st){
      if(n.st==='healthy')ev.push(mkEv(now,'status','good',p,'Quoting again (was '+(STATUS[o.st]||o.st)+').'));
      else ev.push(mkEv(now,'status','crit',p,'Price status is now “'+(STATUS[n.st]||n.st)+'”. The pool cannot quote.'));
    }
    if(o.pz!==n.pz)ev.push(mkEv(now,'pause',n.pz?'crit':'good',p,n.pz?'Pool paused. Swaps are blocked.':'Pool resumed. Swaps are open again.'));
    if(o.tier!==n.tier){var d=(RANK[n.tier]||0)-(RANK[o.tier]||0);ev.push(mkEv(now,'tier',d<0?(n.tier==='red'?'crit':'warn'):'good',p,'Tier moved from '+o.tier+' to '+n.tier+'.'))}
    n.rs.forEach(function(r){if(o.rs.indexOf(r)<0)ev.push(mkEv(now,'flag','warn',p,'New risk flag: '+(REASON[r]||r)+'.'))});
    if(o.ap!=null&&n.ap!=null&&Math.abs(o.ap-n.ap)>=0.05)ev.push(mkEv(now,'fee',n.ap>o.ap?'warn':'info',p,'Curator fee share '+nf(o.ap,1)+'% → '+nf(n.ap,1)+'%. LPs keep '+(n.ap>o.ap?'less':'more')+'.'));
    if(o.pp!=null&&n.pp!=null&&Math.abs(o.pp-n.pp)>=0.05)ev.push(mkEv(now,'fee',n.pp>o.pp?'warn':'info',p,'Metric fee share '+nf(o.pp,1)+'% → '+nf(n.pp,1)+'%.'));
    if(o.pend!==n.pend)ev.push(mkEv(now,'provider',n.pend?'crit':'info',p,n.pend?'A price provider change is pending. Quoted prices may change.':'The pending price provider change cleared.'));
    if(o.tvl>0){var ch=(n.tvl-o.tvl)/o.tvl;
      if(ch<=-0.10&&o.tvl-n.tvl>=10000)ev.push(mkEv(now,'tvl','warn',p,'TVL fell '+nf(Math.abs(ch)*100,0)+'% ('+cu(o.tvl)+' → '+cu(n.tvl)+').'));
      else if(ch>=0.25&&n.tvl-o.tvl>=50000)ev.push(mkEv(now,'tvl','info',p,'TVL rose '+nf(ch*100,0)+'% ('+cu(o.tvl)+' → '+cu(n.tvl)+').'))}
  return ev;
}

/* Bộ phát hiện có trạng thái: xác nhận kéo dài, mốc ổn định, cooldown TVL. */
function createDetector({confirmMs=8000,tvlCoolMs=1800000,refreshMs=600000}={}){
  const st={prev:null,pc:{},cool:{}};
  function detect(pools,now=Date.now()){
    const out=[],cur={};
    for(const p of pools){
      const n=snapOf(p);n.at=now;
      if(!st.prev){cur[p.id]=n;continue}
      const o=st.prev[p.id];
      if(!o){cur[p.id]=n;out.push(mkEv(now,'new','info',p,'New pool listed with '+cu(p.tvl)+' TVL.'));continue}
      const ev=diffPool(p,o,n,now);
      if(!ev.length){delete st.pc[p.id];cur[p.id]=(now-(o.at||0)>refreshMs)?n:o;continue}
      const sig=ev.map(e=>e.type+'|'+e.sev).join(',');
      let pc=st.pc[p.id];
      if(!pc||pc.sig!==sig)pc=st.pc[p.id]={sig,since:now};
      if(now-pc.since<confirmMs){cur[p.id]=o;continue}
      delete st.pc[p.id];cur[p.id]=n;
      for(const e of ev){
        const k=p.id+'|'+e.type;
        if(e.type==='tvl'&&st.cool[k]&&now-st.cool[k]<tvlCoolMs)continue;
        st.cool[k]=now;out.push(e);
      }
    }
    st.prev=cur;
    return out;
  }
  return {st,detect};
}

/* ================= giao diện trong Telegram ================= */
const TYPES = { status: 'Feed / status', pause: 'Pause', tier: 'Tier', flag: 'Risk flag', fee: 'Fee share', provider: 'Provider change', tvl: 'TVL', new: 'New pool' };
const DEFAULT_TYPES = Object.keys(TYPES); // mặc định nhận mọi loại thay đổi
const MAX_WATCH = 50;
const SEV_RANK = { crit: 3, warn: 2, good: 1, info: 1 };
const MIN_RANK = { crit: 3, warn: 2, all: 1 };
const SEV_LABEL = { crit: 'critical only', warn: 'critical + warnings', all: 'everything' };
const ICON = { crit: '🔴', warn: '🟠', good: '🟢', info: '🔵' };
const TIER_ICON = { green: '🟢', yellow: '🟡', red: '🔴' };
const CHAINS = { 1: 'Ethereum', 56: 'BNB Chain', 4663: 'Robinhood Chain', 46630: 'Robinhood Chain Testnet' };

const newSub = (user = '') => ({ sev: 'all', types: DEFAULT_TYPES.slice(), watchOnly: false, watch: [], muted: false, user, createdAt: Date.now() });
const chainName = id => CHAINS[id] || ('Chain ' + id);
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const usd = v => { if (v == null || !isFinite(v)) return '—'; const a = Math.abs(v); return '$' + (a >= 1e9 ? (a / 1e9).toFixed(2) + 'B' : a >= 1e6 ? (a / 1e6).toFixed(2) + 'M' : a >= 1e3 ? (a / 1e3).toFixed(1) + 'K' : a.toFixed(0)); };

/** Người này có muốn nhận alert e không? */
function wants(sub, e) {
  if (!sub || sub.muted) return false;
  if ((SEV_RANK[e.sev] || 1) < (MIN_RANK[sub.sev] || 2)) return false;
  if (!(Array.isArray(sub.types) ? sub.types : DEFAULT_TYPES).includes(e.type)) return false;
  if (sub.watchOnly && !(sub.watch || []).includes(e.pid)) return false;
  return true;
}

function fmtEvents(list, dashboardUrl) {
  const body = list.map(e => `${ICON[e.sev] || '🔵'} <b>${esc(e.pair)}</b> · ${esc(chainName(e.chain))}${e.cur ? ' · ' + esc(e.cur) : ''}\n${esc(e.detail)}`).join('\n\n');
  return body + (dashboardUrl ? `\n\n<a href="${esc(dashboardUrl)}">Open dashboard</a>` : '');
}

function settingsText(sub) {
  const types = (sub.types || []).length === Object.keys(TYPES).length ? 'all types' : (sub.types || []).map(t => TYPES[t] || t).join(', ') || 'none';
  return `<b>Alert settings</b>\n\n`
    + `Status: ${sub.muted ? '🔕 muted' : '🔔 active'}\n`
    + `Severity: ${SEV_LABEL[sub.sev] || SEV_LABEL.warn}\n`
    + `Types: ${esc(types)}\n`
    + `Pools: ${sub.watchOnly ? `watched only (${(sub.watch || []).length})` : 'all pools'}\n\n`
    + `Use /watch WETH/USDC to follow a pool, /pools to see the biggest pools.`;
}

const btn = (text, data) => ({ text, callback_data: data });
function settingsKeyboard(sub) {
  const sev = (k, label) => btn((sub.sev === k || (!sub.sev && k === 'warn') ? '● ' : '') + label, 'sev:' + k);
  const rows = [[sev('crit', 'Critical'), sev('warn', 'Crit + warn'), sev('all', 'All')]];
  const keys = Object.keys(TYPES);
  for (let i = 0; i < keys.length; i += 2) rows.push(keys.slice(i, i + 2).map(k => btn(((sub.types || []).includes(k) ? '✓ ' : '✗ ') + TYPES[k], 'ty:' + k)));
  rows.push([btn(sub.watchOnly ? '✓ Watched pools only' : '✗ Watched pools only', 'wm'), btn(`Watchlist (${(sub.watch || []).length})`, 'wl')]);
  rows.push([btn('Send test', 'test'), btn(sub.muted ? '🔔 Unmute' : '🔕 Mute', 'mute')]);
  rows.push([btn('Stop alerts', 'stop')]);
  return { inline_keyboard: rows };
}

function watchlistView(sub, poolById) {
  const w = sub.watch || [];
  const name = id => { const p = poolById.get(id); return p ? `${p.pair} · ${chainName(p.chainId)}` : id; };
  const text = w.length ? `<b>Your watchlist</b> (${w.length}/${MAX_WATCH})\nTap a pool to remove it.\n\nAdd more with /watch WETH/USDC` : `<b>Your watchlist is empty</b>\n\nAdd a pool with /watch WETH/USDC or /watch 0xPoolAddress`;
  const rows = w.map(id => [btn('✕ ' + name(id), 'w-:' + id)]);
  rows.push([btn('‹ Back to settings', 'back')]);
  return { text, kb: { inline_keyboard: rows } };
}
function confirmStopView() {
  return { text: '<b>Stop all alerts?</b>\nYour settings will be deleted. You can come back any time with /start.', kb: { inline_keyboard: [[btn('Yes, stop', 'stop!'), btn('Cancel', 'back')]] } };
}

/** Xử lý một lần bấm nút. Sửa sub tại chỗ. Trả về { view, toast, test, remove, changed } */
function onCallback(sub, data) {
  const i = data.indexOf(':'), k = i < 0 ? data : data.slice(0, i), arg = i < 0 ? '' : data.slice(i + 1);
  const r = { view: 'settings', toast: '', changed: false };
  if (k === 'sev' && MIN_RANK[arg]) { sub.sev = arg; r.changed = true; }
  else if (k === 'ty' && TYPES[arg]) { const a = new Set(sub.types || []); a.has(arg) ? a.delete(arg) : a.add(arg); sub.types = Object.keys(TYPES).filter(t => a.has(t)); r.changed = true; }
  else if (k === 'wm') { sub.watchOnly = !sub.watchOnly; r.changed = true; if (sub.watchOnly && !(sub.watch || []).length) r.toast = 'Add pools with /watch first, or you will get no alerts.'; }
  else if (k === 'mute') { sub.muted = !sub.muted; r.changed = true; r.toast = sub.muted ? 'Alerts muted' : 'Alerts on'; }
  else if (k === 'test') { r.test = true; r.toast = 'Test sent'; }
  else if (k === 'wl') r.view = 'watchlist';
  else if (k === 'w-') { sub.watch = (sub.watch || []).filter(x => x !== arg); r.view = 'watchlist'; r.changed = true; r.toast = 'Removed'; }
  else if (k === 'w+') {
    sub.watch = sub.watch || [];
    r.id = arg; r.view = 'added';
    if (sub.watch.includes(arg)) r.toast = 'Already on your watchlist';
    else if (sub.watch.length >= MAX_WATCH) { r.toast = `Watchlist is full (${MAX_WATCH})`; r.view = 'watchlist'; }
    else { sub.watch.push(arg); r.changed = true; r.toast = 'Added to watchlist'; }
  }
  else if (k === 'stop') r.view = 'confirmStop';
  else if (k === 'stop!') { r.remove = true; r.view = 'removed'; }
  else if (k === 'back') r.view = 'settings';
  return r;
}

/** Tìm pool theo cặp token, tên curator hoặc địa chỉ. Mọi từ phải khớp. */
function searchPools(pools, q, limit = 8) {
  const toks = String(q).toLowerCase().split(/[\s\/\-_,]+/).filter(Boolean);
  if (!toks.length) return { hits: [], total: 0 };
  const all = pools.filter(p => { const hay = `${p.pair} ${p.addr} ${p.curName} ${chainName(p.chainId)}`.toLowerCase(); return toks.every(t => hay.includes(t)); }).sort((a, b) => (b.tvl || 0) - (a.tvl || 0));
  return { hits: all.slice(0, limit), total: all.length };
}
const poolLabel = p => `${p.pair} · ${chainName(p.chainId)} · ${usd(p.tvl)}`;

function poolsText(pools, n = 10, filter = '') {
  const top = pools.slice().sort((a, b) => (b.tvl || 0) - (a.tvl || 0)).slice(0, n);
  if (!top.length) return 'Pool data is still loading. Try again in a few seconds.';
  return `<b>Top ${top.length} pools by TVL${filter ? ' · ' + esc(filter) : ''}</b>\n\n` + top.map((p, i) =>
    `${i + 1}. <b>${esc(p.pair)}</b> · ${esc(chainName(p.chainId))} · ${usd(p.tvl)}\n    ${TIER_ICON[p.tier] || '⚪'} ${esc(p.tier)} · ${esc(STATUS[p.status] || p.status)}${p.paused ? ' · paused' : ''}`).join('\n');
}

function addedView(sub, poolById, id) {
  const p = poolById.get(id), name = p ? `${p.pair} · ${chainName(p.chainId)}` : id;
  return {
    text: `✅ <b>${esc(name)}</b> is on your watchlist (${(sub.watch || []).length}/${MAX_WATCH}).`
      + (sub.watchOnly ? '' : '\n\nYou still get alerts for all pools. Turn on "Watched pools only" in /settings to get only these.'),
    kb: { inline_keyboard: [[btn('Watchlist', 'wl'), btn('Settings', 'back')]] }
  };
}

/* ================= lưu người đăng ký ================= */
async function createStore(env, log) {
  return env.FIREBASE_SERVICE_ACCOUNT ? firestoreStore(env, log) : fileStore(env.DATA_DIR || './data', log);
}

async function fileStore(dir, log) {
  const file = path.join(dir, 'bot.json');
  let data = { subs: {}, state: null };
  try { data = JSON.parse(await fs.readFile(file, 'utf8')); data.subs = data.subs || {}; }
  catch (e) { if (e.code !== 'ENOENT') log('Không đọc được', file, e.message); }
  await fs.mkdir(dir, { recursive: true });
  let timer = null, dirty = false, writing = Promise.resolve();
  const write = () => {
    dirty = false;
    writing = writing.then(async () => { const tmp = file + '.tmp'; await fs.writeFile(tmp, JSON.stringify(data)); await fs.rename(tmp, file); })
      .catch(e => log('Lỗi ghi file:', e.message));
    return writing;
  };
  const sched = () => { dirty = true; if (!timer) timer = setTimeout(() => { timer = null; write(); }, 500); };
  return {
    kind: 'file',
    async loadAll() { return { subs: data.subs, state: data.state }; },
    saveSub(id, s) { data.subs[id] = s; sched(); },
    removeSub(id) { delete data.subs[id]; sched(); },
    saveState(st) { data.state = st; sched(); },
    async flush() { if (timer) { clearTimeout(timer); timer = null; } if (dirty) write(); await writing; }
  };
}

async function firestoreStore(env, log) {
  const admin = (await import('firebase-admin')).default;
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(env.FIREBASE_SERVICE_ACCOUNT)) });
  const db = admin.firestore();
  db.settings({ ignoreUndefinedProperties: true });
  const pending = new Map();
  let timer = null;
  const flushNow = async () => {
    timer = null;
    const items = [...pending]; pending.clear();
    for (const [id, v] of items) {
      try { const ref = db.collection('bot_subscribers').doc(id); if (v === null) await ref.delete(); else await ref.set(v); }
      catch (e) { log('Firestore lỗi:', e.message); if (!pending.has(id)) pending.set(id, v); }
    }
    if (pending.size && !timer) timer = setTimeout(flushNow, 5000);
  };
  const sched = () => { if (!timer) timer = setTimeout(flushNow, 500); };
  return {
    kind: 'firestore',
    async loadAll() {
      const subs = {}; (await db.collection('bot_subscribers').get()).forEach(d => { subs[d.id] = d.data(); });
      let state = null; const s = await db.doc('bot_meta/state').get();
      if (s.exists) { try { state = JSON.parse(s.data().json); } catch (e) { /* bỏ qua */ } }
      return { subs, state };
    },
    saveSub(id, s) { pending.set(id, s); sched(); },
    removeSub(id) { pending.set(id, null); sched(); },
    saveState(st) { db.doc('bot_meta/state').set({ json: JSON.stringify(st), savedAt: Date.now() }).catch(e => log('Firestore lỗi:', e.message)); },
    async flush() { if (timer) clearTimeout(timer); await flushNow(); }
  };
}

/* ================= bot ================= */
const env = process.env;
const TOKEN = env.TELEGRAM_BOT_TOKEN;
if (!TOKEN) { console.error('Thiếu TELEGRAM_BOT_TOKEN (lấy từ @BotFather).'); process.exit(1); }
const BASES = env.METRIC_API_BASE ? [env.METRIC_API_BASE] : ['https://api.metric.xyz'];
const POLL_MS = +env.POLL_MS || 3000;                                        // khoảng nghỉ giữa hai lần gọi API
const CONFIRM_MS = env.CONFIRM_MS != null ? +env.CONFIRM_MS : 8000;          // thay đổi phải kéo dài bấy lâu mới báo
const STATE_MAX_AGE = +env.STATE_MAX_AGE_MS || 30 * 60000;                   // trạng thái cũ hơn mức này thì bỏ, tránh báo dồn sau khi tắt lâu
const MAX_BACKOFF = 30000;
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- Telegram API ---------- */
async function tgApi(method, body, ms = 35000) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(ms) });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) { const e = new Error(j.description || ('HTTP ' + r.status)); e.code = j.error_code; e.retry = j.parameters && j.parameters.retry_after; throw e; }
  return j.result;
}
// Mọi tin nhắn đi qua một hàng đợi, cách nhau 40ms, để không vượt giới hạn của Telegram.
let chain = Promise.resolve();
const enqueue = fn => { const p = chain.then(fn); chain = p.catch(() => {}).then(() => sleep(40)); return p; };
async function call(method, body, retry = true) {
  try { return await tgApi(method, body, 15000); }
  catch (e) { if (e.code === 429 && retry) { await sleep((e.retry || 1) * 1000 + 200); return call(method, body, false); } throw e; }
}
const withKb = kb => (kb ? { reply_markup: kb } : {});
const send = (chat, text, kb) => enqueue(() => call('sendMessage', { chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true, ...withKb(kb) })).catch(e => onSendError(chat, e));
const edit = (chat, mid, text, kb) => enqueue(() => call('editMessageText', { chat_id: chat, message_id: mid, text, parse_mode: 'HTML', disable_web_page_preview: true, ...withKb(kb) })).catch(e => { if (!/not modified/i.test(e.message)) onSendError(chat, e); });
function onSendError(chat, e) {
  if (e.code === 403 || (e.code === 400 && /chat not found/i.test(e.message))) { // người dùng chặn bot
    if (subs.delete(String(chat))) { store.removeSub(String(chat)); log('Đã xóa người dùng chặn bot:', chat); }
    return;
  }
  log('Telegram lỗi:', e.message);
}

/* ---------- dữ liệu ---------- */
const subs = new Map();                 // chatId -> cài đặt
let store, POOLS = [], POOL_BY_ID = new Map();
const stat = { startedAt: Date.now(), lastData: 0, errs: 0, lastError: null, alerts: 0 };
const det = createDetector({ confirmMs: CONFIRM_MS });
const ago = t => t ? Math.round((Date.now() - t) / 1000) : null;

/* ---------- API Metric ---------- */
async function jget(url, ms = 15000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
  if (!r.ok) { const t = await r.text().catch(() => ''); throw new Error(`HTTP ${r.status} ${t.slice(0, 120)}`); }
  return r.json();
}
let base = null, chainsCache = { ids: null, t: 0 };
async function detectBase() {
  if (base) return base;
  for (const b of BASES) { try { await jget(b + '/public/v1/chains', 6000); base = b; return b; } catch (e) { /* thử base tiếp theo */ } }
  throw new Error('Metric API unreachable');
}
function parseChains(c) {
  const arr = Array.isArray(c) ? c : (c && (c.chains || c.data)) || (c && typeof c === 'object' ? Object.values(c) : []);
  const ids = [];
  for (const x of arr) {
    const id = Number(typeof x === 'number' ? x : x && (x.chainId != null ? x.chainId : x.chain_id != null ? x.chain_id : x.id));
    if (isFinite(id) && id > 0 && !ids.includes(id)) ids.push(id);
  }
  return ids;
}
async function fetchChain(id) {
  const all = []; let off = 0;
  for (let n = 0; n < 40; n++) {
    const r = await jget(`${base}/public/v1/evm/${id}/metadata?include24h=true&count=500&sortBy=tvl&minTvlFiat=0&offset=${off}`);
    for (const p of (r.data || [])) all.push({ chainId: id, pool: p });
    if (r.nextOffset == null) break;
    off = r.nextOffset;
  }
  return all;
}
async function loadLive() {
  await detectBase();
  if (!chainsCache.ids || Date.now() - chainsCache.t > 300000) {
    let ids = parseChains(await jget(base + '/public/v1/chains'));
    if (!ids.length) ids = [1, 56];
    chainsCache = { ids, t: Date.now() };
  }
  const list = (await Promise.all(chainsCache.ids.map(fetchChain))).flat(); // một chain lỗi thì cả lượt bỏ, tránh báo nhầm
  if (!list.length) throw new Error('the API returned no pools');
  return list;
}

/* ---------- gửi alert ---------- */
function notify(events) {
  for (const [chat, sub] of subs) {
    const mine = events.filter(e => wants(sub, e));
    for (let i = 0; i < mine.length; i += 8) send(chat, fmtEvents(mine.slice(i, i + 8), env.DASHBOARD_URL));
  }
}

/* ---------- lệnh và nút bấm ---------- */
const WELCOME = '👋 <b>You are subscribed to Metric Sentinel.</b>\nFrom now on I message you here, automatically, whenever a Metric pool changes: price feed down or back, pool paused or resumed, tier change, new risk flag, fee change, big TVL move, new pool.\n\nYou do not need to do anything else. If it gets too noisy, narrow it down with the buttons below.';
const HELP = '<b>Commands</b>\n/settings - choose what you get\n/watch WETH/USDC - follow a pool\n/watchlist - see or edit followed pools\n/pools - biggest pools right now\n/status - your settings and data freshness\n/stop - stop alerts';
const userOf = m => (m.from && m.from.username) ? '@' + m.from.username : ((m.from && m.from.first_name) || '');
function ensure(chat, user) { let s = subs.get(chat); if (!s) { s = newSub(user); subs.set(chat, s); store.saveSub(chat, s); } return s; }
const sampleEvent = { sev: 'warn', pair: 'WETH/USDC', chain: 1, cur: 'Example Curator', detail: 'TVL fell 12% ($2.00M → $1.76M).' };

async function onMessage(m) {
  if (!m || !m.text || !m.chat || m.chat.type !== 'private') return;
  const chat = String(m.chat.id), [raw, ...rest] = m.text.trim().split(/\s+/), arg = rest.join(' ');
  if (!raw.startsWith('/')) return send(chat, HELP);
  const cmd = raw.slice(1).split('@')[0].toLowerCase();
  switch (cmd) {
    case 'start': case 'menu': case 'settings': {
      const isNew = !subs.has(chat), sub = ensure(chat, userOf(m));
      if (isNew) await send(chat, WELCOME);
      return send(chat, settingsText(sub), settingsKeyboard(sub));
    }
    case 'watch': {
      if (!arg) return send(chat, 'Usage: /watch WETH/USDC\nYou can also use a pool address or a Curator name.');
      if (!POOLS.length) return send(chat, 'Pool data is still loading. Try again in a few seconds.');
      const sub = ensure(chat, userOf(m)), { hits, total } = searchPools(POOLS, arg);
      if (!total) return send(chat, `No pool matches “${esc(arg)}”. Try /pools to see pool names.`);
      if (total === 1) {
        const r = onCallback(sub, 'w+:' + hits[0].id);
        if (r.changed) store.saveSub(chat, sub);
        const v = r.view === 'watchlist' ? watchlistView(sub, POOL_BY_ID) : addedView(sub, POOL_BY_ID, hits[0].id);
        return send(chat, v.text, v.kb);
      }
      return send(chat, `Found ${total} pools for “${esc(arg)}”${total > hits.length ? ` (showing the top ${hits.length} by TVL)` : ''}. Pick one:`,
        { inline_keyboard: hits.map(p => [btn(poolLabel(p), 'w+:' + p.id)]) });
    }
    case 'watchlist': case 'unwatch': { const v = watchlistView(ensure(chat, userOf(m)), POOL_BY_ID); return send(chat, v.text, v.kb); }
    case 'pools': {
      let list = POOLS;
      if (arg) {
        const q = arg.toLowerCase();
        list = POOLS.filter(p => chainName(p.chainId).toLowerCase().includes(q) || String(p.chainId) === q);
        if (!list.length) return send(chat, `No pools found on “${esc(arg)}”. Try /pools robinhood, /pools ethereum or /pools bnb.`);
      }
      return send(chat, poolsText(list, 10, arg));
    }
    case 'status': {
      const sub = subs.get(chat);
      if (!sub) return send(chat, 'You are not subscribed yet. Send /start.');
      return send(chat, `${settingsText(sub)}\n\n<b>Data</b>\nPools tracked: ${POOLS.length}\nLast update: ${stat.lastData ? ago(stat.lastData) + 's ago' : 'not yet'}`);
    }
    case 'stop': { if (!subs.has(chat)) return send(chat, 'You are not subscribed.'); const v = confirmStopView(); return send(chat, v.text, v.kb); }
    default: return send(chat, HELP);
  }
}

async function onCallbackQuery(cq) {
  const m = cq.message;
  if (!m || !cq.data) return;
  const chat = String(m.chat.id), mid = m.message_id, sub = subs.get(chat);
  const answer = text => tgApi('answerCallbackQuery', { callback_query_id: cq.id, ...(text ? { text } : {}) }, 10000).catch(() => {});
  if (!sub) { await answer('Send /start first'); return; }
  const r = onCallback(sub, cq.data);
  if (r.remove) { subs.delete(chat); store.removeSub(chat); } else if (r.changed) store.saveSub(chat, sub);
  await answer(r.toast);
  if (r.test) await send(chat, `✅ <b>Test alert</b> (a sample, not a real one)\n\n${fmtEvents([sampleEvent])}\n\nYou will get messages like this when a pool changes.`);
  let v;
  if (r.view === 'watchlist') v = watchlistView(sub, POOL_BY_ID);
  else if (r.view === 'confirmStop') v = confirmStopView();
  else if (r.view === 'added') v = addedView(sub, POOL_BY_ID, r.id);
  else if (r.view === 'removed') v = { text: 'Alerts stopped and your settings were deleted. Send /start to come back.' };
  else v = { text: settingsText(sub), kb: settingsKeyboard(sub) };
  await edit(chat, mid, v.text, v.kb);
}

async function botLoop() {
  await tgApi('deleteWebhook', {}, 10000).catch(() => {});
  try { const me = await tgApi('getMe', {}, 10000); log('Bot:', '@' + me.username); } catch (e) { console.error('Token Telegram không hợp lệ:', e.message); process.exit(1); }
  await tgApi('setMyCommands', { commands: [
    { command: 'settings', description: 'Choose what alerts you get' }, { command: 'watch', description: 'Follow a pool, e.g. /watch WETH/USDC' },
    { command: 'watchlist', description: 'See or edit followed pools' }, { command: 'pools', description: 'Biggest pools, e.g. /pools robinhood' },
    { command: 'status', description: 'Your settings and data freshness' }, { command: 'stop', description: 'Stop alerts' }] }, 10000).catch(() => {});
  let offset = 0;
  for (;;) {
    try {
      const ups = await tgApi('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] }, 35000);
      for (const u of ups) {
        offset = u.update_id + 1;
        (u.callback_query ? onCallbackQuery(u.callback_query) : onMessage(u.message)).catch(e => log('Lỗi xử lý:', e.message));
      }
    } catch (e) { log('getUpdates lỗi:', e.message); await sleep(e.code === 409 ? 30000 : 5000); } // 409: có bản bot khác đang chạy
  }
}

/* ---------- vòng lặp gọi API Metric ---------- */
let errs = 0, lastSave = Date.now();
async function tick() {
  try {
    const list = await loadLive();
    POOLS = list.map(x => norm(x.pool, x.chainId));
    POOL_BY_ID = new Map(POOLS.map(p => [p.id, p]));
    stat.lastData = Date.now();
    const events = det.detect(POOLS);
    if (events.length) { stat.alerts += events.length; log(`${events.length} alert mới:`, events.map(e => `${e.type}:${e.pair}`).join(', ')); notify(events); }
    if (Date.now() - lastSave >= 60000) { store.saveState({ prev: det.st.prev, cool: det.st.cool, savedAt: Date.now() }); lastSave = Date.now(); }
    errs = 0; stat.errs = 0; stat.lastError = null;
  } catch (e) { errs++; stat.errs = errs; stat.lastError = e.message; log('Lỗi:', e.message); }
  setTimeout(tick, errs ? Math.min(MAX_BACKOFF, POLL_MS * 2 ** errs) : POLL_MS);
}

/* ---------- HTTP cho Render Web Service miễn phí ---------- */
// Gói miễn phí tự ngủ sau 15 phút không có request vào: dùng UptimeRobot hoặc cron-job.org ping /healthz mỗi 5 phút.
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, subscribers: subs.size, pools: POOLS.length, lastDataAgoSec: ago(stat.lastData), consecutiveErrors: stat.errs, alertsSinceStart: stat.alerts, lastError: stat.lastError, storage: store && store.kind }));
}).listen(+env.PORT || 10000, () => log('HTTP health check trên cổng', +env.PORT || 10000));
if (env.RENDER_EXTERNAL_URL && env.SELF_PING !== '0') setInterval(() => fetch(env.RENDER_EXTERNAL_URL + '/healthz').catch(() => {}), 10 * 60 * 1000);

async function shutdown() {
  try { store.saveState({ prev: det.st.prev, cool: det.st.cool, savedAt: Date.now() }); await store.flush(); } catch (e) { /* thoát */ }
  process.exit(0);
}
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, shutdown);

(async () => {
  store = await createStore(env, log);
  const { subs: saved, state } = await store.loadAll();
  for (const [id, s] of Object.entries(saved || {})) subs.set(id, { ...newSub(), ...s });
  if (state && state.prev && Date.now() - (state.savedAt || 0) < STATE_MAX_AGE) { det.st.prev = state.prev; det.st.cool = state.cool || {}; }
  log(`Bot khởi động. Lưu trữ: ${store.kind}. ${subs.size} người đăng ký. poll=${POLL_MS}ms, confirm=${CONFIRM_MS}ms.`);
  if (store.kind === 'file') log('Lưu ý: lưu bằng file. Trên Render miễn phí, file sẽ mất mỗi lần khởi động lại; dùng FIREBASE_SERVICE_ACCOUNT để giữ người đăng ký.');
  tick();
  botLoop();
})();
ên):
//   1. Chat với @BotFather trong Telegram, gửi /newbot, lấy TOKEN.
//   2. Chạy:   TELEGRAM_BOT_TOKEN=token_của_bạn node bot.mjs
//   3. Mở bot trong Telegram, gửi /start. Xong.
//
// Biến môi trường tùy chọn: POLL_MS (3000), CONFIRM_MS (8000), DATA_DIR (./data), DASHBOARD_URL,
// FIREBASE_SERVICE_ACCOUNT (lưu người đăng ký vào Firestore thay cho file, cần khi chạy trên Render miễn phí).
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';

/* ================= logic phát hiện thay đổi ================= */
const REASON={curator_unverified:'curator not verified',stop_loss_mutable:'stop-loss can be changed',app_missing:'pool missing from the Metric app',anchored_feed_unmatched:'anchored feed does not match expected setup'};
const STATUS={healthy:'Quotable',feed_down:'Feed down',pool_refused:'Pool refused',pool_paused:'Paused',unknown:'Unknown'};
const RANK={green:3,yellow:2,red:1};

function nf(v,d=2){return (v==null||!isFinite(v))?'—':v.toLocaleString('en-US',{minimumFractionDigits:d,maximumFractionDigits:d})}
function cu(v){if(v==null||!isFinite(v))return '—';const a=Math.abs(v);const s=a>=1e9?nf(a/1e9,2)+'B':a>=1e6?nf(a/1e6,2)+'M':a>=1e3?nf(a/1e3,1)+'K':nf(a,0);return (v<0?'-':'')+'$'+s}
function short(a){return a?String(a).slice(0,6)+'…'+String(a).slice(-4):'—'}
function toNum(v){if(v==null||v==='')return null;const n=Number(v);return isFinite(n)?n:null}
function hash(s){let h=2166136261;for(let i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619)}return h>>>0}

function score(o){let t={green:40,yellow:25,red:5}[o.tier];if(t===undefined)t=10;
  return Math.min(100,t+(o.status==='healthy'?25:0)+(o.locked?10:0)+(o.verified?10:0)+(!o.paused?10:0)+(o.stop?5:0))}

function norm(p,chainId){
  const cs=p.classificationSummary||{},ad=p.analytics24h||{},ed=p.extensionDetails||{};
  let cool=null;try{cool=BigInt(p.priceProviderCooldownSecs)}catch(e){}
  const never=p.lockedPricing===true||(cool!==null&&cool>=BigInt('9007199254740992'));
  const o={chainId,id:chainId+':'+String(p.poolAddress).toLowerCase(),addr:p.poolAddress,
    pair:p.pair||((p.token0Symbol||'?')+'/'+(p.token1Symbol||'?')),
    tvl:toNum(p.tvlFiat!=null?p.tvlFiat:ad.tvlFiat),
    tier:cs.tierQualification||'unclassified',reasons:cs.reasonCodes||[],status:p.priceProviderStatus||'unknown',
    locked:never,verified:!!p.verifiedAdmin,admin:p.admin||p.creator||'',adminName:p.adminUsername||null,
    paused:(p.pauseLevel||0)>0,pend:!!p.priceProviderChange,
    adminPct:p.spreadAdminFeeE6!=null?p.spreadAdminFeeE6/1e4:null,protoPct:p.spreadProtocolFeeE6!=null?p.spreadProtocolFeeE6/1e4:null,
    stop:ed.stopLoss||null};
  o.curName=o.adminName||short(o.admin);
  o.score=score(o);
  return o;
}

function mkEv(now,type,sev,p,detail){
  return {id:Math.random().toString(36).slice(2),ts:now,type,sev,pid:p.id,pair:p.pair,chain:p.chainId,cur:p.curName,detail};
}
function snapOf(p){return {st:p.status,pz:p.paused,tier:p.tier,rs:p.reasons.slice(),ap:p.adminPct,pp:p.protoPct,pend:p.pend,tvl:p.tvl||0}}

function diffPool(p,o,n,now){
  var ev=[];
    if(o.st!==n.st){
      if(n.st==='healthy')ev.push(mkEv(now,'status','good',p,'Quoting again (was '+(STATUS[o.st]||o.st)+').'));
      else ev.push(mkEv(now,'status','crit',p,'Price status is now “'+(STATUS[n.st]||n.st)+'”. The pool cannot quote.'));
    }
    if(o.pz!==n.pz)ev.push(mkEv(now,'pause',n.pz?'crit':'good',p,n.pz?'Pool paused. Swaps are blocked.':'Pool resumed. Swaps are open again.'));
    if(o.tier!==n.tier){var d=(RANK[n.tier]||0)-(RANK[o.tier]||0);ev.push(mkEv(now,'tier',d<0?(n.tier==='red'?'crit':'warn'):'good',p,'Tier moved from '+o.tier+' to '+n.tier+'.'))}
    n.rs.forEach(function(r){if(o.rs.indexOf(r)<0)ev.push(mkEv(now,'flag','warn',p,'New risk flag: '+(REASON[r]||r)+'.'))});
    if(o.ap!=null&&n.ap!=null&&Math.abs(o.ap-n.ap)>=0.05)ev.push(mkEv(now,'fee',n.ap>o.ap?'warn':'info',p,'Curator fee share '+nf(o.ap,1)+'% → '+nf(n.ap,1)+'%. LPs keep '+(n.ap>o.ap?'less':'more')+'.'));
    if(o.pp!=null&&n.pp!=null&&Math.abs(o.pp-n.pp)>=0.05)ev.push(mkEv(now,'fee',n.pp>o.pp?'warn':'info',p,'Metric fee share '+nf(o.pp,1)+'% → '+nf(n.pp,1)+'%.'));
    if(o.pend!==n.pend)ev.push(mkEv(now,'provider',n.pend?'crit':'info',p,n.pend?'A price provider change is pending. Quoted prices may change.':'The pending price provider change cleared.'));
    if(o.tvl>0){var ch=(n.tvl-o.tvl)/o.tvl;
      if(ch<=-0.10&&o.tvl-n.tvl>=10000)ev.push(mkEv(now,'tvl','warn',p,'TVL fell '+nf(Math.abs(ch)*100,0)+'% ('+cu(o.tvl)+' → '+cu(n.tvl)+').'));
      else if(ch>=0.25&&n.tvl-o.tvl>=50000)ev.push(mkEv(now,'tvl','info',p,'TVL rose '+nf(ch*100,0)+'% ('+cu(o.tvl)+' → '+cu(n.tvl)+').'))}
  return ev;
}

/* Bộ phát hiện có trạng thái: xác nhận kéo dài, mốc ổn định, cooldown TVL. */
function createDetector({confirmMs=8000,tvlCoolMs=1800000,refreshMs=600000}={}){
  const st={prev:null,pc:{},cool:{}};
  function detect(pools,now=Date.now()){
    const out=[],cur={};
    for(const p of pools){
      const n=snapOf(p);n.at=now;
      if(!st.prev){cur[p.id]=n;continue}
      const o=st.prev[p.id];
      if(!o){cur[p.id]=n;out.push(mkEv(now,'new','info',p,'New pool listed with '+cu(p.tvl)+' TVL.'));continue}
      const ev=diffPool(p,o,n,now);
      if(!ev.length){delete st.pc[p.id];cur[p.id]=(now-(o.at||0)>refreshMs)?n:o;continue}
      const sig=ev.map(e=>e.type+'|'+e.sev).join(',');
      let pc=st.pc[p.id];
      if(!pc||pc.sig!==sig)pc=st.pc[p.id]={sig,since:now};
      if(now-pc.since<confirmMs){cur[p.id]=o;continue}
      delete st.pc[p.id];cur[p.id]=n;
      for(const e of ev){
        const k=p.id+'|'+e.type;
        if(e.type==='tvl'&&st.cool[k]&&now-st.cool[k]<tvlCoolMs)continue;
        st.cool[k]=now;out.push(e);
      }
    }
    st.prev=cur;
    return out;
  }
  return {st,detect};
}

/* ================= giao diện trong Telegram ================= */
const TYPES = { status: 'Feed / status', pause: 'Pause', tier: 'Tier', flag: 'Risk flag', fee: 'Fee share', provider: 'Provider change', tvl: 'TVL', new: 'New pool' };
const DEFAULT_TYPES = Object.keys(TYPES); // mặc định nhận mọi loại thay đổi
const MAX_WATCH = 50;
const SEV_RANK = { crit: 3, warn: 2, good: 1, info: 1 };
const MIN_RANK = { crit: 3, warn: 2, all: 1 };
const SEV_LABEL = { crit: 'critical only', warn: 'critical + warnings', all: 'everything' };
const ICON = { crit: '🔴', warn: '🟠', good: '🟢', info: '🔵' };
const TIER_ICON = { green: '🟢', yellow: '🟡', red: '🔴' };
const CHAINS = { 1: 'Ethereum', 56: 'BNB Chain', 4663: 'Robinhood Chain', 46630: 'Robinhood Chain Testnet' };

const newSub = (user = '') => ({ sev: 'all', types: DEFAULT_TYPES.slice(), watchOnly: false, watch: [], muted: false, user, createdAt: Date.now() });
const chainName = id => CHAINS[id] || ('Chain ' + id);
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const usd = v => { if (v == null || !isFinite(v)) return '—'; const a = Math.abs(v); return '$' + (a >= 1e9 ? (a / 1e9).toFixed(2) + 'B' : a >= 1e6 ? (a / 1e6).toFixed(2) + 'M' : a >= 1e3 ? (a / 1e3).toFixed(1) + 'K' : a.toFixed(0)); };

/** Người này có muốn nhận alert e không? */
function wants(sub, e) {
  if (!sub || sub.muted) return false;
  if ((SEV_RANK[e.sev] || 1) < (MIN_RANK[sub.sev] || 2)) return false;
  if (!(Array.isArray(sub.types) ? sub.types : DEFAULT_TYPES).includes(e.type)) return false;
  if (sub.watchOnly && !(sub.watch || []).includes(e.pid)) return false;
  return true;
}

function fmtEvents(list, dashboardUrl) {
  const body = list.map(e => `${ICON[e.sev] || '🔵'} <b>${esc(e.pair)}</b> · ${esc(chainName(e.chain))}${e.cur ? ' · ' + esc(e.cur) : ''}\n${esc(e.detail)}`).join('\n\n');
  return body + (dashboardUrl ? `\n\n<a href="${esc(dashboardUrl)}">Open dashboard</a>` : '');
}

function settingsText(sub) {
  const types = (sub.types || []).length === Object.keys(TYPES).length ? 'all types' : (sub.types || []).map(t => TYPES[t] || t).join(', ') || 'none';
  return `<b>Alert settings</b>\n\n`
    + `Status: ${sub.muted ? '🔕 muted' : '🔔 active'}\n`
    + `Severity: ${SEV_LABEL[sub.sev] || SEV_LABEL.warn}\n`
    + `Types: ${esc(types)}\n`
    + `Pools: ${sub.watchOnly ? `watched only (${(sub.watch || []).length})` : 'all pools'}\n\n`
    + `Use /watch WETH/USDC to follow a pool, /pools to see the biggest pools.`;
}

const btn = (text, data) => ({ text, callback_data: data });
function settingsKeyboard(sub) {
  const sev = (k, label) => btn((sub.sev === k || (!sub.sev && k === 'warn') ? '● ' : '') + label, 'sev:' + k);
  const rows = [[sev('crit', 'Critical'), sev('warn', 'Crit + warn'), sev('all', 'All')]];
  const keys = Object.keys(TYPES);
  for (let i = 0; i < keys.length; i += 2) rows.push(keys.slice(i, i + 2).map(k => btn(((sub.types || []).includes(k) ? '✓ ' : '✗ ') + TYPES[k], 'ty:' + k)));
  rows.push([btn(sub.watchOnly ? '✓ Watched pools only' : '✗ Watched pools only', 'wm'), btn(`Watchlist (${(sub.watch || []).length})`, 'wl')]);
  rows.push([btn('Send test', 'test'), btn(sub.muted ? '🔔 Unmute' : '🔕 Mute', 'mute')]);
  rows.push([btn('Stop alerts', 'stop')]);
  return { inline_keyboard: rows };
}

function watchlistView(sub, poolById) {
  const w = sub.watch || [];
  const name = id => { const p = poolById.get(id); return p ? `${p.pair} · ${chainName(p.chainId)}` : id; };
  const text = w.length ? `<b>Your watchlist</b> (${w.length}/${MAX_WATCH})\nTap a pool to remove it.\n\nAdd more with /watch WETH/USDC` : `<b>Your watchlist is empty</b>\n\nAdd a pool with /watch WETH/USDC or /watch 0xPoolAddress`;
  const rows = w.map(id => [btn('✕ ' + name(id), 'w-:' + id)]);
  rows.push([btn('‹ Back to settings', 'back')]);
  return { text, kb: { inline_keyboard: rows } };
}
function confirmStopView() {
  return { text: '<b>Stop all alerts?</b>\nYour settings will be deleted. You can come back any time with /start.', kb: { inline_keyboard: [[btn('Yes, stop', 'stop!'), btn('Cancel', 'back')]] } };
}

/** Xử lý một lần bấm nút. Sửa sub tại chỗ. Trả về { view, toast, test, remove, changed } */
function onCallback(sub, data) {
  const i = data.indexOf(':'), k = i < 0 ? data : data.slice(0, i), arg = i < 0 ? '' : data.slice(i + 1);
  const r = { view: 'settings', toast: '', changed: false };
  if (k === 'sev' && MIN_RANK[arg]) { sub.sev = arg; r.changed = true; }
  else if (k === 'ty' && TYPES[arg]) { const a = new Set(sub.types || []); a.has(arg) ? a.delete(arg) : a.add(arg); sub.types = Object.keys(TYPES).filter(t => a.has(t)); r.changed = true; }
  else if (k === 'wm') { sub.watchOnly = !sub.watchOnly; r.changed = true; if (sub.watchOnly && !(sub.watch || []).length) r.toast = 'Add pools with /watch first, or you will get no alerts.'; }
  else if (k === 'mute') { sub.muted = !sub.muted; r.changed = true; r.toast = sub.muted ? 'Alerts muted' : 'Alerts on'; }
  else if (k === 'test') { r.test = true; r.toast = 'Test sent'; }
  else if (k === 'wl') r.view = 'watchlist';
  else if (k === 'w-') { sub.watch = (sub.watch || []).filter(x => x !== arg); r.view = 'watchlist'; r.changed = true; r.toast = 'Removed'; }
  else if (k === 'w+') {
    sub.watch = sub.watch || [];
    r.id = arg; r.view = 'added';
    if (sub.watch.includes(arg)) r.toast = 'Already on your watchlist';
    else if (sub.watch.length >= MAX_WATCH) { r.toast = `Watchlist is full (${MAX_WATCH})`; r.view = 'watchlist'; }
    else { sub.watch.push(arg); r.changed = true; r.toast = 'Added to watchlist'; }
  }
  else if (k === 'stop') r.view = 'confirmStop';
  else if (k === 'stop!') { r.remove = true; r.view = 'removed'; }
  else if (k === 'back') r.view = 'settings';
  return r;
}

/** Tìm pool theo cặp token, tên curator hoặc địa chỉ. Mọi từ phải khớp. */
function searchPools(pools, q, limit = 8) {
  const toks = String(q).toLowerCase().split(/[\s\/\-_,]+/).filter(Boolean);
  if (!toks.length) return { hits: [], total: 0 };
  const all = pools.filter(p => { const hay = `${p.pair} ${p.addr} ${p.curName} ${chainName(p.chainId)}`.toLowerCase(); return toks.every(t => hay.includes(t)); }).sort((a, b) => (b.tvl || 0) - (a.tvl || 0));
  return { hits: all.slice(0, limit), total: all.length };
}
const poolLabel = p => `${p.pair} · ${chainName(p.chainId)} · ${usd(p.tvl)}`;

function poolsText(pools, n = 10, filter = '') {
  const top = pools.slice().sort((a, b) => (b.tvl || 0) - (a.tvl || 0)).slice(0, n);
  if (!top.length) return 'Pool data is still loading. Try again in a few seconds.';
  return `<b>Top ${top.length} pools by TVL${filter ? ' · ' + esc(filter) : ''}</b>\n\n` + top.map((p, i) =>
    `${i + 1}. <b>${esc(p.pair)}</b> · ${esc(chainName(p.chainId))} · ${usd(p.tvl)}\n    ${TIER_ICON[p.tier] || '⚪'} ${esc(p.tier)} · ${esc(STATUS[p.status] || p.status)}${p.paused ? ' · paused' : ''}`).join('\n');
}

function addedView(sub, poolById, id) {
  const p = poolById.get(id), name = p ? `${p.pair} · ${chainName(p.chainId)}` : id;
  return {
    text: `✅ <b>${esc(name)}</b> is on your watchlist (${(sub.watch || []).length}/${MAX_WATCH}).`
      + (sub.watchOnly ? '' : '\n\nYou still get alerts for all pools. Turn on "Watched pools only" in /settings to get only these.'),
    kb: { inline_keyboard: [[btn('Watchlist', 'wl'), btn('Settings', 'back')]] }
  };
}

/* ================= lưu người đăng ký ================= */
async function createStore(env, log) {
  return env.FIREBASE_SERVICE_ACCOUNT ? firestoreStore(env, log) : fileStore(env.DATA_DIR || './data', log);
}

async function fileStore(dir, log) {
  const file = path.join(dir, 'bot.json');
  let data = { subs: {}, state: null };
  try { data = JSON.parse(await fs.readFile(file, 'utf8')); data.subs = data.subs || {}; }
  catch (e) { if (e.code !== 'ENOENT') log('Không đọc được', file, e.message); }
  await fs.mkdir(dir, { recursive: true });
  let timer = null, dirty = false, writing = Promise.resolve();
  const write = () => {
    dirty = false;
    writing = writing.then(async () => { const tmp = file + '.tmp'; await fs.writeFile(tmp, JSON.stringify(data)); await fs.rename(tmp, file); })
      .catch(e => log('Lỗi ghi file:', e.message));
    return writing;
  };
  const sched = () => { dirty = true; if (!timer) timer = setTimeout(() => { timer = null; write(); }, 500); };
  return {
    kind: 'file',
    async loadAll() { return { subs: data.subs, state: data.state }; },
    saveSub(id, s) { data.subs[id] = s; sched(); },
    removeSub(id) { delete data.subs[id]; sched(); },
    saveState(st) { data.state = st; sched(); },
    async flush() { if (timer) { clearTimeout(timer); timer = null; } if (dirty) write(); await writing; }
  };
}

async function firestoreStore(env, log) {
  const admin = (await import('firebase-admin')).default;
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(env.FIREBASE_SERVICE_ACCOUNT)) });
  const db = admin.firestore();
  db.settings({ ignoreUndefinedProperties: true });
  const pending = new Map();
  let timer = null;
  const flushNow = async () => {
    timer = null;
    const items = [...pending]; pending.clear();
    for (const [id, v] of items) {
      try { const ref = db.collection('bot_subscribers').doc(id); if (v === null) await ref.delete(); else await ref.set(v); }
      catch (e) { log('Firestore lỗi:', e.message); if (!pending.has(id)) pending.set(id, v); }
    }
    if (pending.size && !timer) timer = setTimeout(flushNow, 5000);
  };
  const sched = () => { if (!timer) timer = setTimeout(flushNow, 500); };
  return {
    kind: 'firestore',
    async loadAll() {
      const subs = {}; (await db.collection('bot_subscribers').get()).forEach(d => { subs[d.id] = d.data(); });
      let state = null; const s = await db.doc('bot_meta/state').get();
      if (s.exists) { try { state = JSON.parse(s.data().json); } catch (e) { /* bỏ qua */ } }
      return { subs, state };
    },
    saveSub(id, s) { pending.set(id, s); sched(); },
    removeSub(id) { pending.set(id, null); sched(); },
    saveState(st) { db.doc('bot_meta/state').set({ json: JSON.stringify(st), savedAt: Date.now() }).catch(e => log('Firestore lỗi:', e.message)); },
    async flush() { if (timer) clearTimeout(timer); await flushNow(); }
  };
}

/* ================= bot ================= */
const env = process.env;
const TOKEN = env.TELEGRAM_BOT_TOKEN;
if (!TOKEN) { console.error('Thiếu TELEGRAM_BOT_TOKEN (lấy từ @BotFather).'); process.exit(1); }
const BASES = env.METRIC_API_BASE ? [env.METRIC_API_BASE] : ['https://api.metric.xyz'];
const POLL_MS = +env.POLL_MS || 3000;                                        // khoảng nghỉ giữa hai lần gọi API
const CONFIRM_MS = env.CONFIRM_MS != null ? +env.CONFIRM_MS : 8000;          // thay đổi phải kéo dài bấy lâu mới báo
const STATE_MAX_AGE = +env.STATE_MAX_AGE_MS || 30 * 60000;                   // trạng thái cũ hơn mức này thì bỏ, tránh báo dồn sau khi tắt lâu
const MAX_BACKOFF = 30000;
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- Telegram API ---------- */
async function tgApi(method, body, ms = 35000) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(ms) });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) { const e = new Error(j.description || ('HTTP ' + r.status)); e.code = j.error_code; e.retry = j.parameters && j.parameters.retry_after; throw e; }
  return j.result;
}
// Mọi tin nhắn đi qua một hàng đợi, cách nhau 40ms, để không vượt giới hạn của Telegram.
let chain = Promise.resolve();
const enqueue = fn => { const p = chain.then(fn); chain = p.catch(() => {}).then(() => sleep(40)); return p; };
async function call(method, body, retry = true) {
  try { return await tgApi(method, body, 15000); }
  catch (e) { if (e.code === 429 && retry) { await sleep((e.retry || 1) * 1000 + 200); return call(method, body, false); } throw e; }
}
const withKb = kb => (kb ? { reply_markup: kb } : {});
const send = (chat, text, kb) => enqueue(() => call('sendMessage', { chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true, ...withKb(kb) })).catch(e => onSendError(chat, e));
const edit = (chat, mid, text, kb) => enqueue(() => call('editMessageText', { chat_id: chat, message_id: mid, text, parse_mode: 'HTML', disable_web_page_preview: true, ...withKb(kb) })).catch(e => { if (!/not modified/i.test(e.message)) onSendError(chat, e); });
function onSendError(chat, e) {
  if (e.code === 403 || (e.code === 400 && /chat not found/i.test(e.message))) { // người dùng chặn bot
    if (subs.delete(String(chat))) { store.removeSub(String(chat)); log('Đã xóa người dùng chặn bot:', chat); }
    return;
  }
  log('Telegram lỗi:', e.message);
}

/* ---------- dữ liệu ---------- */
const subs = new Map();                 // chatId -> cài đặt
let store, POOLS = [], POOL_BY_ID = new Map();
const stat = { startedAt: Date.now(), lastData: 0, errs: 0, lastError: null, alerts: 0 };
const det = createDetector({ confirmMs: CONFIRM_MS });
const ago = t => t ? Math.round((Date.now() - t) / 1000) : null;

/* ---------- API Metric ---------- */
async function jget(url, ms = 15000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
  if (!r.ok) { const t = await r.text().catch(() => ''); throw new Error(`HTTP ${r.status} ${t.slice(0, 120)}`); }
  return r.json();
}
let base = null, chainsCache = { ids: null, t: 0 };
async function detectBase() {
  if (base) return base;
  for (const b of BASES) { try { await jget(b + '/public/v1/chains', 6000); base = b; return b; } catch (e) { /* thử base tiếp theo */ } }
  throw new Error('Metric API unreachable');
}
function parseChains(c) {
  const arr = Array.isArray(c) ? c : (c && (c.chains || c.data)) || (c && typeof c === 'object' ? Object.values(c) : []);
  const ids = [];
  for (const x of arr) {
    const id = Number(typeof x === 'number' ? x : x && (x.chainId != null ? x.chainId : x.chain_id != null ? x.chain_id : x.id));
    if (isFinite(id) && id > 0 && !ids.includes(id)) ids.push(id);
  }
  return ids;
}
async function fetchChain(id) {
  const all = []; let off = 0;
  for (let n = 0; n < 40; n++) {
    const r = await jget(`${base}/public/v1/evm/${id}/metadata?include24h=true&count=500&sortBy=tvl&minTvlFiat=0&offset=${off}`);
    for (const p of (r.data || [])) all.push({ chainId: id, pool: p });
    if (r.nextOffset == null) break;
    off = r.nextOffset;
  }
  return all;
}
async function loadLive() {
  await detectBase();
  if (!chainsCache.ids || Date.now() - chainsCache.t > 300000) {
    let ids = parseChains(await jget(base + '/public/v1/chains'));
    if (!ids.length) ids = [1, 56];
    chainsCache = { ids, t: Date.now() };
  }
  const list = (await Promise.all(chainsCache.ids.map(fetchChain))).flat(); // một chain lỗi thì cả lượt bỏ, tránh báo nhầm
  if (!list.length) throw new Error('the API returned no pools');
  return list;
}

/* ---------- gửi alert ---------- */
function notify(events) {
  for (const [chat, sub] of subs) {
    const mine = events.filter(e => wants(sub, e));
    for (let i = 0; i < mine.length; i += 8) send(chat, fmtEvents(mine.slice(i, i + 8), env.DASHBOARD_URL));
  }
}

/* ---------- lệnh và nút bấm ---------- */
const WELCOME = '👋 <b>You are subscribed to Metric Sentinel.</b>\nFrom now on I message you here, automatically, whenever a Metric pool changes: price feed down or back, pool paused or resumed, tier change, new risk flag, fee change, big TVL move, new pool.\n\nYou do not need to do anything else. If it gets too noisy, narrow it down with the buttons below.';
const HELP = '<b>Commands</b>\n/settings - choose what you get\n/watch WETH/USDC - follow a pool\n/watchlist - see or edit followed pools\n/pools - biggest pools right now\n/status - your settings and data freshness\n/stop - stop alerts';
const userOf = m => (m.from && m.from.username) ? '@' + m.from.username : ((m.from && m.from.first_name) || '');
function ensure(chat, user) { let s = subs.get(chat); if (!s) { s = newSub(user); subs.set(chat, s); store.saveSub(chat, s); } return s; }
const sampleEvent = { sev: 'warn', pair: 'WETH/USDC', chain: 1, cur: 'Example Curator', detail: 'TVL fell 12% ($2.00M → $1.76M).' };

async function onMessage(m) {
  if (!m || !m.text || !m.chat || m.chat.type !== 'private') return;
  const chat = String(m.chat.id), [raw, ...rest] = m.text.trim().split(/\s+/), arg = rest.join(' ');
  if (!raw.startsWith('/')) return send(chat, HELP);
  const cmd = raw.slice(1).split('@')[0].toLowerCase();
  switch (cmd) {
    case 'start': case 'menu': case 'settings': {
      const isNew = !subs.has(chat), sub = ensure(chat, userOf(m));
      if (isNew) await send(chat, WELCOME);
      return send(chat, settingsText(sub), settingsKeyboard(sub));
    }
    case 'watch': {
      if (!arg) return send(chat, 'Usage: /watch WETH/USDC\nYou can also use a pool address or a Curator name.');
      if (!POOLS.length) return send(chat, 'Pool data is still loading. Try again in a few seconds.');
      const sub = ensure(chat, userOf(m)), { hits, total } = searchPools(POOLS, arg);
      if (!total) return send(chat, `No pool matches “${esc(arg)}”. Try /pools to see pool names.`);
      if (total === 1) {
        const r = onCallback(sub, 'w+:' + hits[0].id);
        if (r.changed) store.saveSub(chat, sub);
        const v = r.view === 'watchlist' ? watchlistView(sub, POOL_BY_ID) : addedView(sub, POOL_BY_ID, hits[0].id);
        return send(chat, v.text, v.kb);
      }
      return send(chat, `Found ${total} pools for “${esc(arg)}”${total > hits.length ? ` (showing the top ${hits.length} by TVL)` : ''}. Pick one:`,
        { inline_keyboard: hits.map(p => [btn(poolLabel(p), 'w+:' + p.id)]) });
    }
    case 'watchlist': case 'unwatch': { const v = watchlistView(ensure(chat, userOf(m)), POOL_BY_ID); return send(chat, v.text, v.kb); }
    case 'pools': {
      let list = POOLS;
      if (arg) {
        const q = arg.toLowerCase();
        list = POOLS.filter(p => chainName(p.chainId).toLowerCase().includes(q) || String(p.chainId) === q);
        if (!list.length) return send(chat, `No pools found on “${esc(arg)}”. Try /pools robinhood, /pools ethereum or /pools bnb.`);
      }
      return send(chat, poolsText(list, 10, arg));
    }
    case 'status': {
      const sub = subs.get(chat);
      if (!sub) return send(chat, 'You are not subscribed yet. Send /start.');
      return send(chat, `${settingsText(sub)}\n\n<b>Data</b>\nPools tracked: ${POOLS.length}\nLast update: ${stat.lastData ? ago(stat.lastData) + 's ago' : 'not yet'}`);
    }
    case 'stop': { if (!subs.has(chat)) return send(chat, 'You are not subscribed.'); const v = confirmStopView(); return send(chat, v.text, v.kb); }
    default: return send(chat, HELP);
  }
}

async function onCallbackQuery(cq) {
  const m = cq.message;
  if (!m || !cq.data) return;
  const chat = String(m.chat.id), mid = m.message_id, sub = subs.get(chat);
  const answer = text => tgApi('answerCallbackQuery', { callback_query_id: cq.id, ...(text ? { text } : {}) }, 10000).catch(() => {});
  if (!sub) { await answer('Send /start first'); return; }
  const r = onCallback(sub, cq.data);
  if (r.remove) { subs.delete(chat); store.removeSub(chat); } else if (r.changed) store.saveSub(chat, sub);
  await answer(r.toast);
  if (r.test) await send(chat, `✅ <b>Test alert</b> (a sample, not a real one)\n\n${fmtEvents([sampleEvent])}\n\nYou will get messages like this when a pool changes.`);
  let v;
  if (r.view === 'watchlist') v = watchlistView(sub, POOL_BY_ID);
  else if (r.view === 'confirmStop') v = confirmStopView();
  else if (r.view === 'added') v = addedView(sub, POOL_BY_ID, r.id);
  else if (r.view === 'removed') v = { text: 'Alerts stopped and your settings were deleted. Send /start to come back.' };
  else v = { text: settingsText(sub), kb: settingsKeyboard(sub) };
  await edit(chat, mid, v.text, v.kb);
}

async function botLoop() {
  await tgApi('deleteWebhook', {}, 10000).catch(() => {});
  try { const me = await tgApi('getMe', {}, 10000); log('Bot:', '@' + me.username); } catch (e) { console.error('Token Telegram không hợp lệ:', e.message); process.exit(1); }
  await tgApi('setMyCommands', { commands: [
    { command: 'settings', description: 'Choose what alerts you get' }, { command: 'watch', description: 'Follow a pool, e.g. /watch WETH/USDC' },
    { command: 'watchlist', description: 'See or edit followed pools' }, { command: 'pools', description: 'Biggest pools, e.g. /pools robinhood' },
    { command: 'status', description: 'Your settings and data freshness' }, { command: 'stop', description: 'Stop alerts' }] }, 10000).catch(() => {});
  let offset = 0;
  for (;;) {
    try {
      const ups = await tgApi('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] }, 35000);
      for (const u of ups) {
        offset = u.update_id + 1;
        (u.callback_query ? onCallbackQuery(u.callback_query) : onMessage(u.message)).catch(e => log('Lỗi xử lý:', e.message));
      }
    } catch (e) { log('getUpdates lỗi:', e.message); await sleep(e.code === 409 ? 30000 : 5000); } // 409: có bản bot khác đang chạy
  }
}

/* ---------- vòng lặp gọi API Metric ---------- */
let errs = 0, lastSave = Date.now();
async function tick() {
  try {
    const list = await loadLive();
    POOLS = list.map(x => norm(x.pool, x.chainId));
    POOL_BY_ID = new Map(POOLS.map(p => [p.id, p]));
    stat.lastData = Date.now();
    const events = det.detect(POOLS);
    if (events.length) { stat.alerts += events.length; log(`${events.length} alert mới:`, events.map(e => `${e.type}:${e.pair}`).join(', ')); notify(events); }
    if (Date.now() - lastSave >= 60000) { store.saveState({ prev: det.st.prev, cool: det.st.cool, savedAt: Date.now() }); lastSave = Date.now(); }
    errs = 0; stat.errs = 0; stat.lastError = null;
  } catch (e) { errs++; stat.errs = errs; stat.lastError = e.message; log('Lỗi:', e.message); }
  setTimeout(tick, errs ? Math.min(MAX_BACKOFF, POLL_MS * 2 ** errs) : POLL_MS);
}

/* ---------- HTTP cho Render Web Service miễn phí ---------- */
// Gói miễn phí tự ngủ sau 15 phút không có request vào: dùng UptimeRobot hoặc cron-job.org ping /healthz mỗi 5 phút.
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, subscribers: subs.size, pools: POOLS.length, lastDataAgoSec: ago(stat.lastData), consecutiveErrors: stat.errs, alertsSinceStart: stat.alerts, lastError: stat.lastError, storage: store && store.kind }));
}).listen(+env.PORT || 10000, () => log('HTTP health check trên cổng', +env.PORT || 10000));
if (env.RENDER_EXTERNAL_URL && env.SELF_PING !== '0') setInterval(() => fetch(env.RENDER_EXTERNAL_URL + '/healthz').catch(() => {}), 10 * 60 * 1000);

async function shutdown() {
  try { store.saveState({ prev: det.st.prev, cool: det.st.cool, savedAt: Date.now() }); await store.flush(); } catch (e) { /* thoát */ }
  process.exit(0);
}
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, shutdown);

(async () => {
  store = await createStore(env, log);
  const { subs: saved, state } = await store.loadAll();
  for (const [id, s] of Object.entries(saved || {})) subs.set(id, { ...newSub(), ...s });
  if (state && state.prev && Date.now() - (state.savedAt || 0) < STATE_MAX_AGE) { det.st.prev = state.prev; det.st.cool = state.cool || {}; }
  log(`Bot khởi động. Lưu trữ: ${store.kind}. ${subs.size} người đăng ký. poll=${POLL_MS}ms, confirm=${CONFIRM_MS}ms.`);
  if (store.kind === 'file') log('Lưu ý: lưu bằng file. Trên Render miễn phí, file sẽ mất mỗi lần khởi động lại; dùng FIREBASE_SERVICE_ACCOUNT để giữ người đăng ký.');
  tick();
  botLoop();
})();
/data), DASHBOARD_URL,
// FIREBASE_SERVICE_ACCOUNT (lưu người đăng ký vào Firestore thay cho file, cần khi chạy trên Render miễn phí).
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';

/* ================= logic phát hiện thay đổi ================= */
const REASON={curator_unverified:'curator not verified',stop_loss_mutable:'stop-loss can be changed',app_missing:'pool missing from the Metric app',anchored_feed_unmatched:'anchored feed does not match expected setup'};
const STATUS={healthy:'Quotable',feed_down:'Feed down',pool_refused:'Pool refused',pool_paused:'Paused',unknown:'Unknown'};
const RANK={green:3,yellow:2,red:1};

function nf(v,d=2){return (v==null||!isFinite(v))?'—':v.toLocaleString('en-US',{minimumFractionDigits:d,maximumFractionDigits:d})}
function cu(v){if(v==null||!isFinite(v))return '—';const a=Math.abs(v);const s=a>=1e9?nf(a/1e9,2)+'B':a>=1e6?nf(a/1e6,2)+'M':a>=1e3?nf(a/1e3,1)+'K':nf(a,0);return (v<0?'-':'')+'$'+s}
function short(a){return a?String(a).slice(0,6)+'…'+String(a).slice(-4):'—'}
function toNum(v){if(v==null||v==='')return null;const n=Number(v);return isFinite(n)?n:null}
function hash(s){let h=2166136261;for(let i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619)}return h>>>0}

function score(o){let t={green:40,yellow:25,red:5}[o.tier];if(t===undefined)t=10;
  return Math.min(100,t+(o.status==='healthy'?25:0)+(o.locked?10:0)+(o.verified?10:0)+(!o.paused?10:0)+(o.stop?5:0))}

function norm(p,chainId){
  const cs=p.classificationSummary||{},ad=p.analytics24h||{},ed=p.extensionDetails||{};
  let cool=null;try{cool=BigInt(p.priceProviderCooldownSecs)}catch(e){}
  const never=p.lockedPricing===true||(cool!==null&&cool>=BigInt('9007199254740992'));
  const o={chainId,id:chainId+':'+String(p.poolAddress).toLowerCase(),addr:p.poolAddress,
    pair:p.pair||((p.token0Symbol||'?')+'/'+(p.token1Symbol||'?')),
    tvl:toNum(p.tvlFiat!=null?p.tvlFiat:ad.tvlFiat),
    tier:cs.tierQualification||'unclassified',reasons:cs.reasonCodes||[],status:p.priceProviderStatus||'unknown',
    locked:never,verified:!!p.verifiedAdmin,admin:p.admin||p.creator||'',adminName:p.adminUsername||null,
    paused:(p.pauseLevel||0)>0,pend:!!p.priceProviderChange,
    adminPct:p.spreadAdminFeeE6!=null?p.spreadAdminFeeE6/1e4:null,protoPct:p.spreadProtocolFeeE6!=null?p.spreadProtocolFeeE6/1e4:null,
    stop:ed.stopLoss||null};
  o.curName=o.adminName||short(o.admin);
  o.score=score(o);
  return o;
}

function mkEv(now,type,sev,p,detail){
  return {id:Math.random().toString(36).slice(2),ts:now,type,sev,pid:p.id,pair:p.pair,chain:p.chainId,cur:p.curName,detail};
}
function snapOf(p){return {st:p.status,pz:p.paused,tier:p.tier,rs:p.reasons.slice(),ap:p.adminPct,pp:p.protoPct,pend:p.pend,tvl:p.tvl||0}}

function diffPool(p,o,n,now){
  var ev=[];
    if(o.st!==n.st){
      if(n.st==='healthy')ev.push(mkEv(now,'status','good',p,'Quoting again (was '+(STATUS[o.st]||o.st)+').'));
      else ev.push(mkEv(now,'status','crit',p,'Price status is now “'+(STATUS[n.st]||n.st)+'”. The pool cannot quote.'));
    }
    if(o.pz!==n.pz)ev.push(mkEv(now,'pause',n.pz?'crit':'good',p,n.pz?'Pool paused. Swaps are blocked.':'Pool resumed. Swaps are open again.'));
    if(o.tier!==n.tier){var d=(RANK[n.tier]||0)-(RANK[o.tier]||0);ev.push(mkEv(now,'tier',d<0?(n.tier==='red'?'crit':'warn'):'good',p,'Tier moved from '+o.tier+' to '+n.tier+'.'))}
    n.rs.forEach(function(r){if(o.rs.indexOf(r)<0)ev.push(mkEv(now,'flag','warn',p,'New risk flag: '+(REASON[r]||r)+'.'))});
    if(o.ap!=null&&n.ap!=null&&Math.abs(o.ap-n.ap)>=0.05)ev.push(mkEv(now,'fee',n.ap>o.ap?'warn':'info',p,'Curator fee share '+nf(o.ap,1)+'% → '+nf(n.ap,1)+'%. LPs keep '+(n.ap>o.ap?'less':'more')+'.'));
    if(o.pp!=null&&n.pp!=null&&Math.abs(o.pp-n.pp)>=0.05)ev.push(mkEv(now,'fee',n.pp>o.pp?'warn':'info',p,'Metric fee share '+nf(o.pp,1)+'% → '+nf(n.pp,1)+'%.'));
    if(o.pend!==n.pend)ev.push(mkEv(now,'provider',n.pend?'crit':'info',p,n.pend?'A price provider change is pending. Quoted prices may change.':'The pending price provider change cleared.'));
    if(o.tvl>0){var ch=(n.tvl-o.tvl)/o.tvl;
      if(ch<=-0.10&&o.tvl-n.tvl>=10000)ev.push(mkEv(now,'tvl','warn',p,'TVL fell '+nf(Math.abs(ch)*100,0)+'% ('+cu(o.tvl)+' → '+cu(n.tvl)+').'));
      else if(ch>=0.25&&n.tvl-o.tvl>=50000)ev.push(mkEv(now,'tvl','info',p,'TVL rose '+nf(ch*100,0)+'% ('+cu(o.tvl)+' → '+cu(n.tvl)+').'))}
  return ev;
}

/* Bộ phát hiện có trạng thái: xác nhận kéo dài, mốc ổn định, cooldown TVL. */
function createDetector({confirmMs=8000,tvlCoolMs=1800000,refreshMs=600000}={}){
  const st={prev:null,pc:{},cool:{}};
  function detect(pools,now=Date.now()){
    const out=[],cur={};
    for(const p of pools){
      const n=snapOf(p);n.at=now;
      if(!st.prev){cur[p.id]=n;continue}
      const o=st.prev[p.id];
      if(!o){cur[p.id]=n;out.push(mkEv(now,'new','info',p,'New pool listed with '+cu(p.tvl)+' TVL.'));continue}
      const ev=diffPool(p,o,n,now);
      if(!ev.length){delete st.pc[p.id];cur[p.id]=(now-(o.at||0)>refreshMs)?n:o;continue}
      const sig=ev.map(e=>e.type+'|'+e.sev).join(',');
      let pc=st.pc[p.id];
      if(!pc||pc.sig!==sig)pc=st.pc[p.id]={sig,since:now};
      if(now-pc.since<confirmMs){cur[p.id]=o;continue}
      delete st.pc[p.id];cur[p.id]=n;
      for(const e of ev){
        const k=p.id+'|'+e.type;
        if(e.type==='tvl'&&st.cool[k]&&now-st.cool[k]<tvlCoolMs)continue;
        st.cool[k]=now;out.push(e);
      }
    }
    st.prev=cur;
    return out;
  }
  return {st,detect};
}

/* ================= giao diện trong Telegram ================= */
const TYPES = { status: 'Feed / status', pause: 'Pause', tier: 'Tier', flag: 'Risk flag', fee: 'Fee share', provider: 'Provider change', tvl: 'TVL', new: 'New pool' };
const DEFAULT_TYPES = Object.keys(TYPES); // mặc định nhận mọi loại thay đổi
const MAX_WATCH = 50;
const SEV_RANK = { crit: 3, warn: 2, good: 1, info: 1 };
const MIN_RANK = { crit: 3, warn: 2, all: 1 };
const SEV_LABEL = { crit: 'critical only', warn: 'critical + warnings', all: 'everything' };
const ICON = { crit: '🔴', warn: '🟠', good: '🟢', info: '🔵' };
const TIER_ICON = { green: '🟢', yellow: '🟡', red: '🔴' };
const CHAINS = { 1: 'Ethereum', 56: 'BNB Chain' };

const newSub = (user = '') => ({ sev: 'all', types: DEFAULT_TYPES.slice(), watchOnly: false, watch: [], muted: false, user, createdAt: Date.now() });
const chainName = id => CHAINS[id] || ('Chain ' + id);
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const usd = v => { if (v == null || !isFinite(v)) return '—'; const a = Math.abs(v); return '$' + (a >= 1e9 ? (a / 1e9).toFixed(2) + 'B' : a >= 1e6 ? (a / 1e6).toFixed(2) + 'M' : a >= 1e3 ? (a / 1e3).toFixed(1) + 'K' : a.toFixed(0)); };

/** Người này có muốn nhận alert e không? */
function wants(sub, e) {
  if (!sub || sub.muted) return false;
  if ((SEV_RANK[e.sev] || 1) < (MIN_RANK[sub.sev] || 2)) return false;
  if (!(Array.isArray(sub.types) ? sub.types : DEFAULT_TYPES).includes(e.type)) return false;
  if (sub.watchOnly && !(sub.watch || []).includes(e.pid)) return false;
  return true;
}

function fmtEvents(list, dashboardUrl) {
  const body = list.map(e => `${ICON[e.sev] || '🔵'} <b>${esc(e.pair)}</b> · ${esc(chainName(e.chain))}${e.cur ? ' · ' + esc(e.cur) : ''}\n${esc(e.detail)}`).join('\n\n');
  return body + (dashboardUrl ? `\n\n<a href="${esc(dashboardUrl)}">Open dashboard</a>` : '');
}

function settingsText(sub) {
  const types = (sub.types || []).length === Object.keys(TYPES).length ? 'all types' : (sub.types || []).map(t => TYPES[t] || t).join(', ') || 'none';
  return `<b>Alert settings</b>\n\n`
    + `Status: ${sub.muted ? '🔕 muted' : '🔔 active'}\n`
    + `Severity: ${SEV_LABEL[sub.sev] || SEV_LABEL.warn}\n`
    + `Types: ${esc(types)}\n`
    + `Pools: ${sub.watchOnly ? `watched only (${(sub.watch || []).length})` : 'all pools'}\n\n`
    + `Use /watch WETH/USDC to follow a pool, /pools to see the biggest pools.`;
}

const btn = (text, data) => ({ text, callback_data: data });
function settingsKeyboard(sub) {
  const sev = (k, label) => btn((sub.sev === k || (!sub.sev && k === 'warn') ? '● ' : '') + label, 'sev:' + k);
  const rows = [[sev('crit', 'Critical'), sev('warn', 'Crit + warn'), sev('all', 'All')]];
  const keys = Object.keys(TYPES);
  for (let i = 0; i < keys.length; i += 2) rows.push(keys.slice(i, i + 2).map(k => btn(((sub.types || []).includes(k) ? '✓ ' : '✗ ') + TYPES[k], 'ty:' + k)));
  rows.push([btn(sub.watchOnly ? '✓ Watched pools only' : '✗ Watched pools only', 'wm'), btn(`Watchlist (${(sub.watch || []).length})`, 'wl')]);
  rows.push([btn('Send test', 'test'), btn(sub.muted ? '🔔 Unmute' : '🔕 Mute', 'mute')]);
  rows.push([btn('Stop alerts', 'stop')]);
  return { inline_keyboard: rows };
}

function watchlistView(sub, poolById) {
  const w = sub.watch || [];
  const name = id => { const p = poolById.get(id); return p ? `${p.pair} · ${chainName(p.chainId)}` : id; };
  const text = w.length ? `<b>Your watchlist</b> (${w.length}/${MAX_WATCH})\nTap a pool to remove it.\n\nAdd more with /watch WETH/USDC` : `<b>Your watchlist is empty</b>\n\nAdd a pool with /watch WETH/USDC or /watch 0xPoolAddress`;
  const rows = w.map(id => [btn('✕ ' + name(id), 'w-:' + id)]);
  rows.push([btn('‹ Back to settings', 'back')]);
  return { text, kb: { inline_keyboard: rows } };
}
function confirmStopView() {
  return { text: '<b>Stop all alerts?</b>\nYour settings will be deleted. You can come back any time with /start.', kb: { inline_keyboard: [[btn('Yes, stop', 'stop!'), btn('Cancel', 'back')]] } };
}

/** Xử lý một lần bấm nút. Sửa sub tại chỗ. Trả về { view, toast, test, remove, changed } */
function onCallback(sub, data) {
  const i = data.indexOf(':'), k = i < 0 ? data : data.slice(0, i), arg = i < 0 ? '' : data.slice(i + 1);
  const r = { view: 'settings', toast: '', changed: false };
  if (k === 'sev' && MIN_RANK[arg]) { sub.sev = arg; r.changed = true; }
  else if (k === 'ty' && TYPES[arg]) { const a = new Set(sub.types || []); a.has(arg) ? a.delete(arg) : a.add(arg); sub.types = Object.keys(TYPES).filter(t => a.has(t)); r.changed = true; }
  else if (k === 'wm') { sub.watchOnly = !sub.watchOnly; r.changed = true; if (sub.watchOnly && !(sub.watch || []).length) r.toast = 'Add pools with /watch first, or you will get no alerts.'; }
  else if (k === 'mute') { sub.muted = !sub.muted; r.changed = true; r.toast = sub.muted ? 'Alerts muted' : 'Alerts on'; }
  else if (k === 'test') { r.test = true; r.toast = 'Test sent'; }
  else if (k === 'wl') r.view = 'watchlist';
  else if (k === 'w-') { sub.watch = (sub.watch || []).filter(x => x !== arg); r.view = 'watchlist'; r.changed = true; r.toast = 'Removed'; }
  else if (k === 'w+') {
    sub.watch = sub.watch || [];
    r.id = arg; r.view = 'added';
    if (sub.watch.includes(arg)) r.toast = 'Already on your watchlist';
    else if (sub.watch.length >= MAX_WATCH) { r.toast = `Watchlist is full (${MAX_WATCH})`; r.view = 'watchlist'; }
    else { sub.watch.push(arg); r.changed = true; r.toast = 'Added to watchlist'; }
  }
  else if (k === 'stop') r.view = 'confirmStop';
  else if (k === 'stop!') { r.remove = true; r.view = 'removed'; }
  else if (k === 'back') r.view = 'settings';
  return r;
}

/** Tìm pool theo cặp token, tên curator hoặc địa chỉ. Mọi từ phải khớp. */
function searchPools(pools, q, limit = 8) {
  const toks = String(q).toLowerCase().split(/[\s\/\-_,]+/).filter(Boolean);
  if (!toks.length) return { hits: [], total: 0 };
  const all = pools.filter(p => { const hay = `${p.pair} ${p.addr} ${p.curName}`.toLowerCase(); return toks.every(t => hay.includes(t)); }).sort((a, b) => (b.tvl || 0) - (a.tvl || 0));
  return { hits: all.slice(0, limit), total: all.length };
}
const poolLabel = p => `${p.pair} · ${chainName(p.chainId)} · ${usd(p.tvl)}`;

function poolsText(pools, n = 10) {
  const top = pools.slice().sort((a, b) => (b.tvl || 0) - (a.tvl || 0)).slice(0, n);
  if (!top.length) return 'Pool data is still loading. Try again in a few seconds.';
  return `<b>Top ${top.length} pools by TVL</b>\n\n` + top.map((p, i) =>
    `${i + 1}. <b>${esc(p.pair)}</b> · ${esc(chainName(p.chainId))} · ${usd(p.tvl)}\n    ${TIER_ICON[p.tier] || '⚪'} ${esc(p.tier)} · ${esc(STATUS[p.status] || p.status)}${p.paused ? ' · paused' : ''}`).join('\n');
}

function addedView(sub, poolById, id) {
  const p = poolById.get(id), name = p ? `${p.pair} · ${chainName(p.chainId)}` : id;
  return {
    text: `✅ <b>${esc(name)}</b> is on your watchlist (${(sub.watch || []).length}/${MAX_WATCH}).`
      + (sub.watchOnly ? '' : '\n\nYou still get alerts for all pools. Turn on "Watched pools only" in /settings to get only these.'),
    kb: { inline_keyboard: [[btn('Watchlist', 'wl'), btn('Settings', 'back')]] }
  };
}

/* ================= lưu người đăng ký ================= */
async function createStore(env, log) {
  return env.FIREBASE_SERVICE_ACCOUNT ? firestoreStore(env, log) : fileStore(env.DATA_DIR || './data', log);
}

async function fileStore(dir, log) {
  const file = path.join(dir, 'bot.json');
  let data = { subs: {}, state: null };
  try { data = JSON.parse(await fs.readFile(file, 'utf8')); data.subs = data.subs || {}; }
  catch (e) { if (e.code !== 'ENOENT') log('Không đọc được', file, e.message); }
  await fs.mkdir(dir, { recursive: true });
  let timer = null, dirty = false, writing = Promise.resolve();
  const write = () => {
    dirty = false;
    writing = writing.then(async () => { const tmp = file + '.tmp'; await fs.writeFile(tmp, JSON.stringify(data)); await fs.rename(tmp, file); })
      .catch(e => log('Lỗi ghi file:', e.message));
    return writing;
  };
  const sched = () => { dirty = true; if (!timer) timer = setTimeout(() => { timer = null; write(); }, 500); };
  return {
    kind: 'file',
    async loadAll() { return { subs: data.subs, state: data.state }; },
    saveSub(id, s) { data.subs[id] = s; sched(); },
    removeSub(id) { delete data.subs[id]; sched(); },
    saveState(st) { data.state = st; sched(); },
    async flush() { if (timer) { clearTimeout(timer); timer = null; } if (dirty) write(); await writing; }
  };
}

async function firestoreStore(env, log) {
  const admin = (await import('firebase-admin')).default;
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(env.FIREBASE_SERVICE_ACCOUNT)) });
  const db = admin.firestore();
  db.settings({ ignoreUndefinedProperties: true });
  const pending = new Map();
  let timer = null;
  const flushNow = async () => {
    timer = null;
    const items = [...pending]; pending.clear();
    for (const [id, v] of items) {
      try { const ref = db.collection('bot_subscribers').doc(id); if (v === null) await ref.delete(); else await ref.set(v); }
      catch (e) { log('Firestore lỗi:', e.message); if (!pending.has(id)) pending.set(id, v); }
    }
    if (pending.size && !timer) timer = setTimeout(flushNow, 5000);
  };
  const sched = () => { if (!timer) timer = setTimeout(flushNow, 500); };
  return {
    kind: 'firestore',
    async loadAll() {
      const subs = {}; (await db.collection('bot_subscribers').get()).forEach(d => { subs[d.id] = d.data(); });
      let state = null; const s = await db.doc('bot_meta/state').get();
      if (s.exists) { try { state = JSON.parse(s.data().json); } catch (e) { /* bỏ qua */ } }
      return { subs, state };
    },
    saveSub(id, s) { pending.set(id, s); sched(); },
    removeSub(id) { pending.set(id, null); sched(); },
    saveState(st) { db.doc('bot_meta/state').set({ json: JSON.stringify(st), savedAt: Date.now() }).catch(e => log('Firestore lỗi:', e.message)); },
    async flush() { if (timer) clearTimeout(timer); await flushNow(); }
  };
}

/* ================= bot ================= */
const env = process.env;
const TOKEN = env.TELEGRAM_BOT_TOKEN;
if (!TOKEN) { console.error('Thiếu TELEGRAM_BOT_TOKEN (lấy từ @BotFather).'); process.exit(1); }
const BASES = env.METRIC_API_BASE ? [env.METRIC_API_BASE] : ['https://api.metric.xyz'];
const POLL_MS = +env.POLL_MS || 3000;                                        // khoảng nghỉ giữa hai lần gọi API
const CONFIRM_MS = env.CONFIRM_MS != null ? +env.CONFIRM_MS : 8000;          // thay đổi phải kéo dài bấy lâu mới báo
const STATE_MAX_AGE = +env.STATE_MAX_AGE_MS || 30 * 60000;                   // trạng thái cũ hơn mức này thì bỏ, tránh báo dồn sau khi tắt lâu
const MAX_BACKOFF = 30000;
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- Telegram API ---------- */
async function tgApi(method, body, ms = 35000) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(ms) });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) { const e = new Error(j.description || ('HTTP ' + r.status)); e.code = j.error_code; e.retry = j.parameters && j.parameters.retry_after; throw e; }
  return j.result;
}
// Mọi tin nhắn đi qua một hàng đợi, cách nhau 40ms, để không vượt giới hạn của Telegram.
let chain = Promise.resolve();
const enqueue = fn => { const p = chain.then(fn); chain = p.catch(() => {}).then(() => sleep(40)); return p; };
async function call(method, body, retry = true) {
  try { return await tgApi(method, body, 15000); }
  catch (e) { if (e.code === 429 && retry) { await sleep((e.retry || 1) * 1000 + 200); return call(method, body, false); } throw e; }
}
const withKb = kb => (kb ? { reply_markup: kb } : {});
const send = (chat, text, kb) => enqueue(() => call('sendMessage', { chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true, ...withKb(kb) })).catch(e => onSendError(chat, e));
const edit = (chat, mid, text, kb) => enqueue(() => call('editMessageText', { chat_id: chat, message_id: mid, text, parse_mode: 'HTML', disable_web_page_preview: true, ...withKb(kb) })).catch(e => { if (!/not modified/i.test(e.message)) onSendError(chat, e); });
function onSendError(chat, e) {
  if (e.code === 403 || (e.code === 400 && /chat not found/i.test(e.message))) { // người dùng chặn bot
    if (subs.delete(String(chat))) { store.removeSub(String(chat)); log('Đã xóa người dùng chặn bot:', chat); }
    return;
  }
  log('Telegram lỗi:', e.message);
}

/* ---------- dữ liệu ---------- */
const subs = new Map();                 // chatId -> cài đặt
let store, POOLS = [], POOL_BY_ID = new Map();
const stat = { startedAt: Date.now(), lastData: 0, errs: 0, lastError: null, alerts: 0 };
const det = createDetector({ confirmMs: CONFIRM_MS });
const ago = t => t ? Math.round((Date.now() - t) / 1000) : null;

/* ---------- API Metric ---------- */
async function jget(url, ms = 15000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
  if (!r.ok) { const t = await r.text().catch(() => ''); throw new Error(`HTTP ${r.status} ${t.slice(0, 120)}`); }
  return r.json();
}
let base = null, chainsCache = { ids: null, t: 0 };
async function detectBase() {
  if (base) return base;
  for (const b of BASES) { try { await jget(b + '/public/v1/chains', 6000); base = b; return b; } catch (e) { /* thử base tiếp theo */ } }
  throw new Error('Metric API unreachable');
}
function parseChains(c) {
  const arr = Array.isArray(c) ? c : (c && (c.chains || c.data)) || (c && typeof c === 'object' ? Object.values(c) : []);
  const ids = [];
  for (const x of arr) {
    const id = Number(typeof x === 'number' ? x : x && (x.chainId != null ? x.chainId : x.chain_id != null ? x.chain_id : x.id));
    if (isFinite(id) && id > 0 && !ids.includes(id)) ids.push(id);
  }
  return ids;
}
async function fetchChain(id) {
  const all = []; let off = 0;
  for (let n = 0; n < 40; n++) {
    const r = await jget(`${base}/public/v1/evm/${id}/metadata?include24h=true&count=500&sortBy=tvl&minTvlFiat=0&offset=${off}`);
    for (const p of (r.data || [])) all.push({ chainId: id, pool: p });
    if (r.nextOffset == null) break;
    off = r.nextOffset;
  }
  return all;
}
async function loadLive() {
  await detectBase();
  if (!chainsCache.ids || Date.now() - chainsCache.t > 300000) {
    let ids = parseChains(await jget(base + '/public/v1/chains'));
    if (!ids.length) ids = [1, 56];
    chainsCache = { ids, t: Date.now() };
  }
  const list = (await Promise.all(chainsCache.ids.map(fetchChain))).flat(); // một chain lỗi thì cả lượt bỏ, tránh báo nhầm
  if (!list.length) throw new Error('the API returned no pools');
  return list;
}

/* ---------- gửi alert ---------- */
function notify(events) {
  for (const [chat, sub] of subs) {
    const mine = events.filter(e => wants(sub, e));
    for (let i = 0; i < mine.length; i += 8) send(chat, fmtEvents(mine.slice(i, i + 8), env.DASHBOARD_URL));
  }
}

/* ---------- lệnh và nút bấm ---------- */
const WELCOME = '👋 <b>You are subscribed to Metric Sentinel.</b>\nFrom now on I message you here, automatically, whenever a Metric pool changes: price feed down or back, pool paused or resumed, tier change, new risk flag, fee change, big TVL move, new pool.\n\nYou do not need to do anything else. If it gets too noisy, narrow it down with the buttons below.';
const HELP = '<b>Commands</b>\n/settings - choose what you get\n/watch WETH/USDC - follow a pool\n/watchlist - see or edit followed pools\n/pools - biggest pools right now\n/status - your settings and data freshness\n/stop - stop alerts';
const userOf = m => (m.from && m.from.username) ? '@' + m.from.username : ((m.from && m.from.first_name) || '');
function ensure(chat, user) { let s = subs.get(chat); if (!s) { s = newSub(user); subs.set(chat, s); store.saveSub(chat, s); } return s; }
const sampleEvent = { sev: 'warn', pair: 'WETH/USDC', chain: 1, cur: 'Example Curator', detail: 'TVL fell 12% ($2.00M → $1.76M).' };

async function onMessage(m) {
  if (!m || !m.text || !m.chat || m.chat.type !== 'private') return;
  const chat = String(m.chat.id), [raw, ...rest] = m.text.trim().split(/\s+/), arg = rest.join(' ');
  if (!raw.startsWith('/')) return send(chat, HELP);
  const cmd = raw.slice(1).split('@')[0].toLowerCase();
  switch (cmd) {
    case 'start': case 'menu': case 'settings': {
      const isNew = !subs.has(chat), sub = ensure(chat, userOf(m));
      if (isNew) await send(chat, WELCOME);
      return send(chat, settingsText(sub), settingsKeyboard(sub));
    }
    case 'watch': {
      if (!arg) return send(chat, 'Usage: /watch WETH/USDC\nYou can also use a pool address or a Curator name.');
      if (!POOLS.length) return send(chat, 'Pool data is still loading. Try again in a few seconds.');
      const sub = ensure(chat, userOf(m)), { hits, total } = searchPools(POOLS, arg);
      if (!total) return send(chat, `No pool matches “${esc(arg)}”. Try /pools to see pool names.`);
      if (total === 1) {
        const r = onCallback(sub, 'w+:' + hits[0].id);
        if (r.changed) store.saveSub(chat, sub);
        const v = r.view === 'watchlist' ? watchlistView(sub, POOL_BY_ID) : addedView(sub, POOL_BY_ID, hits[0].id);
        return send(chat, v.text, v.kb);
      }
      return send(chat, `Found ${total} pools for “${esc(arg)}”${total > hits.length ? ` (showing the top ${hits.length} by TVL)` : ''}. Pick one:`,
        { inline_keyboard: hits.map(p => [btn(poolLabel(p), 'w+:' + p.id)]) });
    }
    case 'watchlist': case 'unwatch': { const v = watchlistView(ensure(chat, userOf(m)), POOL_BY_ID); return send(chat, v.text, v.kb); }
    case 'pools': return send(chat, poolsText(POOLS));
    case 'status': {
      const sub = subs.get(chat);
      if (!sub) return send(chat, 'You are not subscribed yet. Send /start.');
      return send(chat, `${settingsText(sub)}\n\n<b>Data</b>\nPools tracked: ${POOLS.length}\nLast update: ${stat.lastData ? ago(stat.lastData) + 's ago' : 'not yet'}`);
    }
    case 'stop': { if (!subs.has(chat)) return send(chat, 'You are not subscribed.'); const v = confirmStopView(); return send(chat, v.text, v.kb); }
    default: return send(chat, HELP);
  }
}

async function onCallbackQuery(cq) {
  const m = cq.message;
  if (!m || !cq.data) return;
  const chat = String(m.chat.id), mid = m.message_id, sub = subs.get(chat);
  const answer = text => tgApi('answerCallbackQuery', { callback_query_id: cq.id, ...(text ? { text } : {}) }, 10000).catch(() => {});
  if (!sub) { await answer('Send /start first'); return; }
  const r = onCallback(sub, cq.data);
  if (r.remove) { subs.delete(chat); store.removeSub(chat); } else if (r.changed) store.saveSub(chat, sub);
  await answer(r.toast);
  if (r.test) await send(chat, `✅ <b>Test alert</b> (a sample, not a real one)\n\n${fmtEvents([sampleEvent])}\n\nYou will get messages like this when a pool changes.`);
  let v;
  if (r.view === 'watchlist') v = watchlistView(sub, POOL_BY_ID);
  else if (r.view === 'confirmStop') v = confirmStopView();
  else if (r.view === 'added') v = addedView(sub, POOL_BY_ID, r.id);
  else if (r.view === 'removed') v = { text: 'Alerts stopped and your settings were deleted. Send /start to come back.' };
  else v = { text: settingsText(sub), kb: settingsKeyboard(sub) };
  await edit(chat, mid, v.text, v.kb);
}

async function botLoop() {
  await tgApi('deleteWebhook', {}, 10000).catch(() => {});
  try { const me = await tgApi('getMe', {}, 10000); log('Bot:', '@' + me.username); } catch (e) { console.error('Token Telegram không hợp lệ:', e.message); process.exit(1); }
  await tgApi('setMyCommands', { commands: [
    { command: 'settings', description: 'Choose what alerts you get' }, { command: 'watch', description: 'Follow a pool, e.g. /watch WETH/USDC' },
    { command: 'watchlist', description: 'See or edit followed pools' }, { command: 'pools', description: 'Biggest pools right now' },
    { command: 'status', description: 'Your settings and data freshness' }, { command: 'stop', description: 'Stop alerts' }] }, 10000).catch(() => {});
  let offset = 0;
  for (;;) {
    try {
      const ups = await tgApi('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] }, 35000);
      for (const u of ups) {
        offset = u.update_id + 1;
        (u.callback_query ? onCallbackQuery(u.callback_query) : onMessage(u.message)).catch(e => log('Lỗi xử lý:', e.message));
      }
    } catch (e) { log('getUpdates lỗi:', e.message); await sleep(e.code === 409 ? 30000 : 5000); } // 409: có bản bot khác đang chạy
  }
}

/* ---------- vòng lặp gọi API Metric ---------- */
let errs = 0, lastSave = Date.now();
async function tick() {
  try {
    const list = await loadLive();
    POOLS = list.map(x => norm(x.pool, x.chainId));
    POOL_BY_ID = new Map(POOLS.map(p => [p.id, p]));
    stat.lastData = Date.now();
    const events = det.detect(POOLS);
    if (events.length) { stat.alerts += events.length; log(`${events.length} alert mới:`, events.map(e => `${e.type}:${e.pair}`).join(', ')); notify(events); }
    if (Date.now() - lastSave >= 60000) { store.saveState({ prev: det.st.prev, cool: det.st.cool, savedAt: Date.now() }); lastSave = Date.now(); }
    errs = 0; stat.errs = 0; stat.lastError = null;
  } catch (e) { errs++; stat.errs = errs; stat.lastError = e.message; log('Lỗi:', e.message); }
  setTimeout(tick, errs ? Math.min(MAX_BACKOFF, POLL_MS * 2 ** errs) : POLL_MS);
}

/* ---------- HTTP cho Render Web Service miễn phí ---------- */
// Gói miễn phí tự ngủ sau 15 phút không có request vào: dùng UptimeRobot hoặc cron-job.org ping /healthz mỗi 5 phút.
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, subscribers: subs.size, pools: POOLS.length, lastDataAgoSec: ago(stat.lastData), consecutiveErrors: stat.errs, alertsSinceStart: stat.alerts, lastError: stat.lastError, storage: store && store.kind }));
}).listen(+env.PORT || 10000, () => log('HTTP health check trên cổng', +env.PORT || 10000));
if (env.RENDER_EXTERNAL_URL && env.SELF_PING !== '0') setInterval(() => fetch(env.RENDER_EXTERNAL_URL + '/healthz').catch(() => {}), 10 * 60 * 1000);

async function shutdown() {
  try { store.saveState({ prev: det.st.prev, cool: det.st.cool, savedAt: Date.now() }); await store.flush(); } catch (e) { /* thoát */ }
  process.exit(0);
}
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, shutdown);

(async () => {
  store = await createStore(env, log);
  const { subs: saved, state } = await store.loadAll();
  for (const [id, s] of Object.entries(saved || {})) subs.set(id, { ...newSub(), ...s });
  if (state && state.prev && Date.now() - (state.savedAt || 0) < STATE_MAX_AGE) { det.st.prev = state.prev; det.st.cool = state.cool || {}; }
  log(`Bot khởi động. Lưu trữ: ${store.kind}. ${subs.size} người đăng ký. poll=${POLL_MS}ms, confirm=${CONFIRM_MS}ms.`);
  if (store.kind === 'file') log('Lưu ý: lưu bằng file. Trên Render miễn phí, file sẽ mất mỗi lần khởi động lại; dùng FIREBASE_SERVICE_ACCOUNT để giữ người đăng ký.');
  tick();
  botLoop();
})();
