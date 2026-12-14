'use strict';
// WEB会計 — 固定資産台帳と、毎月の減価償却の仕訳（v0.11.0・設計書 決定32）
// 台帳は masters/fixed_assets.json。償却の仕訳は台帳から作り、journals/<年度>.json に入れる（src: 'dep'）
// 仕訳は「月に1本」。借方 減価償却費（資産の部門）、貸方 資産の科目（直接法。期首残高も帳簿価額で入っている）
// 台帳を保存したとき・月が変わって画面を開いたときに、今月までの償却の仕訳を台帳に合わせて作り直す
// 使う関数：app.js・master.js・journal.js・reports.js のもの（$・esc・yen・mList・saveBatch・monthsOf など）

const ASSETS_PATH = 'masters/fixed_assets.json';
const DEP_SRC = 'dep';
const DEP_EXP = '減価償却費・原価';   // 借方の科目（ふだんの既定。資産ごとに変えられる）
const METHOD_LABEL = { straight: '定額法', none: '償却しない', done: '償却済み' };

// assetsF.data = { assets: [{ id, name, account, dept, method, cost, acq, start, life, rate, from, open, exp, removed, memo }] }
//   month: 毎月の償却額を決めておくとき（無ければ 1年分÷12 の切り捨て）
//   from: open（期首の帳簿価額）がどの年度の期首か。open は from 年度の11月1日の帳簿価額
let assetsF = { data: { assets: [] }, sha: null };
let faState = { fy: null, msg: '' };

async function loadAssets(treeList) {
  const t = treeList.find((x) => x.path === ASSETS_PATH);
  assetsF = t ? { data: JSON.parse(await readBlobText(t.sha)), sha: t.sha } : { data: { assets: [] }, sha: null };
}
const assetList = () => assetsF.data.assets || [];
const accIdByName = (name) => (mList('accounts').find((a) => a.name === name) || {}).id || '';

// ---------- 計算 ----------
// 年度 fy の中で償却する月（11月=0 … 10月=11）。使い始めの月から、除却・売却した月の前の月まで（売った月から0円。v0.14.0 代表者指示）
function serviceMonths(a, fy) {
  const ms = monthsOf(fy);
  const s = (a.start || a.acq || '').slice(0, 7), r = (a.removed || '').slice(0, 7);
  return ms.filter((m) => m >= s && (!r || m < r));
}
// 1年分の償却額：取得価額×償却率（円未満切り捨て）を使った月数で割り、帳簿価額が1円残るところで止める
function annualDep(a, fy, openBook) {
  if (a.method !== 'straight' || !(openBook > 1)) return 0;
  const n = serviceMonths(a, fy).length;
  if (!n) return 0;
  const full = Math.floor(a.cost * a.rate + 1e-9);
  return Math.min(Math.floor(full * n / 12), openBook - 1);
}
// 資産の年度ごとの動き：{ open, dep, close }（from より前の年度は null）
function assetYear(a, fy) {
  const from = a.from || F.fiscalYear(a.start || a.acq);
  if (fy < from) return null;
  let open = a.from ? a.open : a.cost;
  for (let y = from; ; y++) {
    if (a.removed && F.fiscalYear(a.removed) < y) return { open: 0, dep: 0, close: 0, gone: true };
    const dep = annualDep(a, y, open);
    if (y === fy) return { open, dep, close: open - dep };
    open -= dep;
  }
}
// 年度 fy の月ごとの償却額。毎月同じ額（1年分÷12）で、端数は使った最後の月に寄せる
// 帳簿価額が残り少ない資産は、12か月に薄めず、毎月同じ額のまま残り1円になったところで終わる（v0.14.1 代表者指示。税理士の資料・マネフォと同じ）
function monthlyDep(a, fy) {
  const y = assetYear(a, fy);
  const ms = serviceMonths(a, fy);
  const out = new Map();
  if (!y || !y.dep || !ms.length) return out;
  const n = ms.length;
  const total = Math.floor(Math.floor(a.cost * a.rate + 1e-9) * n / 12);   // 残りを気にしないときの今期分
  const per = a.month > 0 ? a.month : Math.floor(total / n);   // month：毎月の額を決めた資産（差は使った最後の月＝ふつうは決算の10月で合わせる。v0.14.2）
  let left = y.dep;
  ms.forEach((m, i) => {
    const v = i === n - 1 ? Math.min(Math.max(total - per * (n - 1), 0), left) : Math.min(per, left);
    if (v > 0) out.set(m, v);
    left -= v;
  });
  return out;
}

