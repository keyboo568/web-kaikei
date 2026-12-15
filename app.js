'use strict';
// WEB会計 — 明細CSVの取り込み・明細一覧（未仕訳リスト）・マスタ（master.js）・仕訳の入力と確定（journal.js）・試算表と推移表（reports.js）
// ドロップ → 読み込み（形を見分けて1行ずつに） → 取り込む前に「新しく入る／重複／記帳開始前」を見せる → 取り込む
// データは GitHub の非公開の置き場に保存する。鍵は端末ごとに1回入れ、ブラウザの中にだけ保存する。

const VERSION = '0.14.6';

const API = 'https://api.github.com';
const IMPORT_DIR = 'imports';
const STATEMENT_DIR = 'statements';
const LS_CONF = 'wk_github';        // { owner, repo, token }（この端末にだけ保存）
const ACCEPT_EXT = ['csv', 'txt', 'tsv'];
const F = window.Formats;

const $ = (id) => document.getElementById(id);

// ---------- 設定（この端末に保存） ----------
function getConf() {
  try {
    const c = JSON.parse(localStorage.getItem(LS_CONF) || 'null');
    if (c && c.owner && c.repo && c.token) return c;
  } catch { /* 壊れていたら無いものとする */ }
  return null;
}
function saveConf(c) {
  try { localStorage.setItem(LS_CONF, JSON.stringify(c)); } catch { /* 保存できないブラウザでは毎回入れる */ }
}
function forgetToken() {
  const c = getConf();
  try {
    if (c) localStorage.setItem(LS_CONF, JSON.stringify({ owner: c.owner, repo: c.repo, token: '' }));
  } catch { /* 無視 */ }
}
function savedOwnerRepo() {
  try { return JSON.parse(localStorage.getItem(LS_CONF) || 'null') || {}; } catch { return {}; }
}

// ---------- 画面の切り替え・読み込み中の表示 ----------
function show(section) {
  for (const id of ['setup', 'main']) $(id).hidden = id !== section;
  $('reset').hidden = section !== 'main';
}
function showError(msg) {
  const el = $('error');
  el.textContent = msg || '';
  el.hidden = !msg;
}
function busyOn(msg) {
  $('busy-msg').textContent = msg;
  $('busy').hidden = false;
}
function busyOff() {
  $('busy').hidden = true;
}

// ---------- GitHub API ----------
class AuthError extends Error {}

// 安全装置：設定したデータの置き場以外には、絶対にアクセスしない
function repoBase(c) {
  return '/repos/' + encodeURIComponent(c.owner) + '/' + encodeURIComponent(c.repo);
}
async function gh(method, path, body, conf) {
  const c = conf || getConf();
  if (!c) throw new AuthError('鍵が入っていません');
  const base = repoBase(c);
  if (!(path === base || path.startsWith(base + '/'))) {
    throw new Error('データの置き場の外にはアクセスしません: ' + path);
  }
  const headers = {
    Authorization: 'Bearer ' + c.token,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(API + path, {
    method, headers, cache: 'no-store', body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) throw new AuthError('鍵が使えません（間違っているか、取り消されています）');
  const text = await res.text();
  let j = null;
  try { j = JSON.parse(text); } catch { /* JSON 以外 */ }
  if (!res.ok) {
    const err = new Error((j && j.message) || ('HTTP ' + res.status));
    err.status = res.status;
    throw err;
  }
  return j;
}

// 置き場が「非公開」で「書き込める」ことを確かめる。違えば止める
let repoState = null; // { branch }
async function checkRepo(conf) {
  const c = conf || getConf();
  let j;
  try {
    j = await gh('GET', repoBase(c), null, c);
  } catch (e) {
    if (e.status === 404) {
      throw new Error('置き場「' + c.owner + '/' + c.repo + '」が見つかりません。名前を確かめるか、鍵がこの置き場に使えるか確かめてください。');
    }
    throw e;
  }
  if (!j.private) {
    throw new Error('置き場「' + c.owner + '/' + c.repo + '」が公開になっています。会計データが誰でも見られてしまうので、保存を止めました。GitHub で非公開（Private）にしてください。');
  }
  if (j.permissions && j.permissions.push === false) {
    throw new Error('この鍵では置き場に書き込めません。鍵の権限で「Contents」を「Read and write」にしてください。');
  }
  repoState = { branch: j.default_branch || 'main' };
  return repoState;
}

// 置き場の中のファイル一覧（パス・印・大きさ）
async function listTree() {
  const c = getConf();
  if (!repoState) await checkRepo(c);
  try {
    const j = await gh('GET', repoBase(c) + '/git/trees/' + encodeURIComponent(repoState.branch) + '?recursive=1');
    return (j.tree || []).filter((t) => t.type === 'blob');
  } catch (e) {
    if (e.status === 409 || e.status === 404) return []; // 置き場がまだ空
    throw e;
  }
}
async function readBlobText(sha) {
  const j = await gh('GET', repoBase(getConf()) + '/git/blobs/' + sha);
  const bin = atob(String(j.content || '').replace(/\s/g, ''));
  const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  return new TextDecoder('utf-8').decode(bytes);
}

async function readBlobBytes(sha) {
  const j = await gh('GET', repoBase(getConf()) + '/git/blobs/' + sha);
  const bin = atob(String(j.content || '').replace(/\s/g, ''));
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0)).buffer;
}

function encPath(p) {
  return p.split('/').map(encodeURIComponent).join('/');
}
function toBase64(buf) {
  const u = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
}
// ファイルを書く。sha を渡すと「その版から変わっていないとき」だけ上書きする（別の画面で先に保存されていたら止める）
async function putFile(path, bytes, message, sha) {
  const body = { message, content: toBase64(bytes) };
  if (sha) body.sha = sha;
  try {
    const j = await gh('PUT', repoBase(getConf()) + '/contents/' + encPath(path), body);
    return j.content;
  } catch (e) {
    if (sha && (e.status === 409 || e.status === 422)) {
      throw new Error('別の画面で先に保存されていました（' + path + '）。上書きせずに止めました。画面を読み込み直してから、もう一度やり直してください。');
    }
    throw e;
  }
}
// 原本のCSVを保存する。同じ名前がその日にもうあれば「名前 (2).csv」で保存する（上書きはしない）
async function uploadRaw(dir, name, buf) {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ex = dot > 0 ? name.slice(dot) : '';
  for (let n = 1; n <= 30; n++) {
    const fname = n === 1 ? name : stem + ' (' + n + ')' + ex;
    try {
      return await putFile(dir + '/' + fname, buf, '明細CSVの原本を保存: ' + fname);
    } catch (e) {
      if (e.status === 422) continue; // 同じ名前がある → 次の名前で
      throw e;
    }
  }
  throw new Error('同じ名前のファイルが多すぎます');
}

