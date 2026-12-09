'use strict';
// 分析タブ（v0.10.0・v0.10.2）
// 売上トレンド：直近12か月の「移動年計」（その月までの12か月の売上合計）・月の売上・前年同月、部門別
// 数字は試算表と同じ yearData（過去の期はMFから移した月別の数字、今期からは仕訳）を使う
// 売上 ＝ 区分が「売上高」の科目。決算整理仕訳（「決算」の列）の売上は、その期の10月に入れる

const aState = { end: '', dept: '' };

// 月を足し引きする（'2026-10', -1 → '2026-09'）
function addMonth(ym, n) {
  const [y, m] = ym.split('-').map(Number);
  const t = y * 12 + (m - 1) + n;
  return Math.floor(t / 12) + '-' + String((t % 12) + 1).padStart(2, '0');
}
const ymShort = (ym) => ym.slice(2, 4) + '/' + ym.slice(5);   // '25/11'

// 月ごとの売上：{ has: 数字のある月, byDept: 部門 → (月 → 金額) }
function salesData() {
  const has = new Set(), byDept = new Map();
  for (const fy of reportYears()) {
    const d = yearData(fy);
    const months = d.cols.slice(0, 12);
    for (const m of months) has.add(m);
    for (const r of d.pl) {
      const a = accById(r.acc);
      if (!a || a.cat !== '売上高') continue;
      const dep = r.dept || '';
      if (!byDept.has(dep)) byDept.set(dep, new Map());
      const mm = byDept.get(dep);
      r.v.forEach((x, i) => { if (x) { const m = months[Math.min(i, 11)]; mm.set(m, (mm.get(m) || 0) + x); } });
    }
  }
  return { has, byDept };
}
// 部門の絞り込み（'' は全部門、'__none' は部門なし。親を選ぶと下の部門もふくむ）
function salesOf(data, sel) {
  const ok = deptMatch(sel);
  const out = new Map();
  for (const [dep, mm] of data.byDept) {
    if (!ok(dep)) continue;
    for (const [m, v] of mm) out.set(m, (out.get(m) || 0) + v);
  }
  return out;
}
// end の月までの12か月（古い順）と、それぞれの値・前年同月・移動年計・前年の移動年計
function trendOf(data, mm, end, n = 12) {
  const val = (m) => (data.has.has(m) ? mm.get(m) || 0 : null);
  const mat = (m) => {   // 移動年計：m までの12か月の合計（12か月そろわなければ出さない）
    let s = 0;
    for (let i = 0; i < 12; i++) { const v = val(addMonth(m, -i)); if (v == null) return null; s += v; }
    return s;
  };
  const months = [];
  for (let i = n - 1; i >= 0; i--) months.push(addMonth(end, -i));
  return months.map((m) => ({ m, v: val(m), pv: val(addMonth(m, -12)), mat: mat(m), pmat: mat(addMonth(m, -12)) }));
}

// ---------- 表示の小物 ----------
const man = (n) => (n == null ? '' : n === 0 ? '0' : (n < 0 ? '−' : '') + Math.round(Math.abs(n) / 10000).toLocaleString('ja-JP') + '万');
function rate(now, prev) {
  if (now == null || prev == null || !prev) return null;
  return (now - prev) / Math.abs(prev);
}
const rateText = (r) => (r == null ? '' : Math.abs(r) < 0.0005 ? '0.0%' : (r > 0 ? '+' : '−') + (Math.round(Math.abs(r) * 1000) / 10).toFixed(1) + '%');
const upDown = (x) => (x == null || x === 0 ? '' : x > 0 ? ' up' : ' down');
const diffText = (a, b) => (a == null || b == null ? '' : (a - b > 0 ? '+' : '') + yen(a - b));

// 目盛り（きりのいい数字で4〜6本）
function niceTicks(lo, hi) {
  if (hi === lo) { hi = lo + 1; }
  const raw = (hi - lo) / 4, p = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((k) => k * p).find((s) => s >= raw);
  const a = Math.floor(lo / step) * step, b = Math.ceil(hi / step) * step;
  const t = [];
  for (let x = a; x <= b + step / 2; x += step) t.push(x);
  return t;
}

