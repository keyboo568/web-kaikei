'use strict';
// WEB会計 — 仕訳の入力と確定・自動仕訳ルール（設計書 決定24）
// 明細 → 候補（ルール、無ければ前に確定した似た仕訳）→ 本人が見て確定 → journals/<会計年度>.json
// 確定のときに「次から同じにする」でルールを作る（masters/rules.json）
// 保存は1回のコミットにまとめる（仕訳・明細の状態・ルール・変更の記録が食い違わないように）
// app.js・master.js の関数（gh・esc・mList など）を使う。読み込み順は formats → master → journal → app

const JOURNAL_DIR = 'journals';
const HISTORY_DIR = 'history';
const RULES_PATH = 'masters/rules.json';
const LINKS_PATH = 'masters/links.json';
const TEMPLATES_PATH = 'masters/templates.json';   // 手入力のテンプレート（v0.10.0）
const BIZ = ['第1種', '第2種', '第3種', '第4種', '第5種', '第6種'];
const MATCH_LABEL = { contains: '含む', exact: '完全に同じ', prefix: 'で始まる' };
const AMT_LABEL = { fixed: '固定額', rest: '残り全部', input: '毎回入れる' };

// journals['2026-11'] = { data: { month, journals: [...] }, sha }（仕訳の日付の月で分ける。v0.13.0）
let journals = {};
let rulesF = { data: { rules: [] }, sha: null };
// 銀行・カード → お金が出入りする科目（普通預金／京都銀行 など）: links[口座id] = { account, sub }
let linksF = { data: { links: {} }, sha: null };
// 仕訳入力のテンプレート: { templates: [{ id, name, adjust?, lines: [{ side, account, sub, partner, dept, tax, biz, amount, memo }], at, upd }] }
// 空いた欄（科目・金額なども）をそのまま持てる
let tplF = { data: { templates: [] }, sha: null };

async function loadJournalData(treeList) {
  const jf = treeList.map((t) => [t, new RegExp('^' + JOURNAL_DIR + '/(\\d{4}(?:-\\d{2})?)\\.json$').exec(t.path)]).filter(([, m]) => m);
  const r = treeList.find((t) => t.path === RULES_PATH);
  const l = treeList.find((t) => t.path === LINKS_PATH);
  const tp = treeList.find((t) => t.path === TEMPLATES_PATH);
  const [jTexts, rText, lText, tText] = await Promise.all([
    Promise.all(jf.map(([t]) => readBlobText(t.sha))),
    r ? readBlobText(r.sha) : null,
    l ? readBlobText(l.sha) : null,
    tp ? readBlobText(tp.sha) : null,
  ]);
  journals = {};
  jf.forEach(([t, m], i) => {
    const data = JSON.parse(jTexts[i]);
    if (m[1].length === 7) { journals[m[1]] = { data, sha: t.sha }; return; }
    // 前の形（1年1ファイル）：月ごとに分けて持つ（v0.13.0。開いたときに移し替える）
    legacyFiles.push({ path: t.path, sha: t.sha, text: jTexts[i], kind: 'journals', count: (data.journals || []).length });
    for (const j of data.journals || []) {
      const mk = monthKey(j.date);
      if (!journals[mk]) journals[mk] = { data: { month: mk, journals: [] }, sha: null };
      journals[mk].data.journals.push(j);
    }
  });
  rulesF = r ? { data: JSON.parse(rText), sha: r.sha } : { data: { rules: [] }, sha: null };
  linksF = l ? { data: JSON.parse(lText), sha: l.sha } : { data: { links: {} }, sha: null };
  tplF = tp ? { data: JSON.parse(tText), sha: tp.sha } : { data: { templates: [] }, sha: null };
}
const allJournals = () => Object.values(journals).flatMap((j) => j.data.journals || []);
const journalsOfFy = (fy) => allJournals().filter((j) => F.fiscalYear(j.date) === Number(fy));   // その年度の仕訳（v0.13.0）
const journalById = (id) => allJournals().find((j) => j.id === id);
const rowById = (id) => allRows().find((r) => r.id === id);

// ---------- マスタの名前 ----------
const accById = (id) => mList('accounts').find((a) => a.id === id);
const subOf = (accId, subId) => { const a = accById(accId); return a && subId ? a.subs.find((s) => s.id === subId) : null; };
const partnerById = (id) => mList('partners').find((p) => p.id === id);
const deptById = (id) => mList('departments').find((d) => d.id === id);
function deptLabel(d) {
  if (!d) return '';
  const p = d.parent && deptById(d.parent);
  return p ? p.name + '／' + d.name : d.name;
}
function accLabel(accId, subId) {
  const a = accById(accId), s = subOf(accId, subId);
  return (a ? a.name : '（科目なし）') + (s ? '／' + s.name : '');
}
// 科目・小科目を選んだときの税区分（小科目に決まりがあればそれ、無ければ科目の）
function defaultTax(accId, subId) {
  const s = subOf(accId, subId);
  if (s && s.tax) return s.tax;
  const a = accById(accId);
  return a ? a.tax || '' : '';
}

// ---------- 明細のお金の向き ----------
// out = お金が出ていく（銀行の出金・カードの利用）、in = 入ってくる（銀行の入金・カードの返金）
function dirOf(r) {
  const acc = F.accountById(r.account);
  const out = acc && acc.kind === 'card' ? r.amount > 0 : r.amount < 0;
  return out ? 'out' : 'in';
}
const counterSide = (r) => (dirOf(r) === 'out' ? 'dr' : 'cr');
function linkOf(r) {
  const L = linksF.data.links || {};
  return (r.card && L[r.account + ':' + r.card]) || L[r.account] || null;
}
// お金が出入りした側の行（明細の口座から自動で決める）
function moneyLine(r) {
  const k = linkOf(r);
  return {
    side: dirOf(r) === 'out' ? 'cr' : 'dr', account: k ? k.account : '', sub: k ? k.sub || '' : '',
    partner: '', dept: '', tax: k ? defaultTax(k.account, k.sub) : '', biz: '',
    amount: Math.abs(r.amount), memo: r.desc, money: true,
  };
}
const blankLine = (side, amount, memo) => ({ side, account: '', sub: '', partner: '', dept: '', tax: '', biz: '', amount, memo: memo || '', amt: 'rest' });

// ---------- ルールに当てる（全角半角・空白・大文字小文字の違いは同じとみなす） ----------
const norm = (s) => String(s == null ? '' : s).normalize('NFKC').toLowerCase().replace(/\s+/g, '');
const stmtText = (r) => [r.kind, r.desc, r.partner, r.memo].filter(Boolean).join(' ');

function ruleHits(rule, r) {
  if (rule.unused) return false;
  if (rule.dir && rule.dir !== dirOf(r)) return false;
  if (rule.accounts && rule.accounts.length && !rule.accounts.includes(r.account)) return false;
  const amt = Math.abs(r.amount);
  if (rule.min != null && amt < rule.min) return false;
  if (rule.max != null && amt > rule.max) return false;
  const t = norm(rule.text);
  if (!t) return false;
  // 摘要だけ／全部（種類・摘要・相手・メモ）／種類＋摘要（MFから移したルールは「出金 ユウシヘンサイ」の形）
  const cands = [norm(r.desc), norm(stmtText(r)), norm([r.kind, r.desc].filter(Boolean).join(' '))];
  if (rule.match === 'exact') return cands.includes(t);
  if (rule.match === 'prefix') return cands.some((c) => c.startsWith(t));
  return cands[1].includes(t);
}
const MATCH_RANK = { exact: 3, prefix: 2, contains: 1 };
function cmpArr(a, b) {
  for (let i = 0; i < a.length; i++) { if (a[i] > b[i]) return 1; if (a[i] < b[i]) return -1; }
  return 0;
}
// 当たったルールを、細かく決めたものから順に（完全一致＞前方一致＞含む、口座や金額で絞ったもの、長い文字、新しいもの）
function findRules(r) {
  const score = (x) => [MATCH_RANK[x.match] || 1, x.accounts && x.accounts.length ? 1 : 0, x.min != null || x.max != null ? 1 : 0, norm(x.text).length, x.at || ''];
  return (rulesF.data.rules || []).filter((x) => ruleHits(x, r)).sort((a, b) => cmpArr(score(b), score(a)));
}
// ルールの中身を1行で（「ＦＡＮＣＬＯＶＥ」と完全に同じ・どの口座でも → 通信費／情報システム）
function ruleBrief(x) {
  const accs = (x.accounts || []).map((id) => (F.accountById(id) || {}).name || id);
  const amt = (x.min != null || x.max != null) ? '・金額 ' + (x.min != null ? yen(x.min) + '円以上' : '') + (x.max != null ? yen(x.max) + '円以下' : '') : '';
  return '「' + x.text + '」' + (x.match === 'contains' ? 'を含む' : x.match === 'prefix' ? 'で始まる' : 'と完全に同じ')
    + '・' + (accs.length ? accs.join('・') + 'だけ' : 'どの口座でも') + amt
    + ' → ' + x.lines.map((l) => accLabel(l.account, l.sub) + (x.lines.length > 1 ? '（' + (l.amt === 'fixed' ? yen(l.amount) + '円' : AMT_LABEL[l.amt] || '') + '）' : '')).join('・');
}

// 覚える文字の案：日付・番号（2けた以上の数字）を除く
function keywordOf(s) {
  return String(s || '').normalize('NFKC')
    .replace(/\d{2,4}[/.\-年]\d{1,2}(?:[/.\-月]\d{1,2}日?)?/g, ' ')
    .replace(/\d{1,2}月\d{1,2}日/g, ' ')
    .replace(/\d{1,2}月分?/g, ' ')
    .replace(/(?<![A-Za-z0-9])(?=(?:[A-Za-z]*\d){2})[A-Za-z0-9]{4,}(?![A-Za-z0-9])/g, ' ') // 4KJ2H1 のような番号
    .replace(/\d{2,}/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-_/.,:・()]+|[\s\-_/.,:・()]+$/g, '')
    .trim();
}

