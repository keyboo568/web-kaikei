'use strict';
// 試算表・月次推移・年度推移（v0.7.0）
// 過去の期（MFから移した年）は past/<年度>.json（科目×部門の月別。小科目なし）
// 自分で記帳する期は 期首残高（opening/<年度>.json か、前の期の期末）＋ journals/<年度>.json
// 金額の向きはMFの表と同じ（資産・費用は借方−貸方、負債・純資産・収益は貸方−借方）

const PAST_DIR = 'past';
const OPENING_DIR = 'opening';
let pastF = {};      // 年度 → past/<年度>.json の中身
let openingF = {};   // 年度 → opening/<年度>.json の中身
const reportShas = {};  // 読んだファイル → sha（変わったファイルだけ読み直す）
let reportLoading = null;

// past・opening は起動では読まず、「試算表・推移」を開いたときに同時に読む（v0.7.2）
const reportFiles = () => tree.map((t) => [t, /^(past|opening)\/(\d{4})\.json$/.exec(t.path)]).filter(([, m]) => m);
const reportReady = () => reportFiles().every(([t]) => reportShas[t.path] === t.sha);
async function loadReportData() {
  const files = reportFiles();
  const need = files.filter(([t]) => reportShas[t.path] !== t.sha);
  const texts = await Promise.all(need.map(([t]) => readBlobText(t.sha)));
  const keep = new Set(files.map(([t]) => t.path));
  for (const p of Object.keys(reportShas)) {
    if (keep.has(p)) continue;
    const m = /^(past|opening)\/(\d{4})\.json$/.exec(p);
    delete (m[1] === 'past' ? pastF : openingF)[m[2]];
    delete reportShas[p];
  }
  need.forEach(([t, m], i) => { (m[1] === 'past' ? pastF : openingF)[m[2]] = JSON.parse(texts[i]); reportShas[t.path] = t.sha; });
  yearCache.clear();
}
async function ensureReportData() {
  if (!reportLoading) {
    reportLoading = (async () => {
      busyOn('過去の数字を読み込んでいます…');
      try { await loadReportData(); }
      catch (e) { if (e instanceof AuthError) onAuthError(e); else showError(e.message); }
      finally { busyOff(); reportLoading = null; }
    })();
  }
  await reportLoading;
}

// ---------- 科目の向き・区分 ----------
const rSign = (accId) => { const a = accById(accId); return a && ['資産', '費用'].includes(groupOf(a.cat)) ? 1 : -1; };
const rIsPL = (accId) => { const a = accById(accId); return !!a && ['収益', '費用'].includes(groupOf(a.cat)); };
const retainedId = () => (mList('accounts').find((a) => a.cat === '繰越利益剰余金') || {}).id;
// 小科目の鍵：小科目があれば小科目、無くて取引先があれば取引先（p:）、どちらも無ければ ''
const subKey = (l) => (l.sub ? l.sub : l.partner ? 'p:' + l.partner : '');
function subName(accId, key) {
  if (!key) return '（小科目なし）';
  if (key.startsWith('p:')) { const p = partnerById(key.slice(2)); return '取引先：' + (p ? p.name : key.slice(2)); }
  const s = subOf(accId, key);
  return s ? s.name : key;
}