// 折れ線（移動年計。縦の目盛りは0から始めない：動きを見る図のため）
// 移動年計が出る最初の月から「どの月まで」までを1本につなげ、横にスクロールして過去も見られる。最初は一番右（v0.10.1）
// 縦の目盛りは左に固定し、見えている月の数字に合わせて付け直す（昔の大きな数字で今の動きがつぶれないように）
// 表の12か月は薄く色を付ける
// v0.10.2：前年の線をやめた。下に部門別（上の段の部門ごとに色を変えた線）を足し、2つの図は横のスクロールをそろえる
const MAT = { H: 266, T: 14, B: 44, STEP: 52, PADL: 22, PADR: 24, AX: 62 };
const lineCharts = new Map();   // 図のid → { months, series: [{ name, cls, vals }], tip(i), key }
function lineChart(id, months, series, tip, label) {
  lineCharts.set(id, { months, series, tip, key: '' });
  const W = MAT.PADL + MAT.STEP * (months.length - 1) + MAT.PADR;
  return '<div class="a-scrollwrap"><svg class="a-axis" id="' + id + '-axis" width="' + MAT.AX + '" height="' + MAT.H + '" viewBox="0 0 ' + MAT.AX + ' ' + MAT.H + '" aria-hidden="true"></svg>'
    + '<div class="a-scroll" id="' + id + '-scroll" data-chart="' + id + '"><svg id="' + id + '" width="' + W + '" height="' + MAT.H + '" viewBox="0 0 ' + W + ' ' + MAT.H + '" role="img" aria-label="' + label + '"></svg></div></div>';
}
function drawLine(id) {
  const c = lineCharts.get(id), sc = $(id + '-scroll');
  if (!c || !sc) return;
  const { months, series } = c, { H, T, B, STEP, PADL, AX } = MAT;
  const x = (i) => PADL + i * STEP;
  // 見えている月（少し外も入れる）の数字で縦の目盛りを決める
  const i0 = Math.max(0, Math.floor((sc.scrollLeft - PADL) / STEP)), i1 = Math.min(months.length - 1, Math.ceil((sc.scrollLeft + sc.clientWidth - PADL) / STEP));
  const vals = series.flatMap((sr) => sr.vals.slice(i0, i1 + 1)).filter((v) => v != null);
  if (!vals.length) return;
  const ticks = niceTicks(Math.min(...vals), Math.max(...vals));
  const key = ticks.join(',');
  if (key === c.key) return;
  c.key = key;
  const lo = ticks[0], hi = ticks[ticks.length - 1];
  const y = (v) => T + ((hi - v) * (H - T - B)) / (hi - lo || 1);
  $(id + '-axis').innerHTML = ticks.map((t) => '<text x="' + (AX - 6) + '" y="' + (y(t) + 4) + '" text-anchor="end">' + man(t) + '</text>').join('');
  const W = Number($(id).getAttribute('width'));
  let s = '';
  if (months.length >= 12) s += '<rect class="band" x="' + (x(months.length - 12) - STEP / 2) + '" y="' + T + '" width="' + STEP * 12 + '" height="' + (H - T - B) + '"/>';
  for (const t of ticks) s += '<line class="grid" x1="0" x2="' + W + '" y1="' + y(t) + '" y2="' + y(t) + '"/>';
  months.forEach((m, i) => {
    // 期の始まり（11月）に区切りの線と、月の下に期の名前
    if (m.endsWith('-11')) s += '<line class="grid" x1="' + (x(i) - STEP / 2) + '" x2="' + (x(i) - STEP / 2) + '" y1="' + T + '" y2="' + H + '"/><text x="' + (x(i) - STEP / 2 + 4) + '" y="' + (H - 6) + '">' + (Number(m.slice(0, 4)) + 1) + '年10月期</text>';
    s += '<text x="' + x(i) + '" y="' + (H - 24) + '" text-anchor="middle">' + ymShort(m) + '</text>';
  });
  const r = series.length > 1 ? 3 : 4;
  for (const sr of series) {
    const pts = sr.vals.map((v, i) => (v == null ? null : [x(i), y(v)]));
    let d = '', on = false;
    for (const q of pts) { if (!q) { on = false; continue; } d += (on ? 'L' : 'M') + q[0].toFixed(1) + ' ' + q[1].toFixed(1); on = true; }
    s += '<path class="ln ' + sr.cls + '" d="' + d + '" stroke-width="2"/>';
    pts.forEach((q) => { if (q) s += '<circle class="' + sr.cls + '" cx="' + q[0] + '" cy="' + q[1].toFixed(1) + '" r="' + r + '"/>'; });
  }
  // なぞると数字（月ごとの縦の帯）
  months.forEach((m, i) => {
    s += '<rect class="hit" x="' + (x(i) - STEP / 2) + '" y="' + T + '" width="' + STEP + '" height="' + (H - T - B) + '" fill="transparent"><title>' + esc(c.tip(i)) + '</title></rect>';
  });
  $(id).innerHTML = s;
}
// 最初は一番右。どちらかを動かすと、もう一方も同じ位置に動かす
function setupLineScroll() {
  const scs = [...document.querySelectorAll('#analysis .a-scroll[data-chart]')];
  for (const sc of scs) { sc.scrollLeft = sc.scrollWidth; drawLine(sc.dataset.chart); }
  for (const sc of scs) {
    let wait = false;
    sc.addEventListener('scroll', () => {
      // こちらが動かした分（もう一方からの合わせ）は送り返さない
      if (sc.dataset.sync != null && Math.abs(sc.scrollLeft - Number(sc.dataset.sync)) <= 1) delete sc.dataset.sync;
      else for (const o of scs) if (o !== sc && Math.abs(o.scrollLeft - sc.scrollLeft) > 1) { o.dataset.sync = sc.scrollLeft; o.scrollLeft = sc.scrollLeft; }
      if (wait) return;
      wait = true;
      setTimeout(() => { wait = false; drawLine(sc.dataset.chart); }, 60);
    });
  }
}