// 「残り全部」の行の金額を、借方と貸方が合うように決める
function settleRest(lines) {
  const rest = lines.filter((l) => l.amt === 'rest' && !l.money);
  if (rest.length !== 1) return;
  const R = rest[0];
  const sum = (f) => lines.filter((l) => l !== R && f(l)).reduce((s, l) => s + (Number(l.amount) || 0), 0);
  R.amount = sum((l) => l.side !== R.side) - sum((l) => l.side === R.side);
}
function sums(lines) {
  let dr = 0, cr = 0;
  for (const l of lines) { const n = Number(l.amount) || 0; if (l.side === 'dr') dr += n; else cr += n; }
  return { dr, cr };
}
// そのまま確定できるか（科目がそろい、金額が正の整数、借方と貸方が同じ）
function isComplete(d) {
  if (!d || !d.lines.length) return false;
  if (!d.lines.some((l) => l.side === 'dr') || !d.lines.some((l) => l.side === 'cr')) return false;
  if (!d.lines.every((l) => l.account && Number.isInteger(Number(l.amount)) && Number(l.amount) > 0)) return false;
  const s = sums(d.lines);
  return s.dr === s.cr;
}

function draftFromRule(r, rule) {
  const lines = [moneyLine(r)].concat(rule.lines.map((l) => ({
    side: l.side || counterSide(r), account: l.account, sub: l.sub || '', partner: l.partner || '', dept: l.dept || '',
    tax: l.tax || defaultTax(l.account, l.sub), biz: l.biz || '', memo: l.memo || r.desc,
    amt: l.amt || 'rest', amount: l.amt === 'fixed' ? l.amount : null,
  })));
  settleRest(lines);
  return { date: r.date, lines, from: { type: 'rule', id: rule.id } };
}

// 前に確定した似た仕訳（同じ口座・同じ向き・同じ摘要 → どの口座でも同じ摘要 → 覚える文字が同じ）
let pastIndex = new Map();
function buildPastIndex() {
  const byStmt = new Map(allRows().map((r) => [r.id, r]));
  pastIndex = new Map();
  const js = allJournals().slice().sort((a, b) => (a.date === b.date ? ((a.upd || '') < (b.upd || '') ? -1 : 1) : (a.date < b.date ? -1 : 1)));
  for (const j of js) {
    for (const sid of j.stmts || []) {
      const r = byStmt.get(sid);
      if (!r) continue;
      const v = { j, r };
      pastIndex.set(r.account + '|' + dirOf(r) + '|' + norm(r.desc), v);
      pastIndex.set('*|' + dirOf(r) + '|' + norm(r.desc), v);
      const k = norm(keywordOf(r.desc));
      if (k) pastIndex.set('k|' + dirOf(r) + '|' + k, v);
    }
  }
}
function findPast(r) {
  const k = norm(keywordOf(r.desc));
  return pastIndex.get(r.account + '|' + dirOf(r) + '|' + norm(r.desc))
    || pastIndex.get('*|' + dirOf(r) + '|' + norm(r.desc))
    || (k ? pastIndex.get('k|' + dirOf(r) + '|' + k) : null);
}
function draftFromPast(r, past) {
  const { j, r: oldR } = past;
  const counter = j.lines.filter((l) => !l.money).map((l) => ({
    side: l.side, account: l.account, sub: l.sub || '', partner: l.partner || '', dept: l.dept || '', tax: l.tax || '', biz: l.biz || '',
    memo: l.memo === oldR.desc ? r.desc : l.memo, amt: 'fixed', amount: l.amount,
  }));
  // 内訳が2行以上で、前回と明細の金額が違うときは、前回の金額を使わない（毎回入れる形にして、入れるまで確定できない。v0.14.0）
  const changed = counter.length > 1 && Math.abs(r.amount) !== Math.abs(oldR.amount);
  if (changed) for (const l of counter) { l.amt = 'input'; l.amount = null; }
  const cs = counterSide(r);
  for (let i = counter.length - 1; i >= 0; i--) if (counter[i].side === cs) { counter[i].amt = 'rest'; break; }
  const lines = [moneyLine(r)].concat(counter);
  settleRest(lines);
  return { date: r.date, lines, from: { type: 'past', id: j.id, changed } };
}
// ルールの中身（科目・部門・摘要・金額の決め方など）が同じかを比べるための文字
const ruleBody = (x) => JSON.stringify((x.lines || []).map((l) => [l.side || '', l.account || '', l.sub || '', l.partner || '', l.dept || '', l.tax || '', l.biz || '', l.memo || '', l.amt || 'rest', l.amt === 'fixed' ? Number(l.amount) : null]));

function candidateFor(r) {
  const hits = findRules(r);
  // nRules：当たったルールの本数／mixed：その中身が違う（「まとめて確定」に入れない。v0.14.0）
  if (hits.length) return { ...draftFromRule(r, hits[0]), nRules: hits.length, mixed: new Set(hits.map(ruleBody)).size > 1 };
  const past = findPast(r);
  if (past) return draftFromPast(r, past);
  return null;
}

// 仕訳として保存する形（入力用の印は落とす）
function cleanLine(l) {
  const o = { side: l.side, account: l.account, amount: Number(l.amount) };
  for (const k of ['sub', 'partner', 'dept', 'tax', 'biz', 'memo']) if (l[k]) o[k] = l[k];
  if (l.money) o.money = true;
  return o;
}
function makeJournal(base, date, lines, stmtIds, now, adjust) {
  const j = {
    id: base ? base.id : crypto.randomUUID(), date, lines: lines.map(cleanLine), stmts: stmtIds,
    src: stmtIds.length ? 'stmt' : 'manual', at: base ? base.at : now, upd: now,
  };
  if (adjust) j.adjust = true;   // 決算整理仕訳（レポートの「決算」の列・元帳の【決算整理計】に入る。v0.8.0）
  return j;
}

// ---------- 保存（1回のコミット） ----------
// files: [{ path, text, base }]（base は読み込んだときの印。null は「まだ無いはず」）
//        [{ path, build: (今の中身 or null) => 新しい中身 }]（変更の記録のように、足していくもの）
async function commitFiles(files, message) {
  const c = getConf();
  const base = repoBase(c);
  if (!repoState) await checkRepo(c);
  const br = encodeURIComponent(repoState.branch);
  const ref = await gh('GET', base + '/git/ref/heads/' + br);
  const head = ref.object.sha;
  const commit = await gh('GET', base + '/git/commits/' + head);
  const cur = await gh('GET', base + '/git/trees/' + commit.tree.sha + '?recursive=1');
  const now = new Map((cur.tree || []).filter((t) => t.type === 'blob').map((t) => [t.path, t.sha]));
  const entries = [];
  const out = {};
  for (const f of files) {
    if (f.remove) {   // ファイルを消す（月ごとへの移し替えで、前の形のファイルを消すとき。v0.13.0）
      if ((now.get(f.path) || null) !== (f.base || null)) throw new Error('別の画面で先に保存されていました（' + f.path + '）。上書きせずに止めました。画面を読み込み直してから、もう一度やり直してください。');
      entries.push({ path: f.path, mode: '100644', type: 'blob', sha: null });
      continue;
    }
    let text = f.text;
    if (f.build) {
      const sha = now.get(f.path);
      text = f.build(sha ? await readBlobText(sha) : null);
    } else if ((now.get(f.path) || null) !== (f.base || null)) {
      throw new Error('別の画面で先に保存されていました（' + f.path + '）。上書きせずに止めました。画面を読み込み直してから、もう一度やり直してください。');
    }
    entries.push({ path: f.path, mode: '100644', type: 'blob', content: text });
    out[f.path] = await gitBlobSha(new TextEncoder().encode(text).buffer);
  }
  const tr = await gh('POST', base + '/git/trees', { base_tree: commit.tree.sha, tree: entries });
  const nc = await gh('POST', base + '/git/commits', { message, tree: tr.sha, parents: [head] });
  try {
    await gh('PATCH', base + '/git/refs/heads/' + br, { sha: nc.sha, force: false });
  } catch (e) {
    if (e.status === 422) throw new Error('別の画面で先に保存されていました。上書きせずに止めました。画面を読み込み直してから、もう一度やり直してください。');
    throw e;
  }
  return out; // パス → 新しい印
}

const jsonText = (o) => JSON.stringify(o, null, 1);
function sortJournals(list) {
  list.sort((a, b) => (a.date === b.date ? ((a.at || '') < (b.at || '') ? -1 : 1) : (a.date < b.date ? -1 : 1)));
}