// ---------- 償却の仕訳 ----------
const lastDay = (ym) => { const [y, m] = ym.split('-').map(Number); return ym + '-' + String(new Date(y, m, 0).getDate()).padStart(2, '0'); };
const depId = (ym) => 'dep-' + ym;
// 作るべき仕訳（記帳開始の月から、今月まで）
function wantedDepJournals() {
  const out = new Map();
  const start = F.START_DATE.slice(0, 7), now = today().slice(0, 7);
  const tax = (mList('taxes').find((t) => t.name === '対象外') || {}).id || '';   // 償却は消費税の対象外（v0.14.3）
  const fys = new Set();
  for (let fy = F.fiscalYear(F.START_DATE); fy <= F.fiscalYear(today()); fy++) fys.add(fy);
  for (const fy of fys) {
    for (const ym of monthsOf(fy)) {
      if (ym < start || ym > now) continue;
      const lines = [];
      for (const a of assetList()) {
        const v = monthlyDep(a, fy).get(ym);
        if (!v) continue;
        const memo = '減価償却費 ' + a.name;
        lines.push({ side: 'dr', account: a.exp || accIdByName(DEP_EXP), ...(a.dept ? { dept: a.dept } : {}), ...(tax ? { tax } : {}), amount: v, memo });
        lines.push({ side: 'cr', account: a.account, ...(tax ? { tax } : {}), amount: v, memo });
      }
      if (lines.length) out.set(depId(ym), { id: depId(ym), date: lastDay(ym), lines, stmts: [], src: DEP_SRC });
    }
  }
  return out;
}
// 今の仕訳と台帳がずれていれば { put, del } を返す（ずれが無ければ null）
function depChanges() {
  const want = wantedDepJournals();
  const have = allJournals().filter((j) => j.src === DEP_SRC);
  const key = (j) => JSON.stringify([j.date, j.lines.map((l) => [l.side, l.account, l.dept || '', l.tax || '', l.amount, l.memo || ''])]);
  const now = new Date().toISOString();
  const put = [], del = [];
  for (const [id, w] of want) {
    const h = have.find((j) => j.id === id);
    if (h && key(h) === key(w)) continue;
    put.push({ ...w, at: h ? h.at : now, upd: now });
  }
  for (const h of have) if (!want.has(h.id)) del.push(h.id);
  return put.length || del.length ? { put, del } : null;
}
// 台帳を保存するとき（list を渡す）・開いたとき（list なし）に、償却の仕訳を合わせる
async function syncDepreciation(list, message) {
  const prev = assetsF.data;
  if (list) assetsF.data = { assets: list };
  const ch = depChanges();
  if (!list && !ch) return true;
  const data = assetsF.data;
  const extra = list ? [{ path: ASSETS_PATH, text: jsonText(data), base: assetsF.sha, set: (s) => { assetsF = { data, sha: s }; } }] : [];
  const ok = await saveOrReload(() => saveBatch({ put: ch ? ch.put : [], del: ch ? ch.del : [], extra }, message));
  if (!ok && list) assetsF.data = prev;
  return ok;
}
// 画面を開いたとき：月が変わっていたら、今月の償却の仕訳を足す
async function depOnOpen() {
  if (!assetList().length || !depChanges()) return;
  const ok = await syncDepreciation(null, '減価償却の仕訳を台帳に合わせる（自動）');
  if (ok) { yearCache.clear(); renderAll(); }
}