// 棒（月の売上。今年と前年同月を並べる。縦の目盛りは0から）
function monthChart(tr) {
  const W = 720, H = 250, L = 64, R = 12, T = 14, B = 28;
  const vals = tr.flatMap((p) => [p.v, p.pv]).filter((x) => x != null);
  if (!vals.length) return '<p class="muted">数字がありません。</p>';
  const ticks = niceTicks(Math.min(0, ...vals), Math.max(0, ...vals));
  const lo = ticks[0], hi = ticks[ticks.length - 1];
  const y = (v) => T + ((hi - v) * (H - T - B)) / (hi - lo || 1);
  const band = (W - L - R) / 12, bw = Math.min(18, (band - 10) / 2);
  let s = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="月の売上と前年同月">';
  for (const t of ticks) s += '<line class="grid" x1="' + L + '" x2="' + (W - R) + '" y1="' + y(t) + '" y2="' + y(t) + '"/><text x="' + (L - 6) + '" y="' + (y(t) + 4) + '" text-anchor="end">' + man(t) + '</text>';
  const bar = (cx, v, cls) => {
    if (v == null || v === 0) return '';
    const y0 = y(0), y1 = y(v), top = Math.min(y0, y1), h = Math.abs(y1 - y0), r = Math.min(4, h / 2, bw / 2);
    // 先だけ角を丸める（根元は0の線にそろえる）
    if (v > 0) return '<path class="' + cls + '" d="M' + cx + ' ' + y0 + 'V' + (top + r) + 'Q' + cx + ' ' + top + ' ' + (cx + r) + ' ' + top + 'H' + (cx + bw - r) + 'Q' + (cx + bw) + ' ' + top + ' ' + (cx + bw) + ' ' + (top + r) + 'V' + y0 + 'Z"/>';
    return '<rect class="' + cls + '" x="' + cx + '" y="' + top + '" width="' + bw + '" height="' + h + '"/>';
  };
  tr.forEach((p, i) => {
    const c = L + band * i + band / 2;
    s += bar(c - bw - 1, p.pv, 's2') + bar(c + 1, p.v, 's1');
    s += '<text x="' + c + '" y="' + (H - 8) + '" text-anchor="middle">' + ymShort(p.m) + '</text>';
    s += '<rect class="hit" x="' + (c - band / 2) + '" y="' + T + '" width="' + band + '" height="' + (H - T - B) + '" fill="transparent"><title>' + p.m.replace('-', '年') + '月\n今年 ' + yen(p.v) + '円\n前年同月 ' + yen(p.pv) + '円' + (rate(p.v, p.pv) != null ? '\n前年比 ' + rateText(rate(p.v, p.pv)) : '') + '</title></rect>';
  });
  if (lo < 0) s += '<line class="grid" x1="' + L + '" x2="' + (W - R) + '" y1="' + y(0) + '" y2="' + y(0) + '" style="stroke: var(--muted)"/>';
  return s + '</svg>';
}