// 仕訳を足す・直す・消す。明細の「仕訳済み」、ルール、変更の記録もいっしょに保存する
// ch = { put: [仕訳], del: [仕訳id], rules: 新しいルール一覧 or null }
async function saveBatch(ch, message) {
  const now = new Date().toISOString();
  const old = new Map(allJournals().map((j) => [j.id, JSON.parse(JSON.stringify(j))]));
  const touchedJ = new Set(), touchedS = new Set();
  const hist = [];
  const drop = new Set(ch.del.concat(ch.put.map((j) => j.id)));
  for (const fy of Object.keys(journals)) {
    const arr = journals[fy].data.journals;
    for (let k = arr.length - 1; k >= 0; k--) if (drop.has(arr[k].id)) { arr.splice(k, 1); touchedJ.add(fy); }
  }
  for (const j of ch.put) {
    const fy = monthKey(j.date);   // 中身は月（v0.13.0）
    if (!journals[fy]) journals[fy] = { data: { month: fy, journals: [] }, sha: null };
    journals[fy].data.journals.push(j);
    touchedJ.add(fy);
    hist.push({ at: now, op: old.has(j.id) ? 'edit' : 'add', id: j.id, before: old.get(j.id) || null, after: j });
  }
  for (const id of ch.del) {
    const b = old.get(id) || null;
    hist.push({ at: now, op: b && (b.stmts || []).length ? 'unjournalize' : 'delete', id, before: b, after: null });   // 明細の仕訳は「解除」（明細は残り、未仕訳に戻る）
  }
  // 明細の「仕訳済み」を付け外しする
  const link = new Map();
  for (const id of drop) for (const s of (old.get(id) || {}).stmts || []) link.set(s, null);
  for (const j of ch.put) for (const s of j.stmts || []) link.set(s, j.id);
  for (const fy of Object.keys(stmts)) {
    for (const r of stmts[fy].data.rows) {
      if (!link.has(r.id)) continue;
      const v = link.get(r.id);
      r.journalized = !!v;
      if (v) r.journal = v; else delete r.journal;
      touchedS.add(fy);
    }
  }
  const files = [];
  for (const fy of touchedJ) {
    sortJournals(journals[fy].data.journals);
    files.push({ path: JOURNAL_DIR + '/' + fy + '.json', text: jsonText(journals[fy].data), base: journals[fy].sha, set: (s) => { journals[fy].sha = s; } });
  }
  for (const fy of touchedS) {
    files.push({ path: STATEMENT_DIR + '/' + fy + '.json', text: jsonText(stmts[fy].data), base: stmts[fy].sha, set: (s) => { stmts[fy].sha = s; } });
  }
  for (const f of ch.extra || []) files.push(f);   // いっしょに保存するほかのファイル（固定資産台帳など。v0.11.0）
  if (ch.rules) {
    files.push({ path: RULES_PATH, text: jsonText({ rules: ch.rules }), base: rulesF.sha, set: (s) => { rulesF = { data: { rules: ch.rules }, sha: s }; } });
  }
  files.push({
    path: HISTORY_DIR + '/' + now.slice(0, 7) + '.json',
    build: (prev) => jsonText({ entries: (prev ? JSON.parse(prev).entries || [] : []).concat(hist) }),
  });
  busyOn('保存しています…');
  const shas = await commitFiles(files, message);
  for (const f of files) if (f.set) f.set(shas[f.path]);
}

// 保存に失敗したら、置き場から読み直して画面を元に戻す
async function saveOrReload(fn) {
  try {
    await fn();
    return true;
  } catch (e) {
    if (e instanceof AuthError) { busyOff(); onAuthError(e); return false; }
    let msg = e.message;
    try {
      busyOn('読み直しています…');
      await loadAll();
      renderAll();
      msg = msg.replace('画面を読み込み直してから、もう一度やり直してください。', '最新の中身を読み直したので、もう一度やり直してください。');
    } catch { /* 読み直せなくてもエラーは出す */ }
    showError('保存できませんでした：' + msg);
    return false;
  } finally {
    busyOff();
  }
}

// ---------- 未仕訳タブから：確定・まとめて確定 ----------
let drafts = new Map();        // 明細id → 候補
const picked = new Set();      // まとめて確定で選んだ明細id

async function confirmRows(ids) {
  const now = new Date().toISOString();
  const put = [];
  for (const id of ids) {
    const r = rowById(id), d = drafts.get(id);
    if (!r || r.journalized || !isComplete(d)) continue;
    put.push(makeJournal(null, d.date, d.lines, [r.id], now));
  }
  if (!put.length) return;
  const ok = await saveOrReload(() => saveBatch({ put, del: [] }, '仕訳を確定: ' + put.length + '件'));
  if (ok) {
    for (const id of ids) picked.delete(id);
    // 確定した行を薄い緑にしてから描き直す（v0.12.8）
    const trs = ids.map((id) => document.querySelector('#list tr[data-id="' + id + '"]')).filter(Boolean);
    if (trs.length) { trs.forEach((tr) => tr.classList.add('just-done')); await new Promise((res) => setTimeout(res, 700)); }
    renderAll();
    $('list-msg').innerHTML = '<span class="ok">' + put.length + '件を確定しました。</span>';
  }
}

// 候補・仕訳の中身を短く見せる（お金の側は口座で分かるので、相手側だけ）
function linesBrief(lines, warn) {
  const counter = lines.filter((l) => !l.money);
  const show = counter.length ? counter : lines;
  return show.map((l) => {
    const p = partnerById(l.partner), d = deptById(l.dept);
    const extra = [p && p.name, d && deptLabel(d)].filter(Boolean).join('・');
    return '<div>' + esc(accLabel(l.account, l.sub)) + (counter.length > 1 ? ' <span class="muted">' + yen(Number(l.amount)) + '</span>' : '')
      + (extra ? '<div class="muted">' + esc(extra) + '</div>' : '') + '</div>';
  }).join('') + (warn ? '<div class="ng">' + warn + '</div>' : '');
}
function draftWarn(r, d) {
  if (!linkOf(r)) return 'この口座の科目が未設定です（マスタ →「口座と科目」）';
  if (d.lines.some((l) => !l.account)) return '科目が空の行があります';
  if (d.lines.some((l) => !(Number(l.amount) > 0))) return d.from.changed ? '前回と金額が違うので、内訳の金額を入れてください' : '金額を入れてください';
  const s = sums(d.lines);
  if (s.dr !== s.cr) return '借方と貸方が合いません';
  return '';
}
// 候補を「摘要・利用先」の欄の中に出す形（v0.12.5 代表者指示）：印 → 変更後の摘要 → 科目・小科目・部門・取引先
function linesDetail(lines, warn) {
  const counter = lines.filter((l) => !l.money);
  const show = counter.length ? counter : lines;
  const memo = (show.find((l) => l.memo) || lines.find((l) => l.memo) || {}).memo || '';
  const item = (k, v) => (v ? '<span class="k">' + k + '</span>' + esc(v) : '');
  if (counter.length > 1) return linesTable(lines) + (warn ? '<div class="ng">' + warn + '</div>' : '');
  return (memo ? '<div class="cand-memo">→ ' + esc(memo) + '</div>' : '')
    + show.map((l) => {
      const a = accById(l.account), sb = subOf(l.account, l.sub), p = partnerById(l.partner), d = deptById(l.dept);
      // 原価の科目は紺の文字＋囲い（v0.12.6 代表者指示）
      const accItem = a && a.cat === '売上原価' ? '<span class="k">科目</span><span class="cost">' + esc(a.name) + '</span>' : item('科目', a ? a.name : '（科目なし）');
      const parts = [accItem, item('小科目', sb && sb.name), item('部門', d && deptLabel(d)), item('取引先', p && p.name)]
        .concat(show.length > 1 ? [item('金額', yen(Number(l.amount)))] : []).filter(Boolean);
      return '<div class="cand-line">' + parts.join('') + '</div>';
    }).join('') + (warn ? '<div class="ng">' + warn + '</div>' : '');
}
// 2行以上の候補：はじめから借方・貸方の表で見せる（v0.14.0 代表者指示）。0円以下・空の金額は赤くする
function linesTable(lines) {
  const half = (l) => {
    if (!l) return '<td></td><td class="num"></td>';
    const a = accById(l.account), p = partnerById(l.partner), d = deptById(l.dept);
    const name = a ? esc(accLabel(l.account, l.sub)) : '（科目なし）';
    const extra = [p && p.name, d && deptLabel(d), l.money ? '' : l.memo].filter(Boolean).join('・');
    const ok = Number(l.amount) > 0;
    // ほかの行の金額がまだ空なら、「残り全部」の行は金額が決まっていない
    const wait = l.amt === 'rest' && lines.some((x) => x !== l && x.amount == null);
    return '<td>' + (a && a.cat === '売上原価' ? '<span class="cost">' + name + '</span>' : name) + (extra ? '<div class="muted">' + esc(extra) + '</div>' : '') + '</td>'
      + '<td class="num' + (ok || wait ? '' : ' ng') + '">' + (wait ? '<span class="muted">残り</span>' : ok ? yen(Number(l.amount)) : l.amount == null || Number(l.amount) === 0 ? '未入力' : yen(Number(l.amount))) + '</td>';
  };
  return '<table class="cand-table"><thead><tr><th>借方</th><th class="num">金額</th><th>貸方</th><th class="num">金額</th></tr></thead><tbody>'
    + pairRows(lines).map((x) => '<tr>' + half(x.dr) + half(x.cr) + '</tr>').join('') + '</tbody></table>';
}
function candCell(r) {
  if (r.ignored) {
    const t = r.ignoredAt ? new Date(r.ignoredAt) : null;   // 日本の日付で見せる
    return '<span class="tag ign">無視</span><span class="muted">' + (t ? t.getFullYear() + '/' + String(t.getMonth() + 1).padStart(2, '0') + '/' + String(t.getDate()).padStart(2, '0') + ' に無視' : '') + '</span>';
  }
  if (r.journalized) {
    const j = journalById(r.journal);
    return j ? linesBrief(j.lines) : '<span class="ng">仕訳が見つかりません</span>';
  }
  const d = drafts.get(r.id);
  if (!d) return '<span class="muted">候補なし</span>';
  // ルールが2本以上当たるときは「ルール×本数」を色付きで（v0.12.6 代表者指示）
  const nRules = d.nRules || 0;
  const tag = d.from.type !== 'rule' ? '<span class="tag past">前と同じ</span>'
    : nRules > 1 ? '<span class="tag rule multi" title="当たるルールが' + nRules + '本あります。行を押すと選べます">ルール×' + nRules + '</span>'
    : '<span class="tag rule">ルール</span>';
  return tag + (d.mixed ? ' <span class="muted">中身が違うルールがあります（まとめて確定には入りません）</span>' : '') + linesDetail(d.lines, isComplete(d) ? '' : draftWarn(r, d));
}
function opsCell(r) {
  if (r.ignored) return '<button type="button" class="small" data-act="restore" data-id="' + r.id + '">戻す</button>';
  if (r.journalized) return '<button type="button" class="small" data-act="open" data-id="' + r.id + '">見る・直す</button>';
  const d = drafts.get(r.id);
  return (isComplete(d) ? '<button type="button" class="small primary" data-act="confirm" data-id="' + r.id + '">確定</button>' : '')
    // 候補があるときの「直して確定」はやめた（行を押せば開く。v0.12.4 代表者指示）
    + (d ? '' : '<button type="button" class="small" data-act="edit" data-id="' + r.id + '">仕訳を入れる</button>')
    + '<button type="button" class="small ign-btn" data-act="ignore" data-id="' + r.id + '" title="口座間の振替で2行できたときの片方など。あとで戻せます">無視</button>';
}
// まとめて確定に入れてよいか：候補がそろっていて、中身の違うルールが当たっていない（v0.14.0 代表者指示）
const canBulk = (d) => isComplete(d) && !d.mixed;
function pickCell(r) {
  if (r.journalized || r.ignored || !canBulk(drafts.get(r.id))) return '<td class="pick"></td>';
  return '<td class="pick"><input type="checkbox" class="pick" data-id="' + r.id + '"' + (picked.has(r.id) ? ' checked' : '') + '></td>';
}
// 明細一覧を描く前に候補を作る
function prepareDrafts(rows) {
  buildPastIndex();
  drafts = new Map();
  for (const r of rows) if (!r.journalized && !r.ignored) { const d = candidateFor(r); if (d) drafts.set(r.id, d); }
  const ready = new Set(rows.filter((r) => !r.journalized && !r.ignored && canBulk(drafts.get(r.id))).map((r) => r.id));
  for (const id of [...picked]) if (!ready.has(id)) picked.delete(id);
  return ready;
}
function bulkBar(ready) {
  if (!ready.size) return '';
  const all = [...ready].every((id) => picked.has(id));
  return '<div class="bulk"><label><input type="checkbox" id="pick-all"' + (all ? ' checked' : '') + '> 候補がそろっている ' + ready.size + '件を全部選ぶ</label>'
    + '<button type="button" id="bulk-confirm" class="primary"' + (picked.size ? '' : ' disabled') + '>選んだ ' + picked.size + '件をまとめて確定</button></div>';
}

