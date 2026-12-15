// WEB会計 — 銀行・カードのCSVの形を見分けて、1行ずつの明細に直す
// ブラウザでもNode（試験用）でも動くように書いている
(function (root) {
  'use strict';

  // 記帳の開始日（これより前の明細は前の期なので取り込まない）
  const START_DATE = '2026-11-01';

  // 取り込む口座・カード（設計書「5. 明細の取り込み元」）
  const ACCOUNTS = [
    { id: 'kyotobank', name: '京都銀行', kind: 'bank', last4: ['7975'] },
    { id: 'kyoshin', name: '京都信用金庫', kind: 'bank', last4: ['7327'] },
    { id: 'chushin', name: '京都中央信用金庫', kind: 'bank', last4: ['8748'] },
    { id: 'docomo', name: 'ドコモSMTBネット銀行', kind: 'bank', last4: ['7074'] },
    { id: 'trunk', name: '三井住友銀行 Trunk', kind: 'bank', last4: ['9341'] },
    { id: 'rakuten', name: '楽天銀行', kind: 'bank', last4: ['4801'] },
    { id: 'orico', name: 'オリコ', kind: 'card', last4: ['7007'] },
    { id: 'jcb', name: 'JCB', kind: 'card', last4: ['2005', '3078'] },
    { id: 'smcc', name: '三井住友カード', kind: 'card', last4: [] },
  ];
  function accountByLast4(last4) {
    return ACCOUNTS.find((a) => a.last4.includes(last4)) || null;
  }
  function accountById(id) {
    return ACCOUNTS.find((a) => a.id === id) || null;
  }

  // ---------- 文字コード ----------
  function decode(buf) {
    let text, enc;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
      enc = 'UTF-8';
    } catch {
      text = new TextDecoder('shift_jis').decode(buf);
      enc = 'Shift_JIS';
    }
    return { text: text.replace(/^﻿/, ''), enc };
  }

  // ---------- CSV（"…" の中の改行・カンマにも対応） ----------
  function parseCSV(text) {
    const rows = [];
    let row = [], field = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; } else q = false;
        } else field += c;
      } else if (c === '"') q = true;
      else if (c === ',') { row.push(field); field = ''; }
      else if (c === '\r') { /* 次の \n で行を切る */ }
      else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
      else field += c;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows;
  }
  const blank = (r) => !r || r.every((v) => String(v).trim() === '');

  // ---------- 値の読み方 ----------
  // "\4,725" "1,390" "-450000" "\-2,040" → 数値。空・"-" は null
  function num(v) {
    if (v == null) return null;
    const s = String(v).replace(/[\\¥￥,\s円]/g, '').trim();
    if (s === '' || s === '-') return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  // "2026年11月05日" "2026年9月30日" "2026/10/02" "20260918" → "2026-11-05"
  function date(v) {
    const s = String(v || '').trim();
    let m = /^(\d{4})年(\d{1,2})月(\d{1,2})日$/.exec(s)
      || /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(s)
      || /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s)
      || /^(\d{4})(\d{2})(\d{2})$/.exec(s);
    if (!m) return null;
    return m[1] + '-' + m[2].padStart(2, '0') + '-' + m[3].padStart(2, '0');
  }
  const last4Of = (s) => { const m = /(\d{4})\D*$/.exec(String(s || '')); return m ? m[1] : ''; };
  const clean = (s) => String(s == null ? '' : s).trim();

  // ---------- 形ごとの読み方 ----------
  // dedupe：重複の見分け方（設計書 決定21）
  //   number  … 口座・日付・番号
  //   balance … 口座・日付・金額・残高
  //   desc    … 口座・日付・金額・摘要（＋件数）
  const FORMATS = [
    {
      id: 'shinkin', label: '京都銀行・京都信用金庫・京都中央信用金庫の形', dedupe: 'number',
      detect: (rows) => rows[0] && rows[0][0] === '照会口座' && rows[0][1] === '番号' && rows[0].length >= 13,
      read(rows) {
        const out = [];
        for (const r of rows.slice(1)) {
          if (blank(r)) continue;
          const inAmt = num(r[5]) || 0, outAmt = num(r[4]) || 0;
          out.push({
            last4: last4Of(r[0]), date: date(r[2]), number: clean(r[1]),
            amount: inAmt - outAmt, balance: num(r[7]),
            desc: clean(r[12]), kind: clean(r[8]),
            partner: [clean(r[10]), clean(r[11])].filter(Boolean).join(' '),
          });
        }
        return { rows: out };
      },
    },
    {
      id: 'rakuten', label: '楽天銀行の形', dedupe: 'balance',
      detect: (rows) => rows[0] && rows[0].join(',') === '取引日,入出金(円),残高(円),入出金先内容',
      read(rows) {
        const out = [];
        for (const r of rows.slice(1)) {
          if (blank(r)) continue;
          out.push({ last4: '4801', date: date(r[0]), amount: num(r[1]), balance: num(r[2]), desc: clean(r[3]) });
        }
        return { rows: out };
      },
    },
    {
      id: 'orico', label: 'オリコの形（確定後の請求）', dedupe: 'desc',
      detect: (rows) => rows[0] && rows[0][0] === 'ご契約番号',
      read(rows) {
        const last4 = last4Of(rows[0][1]);
        const find = (k) => rows.find((r) => r[0] === k);
        const payDate = date((find('お支払日') || [])[1]);
        const total = num((find('ご請求総額') || [])[1]);
        const h = rows.findIndex((r) => r[0] === 'ご利用日' && r[1] === 'ご利用先など');
        const out = [];
        let sumBilled = 0;
        if (h >= 0) {
          for (const r of rows.slice(h + 1)) {
            if (blank(r)) continue;
            const billed = num(r[12]);
            if (billed != null) sumBilled += billed;
            out.push({ last4, date: date(r[0]), amount: num(r[8]), desc: clean(r[1]), payDate, billed });
          }
        }
        return { rows: out, payDate, total, sumBilled };
      },
    },
    {
      id: 'jcb', label: 'JCBの形（確定後の請求）', dedupe: 'desc',
      detect: (rows) => rows.some((r) => r[0] === 'ご利用者' && r[2] === 'ご利用日'),
      read(rows) {
        const find = (k) => rows.find((r) => clean(r[2]) === k);
        const payDate = date((find('今回のお支払日') || [])[3]);
        const total = num((find('今回のお支払金額合計(￥)') || [])[3]);
        const h = rows.findIndex((r) => r[0] === 'ご利用者' && r[2] === 'ご利用日');
        const out = [];
        let sumBilled = 0;
        for (const r of rows.slice(h + 1)) {
          if (blank(r) || r.length < 9) continue;
          const billed = num(r[8]);
          if (billed != null) sumBilled += billed;
          out.push({
            last4: last4Of(String(r[0]).split(/\s|　/)[0]), date: date(r[2]), amount: num(r[4]),
            desc: clean(r[3]), payDate, billed, memo: clean(r[10]).replace(/\s*\n\s*/g, ' '),
          });
        }
        return { rows: out, payDate, total, sumBilled };
      },
    },
  ];

  // ---------- オリコの確定前（Webの「ご利用明細」の画面を貼り付けた文字。v0.12.0・決定22） ----------
  // 画面からのコピーの仕方で、形が2つある（v0.12.2）
  //   A：1件が1行「* 2026年11月5日1回ＮＩＮＴＥＮＤＯ　ＳＴＯＲＥ7,980円」
  //   B：1項目が1行「2026年12月5日」「1回」「マツクデリバリ－」「3,130円」
  // どちらも、海外の利用は国名・外貨・換算レートの行が続き（memo に入れる）、QUICPayは「ＱＵＩＣＰａｙ利用分」「ＱＰ／ローソン」の2行（利用先は2行をつなぐ）。
  // 最後の「〜円」が利用金額。「ご利用金額」の見出しより前（「2026年12月10日現在」など）は読まない
  const PASTE_ORICO = { id: 'orico_pre', label: 'オリコの形（未確定・画面の貼り付け）', dedupe: 'fuzzy', pre: true };
  const ORICO_DATE = /^\*?\s*(\d{4}年\d{1,2}月\d{1,2}日)(.*)$/;
  const PAYCOUNT = /^(\d+回|リボ|ボーナス[^\s\d]*)/;
  // 確定のCSV（1行目が「ご契約番号,」）も同じ言葉と日付を含むので、貼り付けとは見なさない（v0.14.6）
  const isOricoPaste = (text) => !/^\uFEFF?\s*ご契約番号,/.test(text) && /ご利用先など/.test(text) && /支払回数/.test(text) && /^\*?\s*\d{4}年\d{1,2}月\d{1,2}日/m.test(text);
  function readOricoPaste(text) {
    let lines = text.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    const h = lines.findIndex((l) => l === 'ご利用金額');
    if (h >= 0) lines = lines.slice(h + 1);
    const out = [];
    let cur = null;
    const finish = () => {
      if (!cur) return;
      let pieces = cur.pieces.map((x) => x.trim()).filter(Boolean);
      if (pieces.length) pieces[0] = pieces[0].replace(PAYCOUNT, '').trim();
      pieces = pieces.filter(Boolean);
      let amount = null;
      // 利用金額は「〜円」で終わるいちばん後ろの行。そのあとの行（ページ番号の「1」など）は捨てる（v0.12.3）
      const last = pieces.map((x) => /(-?[0-9][0-9,]*)円$/.test(x)).lastIndexOf(true);
      if (last >= 0) {
        const m = /(-?[0-9][0-9,]*)円$/.exec(pieces[last]);
        amount = num(m[1]);
        pieces = pieces.slice(0, last + 1);
        pieces[last] = pieces[last].slice(0, m.index).trim();
      }
      pieces = pieces.filter(Boolean);
      // 海外の利用（国名・換算レート）の行は memo に。ほかの続きの行（QUICPayの店名など）は利用先につなぐ
      const fi = pieces.findIndex((x, i) => i > 0 && /換算|UNITED|[A-Z]{3,}\s+[0-9.,]+$/.test(x));
      const descParts = fi > 0 ? pieces.slice(0, fi) : pieces;
      const memo = fi > 0 ? pieces.slice(fi).map((x) => x.replace(/[\s　]+/g, ' ')).join(' ') : '';
      out.push({ last4: ACCOUNTS.find((a) => a.id === 'orico').last4[0], date: cur.date, amount, desc: descParts.join('　'), ...(memo ? { memo } : {}) });
      cur = null;
    };
    for (const line of lines) {
      const m = ORICO_DATE.exec(line);
      if (m && (m[2].trim() === '' || PAYCOUNT.test(m[2].trim()))) { finish(); cur = { date: date(m[1]), pieces: [m[2]] }; }
      else if (/^\*\s*\S{0,3}$/.test(line)) finish();   // 「* オリコ」「* 1」など、明細でない行
      else if (cur) cur.pieces.push(line);
    }
    finish();
    return { rows: out };
  }

  // ---------- JCBの未確定（MyJCBの「ご利用明細（未確定）」の画面を貼り付けた文字。v0.12.2） ----------
  // 1件は4行：「2026/11/30」「BB-EPOCH EU ST PETER PORT」「1回払い」「9,980円」。件と件の間は空の行
  // 画面にカード番号が無いので、カード番号は入れない
  const PASTE_JCB = { id: 'jcb_pre', label: 'JCBの形（未確定・画面の貼り付け）', dedupe: 'fuzzy', pre: true };
  const isJcbPaste = (text) => /ご利用先など/.test(text) && /支払区分/.test(text) && /^\s*\d{4}\/\d{1,2}\/\d{1,2}\s*$/m.test(text);
  function readJcbPaste(text) {
    const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const out = [];
    let cur = null;
    const finish = () => {
      if (!cur) return;
      const amtIdx = cur.lines.map((l) => /^-?[0-9][0-9,]*円$/.test(l)).lastIndexOf(true);
      const amount = amtIdx >= 0 ? num(cur.lines[amtIdx]) : null;
      const rest = cur.lines.filter((l, i) => i !== amtIdx);
      const desc = rest.shift() || '';
      const kubun = rest.findIndex((l) => /払い|回払|リボ|ボーナス/.test(l));
      const pay = kubun >= 0 ? rest.splice(kubun, 1)[0] : '';
      const memo = rest.concat(pay && pay !== '1回払い' ? [pay] : []).join(' ');
      out.push({ date: cur.date, amount, desc: clean(desc), ...(memo ? { memo } : {}) });
      cur = null;
    };
    for (const line of lines) {
      if (/^\d{4}\/\d{1,2}\/\d{1,2}$/.test(line)) { finish(); cur = { date: date(line), lines: [] }; }
      else if (cur) cur.lines.push(line);
    }
    finish();
    return { rows: out, accountId: 'jcb' };
  }

  // 確定前と確定後で、同じ利用か（利用先の書き方が少し違う：海外の利用は確定後に国名・換算レートが続く、返金は確定前に【減額】が付く）
  const normDesc = (s) => String(s || '').normalize('NFKC').replace(/【減額】/g, '').replace(/[\s　]+/g, '');
  function sameDesc(a, b) {
    const x = normDesc(a), y = normDesc(b);
    if (x === y) return true;
    // 片方がもう片方に含まれていれば同じとみなす（日付と金額が同じことも見るので、取り違えは少ない。v0.12.2 で頭だけ→含むに広げた）
    return Math.min(x.length, y.length) >= 3 && (x.includes(y) || y.includes(x));
  }
  // 新しい行（news）と、取り込み済みの行（olds）を1件ずつ組にする（同じ口座の中で使う）
  //   same：日付・金額・利用先が同じ　diff：日付・利用先が同じで金額だけ違う　rest：組にならなかった新しい行　left：組にならなかった取り込み済みの行
  function matchRows(news, olds) {
    const used = new Set(), same = [], diff = [], rest = [];
    const pick = (n, ok) => olds.find((o) => !used.has(o) && o.date === n.date && sameDesc(o.desc, n.desc) && ok(o));
    const left1 = [];
    for (const n of news) {
      const o = pick(n, (x) => x.amount === n.amount);
      if (o) { used.add(o); same.push([n, o]); } else left1.push(n);
    }
    for (const n of left1) {
      const o = pick(n, (x) => x.amount !== n.amount);
      if (o) { used.add(o); diff.push([n, o]); } else rest.push(n);
    }
    return { same, diff, rest, left: olds.filter((o) => !used.has(o)) };
  }

  // 1ファイルを読む。結果：{ format, account, rows, payDate, total, sumBilled, error }
  function readFile(buf) {
    const { text, enc } = decode(buf);
    if (isOricoPaste(text)) return finishRead(enc, PASTE_ORICO, readOricoPaste(text));
    if (isJcbPaste(text)) return finishRead(enc, PASTE_JCB, readJcbPaste(text));
    const rows = parseCSV(text);
    const f = FORMATS.find((x) => x.detect(rows));
    if (!f) return { enc, error: '形が分からないCSVです（まだ登録されていない銀行・カードの形）' };
    return finishRead(enc, f, f.read(rows));
  }
  function finishRead(enc, f, res) {
    if (!res.rows.length) return { enc, format: f, error: '明細が1件も読み取れませんでした' };
    const bad = res.rows.filter((r) => !r.date || r.amount == null);
    if (bad.length) return { enc, format: f, error: '日付か金額を読めない行が ' + bad.length + ' 行あります' };
    // カード番号が無い形（JCBの未確定の画面など）は、口座だけ決めて、カード番号は空のまま（確定のCSVと照合したときに入る）
    if (res.accountId) {
      const account = accountById(res.accountId);
      for (const r of res.rows) { r.account = account.id; delete r.last4; }
      const { accountId, ...rest } = res;
      return { enc, format: f, account, ...rest };
    }
    const lasts = [...new Set(res.rows.map((r) => r.last4))];
    const accs = lasts.map(accountByLast4);
    if (accs.some((a) => !a)) {
      return { enc, format: f, error: '取り込み対象ではない口座・カードです（…' + lasts.filter((l) => !accountByLast4(l)).join('／…') + '）' };
    }
    const ids = [...new Set(accs.map((a) => a.id))];
    if (ids.length !== 1) return { enc, format: f, error: '1つのファイルに複数の口座が入っています' };
    const account = accountById(ids[0]);
    for (const r of res.rows) {
      r.account = account.id;
      if (account.kind === 'card') r.card = r.last4;
      delete r.last4;
    }
    return { enc, format: f, account, ...res };
  }

  // 会計年度（11月始まり）："2026-11-05" → 2027（2027年10月期）
  function fiscalYear(d) {
    const y = Number(d.slice(0, 4)), m = Number(d.slice(5, 7));
    return m >= 11 ? y + 1 : y;
  }

  // 重複の印
  function dupKey(rule, r) {
    const card = r.card ? r.card + '|' : '';
    if (rule === 'number' && r.number) return r.account + '|' + r.date + '|#' + r.number;
    if (rule === 'balance' && r.balance != null) return r.account + '|' + r.date + '|' + r.amount + '|$' + r.balance;
    return r.account + '|' + card + r.date + '|' + r.amount + '|' + r.desc;
  }
  // 取り込み済み（existing）と比べて、新しい行・重複・記帳開始前に分ける。
  // 同じ印が複数あるときは件数で比べる（CSVに2件・取り込み済み1件なら1件だけ新しい）
  function classify(newRows, existing, rule) {
    const count = new Map();
    for (const r of existing) {
      const k = dupKey(rule, r);
      count.set(k, (count.get(k) || 0) + 1);
    }
    const fresh = [], dup = [], before = [];
    for (const r of newRows) {
      if (r.date < START_DATE) { before.push(r); continue; }
      const k = dupKey(rule, r);
      const c = count.get(k) || 0;
      if (c > 0) { count.set(k, c - 1); dup.push(r); } else fresh.push(r);
    }
    return { fresh, dup, before };
  }

  const api = { START_DATE, ACCOUNTS, accountById, decode, parseCSV, num, date, readFile, fiscalYear, dupKey, classify, sameDesc, matchRows };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Formats = api;
})(typeof self !== 'undefined' ? self : this);