// 月ごとの表（月の売上・前年同月・増減・前年比・移動年計・移動年計の前年比）
function trendTable(tr) {
  const row = (label, f, cls) => '<tr><td class="rname">' + label + '</td>' + tr.map((p) => { const [t, c] = f(p); return '<td class="num' + (c || '') + '">' + t + '</td>'; }).join('') + '</tr>';
  return '<div class="r-scroll"><table class="rtable atable"><thead><tr><th class="rname"></th>' + tr.map((p) => '<th class="num">' + p.m.replace('-', '/') + '</th>').join('') + '</tr></thead><tbody>'
    + row('月の売上', (p) => [yen(p.v)])
    + row('前年同月', (p) => [yen(p.pv)])
    + row('増減', (p) => [diffText(p.v, p.pv), upDown(p.v == null || p.pv == null ? null : p.v - p.pv)])
    + row('前年同月比', (p) => [rateText(rate(p.v, p.pv)), upDown(rate(p.v, p.pv))])
    + row('<b>移動年計</b>', (p) => ['<b>' + yen(p.mat) + '</b>'])
    + row('前年の移動年計', (p) => [yen(p.pmat)])
    + row('移動年計の前年比', (p) => [rateText(rate(p.mat, p.pmat)), upDown(rate(p.mat, p.pmat))])
    + '</tbody></table></div>';
}

// 小さな折れ線（部門の表の「動き」）
function spark(tr) {
  const v = tr.map((p) => p.mat);
  const ok = v.filter((x) => x != null);
  if (ok.length < 2) return '';
  // 小さな動きが大きく見えないよう、縦の幅は少なくとも金額の3割にする
  const mid = (Math.min(...ok) + Math.max(...ok)) / 2, half = Math.max((Math.max(...ok) - Math.min(...ok)) / 2, Math.abs(mid) * 0.15);
  const lo = mid - half, hi = mid + half, W = 96, H = 22;
  const pts = v.map((x, i) => (x == null ? null : (i * (W - 4)) / 11 + 2 + ',' + (H - 3 - ((x - lo) * (H - 6)) / (hi - lo || 1)).toFixed(1))).filter(Boolean);
  return '<svg width="' + W + '" height="' + H + '" aria-hidden="true"><polyline points="' + pts.join(' ') + '"/></svg>';
}