function setupJournalList() {
  $('list').addEventListener('click', (e) => {
    if (!$('busy').hidden) return;
    const b = e.target.closest('button[data-act]');
    if (b) {
      const r = rowById(b.dataset.id);
      if (!r) return;
      if (b.dataset.act === 'confirm') {
        // 押した手ごたえ：すぐ「確定中…」にして押せなくする（v0.12.8）
        b.disabled = true; b.textContent = '確定中…';
        confirmRows([r.id]).finally(() => { if (b.isConnected) { b.disabled = false; b.textContent = '確定'; } });
      }
      else if (b.dataset.act === 'edit') openJournal({ stmt: r });
      else if (b.dataset.act === 'open') openJournal({ stmt: r, journal: journalById(r.journal) });
      else if (b.dataset.act === 'ignore') {
        // 押し間違い防止に確認を出す（v0.12.8 代表者指示）
        if (confirm('この明細を無視しますか？（あとで戻せます）\n\n' + ymd(r.date) + '　' + r.desc + '　' + yen(Math.abs(r.amount)) + '円')) setIgnored([r.id], true);
      }
      else if (b.dataset.act === 'restore') setIgnored([r.id], false);
      return;
    }
    // 行のどこを押しても仕訳の入力を開く（チェックの欄は除く）
    if (e.target.closest('input,label,a,td.pick')) return;
    const tr = e.target.closest('tr[data-id]');
    const r = tr && rowById(tr.dataset.id);
    if (r && !r.ignored) openJournal({ stmt: r });
  });
  $('list').addEventListener('change', (e) => {
    if (e.target.classList.contains('pick')) {
      if (e.target.checked) picked.add(e.target.dataset.id); else picked.delete(e.target.dataset.id);
      refreshBulk();
    }
  });
  $('list-bulk').addEventListener('change', (e) => {
    if (e.target.id !== 'pick-all') return;
    const ids = [...document.querySelectorAll('#list input.pick')].map((x) => x.dataset.id);
    for (const id of ids) { if (e.target.checked) picked.add(id); else picked.delete(id); }
    for (const x of document.querySelectorAll('#list input.pick')) x.checked = e.target.checked;
    refreshBulk();
  });
  $('list-bulk').addEventListener('click', (e) => {
    if (e.target.id === 'bulk-confirm' && picked.size && $('busy').hidden) confirmRows([...picked]);
  });
}
function refreshBulk() {
  const ready = new Set([...document.querySelectorAll('#list input.pick')].map((x) => x.dataset.id));
  $('list-bulk').innerHTML = bulkBar(ready);
}

// ---------- 仕訳の入力（小窓）：借方を左、貸方を右に並べる ----------
// ed.lines は仕訳の行（side が dr／cr）。ed.rows は画面の並び（1段に 借方1行・貸方1行）
let ed = null; // { stmt, journal, from, date, lines, rows: [{ dr, cr }], rule: { on, text, match, scope } }

// 借方の行と貸方の行を、上から順に左右に並べる
function pairRows(lines) {
  const dr = lines.filter((l) => l.side === 'dr'), cr = lines.filter((l) => l.side === 'cr');
  const rows = [];
  for (let k = 0; k < Math.max(dr.length, cr.length, 1); k++) rows.push({ dr: dr[k] || null, cr: cr[k] || null });
  return rows;
}
// 画面の並び（上から、左→右）の順に仕訳の行を並べ直す
function syncLines() {
  ed.lines = ed.rows.flatMap((r) => [r.dr, r.cr]).filter(Boolean);
}

// 入力の中身を作る（明細から・確定した仕訳・テンプレート・まっさら）
function buildEd({ stmt = null, journal = null, tpl = null, date = null } = {}) {
  let lines, from = null;
  if (journal) {
    lines = journal.lines.map((l) => ({ ...l, amt: 'fixed' }));
    date = journal.date;
  } else if (stmt) {
    const d = drafts.get(stmt.id) || candidateFor(stmt);
    if (d) { lines = d.lines.map((l) => ({ ...l })); from = d.from; }
    else lines = [moneyLine(stmt), blankLine(counterSide(stmt), Math.abs(stmt.amount), stmt.desc)];
    date = stmt.date;
  } else if (tpl) {
    lines = tpl.lines.map((l) => ({ ...blankLine(l.side, null, l.memo), ...l, amt: 'fixed' }));
    // 金額が空の行が残るときは、最後の1行を「残り」にして、ほかの行の金額を入れたら合わせて入るようにする
    const blank = lines.filter((l) => l.amount == null);
    if (blank.length) blank[blank.length - 1].amt = 'rest';
    date = date || today();
  } else {
    lines = [];
    date = date || today();
  }
  const rule = from && from.type === 'rule' ? (rulesF.data.rules || []).find((x) => x.id === from.id) : null;
  const e = {
    stmt, journal, from, date, lines, rows: pairRows(lines), tpl: tpl ? tpl.id : null, adjust: !!((journal && journal.adjust) || (tpl && tpl.adjust)),
    rule: {
      on: !!stmt && !journal && !rule,   // もうルールがある明細では、はじめはオフ（v0.14.0 代表者指示）
      text: rule ? rule.text : stmt ? keywordOf(stmt.desc) : '',
      match: rule ? rule.match : 'contains',
      scope: rule && rule.accounts && rule.accounts.length ? 'this' : 'any',
      min: rule && rule.min != null ? rule.min : null, max: rule && rule.max != null ? rule.max : null,
    },
  };
  e.lines = e.rows.flatMap((r) => [r.dr, r.cr]).filter(Boolean);
  return e;
}

// 入力欄は1つ。小窓（明細から・直す）と「仕訳入力」タブ（手入力）のあいだで動かして使う（v0.10.0）
let edHost = 'dialog';
let entryEd = null;   // 仕訳入力タブで入れかけの中身（小窓を開いているあいだ取っておく）
function placeEditor(host) {
  const form = $('j-form');
  if (host === 'tab') { if (form.parentNode !== $('entry-host')) $('entry-host').appendChild(form); }
  else if (form.parentNode !== $('j-dialog')) $('j-dialog').insertBefore(form, $('j-dialog').firstChild);
  edHost = host;
  $('j-cancel').textContent = host === 'tab' ? 'クリア' : 'やめる';
}
function showEditor() {
  const tab = edHost === 'tab';
  $('j-title').textContent = tab ? '仕訳を手で入れる（レシート・領収書など）' : ed.journal ? '仕訳を見る・直す' : ed.stmt ? '明細から仕訳を入れる' : '仕訳を手で入れる';
  $('j-error').textContent = '';
  // 明細から作った仕訳は消さずに「解除」（明細は未仕訳に戻る）。手入力の仕訳は消せる
  $('j-delete').hidden = tab || !ed.journal;
  $('j-delete').textContent = ed.journal && (ed.journal.stmts || []).length ? '仕訳を解除して未仕訳に戻す' : 'この仕訳を消す';
  $('j-adjust').checked = !!ed.adjust;
  fillDatalists();
  renderEditor();
}
function openJournal({ stmt = null, journal = null } = {}) {
  if (!hasMasters()) { showError('マスタがまだ入っていないので、仕訳を入れられません。'); return; }
  if (edHost === 'tab') entryEd = ed;
  placeEditor('dialog');
  ed = buildEd({ stmt, journal });
  showEditor();
  $('j-dialog').showModal();
}
// 仕訳入力タブを開いたとき：入れかけの中身があればそれを、無ければまっさらを出す
function mountEntry() {
  if (!hasMasters()) { $('entry-host').innerHTML = ''; $('en-msg').innerHTML = '<span class="ng">マスタがまだ入っていないので、仕訳を入れられません。</span>'; return; }
  if ($('j-dialog').open) return;
  if (edHost !== 'tab') { ed = entryEd || buildEd({}); entryEd = null; placeEditor('tab'); }
  showEditor();
  renderTemplates();
}
function resetEntry(date) {
  ed = buildEd({ date: date || (ed && ed.date) });
  showEditor();
  renderTemplates();
}