// ---------- 1年分のデータ ----------
// { fy, cols: ['YYYY-MM' ×12, '決算'], past: true/false,
//   pl: [{ acc, sub, dept, v[13] }]（期中の金額）, bs: [{ acc, sub, open, close[13] }]（月末残高。最後は決算の後）, net[13]（当期純利益の各列） }
const yearCache = new Map();
function monthsOf(fy) {
  const out = [];
  for (let i = 0; i < 12; i++) { const m = ((10 + i) % 12) + 1; out.push((m >= 11 ? fy - 1 : fy) + '-' + String(m).padStart(2, '0')); }
  return out;
}
function reportYears() {
  const ys = new Set([...Object.keys(pastF), ...Object.keys(openingF), ...Object.keys(journals)].map(Number));
  return [...ys].sort((a, b) => a - b);
}
function yearData(fy) {
  if (yearCache.has(fy)) return yearCache.get(fy);
  const months = monthsOf(fy);
  let d;
  const p = pastF[fy];
  if (p) {
    d = {
      fy, cols: months.concat('決算'), past: true,
      pl: p.pl.map((r) => ({ acc: r.account, sub: '', dept: r.dept || '', v: r.v.slice() })),
      bs: p.bs.map((r) => ({ acc: r.account, sub: '', open: r.open, close: r.v.slice() })),
    };
  } else {
    // 期首残高：opening/<年度>.json があればそれ、無ければ前の期の期末（利益は繰越利益剰余金へ）
    const open = new Map();
    const add = (acc, sub, v) => { const k = acc + '|' + sub; open.set(k, (open.get(k) || 0) + v); };
    if (openingF[fy]) {
      for (const l of openingF[fy].lines) add(l.account, subKey(l), (l.side === 'dr' ? 1 : -1) * rSign(l.account) * l.amount);
    } else if (reportYears().includes(fy - 1)) {
      const prev = yearData(fy - 1);
      for (const r of prev.bs) add(r.acc, r.sub, r.close[12]);
      const re = retainedId();
      if (re) add(re, '', prev.net.reduce((s, x) => s + x, 0));
    }
    const pl = new Map(), mv = new Map();
    for (const j of (journals[fy] && journals[fy].data.journals) || []) {
      const c = j.adjust ? 12 : months.indexOf(j.date.slice(0, 7));
      if (c < 0) continue;
      for (const l of j.lines) {
        if (!l.account || !l.amount) continue;
        const v = (l.side === 'dr' ? 1 : -1) * rSign(l.account) * l.amount, sk = subKey(l);
        if (rIsPL(l.account)) {
          const k = l.account + '|' + sk + '|' + (l.dept || '');
          if (!pl.has(k)) pl.set(k, { acc: l.account, sub: sk, dept: l.dept || '', v: Array(13).fill(0) });
          pl.get(k).v[c] += v;
        } else {
          const k = l.account + '|' + sk;
          if (!mv.has(k)) mv.set(k, Array(13).fill(0));
          mv.get(k)[c] += v;
        }
      }
    }
    const bs = [];
    for (const k of new Set([...open.keys(), ...mv.keys()])) {
      const [acc, sub] = k.split('|');
      let run = open.get(k) || 0;
      const close = (mv.get(k) || Array(13).fill(0)).map((x) => (run += x));
      bs.push({ acc, sub, open: open.get(k) || 0, close });
    }
    d = { fy, cols: months.concat('決算'), past: false, pl: [...pl.values()], bs };
  }
  // 当期純利益（収益−費用）
  d.net = Array(13).fill(0);
  for (const r of d.pl) {
    const a = accById(r.acc), s = a && groupOf(a.cat) === '収益' ? 1 : -1;
    r.v.forEach((x, i) => { d.net[i] += s * x; });
  }
  yearCache.set(fy, d);
  return d;
}

// ---------- 部門の絞り込み ----------
function deptMatch(sel) {
  if (!sel) return () => true;
  if (sel === '__none') return (d) => !d;
  const ids = new Set([sel]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const x of mList('departments')) if (x.parent && ids.has(x.parent) && !ids.has(x.id)) { ids.add(x.id); grew = true; }
  }
  return (d) => ids.has(d);
}

// ---------- 表の数字を作る ----------
const rState = { kind: 'month', fy: null, dept: '', part: 'pl', open: new Set(), acc: '', sub: undefined };   // 最初はPLの月次推移（v0.7.3）
const sum = (a) => a.reduce((s, x) => s + x, 0);

// 1年分を、表の列に直す。kind = tb（期首・増減・期末）／month（12か月＋決算＋合計）／year（1列）
function colsOf(kind, isBs, r) {
  if (isBs) {
    if (kind === 'tb') return [r.open, r.close[12] - r.open, r.close[12]];
    if (kind === 'month') return r.close.concat(null);
    return [r.close[12]];
  }
  if (kind === 'tb') return [null, sum(r.v), sum(r.v)];
  if (kind === 'month') return r.v.concat(sum(r.v));
  return [sum(r.v)];
}
// 科目ごと → { v: 列, subs: Map(小科目の鍵 → 列) }
function collect(fys, kind, isBs, dsel) {
  const width = kind === 'tb' ? 3 : kind === 'month' ? 14 : fys.length;
  const out = new Map();
  const put = (acc, sub, vals, offset) => {
    if (!out.has(acc)) out.set(acc, { v: Array(width).fill(null), subs: new Map() });
    const o = out.get(acc);
    if (!o.subs.has(sub)) o.subs.set(sub, Array(width).fill(null));
    vals.forEach((x, i) => {
      if (x == null) return;
      o.v[offset + i] = (o.v[offset + i] || 0) + x;
      o.subs.get(sub)[offset + i] = (o.subs.get(sub)[offset + i] || 0) + x;
    });
  };
  const ok = deptMatch(dsel);
  fys.forEach((fy, yi) => {
    const d = yearData(fy), off = kind === 'year' ? yi : 0;
    if (isBs) {
      for (const r of d.bs) put(r.acc, r.sub, colsOf(kind, true, r), off);
      // 繰越利益剰余金には、その時点までの当期純利益を足す（MFの表と同じ）
      const re = retainedId();
      if (re) {
        let run = 0; const cum = d.net.map((x) => (run += x));
        const v = kind === 'tb' ? [0, cum[12], cum[12]] : kind === 'month' ? cum.concat(null) : [cum[12]];
        put(re, '', v, off);
      }
    } else {
      for (const r of d.pl) if (ok(r.dept)) put(r.acc, r.sub, colsOf(kind, false, r), off);
    }
  });
  return { data: out, width };
}