// 部門別の表：直近12か月・前の12か月・増減・増減率・移動年計の動き。親の部門は下の部門の合計、大きい順
function deptTable(data, end) {
  const deps = mList('departments');
  const tops = deps.filter((d) => !d.parent);
  const line = (id, name, cls) => {
    const tr = trendOf(data, salesOf(data, id), end), last = tr[11];
    if (!last.mat && !last.pmat) return null;
    return {
      mat: last.mat || 0, html: '<tr class="tap ' + cls + (aState.dept === id ? ' on' : '') + '" data-dept="' + esc(id) + '"><td class="rname">' + esc(name) + '</td><td>' + spark(tr) + '</td>'
        + '<td class="num">' + yen(last.mat) + '</td><td class="num">' + yen(last.pmat) + '</td>'
        + '<td class="num' + upDown(last.mat == null || last.pmat == null ? null : last.mat - last.pmat) + '">' + diffText(last.mat, last.pmat) + '</td>'
        + '<td class="num' + upDown(rate(last.mat, last.pmat)) + '">' + rateText(rate(last.mat, last.pmat)) + '</td></tr>',
    };
  };
  // 上の段の部門だけ（下の部門の分もふくめた合計）。大きい順（v0.10.1）
  const blocks = tops.map((t) => line(t.id, t.name, '')).filter(Boolean);
  const none = line('__none', '部門なし', '');
  if (none) blocks.push(none);
  blocks.sort((a, b) => b.mat - a.mat);
  const all = line('', '全部門', 'parent');
  return '<h3>部門別（' + ymText(end) + 'までの12か月）</h3><p class="muted">上の段の部門ごとです（下の部門の分もふくめた合計）。行を押すと、上の図と表がその部門になります。物件ごとは上の「部門」で選べます。</p>'
    + '<div class="r-scroll"><table class="rtable atable"><thead><tr><th class="rname">部門</th><th>移動年計の動き</th><th class="num">直近12か月</th><th class="num">前の12か月</th><th class="num">増減</th><th class="num">増減率</th></tr></thead><tbody>'
    + (all ? all.html : '') + blocks.map((b) => b.html).join('') + '</tbody></table></div>';
}