function fillDatalists() {
  const opt = (v) => '<option value="' + esc(v) + '"></option>';
  $('dl-acc').innerHTML = mList('accounts').filter((a) => !a.unused).map((a) => opt(a.name)).join('');
  $('dl-partner').innerHTML = mList('partners').filter((p) => !p.unused).map((p) => opt(p.name)).join('');
  $('dl-dept').innerHTML = mList('departments').filter((d) => !d.unused).map((d) => opt(deptLabel(d))).join('');
}
function taxSelect(cur) {
  const list = mList('taxes').filter((t) => !t.unused || t.id === cur);
  return '<option value="">（税区分）</option>' + list.map((t) => '<option value="' + t.id + '"' + (t.id === cur ? ' selected' : '') + '>' + esc(t.short || t.name) + '</option>').join('');
}

// 片側（借方または貸方）の入力欄。上の段：科目・小科目・金額、下の段：取引先・部門・税区分（・事業区分）
function halfHtml(l, side) {
  const lock = !!(l && l.money && ed.stmt);
  const dis = lock ? ' disabled' : '';
  const a = l ? accById(l.account) : null;
  const subs = a ? a.subs.filter((s) => !s.unused || s.id === l.sub) : [];
  const p = l ? partnerById(l.partner) : null, d = l ? deptById(l.dept) : null;
  const showBiz = (a && groupOf(a.cat) === '収益') || (l && l.biz);
  return '<td class="half ' + side + (lock ? ' money' : '') + '" data-side="' + side + '">'
    + '<div class="h1">'
    + '<input data-k="account" list="dl-acc" placeholder="科目" value="' + esc(a ? a.name : '') + '"' + dis + ' autocomplete="off">'
    + '<select data-k="sub"' + (lock || !subs.length ? ' disabled' : '') + '><option value="">' + (!a ? '（小科目）' : subs.length ? '（指定なし）' : '（小科目なし）') + '</option>'
    + subs.map((s) => '<option value="' + s.id + '"' + (s.id === l.sub ? ' selected' : '') + '>' + esc(s.name) + '</option>').join('') + '</select>'
    + '<input data-k="amount" type="text" inputmode="numeric" placeholder="金額" value="' + (l && l.amount != null ? comma(l.amount) : '') + '"' + dis + ' autocomplete="off">'
    + '</div><div class="h2">'
    + '<input data-k="partner" list="dl-partner" placeholder="取引先" value="' + esc(p ? p.name : '') + '" autocomplete="off">'
    + '<input data-k="dept" list="dl-dept" placeholder="部門" value="' + esc(d ? deptLabel(d) : '') + '" autocomplete="off">'
    + '<select data-k="tax">' + taxSelect(l ? l.tax : '') + '</select>'
    + (showBiz ? '<select data-k="biz"><option value="">（事業区分）</option>' + BIZ.map((b) => '<option' + (l && b === l.biz ? ' selected' : '') + '>' + b + '</option>').join('') + '</select>' : '')
    + '</div></td>';
}
function rowHtml(r, ri) {
  const memo = (r.dr && r.dr.memo) || (r.cr && r.cr.memo) || '';
  const onlyMoney = [r.dr, r.cr].some((l) => l && l.money && ed.stmt) && ![r.dr, r.cr].some((l) => l && !l.money);
  return '<tr data-r="' + ri + '">' + halfHtml(r.dr, 'dr') + halfHtml(r.cr, 'cr')
    + '<td class="memo"><input data-k="memo" placeholder="摘要" value="' + esc(memo) + '" autocomplete="off"></td>'
    + '<td>' + (onlyMoney ? '' : '<button type="button" class="link" data-del="' + ri + '">消す</button>') + '</td></tr>';
}

function renderEditor() {
  const s = ed.stmt;
  let head = '';
  if (s) {
    const acc = F.accountById(s.account);
    head = '<p class="j-stmt">' + ymd(s.date) + '　' + esc(acc ? acc.name : s.account) + (s.card ? '（…' + esc(s.card) + '）' : '')
      + '　' + (dirOf(s) === 'out' ? '出金・利用' : '入金・返金') + ' <b>' + yen(Math.abs(s.amount)) + '円</b>'
      + '<br>' + esc(stmtText(s)) + '</p>';
    if (!linkOf(s)) head += '<p class="ng">この口座の科目が未設定です。マスタの「口座と科目」で決めてください。</p>';
    if (ed.from) head += '<p class="muted">' + (ed.from.type === 'rule' ? 'ルールで入れた候補です' : '前に確定した似た仕訳から入れた候補です') + '</p>';
  }
  if (s) head += rulesPicker();
  $('j-head').innerHTML = head;
  $('j-date').value = ed.date;
  $('j-lines').innerHTML = ed.rows.map(rowHtml).join('');
  renderTotals();
  renderRuleBox();
}

// この明細に当たるルールの一覧（どれを使うか選ぶ・消す）
function rulesPicker() {
  const hits = findRules(ed.stmt);
  if (!hits.length) return '';
  const cur = ed.from && ed.from.type === 'rule' ? ed.from.id : '';
  const pick = !ed.journal && hits.length > 1;
  return '<div class="j-hits"><p class="muted">この明細に当たるルール（' + hits.length + '本）' + (pick ? '：使うものを選べます' : '') + '</p>'
    + hits.map((x) => '<div class="hit">'
      + (pick ? '<label><input type="radio" name="j-hit" value="' + x.id + '"' + (x.id === cur ? ' checked' : '') + '> ' : '<span>')
      + esc(ruleBrief(x)) + (x.from === 'mf' ? ' <span class="muted">（MFから）</span>' : '')
      + (pick ? '</label>' : '</span>')
      + ' <button type="button" class="link danger-link" data-del-rule="' + x.id + '">このルールを消す</button></div>').join('')
    + '</div>';
}
// ルールを消す（このルールだけ。仕訳は変わらない）
async function deleteRule(id) {
  const x = (rulesF.data.rules || []).find((r) => r.id === id);
  if (!x) return;
  if (!confirm('このルールを消しますか？\n' + ruleBrief(x) + '\n\n消しても、これまでの仕訳は変わりません。')) return;
  const list = rulesF.data.rules.filter((r) => r.id !== id);
  const ok = await saveOrReload(async () => {
    busyOn('ルールを消しています…');
    const shas = await commitFiles([{ path: RULES_PATH, text: jsonText({ rules: list }), base: rulesF.sha }], 'ルールを消す: ' + x.text);
    rulesF = { data: { rules: list }, sha: shas[RULES_PATH] };
  });
  if (!ok) { if ($('j-dialog').open) $('j-dialog').close(); return; }
  // 消したルールで入れていた候補なら、次に当たるルール（無ければ前の仕訳）に入れ替える。消したルールを作り直さないように「次から同じにする」は外す
  if (ed.from && ed.from.type === 'rule' && ed.from.id === id && !ed.journal) {
    const d = candidateFor(ed.stmt);
    if (d) { applyDraft(d); } else { ed.from = null; }
    ed.rule.on = false;
  }
  renderEditor();
  renderList();
}
// 候補（ルール・前の仕訳）を入力欄に入れ直す
function applyDraft(d) {
  ed.from = d.from;
  ed.lines = d.lines.map((l) => ({ ...l }));
  ed.rows = pairRows(ed.lines);
  syncLines();
  const rule = d.from.type === 'rule' ? (rulesF.data.rules || []).find((x) => x.id === d.from.id) : null;
  if (rule) Object.assign(ed.rule, { text: rule.text, match: rule.match, scope: rule.accounts && rule.accounts.length ? 'this' : 'any', min: rule.min != null ? rule.min : null, max: rule.max != null ? rule.max : null });
}

function renderTotals() {
  const t = sums(ed.lines);
  const diff = t.dr - t.cr;
  $('j-totals').innerHTML = '借方 ' + yen(t.dr) + '円　貸方 ' + yen(t.cr) + '円　'
    + (diff === 0 ? '<span class="ok">合っています</span>' : '<span class="ng">差額 ' + yen(Math.abs(diff)) + '円</span>');
}

function renderRuleBox() {
  const box = $('j-rule');
  if (!ed.stmt) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  const R = ed.rule;
  const counter = ed.lines.map((l, i) => [l, i]).filter(([l]) => !l.money && l.account);
  const acc = F.accountById(ed.stmt.account);
  let h = '<label class="check"><input type="checkbox" id="r-on"' + (R.on ? ' checked' : '') + '> 次から同じにする（ルールを作る）</label>';
  if (R.on) {
    h += '<div class="r-grid">'
      + '<label>摘要に <input id="r-text" value="' + esc(R.text) + '" autocomplete="off"></label>'
      + '<label><select id="r-match">' + Object.entries(MATCH_LABEL).map(([k, v]) => '<option value="' + k + '"' + (k === R.match ? ' selected' : '') + '>' + v + '</option>').join('') + '</select> とき</label>'
      + '<label>口座 <select id="r-scope"><option value="any"' + (R.scope === 'any' ? ' selected' : '') + '>どの口座でも</option><option value="this"' + (R.scope === 'this' ? ' selected' : '') + '>' + esc(acc ? acc.name : '') + 'だけ</option></select></label>'
      + '<label>金額 <input id="r-min" class="r-yen" inputmode="numeric" value="' + comma(R.min) + '" autocomplete="off"> 円以上</label>'
      + '<label><input id="r-max" class="r-yen" inputmode="numeric" value="' + comma(R.max) + '" autocomplete="off"> 円以下（空なら、どの金額でも）</label>'
      + '</div>';
    if (counter.length > 1) {
      h += '<p class="muted">次からの金額：</p><table class="r-amt"><tbody>' + counter.map(([l, i]) => '<tr><td>' + (l.side === 'dr' ? '借方' : '貸方') + '　' + esc(accLabel(l.account, l.sub)) + '</td><td><select data-amt="' + i + '">'
        + Object.entries(AMT_LABEL).map(([k, v]) => '<option value="' + k + '"' + (k === (l.amt || 'fixed') ? ' selected' : '') + '>' + v + '</option>').join('') + '</select></td></tr>').join('') + '</tbody></table>';
    }
  }
  box.innerHTML = h;
}