// ---------- 画面 ----------
function faYears() {
  const ys = new Set([F.fiscalYear(today())]);
  for (let y = F.fiscalYear(F.START_DATE); y <= F.fiscalYear(today()) + 1; y++) ys.add(y);
  return [...ys].sort();
}
function renderAssets() {
  const ys = faYears();
  if (!faState.fy || !ys.includes(faState.fy)) faState.fy = F.fiscalYear(today());
  const fy = faState.fy;
  $('fa-fy').innerHTML = ys.map((y) => '<option value="' + y + '"' + (y === fy ? ' selected' : '') + '>' + y + '年10月期</option>').join('');
  $('fa-msg').innerHTML = faState.msg;
  const list = assetList();
  if (!list.length) { $('fa-list').innerHTML = '<p class="muted">固定資産はまだありません。「＋ 資産を足す」から入れてください。</p>'; $('fa-sum').textContent = ''; return; }
  const rows = list.map((a) => ({ a, y: assetYear(a, fy) })).filter((r) => r.y && !r.y.gone);
  const tot = rows.reduce((s, r) => ({ open: s.open + r.y.open, dep: s.dep + r.y.dep, close: s.close + r.y.close }), { open: 0, dep: 0, close: 0 });
  $('fa-sum').textContent = rows.length + '件　期首の帳簿価額 ' + yen(tot.open) + '円・今期の償却 ' + yen(tot.dep) + '円（月におよそ ' + yen(Math.round(tot.dep / 12)) + '円）・期末 ' + yen(tot.close) + '円';
  const byAcc = (r) => (accById(r.a.account) || {}).name || '';
  rows.sort((p, q) => byAcc(p).localeCompare(byAcc(q), 'ja') || p.a.name.localeCompare(q.a.name, 'ja'));
  $('fa-list').innerHTML = '<table class="rows fa"><thead><tr><th>名前</th><th>科目</th><th>部門</th><th>償却</th><th>使い始め</th><th class="num">取得価額</th><th class="num">耐用年数</th><th class="num">期首の帳簿価額</th><th class="num">今期の償却</th><th class="num">期末の帳簿価額</th></tr></thead><tbody>'
    + rows.map(({ a, y }) => '<tr class="tap" data-fa="' + a.id + '"><td class="name">' + esc(a.name) + (a.removed ? '<div class="muted">除却・売却 ' + ymd(a.removed) + '</div>' : '') + '</td>'
      + '<td class="nw">' + esc(byAcc({ a })) + '</td><td>' + esc((deptById(a.dept) || {}).name || '') + '</td><td class="nw">' + esc(METHOD_LABEL[a.method] || '') + '</td>'
      + '<td class="nw">' + ymd(a.start || a.acq) + '</td><td class="num">' + yen(a.cost) + '</td><td class="num">' + (a.method === 'straight' ? a.life + '年' : '') + '</td>'
      + '<td class="num">' + yen(y.open) + '</td><td class="num">' + yen(y.dep) + '</td><td class="num">' + yen(y.close) + '</td></tr>').join('')
    + '<tr class="total"><td colspan="7">合計</td><td class="num">' + yen(tot.open) + '</td><td class="num">' + yen(tot.dep) + '</td><td class="num">' + yen(tot.close) + '</td></tr></tbody></table>';
}