function renderAnalysis() {
  if ($('tab-analysis').hidden) return;
  const box = $('analysis');
  if (!reportReady()) {
    box.innerHTML = '<p class="muted">読み込んでいます…</p>';
    ensureReportData().then(() => { if (reportReady()) renderAnalysis(); });
    return;
  }
  yearCache.clear();
  const data = salesData();
  const months = [...data.has].sort();
  if (!months.length) { box.innerHTML = '<p class="muted">まだ数字がありません。</p>'; $('a-note').textContent = ''; return; }
  // 最初は、売上が入っている最後の月（今月より先は出さない）
  const now = today().slice(0, 7);
  const total = salesOf(data, '');
  const withSales = months.filter((m) => m <= now && total.get(m));
  if (!aState.end || !months.includes(aState.end)) aState.end = withSales.length ? withSales[withSales.length - 1] : months[months.length - 1];
  $('a-end').innerHTML = months.filter((m) => m <= now || m === aState.end).reverse().map((m) => '<option value="' + m + '"' + (m === aState.end ? ' selected' : '') + '>' + ymText(m) + 'まで</option>').join('');
  const deps = mList('departments').filter((d) => !d.unused);
  $('a-dept').innerHTML = '<option value="">全部門（合計）</option><option value="__none"' + (aState.dept === '__none' ? ' selected' : '') + '>部門なし</option>'
    + deps.map((d) => '<option value="' + esc(d.id) + '"' + (aState.dept === d.id ? ' selected' : '') + '>' + (d.parent ? '　' : '') + esc(d.name) + (deps.some((x) => x.parent === d.id) ? '（下の部門もふくむ）' : '') + '</option>').join('');

  const mm = salesOf(data, aState.dept);
  const tr = trendOf(data, mm, aState.end), last = tr[11];
  const first = [...data.has].sort()[0];
  const span = (Number(aState.end.slice(0, 4)) - Number(first.slice(0, 4))) * 12 + Number(aState.end.slice(5)) - Number(first.slice(5)) + 1;
  const long = trendOf(data, mm, aState.end, Math.max(12, span));
  const dname = aState.dept === '' ? '全部門' : aState.dept === '__none' ? '部門なし' : (deptById(aState.dept) || {}).name || aState.dept;
  const r = rate(last.mat, last.pmat);
  let h = '<p class="a-head"><b>' + esc(dname) + '</b>　' + ymText(aState.end) + 'までの12か月の売上 <b>' + yen(last.mat) + '円</b>'
    + (last.pmat != null ? '（前の12か月 ' + yen(last.pmat) + '円、<span class="' + (r == null ? '' : r >= 0 ? 'ok' : 'ng') + '">' + rateText(r) + '</span>）' : '') + '</p>';
  // 部門別の移動年計：上の段の部門ごと（下の部門の分もふくむ）と部門なし（v0.10.2）
  const start = long.findIndex((p) => p.mat != null);
  let charts = '<p class="muted">移動年計を出すには、12か月分の数字が要ります。</p>', deptChart = '';
  if (start >= 0) {
    const ms = long.slice(start).map((p) => p.m), lg = long.slice(start);
    const tip1 = (i) => ms[i].replace('-', '年') + '月までの12か月\n' + yen(lg[i].mat) + '円' + (rate(lg[i].mat, lg[i].pmat) != null ? '\n前年比 ' + rateText(rate(lg[i].mat, lg[i].pmat)) : '');
    charts = lineChart('a-mat', ms, [{ name: dname, cls: 's1', vals: lg.map((p) => p.mat) }], tip1, '移動年計の推移');
    const list = mList('departments').filter((d) => !d.parent).map((d) => ({ id: d.id, name: d.name })).concat([{ id: '__none', name: '部門なし' }]);
    // 売上のある部門だけを、部門マスタの順に並べて色を付ける。8色まで。それより多いときは、8つ目からを「その他」にまとめる
    const has = list.map((d) => ({ name: d.name, vals: trendOf(data, salesOf(data, d.id), aState.end, long.length).slice(start).map((p) => p.mat) })).filter((d) => d.vals.some((v) => v));
    const ser = [];
    let other = null;
    has.forEach((d, k) => {
      if (has.length <= 8 || k < 7) ser.push({ name: d.name, cls: 'c' + (k + 1), vals: d.vals });
      else other = other ? other.map((v, i) => (v == null ? null : v + (d.vals[i] || 0))) : d.vals;
    });
    if (other) ser.push({ name: 'その他', cls: 'c8', vals: other });
    const tip2 = (i) => ms[i].replace('-', '年') + '月までの12か月' + ser.map((sr) => '\n' + sr.name + ' ' + yen(sr.vals[i]) + '円').join('');
    deptChart = '<div class="a-chart"><h3>部門別の移動年計（上の段の部門ごと）</h3><div class="legend">' + ser.map((sr) => '<span><i class="' + sr.cls + '"></i>' + esc(sr.name) + '</span>').join('') + '</div>'
      + (ser.length ? lineChart('a-matd', ms, ser, tip2, '部門別の移動年計の推移') : '<p class="muted">数字がありません。</p>') + '</div>';
  }
  h += '<div class="a-charts"><div class="a-col">'
    + '<div class="a-chart"><h3>移動年計（その月までの12か月の売上合計）：' + esc(dname) + '</h3>' + charts + '</div>'
    + deptChart + '</div><div class="a-col">'
    + '<div class="a-chart"><h3>月の売上と前年同月</h3><div class="legend"><span><i class="s1"></i>今年</span><span><i class="s2"></i>前年同月</span></div>' + monthChart(tr) + '</div>'
    + '</div></div>';
  h += trendTable(tr);
  h += deptTable(data, aState.end);
  box.innerHTML = h;
  setupLineScroll();
  $('a-note').textContent = '売上は区分が「売上高」の科目の合計です（税込経理の期は税込）。決算整理仕訳の売上は、その期の10月に入れています。2026年10月期まではMFから移した数字です。グラフは点をなぞると数字が出ます。';
}

function setupAnalysis() {
  $('a-end').addEventListener('change', (e) => { aState.end = e.target.value; renderAnalysis(); });
  $('a-dept').addEventListener('change', (e) => { aState.dept = e.target.value; renderAnalysis(); });
  $('analysis').addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-dept]');
    if (!tr) return;
    aState.dept = tr.dataset.dept;
    renderAnalysis();
    $('tab-analysis').scrollIntoView({ behavior: 'smooth' });
  });
}