// 金額：カンマ付きで見せる。全角数字・カンマ入りでも読む
const comma = (n) => (n == null || n === '' ? '' : Number(n).toLocaleString('ja-JP'));
function amountOf(v) {
  const t = String(v || '').normalize('NFKC').replace(/[,\s円]/g, '');
  if (t === '') return null;
  return /^\d+$/.test(t) ? Number(t) : null;
}
// 打っている途中でもカンマを入れる（カーソルの位置は、右から数えた数字の数で保つ）
function formatAmountInput(el) {
  const v = el.value.normalize('NFKC');
  const pos = el.selectionStart == null ? v.length : el.selectionStart;
  const right = v.slice(pos).replace(/\D/g, '').length;
  const digits = v.replace(/\D/g, '').replace(/^0+(?=\d)/, '');
  const f = digits ? Number(digits).toLocaleString('ja-JP') : '';
  if (f === el.value) return;
  el.value = f;
  let p = f.length, seen = 0;
  while (p > 0 && seen < right) { p--; if (/\d/.test(f[p])) seen++; }
  if (right === 0) p = f.length;
  try { el.setSelectionRange(p, p); } catch { /* 選べない欄は無視 */ }
}

// 入力欄の値を行に入れる（名前 → id）
function readField(l, k, el) {
  const v = el.value.trim();
  el.classList.remove('bad');
  if (k === 'account') {
    const a = mList('accounts').find((x) => x.name === v);
    if (v && !a) { el.classList.add('bad'); l.account = ''; return; }
    const changed = (a ? a.id : '') !== l.account;
    l.account = a ? a.id : '';
    if (changed) { l.sub = ''; l.tax = defaultTax(l.account, ''); if (!(a && groupOf(a.cat) === '収益')) l.biz = ''; }
    return 'row';
  }
  if (k === 'sub') { l.sub = v; l.tax = defaultTax(l.account, v); return 'row'; }
  if (k === 'partner') {
    const p = mList('partners').find((x) => x.name === v);
    if (v && !p) el.classList.add('bad');
    l.partner = p ? p.id : '';
    return;
  }
  if (k === 'dept') {
    const d = mList('departments').find((x) => deptLabel(x) === v);
    if (v && !d) el.classList.add('bad');
    l.dept = d ? d.id : '';
    return;
  }
  if (k === 'amount') { const n = amountOf(v); l.amount = n; if (l.amt !== 'input') l.amt = 'fixed'; if (v !== '' && n == null) el.classList.add('bad'); return 'totals'; }
  l[k] = v; // tax・biz
}

// 空いている側に入れ始めたら、その側の行を作る。差額があれば金額に入れておく（「残り」にする）
function newLineIn(row, side, tr) {
  const memo = tr.querySelector('input[data-k="memo"]').value.trim() || (ed.stmt ? ed.stmt.desc : '');
  const l = blankLine(side, null, memo);
  row[side] = l;
  syncLines();
  // テンプレートで金額が空のまま「残り」を待っている行があれば、そちらを残りにしておく（v0.10.0）
  if (ed.lines.some((x) => x !== l && !x.money && x.amt === 'rest' && x.amount == null)) { l.amt = 'fixed'; return l; }
  for (const x of ed.lines) if (!x.money && x !== l) x.amt = 'fixed';
  settleRest(ed.lines);
  if (!(l.amount > 0)) l.amount = null;
  return l;
}
function renderRow(ri, focusK, focusSide) {
  const tbody = $('j-lines');
  const tr = tbody.querySelector('tr[data-r="' + ri + '"]');
  tr.outerHTML = rowHtml(ed.rows[ri], ri);
  if (!focusK) return;
  const f = tbody.querySelector('tr[data-r="' + ri + '"] td.half.' + focusSide + ' [data-k="' + focusK + '"]');
  if (f && !f.disabled) f.focus();
}
// 「残り」の行の金額を合わせ直して、その欄にも出す
function refreshRest() {
  const R = ed.lines.find((l) => l.amt === 'rest' && !l.money);
  if (!R) return;
  settleRest(ed.lines);
  const ri = ed.rows.findIndex((r) => r.dr === R || r.cr === R);
  const inp = $('j-lines').querySelector('tr[data-r="' + ri + '"] td.half.' + R.side + ' input[data-k="amount"]');
  if (inp) inp.value = R.amount == null ? '' : comma(R.amount);
}

function setupJournalEditor() {
  const tbody = $('j-lines');
  $('j-head').addEventListener('change', (e) => {
    if (e.target.name !== 'j-hit') return;
    const x = (rulesF.data.rules || []).find((r) => r.id === e.target.value);
    if (x) { applyDraft(draftFromRule(ed.stmt, x)); renderEditor(); }
  });
  $('j-head').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-del-rule]');
    if (b && $('busy').hidden) deleteRule(b.dataset.delRule);
  });
  tbody.addEventListener('change', (e) => {
    const el = e.target, k = el.dataset.k, tr = el.closest('tr');
    if (!k || !tr) return;
    const ri = Number(tr.dataset.r), row = ed.rows[ri];
    if (k === 'memo') { for (const l of [row.dr, row.cr]) if (l) l.memo = el.value.trim(); return; }
    const side = el.closest('td.half').dataset.side;
    let l = row[side], created = false;
    if (!l) {
      if (!el.value.trim()) return;
      l = newLineIn(row, side, tr);
      created = true;
    }
    const what = readField(l, k, el);
    if (what === 'row' || created) {
      // 行を描き直したあと、次の欄から入力を続けられるようにする
      const fields = [...el.closest('td.half').querySelectorAll('input,select')];
      const next = fields[fields.indexOf(el) + 1];
      renderRow(ri, next ? next.dataset.k : null, side);
      renderRuleBox();
    }
    renderTotals();
  });
  tbody.addEventListener('input', (e) => {
    const el = e.target;
    if (el.dataset.k !== 'amount') return;
    const tr = el.closest('tr'), row = ed.rows[Number(tr.dataset.r)];
    const side = el.closest('td.half').dataset.side;
    let l = row[side];
    if (!l) { if (el.value === '') return; l = newLineIn(row, side, tr); }
    formatAmountInput(el);
    readField(l, 'amount', el);
    refreshRest(); // ほかの行の金額を変えたら、「残り」の行を合わせ直す
    renderTotals();
    renderRuleBox(); // 「次からの金額」の表示も、今の決め方に合わせる（v0.14.0）
  });
  tbody.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-del]');
    if (!b) return;
    const ri = Number(b.dataset.del), row = ed.rows[ri];
    // お金の側の行は消さない（明細から作った仕訳）
    for (const s of ['dr', 'cr']) if (row[s] && !(row[s].money && ed.stmt)) row[s] = null;
    if (!row.dr && !row.cr) ed.rows.splice(ri, 1);
    if (!ed.rows.length) ed.rows.push({ dr: null, cr: null });
    syncLines();
    renderEditor();
  });
  $('j-add').addEventListener('click', () => {
    ed.rows.push({ dr: null, cr: null });
    renderEditor();
    const side = ed.stmt ? counterSide(ed.stmt) : (sums(ed.lines).dr > sums(ed.lines).cr ? 'cr' : 'dr');
    const f = tbody.querySelector('tr[data-r="' + (ed.rows.length - 1) + '"] td.half.' + side + ' input[data-k="account"]');
    if (f) f.focus();
  });
  $('j-date').addEventListener('change', (e) => { ed.date = e.target.value; });
  $('j-adjust').addEventListener('change', (e) => { ed.adjust = e.target.checked; });
  $('j-rule').addEventListener('change', (e) => {
    const el = e.target;
    if (el.id === 'r-on') { ed.rule.on = el.checked; renderRuleBox(); }
    else if (el.id === 'r-match') ed.rule.match = el.value;
    else if (el.id === 'r-scope') ed.rule.scope = el.value;
    else if (el.dataset.amt != null) ed.lines[Number(el.dataset.amt)].amt = el.value;
  });
  $('j-rule').addEventListener('input', (e) => {
    const el = e.target;
    if (el.id === 'r-text') ed.rule.text = el.value;
    else if (el.id === 'r-min' || el.id === 'r-max') { formatAmountInput(el); ed.rule[el.id === 'r-min' ? 'min' : 'max'] = amountOf(el.value); }
  });
  $('j-cancel').addEventListener('click', () => {
    if (edHost !== 'tab') { $('j-dialog').close(); return; }
    if (ed.lines.some((l) => l.account || Number(l.amount) > 0) && !confirm('入れた中身を消して、まっさらにしますか？')) return;
    $('en-msg').innerHTML = '';
    resetEntry(today());
  });
  // 小窓を閉じたら、仕訳入力タブを見ているときは入力欄をタブに戻す
  $('j-dialog').addEventListener('close', () => { if (!$('tab-entry').hidden) mountEntry(); });
  // 小窓の外（暗いところ）を押したら閉じる。小窓の中で押して外で離したとき（文字を選ぶときなど）は閉じない
  const dlg = $('j-dialog');
  const outside = (e) => {
    const r = dlg.getBoundingClientRect();
    return e.target === dlg && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom);
  };
  let downOut = false;
  dlg.addEventListener('pointerdown', (e) => { downOut = outside(e); });
  dlg.addEventListener('click', (e) => {
    if (downOut && outside(e) && $('busy').hidden) dlg.close();
    downOut = false;
  });
  $('j-form').addEventListener('submit', (e) => { e.preventDefault(); saveEditor(); });
  $('j-delete').addEventListener('click', deleteEditor);
}