// 入力の小窓
let faEd = null;
const RATE = (life) => (life > 0 ? Math.round(1000 / life) / 1000 : 0);   // 定額法の償却率（耐用年数から。小数3けた）
function openAsset(id) {
  const a = assetList().find((x) => x.id === id);
  const fy = F.fiscalYear(today());
  faEd = a ? { ...a } : { id: null, name: '', account: accIdByName('建物'), dept: '', method: 'straight', cost: '', acq: today(), start: today(), life: 4, rate: RATE(4), exp: accIdByName(DEP_EXP), removed: '', memo: '' };
  const accOpts = (sel, cats) => mList('accounts').filter((x) => !x.unused && cats(x)).map((x) => '<option value="' + x.id + '"' + (x.id === sel ? ' selected' : '') + '>' + esc(x.name) + '</option>').join('');
  const deps = mList('departments').filter((d) => !d.unused);
  const y = a ? assetYear(a, fy) : null;
  $('fa-form').innerHTML = '<h2>' + (a ? '固定資産' : '固定資産を足す') + '</h2>'
    + '<label>名前<input id="fe-name" value="' + esc(faEd.name) + '"></label>'
    + '<label>科目<select id="fe-account">' + accOpts(faEd.account, (x) => /固定資産/.test(x.cat)) + '</select></label>'
    + '<label>部門<select id="fe-dept"><option value="">（部門なし）</option>' + deps.map((d) => '<option value="' + d.id + '"' + (d.id === faEd.dept ? ' selected' : '') + '>' + esc(deptLabel(d)) + '</option>').join('') + '</select></label>'
    + '<label>償却<select id="fe-method">' + Object.entries(METHOD_LABEL).map(([k, v]) => '<option value="' + k + '"' + (k === faEd.method ? ' selected' : '') + '>' + v + '</option>').join('') + '</select></label>'
    + '<label>取得日<input id="fe-acq" type="date" value="' + esc(faEd.acq) + '"></label>'
    + '<label>使い始めた日<input id="fe-start" type="date" value="' + esc(faEd.start || faEd.acq) + '"></label>'
    + '<label>取得価額（円）<input id="fe-cost" inputmode="numeric" value="' + esc(String(faEd.cost)) + '"></label>'
    + '<label>耐用年数<input id="fe-life" inputmode="numeric" value="' + esc(String(faEd.life || '')) + '"></label>'
    + '<label>償却率<input id="fe-rate" inputmode="decimal" value="' + esc(String(faEd.rate || '')) + '"></label>'
    + '<label>償却費の科目<select id="fe-exp">' + accOpts(faEd.exp, (x) => /償却/.test(x.name)) + '</select></label>'
    + '<label>除却・売却した日<input id="fe-removed" type="date" value="' + esc(faEd.removed || '') + '"></label>'
    + '<label>メモ<input id="fe-memo" value="' + esc(faEd.memo || '') + '"></label>'
    + (a && a.from ? '<p class="muted">' + a.from + '年10月期の期首の帳簿価額 ' + yen(a.open) + '円（マネーフォワードから）をもとに計算しています。' + (y ? '今期の償却 ' + yen(y.dep) + '円。' : '') + '</p>' : '')
    + '<p class="muted">除却・売却した日を入れると、その月から償却を0円にします（前の月までは償却します）。帳簿から外す仕訳（売却益・除却損）は「仕訳入力」で入れてください。</p>'
    + '<p id="fe-error" class="ng"></p>'
    + '<div class="row"><button type="button" id="fe-save" class="primary">保存</button><button type="button" id="fe-cancel">やめる</button>'
    + (a ? '<button type="button" id="fe-del" class="danger">この資産を消す</button>' : '') + '</div>';
  $('fe-life').addEventListener('input', () => { const l = Number($('fe-life').value); if (l > 0) $('fe-rate').value = RATE(l); });
  $('fe-acq').addEventListener('change', () => { if (!a && !$('fe-start').dataset.touched) $('fe-start').value = $('fe-acq').value; });
  $('fe-start').addEventListener('change', () => { $('fe-start').dataset.touched = '1'; });
  $('fe-save').addEventListener('click', () => { if ($('busy').hidden) saveAsset(); });
  $('fe-cancel').addEventListener('click', () => $('fa-dialog').close());
  if (a) $('fe-del').addEventListener('click', () => { if ($('busy').hidden) deleteAsset(); });
  $('fa-dialog').showModal();
}
function readAssetForm() {
  const v = (id) => $(id).value.trim();
  const o = {
    ...faEd, name: v('fe-name'), account: v('fe-account'), dept: v('fe-dept'), method: v('fe-method'), acq: v('fe-acq'), start: v('fe-start') || v('fe-acq'),
    cost: Number(v('fe-cost').replace(/[,，円]/g, '')), life: Number(v('fe-life')) || 0, rate: Number(v('fe-rate')) || 0, exp: v('fe-exp'), removed: v('fe-removed'), memo: v('fe-memo'),
  };
  if (!o.name) return [null, '名前を入れてください'];
  if (!o.acq) return [null, '取得日を入れてください'];
  if (!(Number.isInteger(o.cost) && o.cost > 0)) return [null, '取得価額は1円以上の整数で入れてください'];
  if (o.method === 'straight' && !(o.rate > 0 && o.rate <= 1)) return [null, '償却率を入れてください（耐用年数を入れると自動で入ります）'];
  if (o.removed && o.removed < o.acq) return [null, '除却・売却した日が取得日より前です'];
  // 取得価額や日付を変えたときは、マネーフォワードの期首の値ではなく、取得価額から計算し直す（確かめるのは保存のとき）
  if (faEd.from && (o.cost !== faEd.cost || o.start !== faEd.start || o.rate !== faEd.rate || o.method !== faEd.method)) {
    delete o.from; delete o.open; delete o.month;
  }
  for (const k of ['removed', 'memo']) if (!o[k]) delete o[k];
  return [o, ''];
}
// 償却額が変わるかを見る。変わるなら確認の文を返す（名前・メモ・部門などだけの変更なら ''）
function depDiff(old, o) {
  const fy = F.fiscalYear(today());
  const dep = (a, y) => (a ? (assetYear(a, y) || { dep: 0 }).dep : 0);
  const months = (a) => (a ? JSON.stringify([...monthlyDep(a, fy)]) : '[]');
  let later = false;
  for (let y = fy + 1; y <= fy + 60; y++) if (dep(old, y) !== dep(o, y)) { later = true; break; }
  const now = dep(old, fy) !== dep(o, fy) || months(old) !== months(o);
  if (!now && !later) return '';
  const lines = ['償却が変わります。'];
  if (now) lines.push('今期（' + fy + '年10月期）の償却：' + yen(dep(old, fy)) + '円 → ' + yen(dep(o, fy)) + '円');
  if (later) lines.push('来期より先の償却も変わります。');
  if (old && old.from && !o.from) lines.push('マネーフォワードから持ってきた期首の帳簿価額は使わず、取得価額から計算し直します。');
  return lines.join('\n');
}
async function saveAsset() {
  const [o, err] = readAssetForm();
  $('fe-error').textContent = err;
  if (!o) return;
  const old = assetList().find((x) => x.id === o.id) || null;
  const why = depDiff(old, o);
  if (why && !confirm(why + '\n\n保存しますか？（償却の仕訳も合わせて作り直します）')) return;
  const list = assetList().map((x) => ({ ...x }));
  if (o.id) list[list.findIndex((x) => x.id === o.id)] = o;
  else { o.id = nextId('F', list, 3); list.push(o); }
  const ok = await syncDepreciation(list, '固定資産を' + (faEd.id ? '直す: ' : '足す: ') + o.name);
  if (!ok) return;
  $('fa-dialog').close();
  faState.msg = '<span class="ok">' + esc(o.name) + ' を保存しました。' + (why ? '償却の仕訳も合わせました。' : '') + '</span>';
  yearCache.clear();
  renderAll();
}
async function deleteAsset() {
  if (!confirm('「' + faEd.name + '」を台帳から消しますか？\nこの資産の償却の仕訳もなくなります。売却・除却なら、消さずに「除却・売却した日」を入れてください。')) return;
  const ok = await syncDepreciation(assetList().filter((x) => x.id !== faEd.id), '固定資産を消す: ' + faEd.name);
  if (!ok) return;
  $('fa-dialog').close();
  faState.msg = '<span class="ok">' + esc(faEd.name) + ' を消しました。</span>';
  yearCache.clear();
  renderAll();
}
function setupAssets() {
  $('fa-fy').addEventListener('change', (e) => { faState.fy = Number(e.target.value); faState.msg = ''; renderAssets(); });
  $('fa-new').addEventListener('click', () => { if ($('busy').hidden && hasMasters()) openAsset(null); });
  $('fa-list').addEventListener('click', (e) => { const b = e.target.closest('[data-fa]'); if (b && $('busy').hidden) openAsset(b.dataset.fa); });
  // 小窓の外（暗いところ）を押したら閉じる。押し始めと離したところが両方とも外のときだけ
  const dlg = $('fa-dialog');
  const outside = (e) => { const r = dlg.getBoundingClientRect(); return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom; };
  let downOut = false;
  dlg.addEventListener('pointerdown', (e) => { downOut = e.target === dlg && outside(e); });
  dlg.addEventListener('click', (e) => { if (downOut && e.target === dlg && outside(e) && $('busy').hidden) dlg.close(); downOut = false; });
}