// ---------- 表を描く ----------
const PL_STEPS = [
  ['売上高'], ['売上原価'], ['=', '売上総利益', [['売上高', 1], ['売上原価', -1]]],
  ['販売費及び一般管理費'], ['=', '営業利益', [['売上高', 1], ['売上原価', -1], ['販売費及び一般管理費', -1]]],
  ['営業外収益'], ['営業外費用'], ['=', '経常利益', [['売上高', 1], ['売上原価', -1], ['販売費及び一般管理費', -1], ['営業外収益', 1], ['営業外費用', -1]]],
  ['特別利益'], ['特別損失'], ['=', '税引前当期純利益', [['売上高', 1], ['売上原価', -1], ['販売費及び一般管理費', -1], ['営業外収益', 1], ['営業外費用', -1], ['特別利益', 1], ['特別損失', -1]]],
  ['法人税等'], ['=', '当期純利益', [['売上高', 1], ['売上原価', -1], ['販売費及び一般管理費', -1], ['営業外収益', 1], ['営業外費用', -1], ['特別利益', 1], ['特別損失', -1], ['法人税等', -1]]],
];
const addTo = (t, v, s) => v.forEach((x, i) => { if (x != null) t[i] = (t[i] || 0) + s * x; });
const isZero = (v) => v.every((x) => !x);

function rowHtml(cls, label, v, attrs) {
  return '<tr class="' + cls + '"' + (attrs || '') + '><th class="rname">' + label + '</th>' +
    v.map((x) => '<td class="num">' + (x == null ? '' : yen(x)) + '</td>').join('') + '</tr>';
}
function accRows(acc, o, past) {
  const a = accById(acc);
  const keys = [...o.subs.keys()].filter((k) => !isZero(o.subs.get(k)));
  const canOpen = !past && (keys.length > 1 || (keys.length === 1 && keys[0] !== ''));
  const open = canOpen && rState.open.has(acc);
  const label = (canOpen ? '<span class="tw">' + (open ? '▾' : '▸') + '</span>' : '<span class="tw"></span>') + esc(a ? a.name : acc);
  let h = rowHtml('acc' + (canOpen ? ' tap' : ''), label, o.v, canOpen ? ' data-acc="' + esc(acc) + '"' : '');
  if (open) {
    keys.sort((x, y) => (x === '' ? 1 : y === '' ? -1 : x < y ? -1 : 1));
    for (const k of keys) h += rowHtml('subrow', esc(subName(acc, k)), o.subs.get(k));
  }
  return h;
}
function sortedAccs(data, cats) {
  const order = new Map(mList('accounts').map((a, i) => [a.id, i]));
  return [...data.keys()].filter((id) => { const a = accById(id); return a && cats.includes(a.cat); })
    .sort((x, y) => order.get(x) - order.get(y));
}