// 何も入れていない側（科目も金額も無い）は、保存のときに捨てる
function dropBlank() {
  const blank = (l) => l && !l.money && !l.account && !(Number(l.amount) > 0);
  for (const r of ed.rows) for (const s of ['dr', 'cr']) if (blank(r[s])) r[s] = null;
  syncLines();
}

function checkEditor() {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ed.date || '')) return '日付を入れてください';
  if (ed.date < F.START_DATE) return '記帳開始（' + ymd(F.START_DATE) + '）より前の日付は入れられません';
  if (document.querySelector('#j-lines .bad')) return '赤い欄の名前がマスタにありません。候補から選んでください';
  for (const l of ed.lines) {
    if (!l.account) return '科目が空の欄があります';
    if (!(Number.isInteger(Number(l.amount)) && Number(l.amount) > 0)) return '金額は1円以上の整数で入れてください';
  }
  if (!ed.lines.some((l) => l.side === 'dr') || !ed.lines.some((l) => l.side === 'cr')) return '借方と貸方の両方を入れてください';
  const t = sums(ed.lines);
  if (t.dr !== t.cr) return '借方と貸方の合計が合いません（差額 ' + yen(Math.abs(t.dr - t.cr)) + '円）';
  if (ed.stmt && ed.rule.on) {
    const R = ed.rule, amt = Math.abs(ed.stmt.amount);
    if (!norm(R.text)) return '「次から同じにする」の摘要の文字を入れてください';
    if (R.min != null && R.max != null && R.min > R.max) return '「次から同じにする」の金額は、「以上」を「以下」より小さくしてください';
    if ((R.min != null && amt < R.min) || (R.max != null && amt > R.max)) return '「次から同じにする」の金額の範囲に、この明細の ' + yen(amt) + '円 が入っていません';
  }
  return '';
}

// 「次から同じにする」：ルールを作る（同じ条件のルールがあれば中身を入れ替える）
// 結果：{ list 新しいルールの一覧, old 書き換える前のルール（無ければ null）, rule できたルール }
function rulesWith(stmt, lines) {
  const R = ed.rule;
  const accounts = R.scope === 'this' ? [stmt.account] : [];
  const counter = lines.filter((l) => !l.money);
  const rl = counter.map((l, i) => {
    const amt = counter.length === 1 ? 'rest' : (l.amt || (i === counter.length - 1 ? 'rest' : 'fixed'));
    const o = { side: l.side, account: l.account, amt };
    if (amt === 'fixed') o.amount = Number(l.amount);
    for (const k of ['sub', 'partner', 'dept', 'tax', 'biz']) if (l[k]) o[k] = l[k];
    if (l.memo && l.memo !== stmt.desc) o.memo = l.memo; // 明細の摘要と同じなら、次も明細の摘要を使う
    return o;
  });
  const list = (rulesF.data.rules || []).map((x) => ({ ...x }));
  const same = (x) => norm(x.text) === norm(R.text) && x.match === R.match && x.dir === dirOf(stmt)
    && (x.accounts || []).join() === accounts.join() && (x.min ?? null) === (R.min ?? null) && (x.max ?? null) === (R.max ?? null);
  const now = new Date().toISOString();
  let hit = ed.from && ed.from.type === 'rule' ? list.find((x) => x.id === ed.from.id && same(x)) : null;
  if (!hit) hit = list.find(same);
  const old = hit ? { ...hit } : null;
  if (hit) {
    Object.assign(hit, { lines: rl, upd: now, unused: false });
  } else {
    hit = { id: nextId('R', list, 4), text: R.text.trim(), match: R.match, dir: dirOf(stmt), accounts, ...(R.min != null ? { min: R.min } : {}), ...(R.max != null ? { max: R.max } : {}), lines: rl, from: 'user', at: now };
    list.push(hit);
  }
  return { list, old, rule: hit };
}

async function saveEditor() {
  dropBlank();
  const msg = checkEditor();
  $('j-error').textContent = msg;
  if (msg) return;
  const now = new Date().toISOString();
  const stmtIds = ed.journal ? ed.journal.stmts || [] : ed.stmt ? [ed.stmt.id] : [];
  const j = makeJournal(ed.journal, ed.date, ed.lines, stmtIds, now, $('j-adjust').checked);
  const made = ed.stmt && ed.rule.on ? rulesWith(ed.stmt, ed.lines) : null;
  // 今あるルールの中身が変わるときは、書き換える前に確かめる（v0.14.0 代表者指示）
  if (made && made.old && ruleBody(made.old) !== ruleBody(made.rule)
    && !confirm('今あるルールを書き換えます。\n\n今：' + ruleBrief(made.old) + '\n新：' + ruleBrief(made.rule) + '\n\n次から、このルールに当たる明細は全部「新」の中身になります。書き換えますか？\n（この明細だけ直すときは、キャンセルして「次から同じにする」を外してください）')) return;
  const rules = made ? made.list : null;
  const label = ed.stmt ? ed.stmt.desc : (ed.lines[0].memo || '');
  const inTab = edHost === 'tab';
  const ok = await saveOrReload(() => saveBatch({ put: [j], del: [], rules },
    (ed.journal ? '仕訳を直す: ' : '仕訳を確定: ') + ymd(ed.date) + ' ' + label + (rules ? '（ルールも保存）' : '')));
  if (ok && inTab) {
    // 仕訳入力タブ：続けて入れられるように、同じ日付でまっさらにする
    jFilter.month = ed.date.slice(0, 7);
    renderAll();
    resetEntry(ed.date);
    $('en-msg').innerHTML = '<span class="ok">' + esc(ymd(j.date) + ' ' + label + '（' + yen(sums(j.lines).dr) + '円）を保存しました。「仕訳」タブで見る・直す・消すができます。') + '</span>';
    return;
  }
  if (inTab) return;   // 失敗：入れた中身はそのまま残す
  if (ok) {
    $('j-dialog').close();
    jFilter.month = ed.date.slice(0, 7); // 仕訳タブは、保存した仕訳の月を見せる
    renderAll();
    const m = (ed.journal ? '仕訳を直しました。' : '仕訳を確定しました。') + (rules ? '次から同じ明細にはこの内容が候補に出ます。' : '');
    if ($('list-msg')) $('list-msg').innerHTML = '<span class="ok">' + esc(m) + '</span>';
    if ($('jl-msg')) $('jl-msg').innerHTML = '<span class="ok">' + esc(m) + '</span>';
  } else if ($('j-dialog').open) {
    $('j-dialog').close();
  }
}

async function deleteEditor() {
  if (!ed.journal) return;
  const fromStmt = (ed.journal.stmts || []).length > 0;
  if (!confirm(fromStmt ? 'この仕訳を解除しますか？\n明細は消えずに「未仕訳」に戻ります。' : 'この仕訳を消しますか？（手で入れた仕訳です）')) return;
  const ok = await saveOrReload(() => saveBatch({ put: [], del: [ed.journal.id] }, (fromStmt ? '仕訳を解除: ' : '仕訳を消す: ') + ymd(ed.journal.date)));
  if ($('j-dialog').open) $('j-dialog').close();
  if (ok) renderAll();
}

// ---------- 仕訳タブ（確定した仕訳の一覧・手で入れる） ----------
const jFilter = { month: '' };
function renderJournals() {
  const all = allJournals();
  const months = [...new Set(all.map((j) => j.date.slice(0, 7)))].sort().reverse();
  if (jFilter.month && !months.includes(jFilter.month)) jFilter.month = '';
  if (!jFilter.month && months.length) jFilter.month = months[0];
  $('jf-month').innerHTML = ['<option value="">すべて</option>'].concat(months.map((m) => '<option value="' + m + '">' + m.replace('-', '年') + '月</option>')).join('');
  $('jf-month').value = jFilter.month;
  const list = all.filter((j) => !jFilter.month || j.date.startsWith(jFilter.month));
  sortJournals(list);
  const total = list.reduce((s, j) => s + sums(j.lines).dr, 0);
  $('jl-summary').textContent = list.length + '本　借方合計 ' + yen(total) + '円';
  if (!list.length) { $('journals').innerHTML = '<p class="muted">' + (all.length ? 'この月の仕訳はありません' : 'まだ仕訳はありません') + '</p>'; return; }
  const side = (j, sd) => j.lines.filter((l) => l.side === sd).map((l) => {
    const p = partnerById(l.partner), d = deptById(l.dept);
    const extra = [p && p.name, d && deptLabel(d), taxShort(l.tax)].filter(Boolean).join('・');
    return '<div>' + esc(accLabel(l.account, l.sub)) + ' <span class="num">' + yen(l.amount) + '</span>' + (extra ? '<div class="muted">' + esc(extra) + '</div>' : '') + '</div>';
  }).join('');
  $('journals').innerHTML = '<table class="rows"><thead><tr><th>日付</th><th>借方</th><th>貸方</th><th>摘要</th><th></th></tr></thead><tbody>'
    + list.map((j) => {
      const memos = [...new Set(j.lines.map((l) => l.memo).filter(Boolean))];
      return '<tr class="tap" data-jid="' + j.id + '"><td>' + ymd(j.date) + '</td><td>' + side(j, 'dr') + '</td><td>' + side(j, 'cr') + '</td><td class="name">' + memos.map(esc).join('<br>')
        + (j.adjust ? '<div class="adjtag">決算整理</div>' : '') + (j.src === 'manual' ? '<div class="muted">手入力</div>' : '') + (j.src === 'dep' ? '<div class="muted">固定資産台帳から自動</div>' : '') + '</td><td><button type="button" class="small" data-jid="' + j.id + '">見る・直す</button></td></tr>';
    }).join('') + '</tbody></table>';
}
function setupJournalTab() {
  $('jf-month').addEventListener('change', (e) => { jFilter.month = e.target.value; renderJournals(); });
  $('j-new').addEventListener('click', () => { $('jl-msg').innerHTML = ''; showTab('entry'); });
  $('journals').addEventListener('click', (e) => {
    const b = e.target.closest('[data-jid]'); // 行のどこを押しても開く
    if (!b || !$('busy').hidden) return;
    const j = journalById(b.dataset.jid);
    if (!j) return;
    if (j.src === 'dep') { faState.msg = '<span class="ok">減価償却の仕訳は台帳から作っています。直すときは、ここで資産を直してください（仕訳も作り直します）。</span>'; showTab('assets'); renderAssets(); return; }
    const r = (j.stmts || []).length ? rowById(j.stmts[0]) : null;
    openJournal({ stmt: r, journal: j });
  });
}