// Git と同じ計算で中身の印（ハッシュ）を出す（同じ中身の原本を二重に保存しないため）
async function gitBlobSha(buf) {
  const head = new TextEncoder().encode('blob ' + buf.byteLength + '\0');
  const all = new Uint8Array(head.length + buf.byteLength);
  all.set(head, 0);
  all.set(new Uint8Array(buf), head.length);
  const h = new Uint8Array(await crypto.subtle.digest('SHA-1', all));
  return Array.from(h, (b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------- 取り込んだ明細（statements/<年-月>.json。v0.13.0 で1か月1ファイルに分けた） ----------
// stmts['2026-11'] = { data: { month, rows: [...] }, sha }（明細の日付の月で分ける）
let stmts = {};
const monthKey = (d) => String(d).slice(0, 7);
// 前の形（1年1ファイル：statements/2027.json・journals/2027.json）が残っていたら、読むときに月ごとに分けておき、
// 開いたときに月ごとのファイルへ移し替える（元のファイルは archive/ に写して残す）
let legacyFiles = [];   // [{ path, sha, text, kind: 'statements'|'journals', count }]
let tree = [];
// 明細に直し終わった原本CSVの記録（statements/sources.json）: { files: { 原本のパス: { rows: 入った件数, at: 日時 } } }
const SOURCES_PATH = STATEMENT_DIR + '/sources.json';
let sources = { data: { files: {} }, sha: null };
// ファイルは同時に読む（1ファイル約0.6秒かかるため。v0.7.2）。過去の数字（past・opening）は「試算表・推移」を開いたときに読む
async function loadAll() {
  tree = await listTree();
  legacyFiles = [];
  const src = tree.find((t) => t.path === SOURCES_PATH);
  const stFiles = tree.map((t) => [t, new RegExp('^' + STATEMENT_DIR + '/(\\d{4}(?:-\\d{2})?)\\.json$').exec(t.path)]).filter(([, m]) => m);
  const [srcText, stTexts] = await Promise.all([
    src ? readBlobText(src.sha) : null,
    Promise.all(stFiles.map(([t]) => readBlobText(t.sha))),
    loadMasters(tree),
    loadJournalData(tree),
    loadSettings(tree),
    loadAssets(tree),
  ]);
  sources = src ? { data: JSON.parse(srcText), sha: src.sha } : { data: { files: {} }, sha: null };
  stmts = {};
  stFiles.forEach(([t, m], i) => {
    const data = JSON.parse(stTexts[i]);
    if (m[1].length === 7) { stmts[m[1]] = { data, sha: t.sha }; return; }
    // 前の形（1年1ファイル）：月ごとに分けて持つ
    legacyFiles.push({ path: t.path, sha: t.sha, text: stTexts[i], kind: 'statements', count: (data.rows || []).length });
    for (const r of data.rows || []) {
      const mk = monthKey(r.date);
      if (!stmts[mk]) stmts[mk] = { data: { month: mk, rows: [] }, sha: null };
      stmts[mk].data.rows.push(r);
    }
  });
}
// 前の形のファイルを、月ごとのファイルへ移し替える（1回のコミット。件数が合わなければ止める。v0.13.0）
async function migrateMonthly() {
  if (!legacyFiles.length) return false;
  const want = { statements: 0, journals: 0 };
  for (const f of legacyFiles) want[f.kind] += f.count;
  const haveS = allRows().length, haveJ = allJournals().length;
  if (haveS !== want.statements || haveJ !== want.journals) {
    throw new Error('月ごとのファイルへの移し替えを止めました（件数が合いません：明細 ' + haveS + '/' + want.statements + '、仕訳 ' + haveJ + '/' + want.journals + '）');
  }
  const files = [];
  for (const [mk, s] of Object.entries(stmts)) if (!s.sha) files.push({ path: STATEMENT_DIR + '/' + mk + '.json', text: jsonText({ month: mk, rows: s.data.rows }), base: null });
  for (const [mk, j] of Object.entries(journals)) if (!j.sha) { sortJournals(j.data.journals); files.push({ path: JOURNAL_DIR + '/' + mk + '.json', text: jsonText({ month: mk, journals: j.data.journals }), base: null }); }
  for (const f of legacyFiles) {
    files.push({ path: 'archive/' + f.path, text: f.text, base: null });   // 元のファイルはそのまま写して残す
    files.push({ path: f.path, remove: true, base: f.sha });
  }
  busyOn('明細と仕訳を月ごとのファイルに分けています…');
  await commitFiles(files, '明細と仕訳を月ごとのファイルに分けた（明細 ' + haveS + '件・仕訳 ' + haveJ + '本。元のファイルは archive/ に残す）');
  return true;
}
function allRows() {
  return Object.values(stmts).flatMap((s) => s.data.rows || []);
}

// ---------- 表示の小物 ----------
function today() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function cleanName(name) {
  const n = name.replace(/[\\/\u0000-\u001f\u007f]/g, '_').replace(/^\.+/, '').trim();
  return n || 'meisai.csv';
}
function ext(name) {
  const m = /\.([^.]+)$/.exec(name);
  return m ? m[1].toLowerCase() : '';
}
function fmtSize(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}
const yen = (n) => (n == null ? '' : (n < 0 ? '−' : '') + Math.abs(n).toLocaleString('ja-JP'));
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const md = (d) => (d ? d.slice(5).replace('-', '/') : '');
const ymd = (d) => (d ? d.replace(/-/g, '/') : '');

function onAuthError(e) {
  forgetToken();
  repoState = null;
  fillSetup();
  show('setup');
  showError(e.message + '。もう一度、鍵を入れてください。');
}

// ---------- 取り込み状況（口座ごとに、最後に取り込んだ日） ----------
const WARN_DAYS = 10;  // 最後に取り込んでからこの日数を過ぎたら黄色
const STALE_DAYS = 30; // この日数を過ぎたら赤（一度も取り込んでいない口座も赤）

function daysSince(iso) {
  const d = new Date(iso.slice(0, 10) + 'T00:00:00');
  const t = new Date(); t.setHours(0, 0, 0, 0);
  return Math.round((t - d) / 86400000);
}

// 未照合の明細（未確定にあるのに確定のCSVに無かったもの）。解消するまで取り込みタブに出し続ける（v0.12.1）
function renderUnmatched() {
  const rows = allRows().filter((r) => r.unmatched && r.confirmed === false).sort((a, b) => (a.date < b.date ? -1 : 1));
  if (!rows.length) { $('unmatched').innerHTML = ''; return; }
  $('unmatched').innerHTML = '<h2>未照合の明細 <span class="ng">' + rows.length + '件</span></h2>'
    + '<p class="muted">未確定で入れたのに、確定のCSVに無かった明細です。取り消しか、翌月の請求に回ったのかもしれません。次の確定のCSVで見つかれば、そのとき確定済みになります。</p>'
    + '<table class="rows"><thead><tr><th>カード</th><th>日付</th><th>利用先</th><th class="num">金額</th><th>仕訳</th><th>未照合にした日</th></tr></thead><tbody>'
    + rows.map((r) => { const acc = F.accountById(r.account);
      return '<tr><td>' + esc(acc ? acc.name : r.account) + '</td><td>' + ymd(r.date) + '</td><td class="name">' + esc(r.desc) + (r.memo ? '<div class="muted">' + esc(r.memo) + '</div>' : '') + '</td>'
        + '<td class="num">' + yen(r.amount) + '</td><td>' + (r.journalized ? '仕訳済み' : r.ignored ? '無視' : '<span class="muted">まだ</span>') + '</td><td>' + ymd((r.unmatchedAt || '').slice(0, 10)) + '</td></tr>'; }).join('')
    + '</tbody></table>';
}

// 「まだ読めない形」で原本だけ残した未確定の貼り付け（sources.json の unread）。
// 読めるようになったものは、ボタンで確認画面に進める（勝手には取り込まない。v0.12.2）
function renderUnread() {
  const list = Object.entries(sources.data.files).filter(([, v]) => v.unread).map(([p, v]) => ({ p, v, t: tree.find((x) => x.path === p) })).filter((x) => x.t);
  if (!list.length) { $('unread').innerHTML = ''; return; }
  $('unread').innerHTML = '<h2>まだ明細にしていない未確定の原本 <span class="skip">' + list.length + '件</span></h2>'
    + '<p class="muted">貼り付けたときに読めなかった原本です。読める形になったものは「確認して取り込む」から入れられます（取り込む前に中身を確認できます）。</p>'
    + '<table class="rows"><tbody>' + list.map((x) => { const acc = F.accountById(x.v.card);
      return '<tr><td>' + esc(acc ? acc.name : '') + '</td><td class="name">' + esc(x.p.slice(x.p.lastIndexOf('/') + 1)) + '</td><td>' + ymd((x.v.at || '').slice(0, 10)) + '</td>'
        + '<td><button type="button" class="small" data-unread="' + esc(x.p) + '">確認して取り込む</button></td></tr>'; }).join('') + '</tbody></table>';
}
async function importUnread(path) {
  const t = tree.find((x) => x.path === path);
  if (!t || !$('busy').hidden) return;
  try {
    busyOn('原本を読んでいます…');
    const bytes = await readBlobBytes(t.sha);
    busyOff();
    const name = path.slice(path.lastIndexOf('/') + 1);
    const res = F.readFile(bytes);
    if (res.error) { showError(name + ' は、まだ読めない形です（' + res.error + '）'); return; }
    await handleFiles([new File([bytes], name, { type: 'text/plain' })]);
  } catch (e) {
    busyOff();
    if (e instanceof AuthError) { onAuthError(e); return; }
    showError('読めませんでした：' + e.message);
  }
}

// 取り込み状況：銀行は「最終取込日」の表、クレカは月別の表に分ける（v0.14.4 代表者指示）
const CARD_MONTHS = 3;  // クレカの表に並べる月の数（今月を含む直近）
// カードの確定日（カード会社の確定メールの日付から。v0.14.5 代表者指示）
//   close：締め日（0＝月末）　day：確定する日　after：締めた月から何か月後に確定するか
//   オリコ：月末締め → 翌月15日ごろ「ご利用明細更新のお知らせ」
//   JCB：15日締め → その月の25日「お振替内容確定のご案内」
const CARD_CONFIRM = { orico: { close: 0, day: 15, after: 1 }, jcb: { close: 15, day: 25, after: 0 } };
function confirmDate(account, date) {
  const c = CARD_CONFIRM[account];
  if (!c) return '';
  let y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7));
  if (c.close && Number(date.slice(8, 10)) > c.close) m++;   // 締め日より後の利用は、次の締めに入る
  m += c.after;
  y += Math.floor((m - 1) / 12); m = (m - 1) % 12 + 1;
  return y + '-' + String(m).padStart(2, '0') + '-' + String(c.day).padStart(2, '0');
}
function cardCell(account, rows) {
  if (!rows.length) return '<td class="c muted">ー</td>';
  // 確定のCSVをまだ待っている明細（未確定。未照合は除く）が1件でもあれば、最後の利用日と確定日を出す
  const wait = rows.filter((r) => r.confirmed === false && !r.unmatched);
  if (wait.length) {
    const last = rows.reduce((m, r) => (r.date > m ? r.date : m), '');
    const first = wait.reduce((m, r) => (r.date < m ? r.date : m), '9999');
    const cd = confirmDate(account, first), md = (d) => Number(d.slice(5, 7)) + '/' + Number(d.slice(8, 10));
    const t = new Date(), today = t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0');
    const note = !cd ? '' : cd <= today ? '<div class="ng">' + md(cd) + '確定済み・確定を取り込む</div>' : '<div class="muted">確定 ' + md(cd) + 'ごろ</div>';
    return '<td class="c">〜' + md(last) + note + '</td>';
  }
  // 全部確定なら◯。確定のCSVに無かった明細（未照合）だけが残るときは件数を添える
  const um = rows.filter((r) => r.confirmed === false && r.unmatched).length;
  return '<td class="c ok">◯' + (um ? '<span class="ng">（未照合' + um + '件）</span>' : '') + '</td>';
}
function renderStatus() {
  renderUnmatched();
  renderUnread();
  const rows = allRows();
  const num = (a) => (a.last4.length ? a.last4.map((n) => '…' + n).join('・') : '<span class="muted">未登録</span>');
  let red = 0, yellow = 0;
  const bank = F.ACCOUNTS.filter((a) => a.kind !== 'card').map((a) => {
    const mine = rows.filter((r) => r.account === a.id);
    const head = '<td>' + esc(a.name) + '</td><td>' + num(a) + '</td>';
    if (!mine.length) {
      // 取引が無いだけなので、赤くしない・数えない（v0.12.10 代表者指示）
      return '<tr>' + head + '<td class="muted">取り込みなし</td><td></td></tr>';
    }
    const lastImport = mine.reduce((m, r) => (r.importedAt > m ? r.importedAt : m), '');
    const lastDate = mine.reduce((m, r) => (r.date > m ? r.date : m), '');
    const days = daysSince(lastImport);
    const cls = days >= STALE_DAYS ? 'stale' : days >= WARN_DAYS ? 'warn' : '';
    if (cls === 'stale') red++; else if (cls === 'warn') yellow++;
    return '<tr' + (cls ? ' class="' + cls + '"' : '') + '>' + head
      + '<td><b>' + ymd(lastImport.slice(0, 10)) + '</b> <span class="' + (cls ? '' : 'muted') + '">（' + (days === 0 ? '今日' : days + '日前') + '）</span></td>'
      + '<td>' + ymd(lastDate) + ' まで</td></tr>';
  }).join('');
  const msg = [];
  if (red) msg.push('<span class="ng">' + STALE_DAYS + '日以上取り込んでいない銀行が ' + red + ' 件（赤い行）</span>');
  if (yellow) msg.push('<span class="skip">' + WARN_DAYS + '日以上取り込んでいない銀行が ' + yellow + ' 件（黄色い行）</span>');
  // クレカ：利用日の月ごとに、確定なら◯、未確定だけなら最後の利用日、明細が無ければ「ー」
  const t = new Date(), months = [];
  for (let i = CARD_MONTHS - 1; i >= 0; i--) { const d = new Date(t.getFullYear(), t.getMonth() - i, 1); months.push(d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')); }
  const card = F.ACCOUNTS.filter((a) => a.kind === 'card').map((a) => {
    const mine = rows.filter((r) => r.account === a.id);
    return '<tr><td>' + esc(a.name) + '</td><td>' + num(a) + '</td>' + months.map((m) => cardCell(a.id, mine.filter((r) => r.date.startsWith(m)))).join('') + '</tr>';
  }).join('');
  $('status').innerHTML = '<h3>銀行</h3><p>' + (msg.length ? msg.join('<br>') : '<span class="ok">どの銀行も ' + WARN_DAYS + '日以内に取り込んでいます</span>') + '</p>'
    + '<table><thead><tr><th>口座名</th><th>口座番号（末尾）</th><th>最終取込日</th><th>明細の日付</th></tr></thead><tbody>' + bank + '</tbody></table>'
    + '<h3>クレカ（利用日の月ごと）</h3><p class="muted">◯＝その月の明細が全部確定　〜日付＝確定を待っている明細がある（その日の利用まで入っている。下に確定日。赤は確定済みなので確定のCSVを取り込む）　ー＝明細なし<br>確定日：オリコ＝月末締め・翌月15日ごろ　JCB＝15日締め・その月の25日</p>'
    + '<table class="cardmon"><thead><tr><th>カード</th><th>番号（末尾）</th>' + months.map((m) => '<th class="c">' + Number(m.slice(5)) + '月</th>').join('') + '</tr></thead><tbody>' + card + '</tbody></table>';
}



// 新しい明細を会計年度ごとのファイルに足し、原本を「明細に直し終わった」と記録する
// add = { 年度: [行...] }, done = { 原本のパス: 入った件数 }
// upd = { 明細のid: 書き換える項目 }（確定前の明細を確定後のCSVで「確定済み」にするとき。v0.12.0）
async function saveRows(add, done, now, upd) {
  upd = upd || {};
  // 足す明細を月ごとに分け直す（呼ぶ側は年度ごとに渡してくる。v0.13.0 で保存は1か月1ファイル・1回のコミット）
  const byMonth = {};
  for (const r of Object.values(add).flat()) (byMonth[monthKey(r.date)] = byMonth[monthKey(r.date)] || []).push(r);
  const mks = new Set(Object.keys(byMonth));
  for (const [mk, s] of Object.entries(stmts)) if ((s.data.rows || []).some((r) => upd[r.id])) mks.add(mk);
  const files = [];
  let na = 0, nu = 0;
  for (const mk of [...mks].sort()) {
    const cur = stmts[mk] || { data: { month: mk, rows: [] }, sha: null };
    const rows = cur.data.rows.map((r) => (upd[r.id] ? (nu++, { ...r, ...upd[r.id] }) : r)).concat(byMonth[mk] || []);
    na += (byMonth[mk] || []).length;
    rows.sort((a, b) => (a.account === b.account ? (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) : (a.account < b.account ? -1 : 1)));
    files.push({ path: STATEMENT_DIR + '/' + mk + '.json', text: jsonText({ month: mk, rows }), base: cur.sha });
  }
  const paths = Object.keys(done).filter((p) => p);
  if (paths.length) {
    const sf = Object.assign({}, sources.data.files);
    for (const p of paths) sf[p] = { rows: done[p], at: now };
    files.push({ path: SOURCES_PATH, text: jsonText({ files: sf }), base: sources.sha });
  }
  if (!files.length) return;
  busyOn('明細を保存しています…');
  await commitFiles(files, '明細を取り込み: ' + na + '件' + (nu ? '・確定済みにした ' + nu + '件' : '') + (paths.length ? '（原本 ' + paths.length + '本）' : ''));
}

// ---------- カードの確定前・確定後の照合（v0.12.0・設計書 決定22） ----------
// res：F.readFile の結果　accRows：同じ口座の取り込み済みの明細　used：この回でもう組にした確定前の明細のid（二重に組にしない）
// 結果：fresh 新しく入る／dup 重複で飛ばす／before 記帳開始より前
//       match 未確定と一致（確定済みにする）／diff 未確定と金額だけ違う／missing 未確定にあるのに確定に無い（「未照合」にして残す。v0.12.1）
//       reconcile 未確定の明細と照合した（取り込む前に、キャンセルか追加かを聞く）
function classifyImport(res, accRows, used) {
  used = used || new Set();
  const before = res.rows.filter((r) => r.date < F.START_DATE);
  const rows = res.rows.filter((r) => r.date >= F.START_DATE);
  const empty = { match: [], diff: [], missing: [], reconcile: false };
  if (res.format.pre) {
    // 確定前の貼り付け：確定前・確定後とも、取り込み済みと同じ利用は飛ばす（同じ画面を何度貼ってもよい）
    const m = F.matchRows(rows, accRows);
    return { fresh: m.rest, dup: m.same.concat(m.diff).map(([n]) => n), before, ...empty };
  }
  const cls = F.classify(rows, accRows.filter((r) => r.confirmed !== false), res.format.dedupe);
  const pre = accRows.filter((r) => r.confirmed === false && !used.has(r.id));
  if (!pre.length) return { ...cls, before, ...empty };
  const m = F.matchRows(cls.fresh, pre);
  for (const [, o] of m.same.concat(m.diff)) used.add(o.id);
  const last = rows.reduce((x, r) => (r.date > x ? r.date : x), '');
  // 前の照合ですでに「未照合」になっているものは、もう一度は出さない（取り込みタブの「未照合の明細」に出ている）
  return { fresh: m.rest, dup: cls.dup, before, match: m.same, diff: m.diff, missing: m.left.filter((o) => o.date <= last && !o.unmatched), reconcile: true };
}
// 確定前の明細を、確定後のCSVの行で「確定済み」にする書き換え。仕訳がまだなら確定後の利用先・金額にそろえる。
// 仕訳済みなら明細の金額は変えず、確定後の金額だけ残す（仕訳は勝手に直さない）
function confirmPatch(n, o, src, now) {
  const p = { confirmed: true, confirmedAt: now, confirmSource: src, unmatched: undefined, unmatchedAt: undefined, unmatchedSource: undefined };
  if (n.payDate) p.payDate = n.payDate;
  if (n.card && !o.card) p.card = n.card;   // 未確定の画面にカード番号が無いとき（JCB）は、確定のCSVの番号を入れる
  if (n.billed != null) p.billed = n.billed;
  if (!o.journalized) {
    p.desc = n.desc;
    if (n.amount !== o.amount) { p.preAmount = o.amount; p.amount = n.amount; }
  } else if (n.amount !== o.amount) p.confirmedAmount = n.amount;
  return p;
}

// 未確定にあるのに確定のCSVに無い明細：「未照合」にして残す（あとの確定のCSVで見つかれば、そのとき確定済みにする）
function unmatchPatch(src, now) {
  return { unmatched: true, unmatchedAt: now, unmatchedSource: src };
}

// 置き場に原本はあるのに、まだ明細に直していないCSVを、開いたときに自動で明細にする
// （取り込みは原本を受け取った日に済んでいるので、もう一度落としてもらう必要をなくす）
async function catchUpRaw() {
  const done = new Set(Object.keys(sources.data.files));
  for (const r of allRows()) if (r.source) done.add(r.source);
  const raws = tree.filter((t) => t.path.startsWith(IMPORT_DIR + '/') && ACCEPT_EXT.includes(ext(t.path)) && !done.has(t.path))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  if (!raws.length) return null;
  const known = allRows();
  const add = {}, doneNow = {}, failed = [], upd = {}, used = new Set();
  const nowIso = new Date().toISOString();
  let n = 0;
  for (let i = 0; i < raws.length; i++) {
    const t = raws[i];
    const name = t.path.slice(t.path.lastIndexOf('/') + 1);
    busyOn('前に受け取ったCSVを明細にしています（' + (i + 1) + '/' + raws.length + '）' + name);
    const res = F.readFile(await readBlobBytes(t.sha));
    if (res.error) { failed.push({ name, error: res.error }); continue; }
    // 最終取込日は、原本を受け取った日（imports/<日付>/）にする
    const day = (/^[^/]+\/(\d{4}-\d{2}-\d{2})\//.exec(t.path) || [])[1] || today();
    const acc = res.account.id;
    const cls = classifyImport(res, known.filter((r) => r.account === acc), used);
    for (const r of cls.fresh) {
      const row = { id: crypto.randomUUID(), ...r, source: t.path, importedAt: day + 'T00:00:00.000Z', journalized: false, confirmed: !res.format.pre };
      known.push(row);
      const fy = String(F.fiscalYear(r.date));
      (add[fy] = add[fy] || []).push(row);
    }
    for (const [nr, o] of cls.match.concat(cls.diff)) upd[o.id] = confirmPatch(nr, o, t.path, nowIso);
    for (const o of cls.missing) upd[o.id] = unmatchPatch(t.path, nowIso);
    doneNow[t.path] = cls.fresh.length;
    n += cls.fresh.length;
  }
  if (Object.keys(doneNow).length) {
    await saveRows(add, doneNow, nowIso, upd);
    await loadAll();
  }
  return { files: Object.keys(doneNow).length, rows: n, failed };
}

function catchUpMessage(r) {
  if (!r) return '';
  let h = '';
  if (r.files) h += '<p class="ok done">前に受け取ったCSV ' + r.files + '本から、明細を ' + r.rows + '件 作りました。</p>';
  if (r.failed.length) {
    h += '<details class="file skip"><summary>明細にできなかったCSV ' + r.failed.length + '本</summary><table class="rows"><tbody>'
      + r.failed.map((f) => '<tr><td class="name">' + esc(f.name) + '</td><td>' + esc(f.error) + '</td></tr>').join('') + '</tbody></table></details>';
  }
  return h;
}

// ---------- 未確定の明細の貼り付け（v0.12.1） ----------
// 読める形なら、ファイルを落としたときと同じ確認に進む。まだ読めない形なら、原本だけ置き場に残す（読み取る仕組みを足したら、もう一度貼ってもらう）
async function readPaste() {
  const text = $('paste-text').value.trim();
  const card = $('paste-card').value, acc = F.accountById(card);
  showError('');
  if (!text) { showError('貼り付ける欄が空です。カードの画面の文字を貼り付けてください。'); return; }
  const t = new Date();
  const stamp = today().replace(/-/g, '') + '_' + String(t.getHours()).padStart(2, '0') + String(t.getMinutes()).padStart(2, '0');
  const file = new File([text + '\n'], acc.name + '_未確定_' + stamp + '.txt', { type: 'text/plain' });
  const res = F.readFile(await file.arrayBuffer());
  if (!res.error && !res.format.pre) { showError('貼り付けは未確定の明細だけです。確定のCSVは、上の「明細CSVの取り込み」からファイルで入れてください。'); return; }
  if (!res.error && res.account.id !== card) { showError('選んだカード（' + acc.name + '）と違うカードの明細です（' + res.account.name + '）。カードを選び直してください。'); return; }
  if (!res.error) { handleFiles([file]); return; }
  // まだ読めない形：原本だけ保存する
  if (!confirm(acc.name + 'の未確定の明細は、まだ読み取れない形です。\n貼り付けた文字を原本として置き場に保存しますか？（明細にはまだ入りません。読み取れるようにしたら、もう一度貼り付けてください）')) return;
  try {
    busyOn('原本を保存しています…');
    await checkRepo();
    const saved = await uploadRaw(IMPORT_DIR + '/' + today(), cleanName(file.name), await file.arrayBuffer());
    // 「明細に直し終わった」記録に入れておく（開いたときの自動の読み直しで、読めないと毎回出ないように）
    await loadAll();
    const files = Object.assign({}, sources.data.files, { [saved.path]: { rows: 0, at: new Date().toISOString(), unread: true, card } });
    await putFile(SOURCES_PATH, new TextEncoder().encode(JSON.stringify({ files }, null, 1)), '未確定の明細の原本を保存（まだ読めない形）: ' + saved.path, sources.sha);
    await loadAll();
    $('paste-text').value = '';
    $('preview').innerHTML = '<p class="skip done">' + esc(acc.name) + 'の未確定の明細を、原本として保存しました（' + esc(saved.path) + '）。まだ明細には入っていません。</p>';
  } catch (e) {
    if (e instanceof AuthError) { onAuthError(e); return; }
    showError('保存できませんでした：' + e.message);
  } finally {
    busyOff();
  }
}

// ---------- ドロップ → 読み込み → 取り込む前の確認 ----------
let pending = null; // [{ file, buf, sha, res, cls }]

async function handleFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length || !$('busy').hidden) return;
  showError('');
  $('preview').innerHTML = '';
  pending = null;
  try {
    busyOn('置き場を確かめています…');
    await checkRepo();
    await loadAll();
    const items = [];
    const existing = allRows();
    const used = new Set();
    const knownRaw = new Set(tree.filter((t) => t.path.startsWith(IMPORT_DIR + '/')).map((t) => t.sha));
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      busyOn('読み込んでいます（' + (i + 1) + '/' + files.length + '）' + f.name);
      const it = { file: f };
      items.push(it);
      if (!ACCEPT_EXT.includes(ext(f.name))) { it.error = 'CSVではないので飛ばします'; continue; }
      it.buf = await f.arrayBuffer();
      it.sha = await gitBlobSha(it.buf);
      it.rawSaved = knownRaw.has(it.sha);
      it.res = F.readFile(it.buf);
      if (it.res.error) { it.error = it.res.error; continue; }
      // 同じ口座の、取り込み済み＋この回で先に読んだファイルの新しい行と比べる
      const acc = it.res.account.id;
      const before = existing.filter((r) => r.account === acc)
        .concat(items.filter((x) => x !== it && x.cls && x.res.account.id === acc).flatMap((x) => x.cls.fresh));   // この回で先に読んだ分（まだidが無いので、照合の相手にはしない）
      it.cls = classifyImport(it.res, before, used);
    }
    pending = items;
    renderPreview();
  } catch (e) {
    if (e instanceof AuthError) { onAuthError(e); return; }
    showError('読み込めませんでした：' + e.message);
  } finally {
    busyOff();
  }
}

function rowTable(list, acc) {
  if (!list.length) return '';
  const card = acc && acc.kind === 'card';
  return '<table class="rows"><thead><tr><th>日付</th><th>' + (card ? '利用先' : '摘要') + '</th><th class="num">'
    + (card ? '利用金額' : '入出金') + '</th>' + (card ? '' : '<th class="num">残高</th>') + '</tr></thead><tbody>'
    + list.map((r) => '<tr><td>' + md(r.date) + '</td><td class="name">' + esc(r.desc)
      + (r.memo ? '<div class="muted">' + esc(r.memo) + '</div>' : '') + (r.partner ? '<div class="muted">' + esc(r.partner) + '</div>' : '')
      + '</td><td class="num ' + (!card && r.amount > 0 ? 'ok' : '') + '">' + yen(r.amount) + '</td>'
      + (card ? '' : '<td class="num muted">' + yen(r.balance) + '</td>') + '</tr>').join('')
    + '</tbody></table>';
}

// 未確定と金額が違う明細（[確定の行, 未確定の明細]）
function diffTable(pairs) {
  return '<table class="rows"><thead><tr><th>日付</th><th>利用先</th><th class="num">未確定</th><th class="num">確定</th><th class="num">差</th><th></th></tr></thead><tbody>'
    + pairs.map(([n, o]) => '<tr><td>' + md(n.date) + '</td><td class="name">' + esc(n.desc) + '</td><td class="num">' + yen(o.amount) + '</td><td class="num">' + yen(n.amount) + '</td>'
      + '<td class="num ng">' + yen(n.amount - o.amount) + '</td><td>' + (o.journalized ? '<span class="ng">仕訳済み：仕訳は直しません。必要なら「仕訳」タブで直してください</span>' : '<span class="muted">確定の金額にそろえます</span>') + '</td></tr>').join('')
    + '</tbody></table>';
}

function renderPreview() {
  const items = pending || [];
  let totalNew = 0, totalMatch = 0, totalMissing = 0, reconcile = false;
  const blocks = items.map((it) => {
    const head = '<div class="file-head"><b>' + esc(it.file.name) + '</b></div>';
    if (it.error) return '<div class="file skip">' + head + '<p>' + esc(it.error) + '</p></div>';
    const r = it.res, c = it.cls, acc = r.account;
    totalNew += c.fresh.length;
    const dates = r.rows.map((x) => x.date).sort();
    let info = esc(acc.name) + '　' + ymd(dates[0]) + '〜' + ymd(dates[dates.length - 1]) + '　' + r.rows.length + '件';
    if (r.payDate) {
      const okSum = r.total === r.sumBilled;
      info += '<br>' + ymd(r.payDate) + ' 払いの請求　合計 ' + yen(r.total) + '円 '
        + (okSum ? '<span class="ok">（明細の合計と一致）</span>' : '<span class="ng">（明細の合計 ' + yen(r.sumBilled) + '円と合いません）</span>');
    }
    if (r.format.pre) info += '<br><span class="tag">未確定</span> まだ請求が確定していない明細として入れます。確定のCSVを取り込んだとき、1件ずつ照合します';
    if (c.reconcile) { reconcile = true; info += '<br><b>未確定の明細と1件ずつ照合しました。</b>'; }
    totalMatch += c.match.length + c.diff.length;
    totalMissing += c.missing.length;
    const parts = [
      '<span class="ok">' + (c.reconcile ? '確定にだけある（未仕訳に追加） ' : '新しく入る ') + c.fresh.length + '件</span>',
      '<span class="skip">' + (r.format.pre ? '取り込み済みなので飛ばす ' : '重複として飛ばす ') + c.dup.length + '件</span>',
    ];
    if (c.match.length) parts.push('<span class="ok">未確定と一致（確定済みにする） ' + c.match.length + '件</span>');
    if (c.diff.length) parts.push('<span class="ng">未確定と金額が違う ' + c.diff.length + '件</span>');
    if (c.missing.length) parts.push('<span class="ng">未確定にあるのに確定に無い（未照合にする） ' + c.missing.length + '件</span>');
    if (c.before.length) parts.push('<span class="muted">記帳開始（' + ymd(F.START_DATE) + '）より前なので飛ばす ' + c.before.length + '件</span>');
    return '<div class="file">' + head + '<p>' + info + '</p><p>' + parts.join('　') + '</p>'
      + (c.fresh.length ? '<details open><summary>' + (c.reconcile ? '確定にだけある明細（未仕訳に追加する）' : '新しく入る明細') + '</summary>' + rowTable(c.fresh, acc) + '</details>' : '')
      + (c.diff.length ? '<details open><summary>未確定と金額が違う明細</summary>' + diffTable(c.diff) + '</details>' : '')
      + (c.missing.length ? '<details open><summary>未確定にあるのに確定に無い明細（取り消し・翌月回しかもしれません。消さずに「未照合」として残します）</summary>' + rowTable(c.missing, acc) + '</details>' : '')
      + (c.match.length ? '<details><summary>未確定と一致した明細</summary>' + rowTable(c.match.map(([n]) => n), acc) + '</details>' : '')
      + (c.dup.length ? '<details><summary>' + (r.format.pre ? '取り込み済みなので飛ばす明細' : '重複として飛ばす明細') + '</summary>' + rowTable(c.dup, acc) + '</details>' : '')
      + (c.before.length ? '<details><summary>記帳開始より前の明細</summary>' + rowTable(c.before, acc) + '</details>' : '')
      + '</div>';
  }).join('');
  const canImport = items.some((it) => it.cls);
  let label = totalNew ? totalNew + '件を取り込む' : '原本だけ保存する';
  let ask = '';
  if (reconcile) {
    // 確定のCSVで未確定と照合したとき：キャンセルするか、照合して確定にだけある明細を未仕訳に追加するかを聞く（v0.12.1）
    label = '照合する（確定にだけある ' + totalNew + '件を未仕訳に追加' + (totalMatch ? '・' + totalMatch + '件を確定済み' : '') + (totalMissing ? '・' + totalMissing + '件を未照合' : '') + '）';
    ask = '<p class="ask"><b>どうしますか？</b>「照合する」を押すと、確定にだけある明細を未仕訳に追加し、一致したものを確定済みに、確定に無いものを未照合にします。「キャンセル」なら何も変えません。</p>';
  }
  $('preview').innerHTML = '<h2>取り込む前の確認</h2>' + blocks + ask
    + '<div class="actions">'
    + (canImport ? '<button id="do-import" class="primary">' + label + '</button>' : '')
    + '<button id="cancel-import">' + (reconcile ? 'キャンセル' : 'やめる') + '</button></div>';
  if (canImport) $('do-import').addEventListener('click', doImport);
  $('cancel-import').addEventListener('click', () => { pending = null; $('preview').innerHTML = ''; });
  $('preview').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function doImport() {
  const items = (pending || []).filter((it) => it.cls);
  if (!items.length || !$('busy').hidden) return;
  showError('');
  const now = new Date().toISOString();
  const day = today();
  try {
    // 1) 原本のCSVを保存（同じ中身がすでにあれば保存しない）
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      busyOn('原本を保存しています（' + (i + 1) + '/' + items.length + '）' + it.file.name);
      if (it.rawSaved) { it.rawPath = (tree.find((t) => t.sha === it.sha) || {}).path || ''; continue; }
      const saved = await uploadRaw(IMPORT_DIR + '/' + day, cleanName(it.file.name), it.buf);
      it.rawPath = saved.path;
    }
    // 2) 新しい明細を会計年度ごとのファイルに足す
    busyOn('明細を保存しています…');
    const add = {}, done = {}, upd = {};
    for (const it of items) {
      done[it.rawPath] = it.cls.fresh.length;
      for (const r of it.cls.fresh) {
        const fy = String(F.fiscalYear(r.date));
        (add[fy] = add[fy] || []).push({
          id: crypto.randomUUID(), ...r, source: it.rawPath, importedAt: now, journalized: false, confirmed: !it.res.format.pre,
        });
      }
      for (const [r, o] of it.cls.match.concat(it.cls.diff)) upd[o.id] = confirmPatch(r, o, it.rawPath, now);
      for (const o of it.cls.missing) upd[o.id] = unmatchPatch(it.rawPath, now);
    }
    await saveRows(add, done, now, upd);
    const n = Object.values(add).reduce((s, a) => s + a.length, 0);
    const nc = Object.values(upd).filter((p) => p.confirmed).length, nm = Object.values(upd).filter((p) => p.unmatched).length;
    pending = null;
    if ($('paste-text')) $('paste-text').value = '';
    $('preview').innerHTML = '<p class="ok done">' + n + '件を取り込みました。' + (nc ? '未確定の明細 ' + nc + '件を確定済みにしました。' : '')
      + (nm ? '<span class="ng">未確定にあるのに確定に無い ' + nm + '件を「未照合」にしました（上の「未照合の明細」に出ています）。</span>' : '') + '</p>';
    busyOn('一覧を更新しています…');
    await loadAll();
    renderAll();
  } catch (e) {
    if (e instanceof AuthError) { onAuthError(e); return; }
    showError('取り込めませんでした：' + e.message);
  } finally {
    busyOff();
  }
}

// ---------- 未仕訳（仕訳がまだの明細の一覧） ----------
// 仕訳がまだの明細だけを、銀行・カード／月で絞って見る。候補を付け、確定・まとめて確定ができる（journal.js）
// 確定した仕訳を見る・直すのは「仕訳」タブ
const listFilter = { account: '', month: '', ignored: false };   // ignored：無視した明細を見る（v0.10.0）
const listPool = () => allRows().filter((r) => !r.journalized && (listFilter.ignored ? r.ignored : !r.ignored));

function renderListFilters() {
  const rows = listPool();
  $('f-ignored').checked = listFilter.ignored;
  const accIds = new Set(rows.map((r) => r.account));
  const accOpts = ['<option value="">すべて</option>']
    .concat(F.ACCOUNTS.filter((a) => accIds.has(a.id)).map((a) => '<option value="' + a.id + '">' + esc(a.name) + '</option>'));
  $('f-account').innerHTML = accOpts.join('');
  if (listFilter.account && !accIds.has(listFilter.account)) listFilter.account = '';
  $('f-account').value = listFilter.account;

  const months = [...new Set(rows.map((r) => r.date.slice(0, 7)))].sort().reverse();
  $('f-month').innerHTML = ['<option value="">すべて</option>']
    .concat(months.map((m) => '<option value="' + m + '">' + m.replace('-', '年') + '月</option>')).join('');
  if (listFilter.month && !months.includes(listFilter.month)) listFilter.month = '';
  $('f-month').value = listFilter.month;
}

function renderList() {
  const all = listPool();
  const nIgn = allRows().filter((r) => !r.journalized && r.ignored).length;
  const rows = all.filter((r) => (!listFilter.account || r.account === listFilter.account)
    && (!listFilter.month || r.date.slice(0, 7) === listFilter.month));
  // 日付の古い順（処理する順）。同じ日は銀行・カードの並び順
  const order = new Map(F.ACCOUNTS.map((a, i) => [a.id, i]));
  rows.sort((a, b) => (a.date !== b.date ? (a.date < b.date ? -1 : 1) : (order.get(a.account) - order.get(b.account))));

  // お金の向き：銀行は＋が入金。カードは＋が利用（出ていく）、−が返金（戻る）
  const flow = (r) => {
    const acc = F.accountById(r.account);
    const out = acc && acc.kind === 'card' ? r.amount : -r.amount;
    return out > 0 ? { inn: null, out } : { inn: -out, out: null };
  };
  let sumIn = 0, sumOut = 0;
  for (const r of rows) { const f = flow(r); sumIn += f.inn || 0; sumOut += f.out || 0; }
  $('list-summary').innerHTML = (listFilter.ignored ? '無視した明細 ' : '') + rows.length + '件　入金 ' + yen(sumIn) + '円　出金・カード利用 ' + yen(sumOut) + '円'
    + (rows.length !== all.length ? '<br>' + (listFilter.ignored ? '無視した明細' : '未仕訳') + 'は全部で ' + all.length + '件' : '')
    + (!listFilter.ignored && nIgn ? '<br>ほかに無視した明細が ' + nIgn + '件あります（「無視した明細を見る」で見る・戻す）' : '');

  // 候補（ルール・前の仕訳）を作る（journal.js）
  const ready = prepareDrafts(listFilter.ignored ? [] : rows);
  $('list-bulk').innerHTML = bulkBar(ready);

  if (!rows.length) {
    if (listFilter.ignored) { $('list').innerHTML = '<p class="muted">' + (all.length ? '条件に合う無視した明細はありません' : '無視した明細はありません') + '</p>'; return; }
    $('list').innerHTML = '<p class="muted">' + (all.length ? '条件に合う未仕訳の明細はありません' : (allRows().length ? '未仕訳の明細はありません' : 'まだ明細を取り込んでいません')) + '</p>';
    return;
  }
  $('list').innerHTML = '<table class="rows"><thead><tr><th></th><th>日付</th><th>銀行・カード</th><th>摘要・利用先</th>'
    + '<th class="num">入金</th><th class="num">出金</th><th class="num">残高</th><th></th></tr></thead><tbody>'
    + rows.map((r) => {
      const acc = F.accountById(r.account);
      const f = flow(r);
      const sub = [r.kind, r.partner, r.memo].filter(Boolean).map((x) => '<div class="muted">' + esc(x) + '</div>').join('');
      const accName = esc(acc ? acc.name : r.account) + (r.card ? '<div class="muted">…' + esc(r.card) + '</div>' : '')
        + (r.payDate ? '<div class="muted">' + ymd(r.payDate) + ' 払い</div>' : '')
        + (r.confirmed === false ? '<div><span class="tag' + (r.unmatched ? ' ng' : '') + '">' + (r.unmatched ? '未照合' : '未確定') + '</span></div>' : '');
      return '<tr' + (r.ignored ? ' class="ignored"' : ' class="tap"') + ' data-id="' + r.id + '">' + pickCell(r) + '<td>' + ymd(r.date) + '</td><td>' + accName + '</td><td class="name">' + esc(r.desc) + sub + '<div class="cand">' + candCell(r) + '</div></td>'
        + '<td class="num ok">' + yen(f.inn) + '</td><td class="num">' + yen(f.out) + '</td>'
        + '<td class="num muted">' + yen(r.balance) + '</td>'
        + '<td class="ops">' + opsCell(r) + '</td></tr>';
    }).join('') + '</tbody></table>';
}

function renderAll() {
  renderStatus();
  renderListFilters();
  renderList();
  renderJournals();
  renderMaster();
  renderReport();
  renderAnalysis();
  renderAssets();
}

// ---------- タブ（取り込み／明細一覧／仕訳／マスタ） ----------
function showTab(name, noRender) {
  try { localStorage.setItem('wk_tab', name); } catch (e) { /* 覚えられなくても動く */ }   // 開き直しても同じタブに戻す（v0.12.7）
  for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('on', b.dataset.tab === name);
  $('tab-import').hidden = name !== 'import';
  $('tab-list').hidden = name !== 'list';
  $('tab-journal').hidden = name !== 'journal';
  $('tab-master').hidden = name !== 'master';
  $('tab-report').hidden = name !== 'report';
  $('tab-entry').hidden = name !== 'entry';
  $('tab-analysis').hidden = name !== 'analysis';
  $('tab-assets').hidden = name !== 'assets';
  document.body.classList.toggle('report-on', ['report', 'entry', 'analysis', 'assets'].includes(name));   // 試算表・推移・仕訳入力・分析は画面の幅いっぱいに使う
  if (noRender) return;   // 読み込み前は切り替えだけ（v0.12.9）
  if (name === 'report') renderReport();
  if (name === 'entry') mountEntry();
  if (name === 'analysis') renderAnalysis();
  if (name === 'assets') renderAssets();
}
function setupTabs() {
  for (const b of document.querySelectorAll('#tabs button')) b.addEventListener('click', () => showTab(b.dataset.tab));
  $('f-account').addEventListener('change', (e) => { listFilter.account = e.target.value; $('list-msg').innerHTML = ''; renderList(); });
  $('f-month').addEventListener('change', (e) => { listFilter.month = e.target.value; renderList(); });
}

// ---------- ドラッグ＆ドロップ ----------
function setupDrop() {
  const dz = $('dropzone');
  // 枠の外に落としてもブラウザがファイルを開いてしまわないようにする
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    if (!$('main').hidden) { showTab('import'); handleFiles(e.dataTransfer.files); }
  });
  let depth = 0;
  dz.addEventListener('dragenter', () => { depth++; dz.classList.add('over'); });
  dz.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) dz.classList.remove('over'); });
  window.addEventListener('drop', () => { depth = 0; dz.classList.remove('over'); });
  $('pick').addEventListener('click', () => $('file-input').click());
  $('file-input').addEventListener('change', (e) => { handleFiles(e.target.files); e.target.value = ''; });
  // 未確定の明細：カードの画面の文字を貼り付けて読む（原本は .txt で残す。v0.12.0／カードを選ぶ形は v0.12.1）
  $('paste-read').addEventListener('click', () => { if ($('busy').hidden) readPaste(); });
  $('unread').addEventListener('click', (e) => { const b = e.target.closest('[data-unread]'); if (b) importUnread(b.dataset.unread); });
}

