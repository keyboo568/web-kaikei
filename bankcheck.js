'use strict';
// 預金残高の確認表（v0.9.0、2026-12-09 代表者指示「前月末の整合チェック」）
// 月を選ぶと、銀行ごとに 帳簿の月末残高・銀行CSVの月末残高・差額 を並べる。開いたときは前月末

// 前月（'YYYY-MM'）
function prevMonth() {
  const t = today();
  let y = Number(t.slice(0, 4)), m = Number(t.slice(5, 7)) - 1;
  if (m === 0) { y -= 1; m = 12; }
  return y + '-' + String(m).padStart(2, '0');
}
const ymText = (ym) => Number(ym.slice(0, 4)) + '年' + Number(ym.slice(5)) + '月末';
const monthEnd = (ym) => { const [y, m] = ym.split('-').map(Number); return ym + '-' + String(new Date(y, m, 0).getDate()).padStart(2, '0'); };

// 銀行CSVの、その日までの最後の残高
// 同じ日に何件もあるときは、残高のつながり（前の残高＋金額＝次の残高）で最後の1件を決める
function bankBalanceAt(id, end) {
  const rows = allRows().filter((r) => r.account === id && r.date <= end);
  const withBal = rows.filter((r) => r.balance != null);
  const last = rows.reduce((d, r) => (r.date > d ? r.date : d), '');
  if (!withBal.length) return { rows: rows.length, last, balance: null };
  const day = withBal.reduce((d, r) => (r.date > d ? r.date : d), '');
  const same = withBal.filter((r) => r.date === day);
  const ends = same.filter((r) => !same.some((s) => s !== r && s.balance - s.amount === r.balance));
  const c = ends.length ? ends : same, pick = c[c.length - 1];
  return { rows: rows.length, last, balance: pick.balance };
}

function bankCheckRows(fy, ym) {
  const d = yearData(fy), i = d.cols.indexOf(ym), end = monthEnd(ym);
  const L = linksF.data.links || {};
  const book = (acc, sub) => { const r = d.bs.find((x) => x.acc === acc && x.sub === (sub || '')); return r ? r.close[i] : 0; };
  const out = [], used = new Set(), accs = new Set();
  for (const a of F.ACCOUNTS.filter((x) => x.kind === 'bank')) {
    const ln = L[a.id];
    const b = bankBalanceAt(a.id, end);
    const unj = allRows().filter((r) => r.account === a.id && r.date <= end && !r.journalized && !r.ignored).length;
    const row = { name: a.name + (a.last4[0] ? '（…' + a.last4[0] + '）' : ''), bank: b.balance, last: b.last, unj, book: null, note: '' };
    if (ln) { row.book = book(ln.account, ln.sub); used.add(ln.account + '|' + (ln.sub || '')); accs.add(ln.account); }
    else row.note = '口座と科目が未設定';
    if (!b.rows) row.note = row.note || '明細なし';
    else if (b.balance == null) row.note = row.note || 'CSVに残高なし';
    out.push(row);
  }
  // 取り込む口座に結びついていない預金の小科目（残高があるものだけ）
  for (const r of d.bs) {
    if (!accs.has(r.acc) || used.has(r.acc + '|' + r.sub) || !r.close[i]) continue;
    out.push({ name: accName(r.acc) + '／' + subName(r.acc, r.sub), book: r.close[i], bank: null, last: '', unj: 0, note: '取り込む口座ではない' });
  }
  return out;
}

function bankCheckTable(fy, ym, head) {
  const rows = bankCheckRows(fy, ym);
  const mStart = ym + '-01';
  let h = '<table class="rtable btable"><thead>' + (head || '') + '<tr><th class="rname">銀行</th><th class="num">帳簿の残高</th><th class="num">銀行の残高</th><th class="num">差額</th><th>最後の明細</th><th class="num">未仕訳</th><th>判定</th></tr></thead><tbody>';
  for (const r of rows) {
    const diff = r.book != null && r.bank != null ? r.book - r.bank : null;
    const old = r.last && r.last < mStart;   // その月の明細が1件も無い（取り込み漏れかもしれない）
    const judge = diff == null ? r.note : diff === 0 ? '一致' : '差額あり';
    const cls = diff ? ' bad' : diff === 0 && !old ? ' good' : '';
    h += '<tr class="acc' + cls + '"><th class="rname">' + esc(r.name) + '</th>'
      + '<td class="num">' + (r.book == null ? '' : yen(r.book)) + '</td>'
      + '<td class="num">' + (r.bank == null ? '' : yen(r.bank)) + '</td>'
      + '<td class="num">' + (diff == null ? '' : yen(diff)) + '</td>'
      + '<td class="' + (old ? 'warn' : '') + '">' + (r.last ? esc(r.last.replace(/-/g, '/')) : '') + '</td>'
      + '<td class="num">' + (r.unj ? r.unj + '件' : '') + '</td>'
      + '<td>' + esc(judge) + '</td></tr>';
  }
  return h + '</tbody></table>';
}

function renderBankCheck() {
  const box = $('report');
  $('r-part').hidden = true;
  $('r-dept').closest('label').hidden = true;
  $('r-acc').closest('label').hidden = true;
  $('r-sub').closest('label').hidden = true;
  $('r-month').closest('label').hidden = false;
  $('r-pdf-all').hidden = true;
  $('r-pdf').textContent = 'この表をPDF';
  box.classList.remove('wide');
  const fy = rState.fy, d = yearData(fy);
  const months = d.cols.slice(0, 12);
  if (!months.includes(rState.month)) rState.month = months.includes(prevMonth()) ? prevMonth() : months[0];
  $('r-month').innerHTML = months.map((m) => '<option value="' + m + '"' + (m === rState.month ? ' selected' : '') + '>' + Number(m.slice(5)) + '月末</option>').join('');
  if (d.past) {
    $('r-note').textContent = '';
    box.innerHTML = '<p class="muted">' + fy + '年10月期はMFから移した年度で、銀行の明細を取り込んでいないので出せません。</p>';
    return;
  }
  $('r-note').textContent = '差額＝帳簿の残高−銀行の残高。銀行の残高は、取り込んだCSVのその月末までの最後の残高です。'
    + '未仕訳はその月末までの明細のうち仕訳がまだの件数で、差額の多くはこれが原因です。最後の明細が黄色の銀行は、その月の明細が1件も無いので取り込み漏れがないか確かめてください。';
  box.innerHTML = '<h3 class="ltitle">' + esc(ymText(rState.month)) + '</h3>' + bankCheckTable(fy, rState.month);
}

function pdfBankCheck() {
  const fy = rState.fy;
  if (yearData(fy).past) return;
  const ym = rState.month;
  const head = printHead(7, '預金残高確認表', ymText(ym), fy);
  printPages([{ html: bankCheckTable(fy, ym, head).replace('rtable btable', 'rtable btable ptable') }]);
}

function setupBankCheck() {
  $('r-month').addEventListener('change', (e) => { rState.month = e.target.value; renderReport(); });
}