// ---------- マネーフォワードの固定資産台帳から入れる（はじめの1回） ----------
// rows: [名前, 科目名, MFの償却方法, 取得価額, 取得日, 使い始めた日, 耐用年数, 償却率, 期首の帳簿価額]（from 年度の期首）
// 部門は名前の先頭の番号（「05.」など）で、空き家再生事業の物件の部門に合わせる
function assetsFromMF(rows, from) {
  const deps = mList('departments');
  const deptOf = (name) => {
    const m = /^([\d.]+?)\.(?=\D)/.exec(name);
    if (!m) return '';
    const hit = deps.filter((d) => d.name.startsWith(m[1] + '.') && !/^\d/.test(d.name.slice(m[1].length + 1)));
    return hit.length === 1 ? hit[0].id : '';
  };
  const meth = { straight_line: 'straight', not_depreciation: 'none', all_depreciation: 'done' };
  const list = [];
  for (const r of rows) {
    const [name, acc, m, cost, acq, start, life, rate, open] = r;
    const o = { id: nextId('F', list, 3), name, account: accIdByName(acc), dept: deptOf(name), method: meth[m] || 'none', cost: Number(cost), acq, start: start || acq, life: Number(life) || 0, rate: Number(rate) || 0, from, open: Number(open), exp: accIdByName(DEP_EXP) };
    list.push(o);
  }
  return list;
}