// ---------- 起動 ----------
function fillSetup() {
  const s = savedOwnerRepo();
  if (s.owner) $('owner').value = s.owner;
  if (s.repo) $('repo').value = s.repo;
  $('token').value = '';
}

async function enterMain() {
  show('main');
  // 読み込みを待たずに、前に見ていたタブを先に出す（v0.12.9：開いた瞬間に「取り込み」が見えないように）
  const lastTab = localStorage.getItem('wk_tab');
  if (lastTab && $('tab-' + lastTab)) showTab(lastTab, true);
  showError('');
  try {
    busyOn('読み込んでいます…');
    await checkRepo();
    await loadAll();
    if (await migrateMonthly()) await loadAll();   // 前の形（1年1ファイル）なら月ごとに分ける（v0.13.0）
    const caught = await catchUpRaw();
    renderAll();
    if (caught) { showTab('import'); $('preview').innerHTML = catchUpMessage(caught); }
    else {
      // 画面を開き直したら、前に見ていたタブを出す（v0.12.7 代表者指示）
      const last = localStorage.getItem('wk_tab');
      if (last && $('tab-' + last)) showTab(last);
    }
    await depOnOpen();   // 月が変わっていたら、今月の減価償却の仕訳を足す（v0.11.0）
  } catch (e) {
    if (e instanceof AuthError) { onAuthError(e); return; }
    showError(e.message);
  } finally {
    busyOff();
  }
}

function init() {
  $('version').textContent = 'v' + VERSION;
  setupDrop();
  setupTabs();
  setupMaster();
  setupJournal();
  setupReport();
  setupLedger(); setupBankCheck(); setupAnalysis(); setupAssets();

  $('setup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const c = { owner: $('owner').value.trim(), repo: $('repo').value.trim(), token: $('token').value.trim() };
    if (!c.owner || !c.repo) { showError('ユーザー名と置き場の名前を入れてください。'); return; }
    if (!/^(github_pat_|ghp_)[A-Za-z0-9_]{20,}$/.test(c.token)) { showError('鍵の形が違うようです。github_pat_ で始まる文字をそのまま貼ってください。'); return; }
    showError('');
    try {
      busyOn('つないでいます…');
      await checkRepo(c);
    } catch (err) {
      showError(err.message);
      return;
    } finally {
      busyOff();
    }
    saveConf(c);
    $('token').value = '';
    enterMain();
  });
  $('reset').addEventListener('click', () => { forgetToken(); repoState = null; fillSetup(); show('setup'); });

  if (!getConf()) { fillSetup(); show('setup'); return; }
  enterMain();
}

init();