function renderReport() {
  const box = $('report');
  if (!box || $('tab-report').hidden) return;
  if (!reportReady()) {
    box.innerHTML = '<p class="muted">読み込んでいます…</p>';
    ensureReportData().then(() => { if (reportReady()) renderReport(); });
    return;
  }
  yearCache.clear();   // 仕訳を保存した後も新しい数字で描く
  const years = reportYears();
  if (!years.length) { box.innerHTML = '<p class="muted">まだ数字がありません。</p>'; $('r-note').textContent = ''; return; }
  if (!rState.fy || !years.includes(rState.fy)) rState.fy = years.includes(F.fiscalYear(today())) ? F.fiscalYear(today()) : years[years.length - 1];
  // 選ぶ欄
  $('r-fy').innerHTML = years.slice().reverse().map((y) => '<option value="' + y + '"' + (y === rState.fy ? ' selected' : '') + '>' + y + '年10月期</option>').join('');
  $('r-fy').closest('label').hidden = rState.kind === 'year';
  const deps = mList('departments').filter((d) => !d.unused);
  $('r-dept').innerHTML = '<option value="">全部門（合計）</option><option value="__none"' + (rState.dept === '__none' ? ' selected' : '') + '>部門なし</option>' +
    deps.map((d) => {
      const hasKids = deps.some((x) => x.parent === d.id);
      return '<option value="' + esc(d.id) + '"' + (rState.dept === d.id ? ' selected' : '') + '>' + (d.parent ? '　' : '') + esc(d.name) + (hasKids ? '（下の部門もふくむ）' : '') + '</option>';
    }).join('');
  for (const b of document.querySelectorAll('#r-part button')) b.classList.toggle('on', b.dataset.part === rState.part);
  for (const b of document.querySelectorAll('#r-kind button')) b.classList.toggle('on', b.dataset.kind === rState.kind);
  // 総勘定元帳・補助元帳は ledger.js で描く（v0.8.0）
  if (rState.kind === 'gl' || rState.kind === 'sl') { renderLedger(); return; }
  $('r-part').hidden = false;
  $('r-dept').closest('label').hidden = false;
  $('r-acc').closest('label').hidden = true;
  $('r-sub').closest('label').hidden = true;
  $('r-pdf-all').hidden = true;
  $('r-pdf').textContent = 'この表をPDF';

  const kind = rState.kind, isBs = rState.part === 'bs';
  const fys = kind === 'year' ? years : [rState.fy];
  const notes = [];
  if (isBs && rState.dept) notes.push('貸借（BS）は部門に分けていないので、部門を選んでも全部門の数字です。');
  if (fys.some((y) => yearData(y).past)) notes.push(kind === 'year' ? '2026年10月期までは、MFから移した数字です（小科目なし）。' : 'この年度はMFから移した数字です（小科目は持っていません）。');
  if (!isBs && kind !== 'year') notes.push('「決算」の列は決算整理仕訳です。');
  if (isBs) notes.push('繰越利益剰余金には、その時点までの当期純利益をふくめています。');
  $('r-note').textContent = notes.join(' ');

  const { data, width } = collect(fys, kind, isBs, isBs ? '' : rState.dept);
  const past = fys.every((y) => yearData(y).past);
  let head;
  if (kind === 'tb') head = isBs ? ['期首残高', '期中の増減', '期末残高'] : ['', '当期の金額', ''];
  else if (kind === 'month') head = yearData(rState.fy).cols.map((c) => (c === '決算' ? '決算' : Number(c.slice(5)) + '月')).concat(isBs ? '' : '合計');
  else head = fys.map((y) => y + '年10月期');
  if (kind === 'tb' && !isBs) head = ['当期の金額'];
  const shrink = (v) => (kind === 'tb' && !isBs ? [v[1]] : v);

  let h = '<table class="rtable"><thead><tr><th class="rname">科目</th>' + head.map((x) => '<th class="num">' + esc(x) + '</th>').join('') + '</tr></thead><tbody>';
  const catTotal = (cats) => { const t = Array(width).fill(null); for (const id of sortedAccs(data, cats)) addTo(t, data.get(id).v, 1); return t; };
  const accBlock = (cats) => {
    let s = '';
    for (const id of sortedAccs(data, cats)) {
      const o = data.get(id);
      if (isZero(o.v)) continue;
      s += accRows(id, kind === 'tb' && !isBs ? { v: shrink(o.v), subs: new Map([...o.subs].map(([k, v]) => [k, shrink(v)])) } : o, past);
    }
    return s;
  };
  if (!isBs) {
    for (const st of PL_STEPS) {
      if (st[0] === '=') {
        const t = Array(width).fill(null);
        for (const [cat, s] of st[2]) addTo(t, catTotal([cat]), s);
        h += rowHtml('profit', esc(st[1]), shrink(t));
      } else {
        const body = accBlock(st);
        if (!body) continue;
        h += rowHtml('cat', esc(st[0]) + ' 合計', shrink(catTotal(st))) + body;
      }
    }
  } else {
    const total = {};
    for (const [g, cats] of CATS.filter(([g]) => ['資産', '負債', '純資産'].includes(g))) {
      total[g] = catTotal(cats);
      h += rowHtml('cat', esc(g) + 'の部 合計', total[g]) + accBlock(cats);
    }
    const t = Array(width).fill(null); addTo(t, total['負債'], 1); addTo(t, total['純資産'], 1);
    h += rowHtml('profit', '負債・純資産 合計', t);
  }
  h += '</tbody></table>';
  box.innerHTML = h;
  box.classList.toggle('wide', kind === 'month');
}

function setupReport() {
  for (const b of document.querySelectorAll('#r-kind button')) b.addEventListener('click', () => { rState.kind = b.dataset.kind; renderReport(); });
  $('r-fy').addEventListener('change', (e) => { rState.fy = Number(e.target.value); renderReport(); });
  $('r-dept').addEventListener('change', (e) => { rState.dept = e.target.value; renderReport(); });
  for (const b of document.querySelectorAll('#r-part button')) b.addEventListener('click', () => { rState.part = b.dataset.part; renderReport(); });
  $('report').addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-acc]');
    if (!tr) return;
    const id = tr.dataset.acc;
    if (rState.open.has(id)) rState.open.delete(id); else rState.open.add(id);
    renderReport();
  });
}