// ---------- 明細を無視する・戻す（v0.10.0） ----------
// 取り込んだ明細は消さない。仕訳にしない明細（口座間の振替で2行できたときの片方など）は「無視」にして未仕訳から外す
// 無視した明細は「無視した明細を見る」で見て、「戻す」で未仕訳に戻せる
async function setIgnored(ids, on) {
  const now = new Date().toISOString();
  const set = new Set(ids), touched = new Set(), hist = [], done = [];
  for (const fy of Object.keys(stmts)) {
    for (const r of stmts[fy].data.rows) {
      if (!set.has(r.id) || r.journalized || !!r.ignored === on) continue;
      if (on) { r.ignored = true; r.ignoredAt = now; } else { delete r.ignored; delete r.ignoredAt; }
      touched.add(fy);
      done.push(r);
      hist.push({ at: now, op: on ? 'ignore' : 'restore', stmt: r.id, row: { date: r.date, account: r.account, amount: r.amount, desc: r.desc } });
    }
  }
  if (!done.length) return;
  const files = [...touched].map((fy) => ({ path: STATEMENT_DIR + '/' + fy + '.json', text: jsonText(stmts[fy].data), base: stmts[fy].sha, set: (x) => { stmts[fy].sha = x; } }));
  files.push({ path: HISTORY_DIR + '/' + now.slice(0, 7) + '.json', build: (prev) => jsonText({ entries: (prev ? JSON.parse(prev).entries || [] : []).concat(hist) }) });
  const r0 = done[0];
  const what = ymd(r0.date) + ' ' + r0.desc + ' ' + yen(Math.abs(r0.amount)) + '円';
  const ok = await saveOrReload(async () => {
    busyOn('保存しています…');
    const shas = await commitFiles(files, (on ? '明細を無視: ' : '無視を戻す: ') + what);
    for (const f of files) if (f.set) f.set(shas[f.path]);
  });
  if (!ok) return;
  if (!on && !allRows().some((x) => x.ignored && !x.journalized)) listFilter.ignored = false;   // 無視した明細が無くなったら、ふつうの一覧に戻す
  renderAll();
  $('list-msg').innerHTML = '<span class="ok">' + esc(what) + (on ? ' を無視にしました。「無視した明細を見る」から戻せます。' : ' を未仕訳に戻しました。') + '</span>';
}
function setupIgnore() {
  $('f-ignored').addEventListener('change', (e) => { listFilter.ignored = e.target.checked; $('list-msg').innerHTML = ''; renderListFilters(); renderList(); });
}

// ---------- 仕訳入力タブ：テンプレート（v0.10.0） ----------
// 今の入力を名前を付けて取っておき、次から選ぶだけで入れる。科目・金額などは空のままでも取っておける
const tplList = () => tplF.data.templates || [];
function renderTemplates() {
  const list = tplList().slice().sort((a, b) => a.name.localeCompare(b.name, 'ja'));
  $('tpl-pick').innerHTML = '<option value="">（テンプレートを選ぶ）</option>'
    + list.map((t) => '<option value="' + t.id + '"' + (ed && t.id === ed.tpl ? ' selected' : '') + '>' + esc(t.name) + '</option>').join('');
  $('tpl-del').hidden = !(ed && ed.tpl && tplList().some((t) => t.id === ed.tpl));
  $('tpl-count').textContent = list.length ? list.length + '件' : 'まだありません';
}
// テンプレートに取っておく形（空の欄は持たない。科目や金額が空でもよい）
function tplLines() {
  syncLines();
  return ed.lines.filter((l) => l.account || Number(l.amount) > 0 || l.memo || l.partner || l.dept).map((l) => {
    const o = { side: l.side };
    for (const k of ['account', 'sub', 'partner', 'dept', 'tax', 'biz', 'memo']) if (l[k]) o[k] = l[k];
    if (Number(l.amount) > 0) o.amount = Number(l.amount);
    return o;
  });
}
async function saveTemplates(list, message) {
  const data = { templates: list };
  return saveOrReload(async () => {
    busyOn('テンプレートを保存しています…');
    const shas = await commitFiles([{ path: TEMPLATES_PATH, text: jsonText(data), base: tplF.sha }], message);
    tplF = { data, sha: shas[TEMPLATES_PATH] };
  });
}
async function saveTemplate() {
  const lines = tplLines();
  if (!lines.length) { $('en-msg').innerHTML = '<span class="ng">入力欄が空なので、テンプレートにできません。科目・金額・摘要などを入れてから保存してください。</span>'; return; }
  const cur = tplList().find((t) => t.id === ed.tpl);
  const memo = (lines.find((l) => l.memo) || {}).memo || '';
  const name = (prompt('テンプレートの名前', cur ? cur.name : memo) || '').trim();
  if (!name) return;
  const now = new Date().toISOString();
  const list = tplList().map((t) => ({ ...t }));
  let hit = list.find((t) => t.name === name);
  if (hit && !confirm('「' + name + '」はもうあります。今の中身で上書きしますか？')) return;
  if (hit) Object.assign(hit, { lines, adjust: !!ed.adjust || undefined, upd: now });
  else { hit = { id: nextId('T', list, 4), name, lines, at: now }; if (ed.adjust) hit.adjust = true; list.push(hit); }
  const ok = await saveTemplates(list, 'テンプレートを保存: ' + name);
  if (!ok) return;
  ed.tpl = hit.id;
  renderTemplates();
  $('en-msg').innerHTML = '<span class="ok">テンプレート「' + esc(name) + '」を保存しました。</span>';
}
async function deleteTemplate() {
  const t = tplList().find((x) => x.id === ed.tpl);
  if (!t || !confirm('テンプレート「' + t.name + '」を消しますか？\n入れた仕訳は変わりません。')) return;
  const ok = await saveTemplates(tplList().filter((x) => x.id !== t.id), 'テンプレートを消す: ' + t.name);
  if (!ok) return;
  ed.tpl = null;
  renderTemplates();
  $('en-msg').innerHTML = '<span class="ok">テンプレート「' + esc(t.name) + '」を消しました。</span>';
}
function useTemplate(id) {
  const t = tplList().find((x) => x.id === id);
  if (!t) return;
  if (ed.lines.some((l) => l.account || Number(l.amount) > 0) && !confirm('入れかけの中身を、テンプレート「' + t.name + '」に入れ替えますか？')) { renderTemplates(); return; }
  ed = buildEd({ tpl: t, date: ed.date });
  $('en-msg').innerHTML = '';
  showEditor();
  renderTemplates();
}
function setupEntry() {
  $('tpl-pick').addEventListener('change', (e) => { if (e.target.value && $('busy').hidden) useTemplate(e.target.value); });
  $('tpl-save').addEventListener('click', () => { if ($('busy').hidden) saveTemplate(); });
  $('tpl-del').addEventListener('click', () => { if ($('busy').hidden) deleteTemplate(); });
}

// ---------- マスタ「口座と科目」（銀行・カードごとに、お金が出入りする科目） ----------
function linksHtml() {
  const L = linksF.data.links || {};
  return '<p class="muted">明細から仕訳を作るとき、お金が出入りした側に入る科目です。</p><table><thead><tr><th>種類</th><th>口座・カード</th><th>科目／小科目</th><th></th></tr></thead><tbody>'
    + F.ACCOUNTS.map((a) => {
      const k = L[a.id];
      return '<tr><td>' + (a.kind === 'card' ? 'クレカ' : '銀行') + '</td><td>' + esc(a.name) + '</td><td class="name">'
        + (k ? esc(accLabel(k.account, k.sub)) : '<span class="ng">未設定</span>') + '</td><td><button type="button" class="link" data-act="edit-link" data-id="' + a.id + '">変更</button></td></tr>';
    }).join('') + '</tbody></table>';
}
function editLink(id) {
  const a = F.accountById(id);
  const cur = (linksF.data.links || {})[id];
  const opts = [['', '（未設定）']];
  for (const x of mList('accounts')) {
    if (!['現金及び預金', '他流動負債', '固定負債'].includes(x.cat) || x.unused) continue;
    opts.push([x.id + '/', x.name]);
    for (const s of x.subs) if (!s.unused || (cur && cur.sub === s.id)) opts.push([x.id + '/' + s.id, x.name + '／' + s.name]);
  }
  openEditor('口座と科目（' + a.name + '）', [{ key: 'v', label: '科目／小科目', type: 'select', options: opts }],
    { v: cur ? cur.account + '/' + (cur.sub || '') : '' }, async (o) => {
      const links = Object.assign({}, linksF.data.links);
      if (o.v) { const [acc, sub] = o.v.split('/'); links[id] = sub ? { account: acc, sub } : { account: acc }; } else delete links[id];
      const data = { links };
      try {
        busyOn('保存しています…');
        const saved = await putFile(LINKS_PATH, new TextEncoder().encode(jsonText(data)), 'マスタ: 口座と科目「' + a.name + '」を変更', linksF.sha);
        linksF = { data, sha: saved.sha };
      } catch (e) {
        if (e instanceof AuthError) { busyOff(); $('m-dialog').close(); onAuthError(e); return; }
        throw e;
      } finally {
        busyOff();
      }
      renderAll();
    });
}

function setupJournal() {
  setupJournalList();
  setupJournalEditor();
  setupJournalTab();
  setupEntry();
  setupIgnore();
}
