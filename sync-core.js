(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.YuiSyncCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DATA_V = 15;
  const KEEP_DAYS = 400;
  const SEP = '\u0001';
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function hash36(str) {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
  }

  function recSig(record) {
    return [record.d || '', record.c || '', record.t || '', record.s || '', record.e || '', record.n || '', record.m || ''].join(SEP);
  }

  function backfillIds(list, prefix, signature) {
    const seen = Object.create(null);
    list.forEach(item => {
      if (!item || item.id) return;
      const sig = signature(item);
      const count = (seen[sig] = (seen[sig] || 0) + 1);
      item.id = prefix + hash36(count > 1 ? sig + SEP + count : sig);
    });
  }

  function emptyData() {
    return { courses: [], records: [], homeworks: [], moves: [], extras: [], tomb: [], _v: DATA_V };
  }

  function validDate(value) {
    if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
    const [year, month, day] = value.split('-').map(Number);
    if (year < 1000) return false;
    const date = new Date(year, month - 1, day);
    return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
  }

  function finiteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value);
  }

  function validUpdatedAt(value) {
    return Number.isSafeInteger(value) && value >= 0;
  }

  function hasInvalidUnicode(value) {
    if (typeof value === 'string') return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value);
    if (!value || typeof value !== 'object') return false;
    if (Array.isArray(value)) return value.some(hasInvalidUnicode);
    return Object.keys(value).some(key => hasInvalidUnicode(key) || hasInvalidUnicode(value[key]));
  }

  function validTimeRange(start, end) {
    if (typeof start !== 'string' || typeof end !== 'string' || !TIME_RE.test(start) || !TIME_RE.test(end)) return false;
    const startMinutes = Number(start.slice(0, 2)) * 60 + Number(start.slice(3));
    const endMinutes = Number(end.slice(0, 2)) * 60 + Number(end.slice(3));
    return endMinutes > startMinutes;
  }

  // ===== 課程方案（期数制・コマ数制）の純関数（v12 追加）。DOM／DB／現在時刻に依存しない =====

  function pad2(n) { return n < 10 ? '0' + n : String(n); }
  function pad4(n) { return String(n).padStart(4, '0'); }
  function daysInMonth(y, m) {
    if (m === 2) return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28;
    return [4, 6, 9, 11].includes(m) ? 30 : 31;
  }
  function ymdParts(ds) { return [Number(ds.slice(0, 4)), Number(ds.slice(5, 7)), Number(ds.slice(8, 10))]; }

  /** 月を n 加算（n は負も可）。日は min(元の日, その月の日数)。年が 1〜9999 を外れたら null */
  function addMonths(ds, n) {
    if (!validDate(ds) || !Number.isInteger(n)) return null;
    const [y, m, d] = ymdParts(ds);
    const total = y * 12 + (m - 1) + n;
    const ny = Math.floor(total / 12);
    const nm = total - ny * 12 + 1;
    if (ny < 1 || ny > 9999) return null;
    return pad4(ny) + '-' + pad2(nm) + '-' + pad2(Math.min(d, daysInMonth(ny, nm)));
  }

  /** 日数を n 加算（ローカル時間。index.html の parseYmd/ymd と同じ方式）。範囲外は null */
  function shiftDays(ds, n) {
    if (!validDate(ds) || !Number.isInteger(n)) return null;
    const [y, m, d] = ymdParts(ds);
    const date = new Date(2000, 0, 1);
    date.setFullYear(y, m - 1, d + n);
    const ny = date.getFullYear();
    if (ny < 1 || ny > 9999) return null;
    return pad4(ny) + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate());
  }

  // ===== 暦（週月制）。すべて整数の日序数（1970-01-01=0）で計算し、Date／タイムゾーン／DST に依存しない =====

  const MAX_ADJ = 200;
  const MAX_ADJ_IDX = 2400;
  const MAX_LIMS = 200;
  // 額度単位のキー：以期統計は 't<idx>'、以月統計は 't<idx>:YYYY-MM'（unitKeyAt／buildUnits と同じ形）
  const LIM_KEY_RE = /^t(0|[1-9]\d{0,3})(:\d{4}-\d{2})?$/;
  const YM_RE = /^(\d{4})-(\d{2})$/;

  /** 西暦 y-m-d（m は 1〜12）→ 日序数。proleptic グレゴリオ暦（Hinnant の days_from_civil） */
  function civilToDay(y, m, d) {
    const yy = m <= 2 ? y - 1 : y;
    const era = Math.floor(yy / 400);
    const yoe = yy - era * 400;
    const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
    const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
    return era * 146097 + doe - 719468;
  }

  /** 日序数 → [y, m, d]。年は保存可能範囲外（0 以下・10000 以上）にもなりうる */
  function dayToCivil(n) {
    const z = n + 719468;
    const era = Math.floor(z / 146097);
    const doe = z - era * 146097;
    const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
    const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
    const mp = Math.floor((5 * doy + 2) / 153);
    const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
    const m = mp < 10 ? mp + 3 : mp - 9;
    return [yoe + era * 400 + (m <= 2 ? 1 : 0), m, d];
  }

  const MIN_DAY = civilToDay(1000, 1, 1);
  const MAX_DAY = civilToDay(9999, 12, 31);
  const MAX_YM = 9999 * 12 + 11;

  /** 'YYYY-MM-DD' → 日序数。形式不正・存在しない日は null（年の下限は見ない。保存可否は validDate の役目） */
  function dayNum(ds) {
    if (typeof ds !== 'string' || !DATE_RE.test(ds)) return null;
    const [y, m, d] = ymdParts(ds);
    if (m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) return null;
    return civilToDay(y, m, d);
  }

  /** 日序数 → 'YYYY-MM-DD'。範囲外の年（10000 以上など）はそのまま桁が増えるので、呼び出し側が範囲を判断する */
  function dateOf(n) {
    const [y, m, d] = dayToCivil(n);
    return pad4(y) + '-' + pad2(m) + '-' + pad2(d);
  }

  /** 曜日（0=日〜6=土） */
  function wdOf(n) { return ((n + 4) % 7 + 7) % 7; }

  /** n を含む週の起日（週は wd 曜日始まり） */
  function weekStartDay(n, wd) { return n - ((wdOf(n) - wd + 7) % 7); }

  /** 年月の整数表現 y*12+(m-1) */
  function ymIndexOf(y, m) { return y * 12 + (m - 1); }
  function ymString(ymi) { return pad4(Math.floor(ymi / 12)) + '-' + pad2(ymi - Math.floor(ymi / 12) * 12 + 1); }
  /** 'YYYY-MM' → ymIndex。形式不正は null（年の範囲は見ない） */
  function parseYm(s) {
    const mt = typeof s === 'string' ? YM_RE.exec(s) : null;
    if (!mt) return null;
    const y = Number(mt[1]), m = Number(mt[2]);
    return m >= 1 && m <= 12 ? ymIndexOf(y, m) : null;
  }

  /** 週月 ymi の起日 ＝ その月の 1 日を含む週の起日 */
  function weekStartOfYm(ymi, wd) {
    const y = Math.floor(ymi / 12);
    return weekStartDay(civilToDay(y, ymi - y * 12 + 1, 1), wd);
  }

  /** 日 n が属する週月の ymIndex。週 [ws, ws+6] の中に 1 日があればその月、なければ ws の月 */
  function weekMonthOf(n, wd) {
    const ws = weekStartDay(n, wd);
    const a = dayToCivil(ws);
    const b = dayToCivil(ws + 6);
    return b[1] !== a[1] ? ymIndexOf(b[0], b[1]) : ymIndexOf(a[0], a[1]);
  }

  /** [a, b] に含まれる wd 曜日の数 */
  function countWd(a, b, wd) {
    const f = a + ((wd - wdOf(a) + 7) % 7);
    return f > b ? 0 : Math.floor((b - f) / 7) + 1;
  }

  // ===== 期数制（週月制／週数制）の純関数 =====
  // 公開関数は第一引数に course を取る（plan は渡さない。plan を渡すと非 term 課程として null／[] を返す）。
  // 内部では termCtx(course) で作る ctx（{plan, wd, off, starts, end}）を共有し、週数制の起日は ctx.starts に memo する

  /** 日付 ds（'YYYY-MM-DD'）が課程の停課区間（course.offs）のいずれかに含まれるか。形式不正の要素は無視する */
  function isOffDay(course, ds) {
    const offs = course && course.offs;
    if (!Array.isArray(offs) || typeof ds !== 'string') return false;
    return offs.some(r => !!r && typeof r === 'object' && typeof r.since === 'string' && typeof r.until === 'string' && r.since <= ds && ds <= r.until);
  }

  /** 停課週の起日（日序数）の Set。各停課区間 [a, b] について weekStartDay(a) から weekStartDay(b) まで 7 日ごとに加える。
   *  ＝停課区間が 1 日でも触れた週はすべて停課週（週は wd 曜日始まり）。形式不正・逆転の区間は無視する */
  const OFF_WEEK_CACHE_MAX = 64;
  const offWeekCache = new Map();
  function offWeekStarts(course, wd) {
    const offs = course && course.offs;
    if (!Array.isArray(offs)) return new Set();
    // 超長区間の展開コストを避けるため、wd と offs の内容をキーに集合を共有する（内容が変われば別キー）。返した Set は読み取り専用で扱うこと
    let key = null;
    try { key = wd + ':' + JSON.stringify(offs); } catch (e) { key = null; }
    if (key !== null && offWeekCache.has(key)) return offWeekCache.get(key);
    const set = new Set();
    offs.forEach(r => {
      if (!r || typeof r !== 'object') return;
      const a = dayNum(r.since), b = dayNum(r.until);
      if (a === null || b === null || b < a) return;
      const last = weekStartDay(b, wd);
      for (let w = weekStartDay(a, wd); w <= last; w += 7) set.add(w);
    });
    if (key !== null) {
      if (offWeekCache.size >= OFF_WEEK_CACHE_MAX) offWeekCache.clear();
      offWeekCache.set(key, set);
    }
    return set;
  }

  /** term プランとして最低限成立していれば plan、そうでなければ null（厳密な検証は validateTermPlan）。by='weeks' も受け付ける */
  function termPlanOf(course) {
    const plan = course && course.plan;
    if (!plan || plan.kind !== 'term') return null;
    if (!Number.isInteger(plan.wd) || plan.wd < 0 || plan.wd > 6) return null;
    if (plan.adj !== undefined && !Array.isArray(plan.adj)) return null;
    if (plan.by === 'weeks') {
      if (!Number.isInteger(plan.weeks) || plan.weeks < 1 || plan.weeks > 52 || dayNum(plan.start) === null) return null;
      return plan;
    }
    if (!Number.isInteger(plan.months) || plan.months < 1 || plan.months > 12 || parseYm(plan.from) === null) return null;
    return plan;
  }

  /** 第 k 期の自動起日（日序数。保存可能範囲外もありうる）。週月制専用 */
  function gridStartDay(plan, k) {
    return weekStartOfYm(parseYm(plan.from) + k * plan.months, plan.wd);
  }

  /** adj から第 k 期の上書き起日（日序数）。adj は idx 昇順前提の二分探索。なければ null */
  function adjStartOf(plan, k) {
    const adj = plan.adj;
    if (!Array.isArray(adj)) return null;
    let lo = 0, hi = adj.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const item = adj[mid];
      const idx = item && item.idx;
      if (idx === k) return dayNum(item.since);
      if (idx < k) lo = mid + 1; else hi = mid - 1;
    }
    return null;
  }

  /** 週月制の第 k 期の起日（日序数）。adj 優先、なければ自動。k<0 または保存可能範囲外は null */
  function monthTermStart(plan, k) {
    if (!Number.isInteger(k) || k < 0) return null;
    const adjusted = adjStartOf(plan, k);
    const n = adjusted !== null ? adjusted : gridStartDay(plan, k);
    return n < MIN_DAY || n > MAX_DAY ? null : n;
  }

  /** plan.lims（額度単位ごとの手動上限 [{k, n}]）を Map(k → n) にする。形の崩れた項目は無視（厳密な検証は validateTermPlan） */
  function limMapOf(plan) {
    const map = new Map();
    const lims = plan && plan.lims;
    if (!Array.isArray(lims)) return map;
    lims.forEach(item => {
      if (item && typeof item === 'object' && typeof item.k === 'string' && Number.isInteger(item.n) && item.n >= 0 && item.n <= 99) map.set(item.k, item.n);
    });
    return map;
  }

  /** 内部 ctx を plan と offs から作る。off＝停課週起日の Set（週数制のみ）、starts＝算出済みの起日列（只向前に伸びる）、end＝これ以降の起日が範囲外、
   *  lims＝額度単位ごとの手動上限（キー → 上限） */
  function termCtxOf(plan, offsSource) {
    const off = plan.by === 'weeks' ? offWeekStarts({ offs: offsSource }, plan.wd) : new Set();
    return { plan, wd: plan.wd, off, starts: [], end: false, lims: limMapOf(plan) };
  }

  /** 内部 ctx。非 term 課程は null */
  function termCtx(course) {
    const plan = termPlanOf(course);
    return plan ? termCtxOf(plan, course.offs) : null;
  }

  /** 週数制：起日 prev の期の「次の期の起日」。prev から 1 週ずつ進み、非停課週を plan.weeks 個数えた週 w の翌週（w+7）。
   *  期末に緊接する停課週は数えず、次の期に含まれる。MAX_DAY を越えたら MAX_DAY+1 以上を返す */
  function nextWeeksStart(ctx, prev) {
    const need = ctx.plan.weeks;
    let cnt = 0;
    for (let w = prev; w <= MAX_DAY; w += 7) {
      if (ctx.off.has(w)) continue;
      cnt++;
      if (cnt >= need) return w + 7;
    }
    return MAX_DAY + 1;
  }

  /** 第 k 期の起日（日序数）。k<0 または保存可能範囲外は null。
   *  週数制は s(0)=start、s(k+1)=s(k) から非停課週を weeks 個数えた次週。adj(k) は s(k) を上書きし、後続はそこから再び歩く。
   *  起日が MAX_DAY を越えたら ctx.end を立て、以降はすべて null */
  function ctxStart(ctx, k) {
    if (!Number.isInteger(k) || k < 0) return null;
    const plan = ctx.plan;
    if (plan.by !== 'weeks') return monthTermStart(plan, k);
    while (ctx.starts.length <= k) {
      if (ctx.end) return null;
      const i = ctx.starts.length;
      const adjusted = adjStartOf(plan, i);
      let n;
      if (adjusted !== null) n = adjusted;
      else if (i === 0) n = dayNum(plan.start);
      else n = nextWeeksStart(ctx, ctx.starts[i - 1]);
      if (n === null || n < MIN_DAY || n > MAX_DAY) { ctx.end = true; return null; }
      ctx.starts.push(n);
    }
    return ctx.starts[k];
  }

  function termStart(course, k) {
    const ctx = termCtx(course);
    return ctx ? ctxStart(ctx, k) : null;
  }

  function dayArg(value) { return typeof value === 'string' ? dayNum(value) : value; }

  /** 日 n（日序数）が属する期の idx。首期より前は -1。
   *  週月制は上界付きの二分探索（null は +∞ 扱い）。週数制は算出済みの前綴を二分探索し、足りなければ起日 > n か end まで向前に歩く */
  function ctxIdxAt(ctx, n) {
    if (!Number.isInteger(n)) return -1;
    const plan = ctx.plan;
    const s0 = ctxStart(ctx, 0);
    if (s0 === null || n < s0) return -1;
    if (plan.by === 'weeks') {
      const starts = ctx.starts;
      let lo = 0, hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= n) lo = mid; else hi = mid - 1;
      }
      if (lo < starts.length - 1) return lo;
      let last = lo;
      while (true) {
        const s = ctxStart(ctx, starts.length);
        if (s === null || s > n) break;
        last = starts.length - 1;
      }
      return last;
    }
    let maxAdj = -1;
    (plan.adj || []).forEach(item => { if (item && Number.isInteger(item.idx) && item.idx > maxAdj) maxAdj = item.idx; });
    let hi = Math.max(Math.floor((MAX_YM - parseYm(plan.from)) / plan.months), maxAdj, 0) + 1;
    let lo = 0;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      const s = ctxStart(ctx, mid);
      if (s !== null && s <= n) lo = mid; else hi = mid - 1;
    }
    return lo;
  }

  function termIdxAt(course, date) {
    const ctx = termCtx(course);
    return ctx ? ctxIdxAt(ctx, dayArg(date)) : -1;
  }

  /** 週数制：[s, u]（日序数）に起日が入る停課週の起日（日序数）の昇順配列。週月制・停課なしは [] */
  function offWeekDaysIn(ctx, s, u) {
    const out = [];
    if (ctx.plan.by !== 'weeks' || !ctx.off.size) return out;
    for (let w = s; w <= u; w += 7) if (ctx.off.has(w)) out.push(w);
    return out;
  }

  /** 手動上限（plan.lims）があれば unit の limit を差し替え、manual:true と auto（自動算出の上限）を付ける。無ければそのまま返す */
  function withManualLimit(ctx, unit) {
    if (!ctx.lims.has(unit.key)) return unit;
    unit.auto = unit.limit;
    unit.limit = ctx.lims.get(unit.key);
    unit.manual = true;
    return unit;
  }

  /** 区間 [s, u]（日序数）の額度単位。quota:'term' は期全体で 1 つ、'month' は「週月 ∩ 期」の非空区間ごと。
   *  weeks は期の有効週数（停課週を除く）。上限＝limit＋max(0, 週数−基準週数)（基準＝週数制は plan.weeks／週月制は 4×months／month 段は 4）。
   *  plan.lims に同じキーの手動上限があればそれを優先する（withManualLimit） */
  function buildUnits(ctx, idx, s, u, weeks) {
    const plan = ctx.plan;
    if (plan.quota !== 'month') {
      const base = plan.by === 'weeks' ? plan.weeks : 4 * plan.months;
      return [withManualLimit(ctx, { key: 't' + idx, kind: 'term', ym: null, since: dateOf(s), until: dateOf(u), weeks, limit: plan.limit + Math.max(0, weeks - base) })];
    }
    const units = [];
    const last = weekMonthOf(u, plan.wd);
    for (let ym = weekMonthOf(s, plan.wd); ym <= last; ym++) {
      const us = Math.max(s, weekStartOfYm(ym, plan.wd));
      const ue = Math.min(u, weekStartOfYm(ym + 1, plan.wd) - 1);
      if (us > ue) continue;
      const w = countWd(us, ue, plan.wd) - offWeekDaysIn(ctx, us, ue).length;
      units.push(withManualLimit(ctx, { key: 't' + idx + ':' + ymString(ym), kind: 'month', ym: ymString(ym), since: dateOf(us), until: dateOf(ue), weeks: w, limit: plan.limit + Math.max(0, w - 4) }));
    }
    return units;
  }

  /** 第 k 期 {idx, since, until, weeks, calWeeks, offWeeks, units, limit}。起日が算出不能なら null。迄日は次期起日の前日、次期が算出不能なら 9999-12-31。
   *  calWeeks＝日曆週数（countWd）、offWeeks＝期内の停課週の起日（'YYYY-MM-DD'）の配列、weeks＝calWeeks−offWeeks.length（有効週数）。週月制は calWeeks==weeks、offWeeks=[] */
  function ctxTermByIdx(ctx, k) {
    const s = ctxStart(ctx, k);
    if (s === null) return null;
    const next = ctxStart(ctx, k + 1);
    const u = next !== null ? next - 1 : MAX_DAY;
    const calWeeks = countWd(s, u, ctx.wd);
    const offDays = offWeekDaysIn(ctx, s, u);
    const weeks = calWeeks - offDays.length;
    const units = buildUnits(ctx, k, s, u, weeks);
    return { idx: k, since: dateOf(s), until: dateOf(u), weeks, calWeeks, offWeeks: offDays.map(dateOf), units, limit: units.reduce((sum, x) => sum + x.limit, 0) };
  }

  function termByIdx(course, k) {
    const ctx = termCtx(course);
    return ctx ? ctxTermByIdx(ctx, k) : null;
  }

  /** 日 n が属する額度単位のキー（期外は null）。unit オブジェクトを組み立てずに済む軽量版 */
  function unitKeyAt(ctx, n) {
    const idx = ctxIdxAt(ctx, n);
    if (idx < 0) return null;
    return ctx.plan.quota === 'month' ? 't' + idx + ':' + ymString(weekMonthOf(n, ctx.wd)) : 't' + idx;
  }

  /** 日 n が属する {term, unit}。期外（首期より前）は null */
  function ctxUnitAt(ctx, n) {
    const idx = ctxIdxAt(ctx, n);
    if (idx < 0) return null;
    const term = ctxTermByIdx(ctx, idx);
    if (!term) return null;
    const key = unitKeyAt(ctx, n);
    const unit = term.units.find(x => x.key === key);
    return unit ? { term, unit } : null;
  }

  function termUnitAt(course, date) {
    const ctx = termCtx(course);
    return ctx ? ctxUnitAt(ctx, dayArg(date)) : null;
  }

  /** 先頭の期から upTo（日付）を含む期までの一覧。非 term／upTo が首期より前は [] */
  function termList(course, upTo) {
    const ctx = termCtx(course);
    if (!ctx) return [];
    const last = ctxIdxAt(ctx, dayArg(upTo));
    const out = [];
    for (let i = 0; i <= last; i++) {
      const term = ctxTermByIdx(ctx, i);
      if (!term) break;
      out.push(term);
    }
    return out;
  }

  /** date が属する期、なければ null */
  function termAt(course, date) {
    const ctx = termCtx(course);
    if (!ctx) return null;
    const idx = ctxIdxAt(ctx, dayArg(date));
    return idx < 0 ? null : ctxTermByIdx(ctx, idx);
  }

  /** 課程 cid の調課を occ の連鎖（'m:' + 親 id）でまとめる。親が無い孤児ノードも単独で 1 チェーン */
  function moveChains(moves, cid) {
    const list = (moves || []).filter(m => m && m.cid === cid);
    const ids = new Set(list.map(m => m.id));
    const childOf = new Map();
    list.forEach(m => {
      if (typeof m.occ === 'string' && m.occ.startsWith('m:')) {
        const pid = m.occ.slice(2);
        if (!childOf.has(pid)) childOf.set(pid, m);
      }
    });
    const seen = new Set();
    const chains = [];
    const build = root => {
      const nodes = [];
      let cur = root;
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        nodes.push(cur);
        cur = childOf.get(cur.id);
      }
      const tail = nodes[nodes.length - 1];
      chains.push({ root, tail, origin: root.origin || root.from, nodes });
    };
    const isChild = m => typeof m.occ === 'string' && m.occ.startsWith('m:');
    list.filter(m => !isChild(m)).forEach(build);
    list.filter(m => isChild(m) && !ids.has(m.occ.slice(2))).forEach(m => { if (!seen.has(m.id)) build(m); });
    list.forEach(m => { if (!seen.has(m.id)) build(m); }); // 同一親に複数の子がある場合・循環の残り
    return chains;
  }

  /** 結算済みチェーンの tail id 集合。tail の 'm:'+id を occ に持つ src:'quota' 紀錄があれば、その鎖は結算済み（親ノードが tail に戻っても額度に再計上しない） */
  function settledTails(records) {
    const set = new Set();
    (records || []).forEach(r => { if (r && r.src === 'quota' && typeof r.occ === 'string' && r.occ.startsWith('m:')) set.add(r.occ); });
    return set;
  }

  /** date が属する額度単位の使用状況 {term, unit, limit, used, pending, remaining, over}。
   *  上限は目安で、超えても調課は止めない（over＝超用数。自動で缺席にする結算は廃止済み）。
   *  非 term／首期より前は null。origin が属する単位で数え、records を渡すと結算済みの鎖（旧版の quota 紀錄つき）は used／pending に数えない。
   *  origin が首期より前の鎖はどの単位にも属さない（管理外・D11） */
  function termStatus(course, moves, date, records) {
    const ctx = termCtx(course);
    if (!ctx) return null;
    const cur = ctxUnitAt(ctx, dayArg(date));
    if (!cur) return null;
    const { term, unit } = cur;
    let used = 0, pending = 0;
    const settled = settledTails(records);
    moveChains(moves, course.id).forEach(ch => {
      if (!ch.origin || unitKeyAt(ctx, dayNum(ch.origin)) !== unit.key) return;
      if (settled.has('m:' + ch.tail.id)) return;
      if (ch.tail.to) used++; else pending++;
    });
    return { term, unit, limit: unit.limit, used, pending, remaining: Math.max(0, unit.limit - used), over: Math.max(0, used - unit.limit) };
  }

  /** 設定変更の前後で所属額度単位（key）または上限が変わるチェーン（tail の move id 単位）。
   *  [{moveId, fromIdx, toIdx, from, to}]（from/to は unit。期外／非 term なら null、idx も null） */
  function retermPreview(before, after, moves) {
    const ctxA = termCtx(before), ctxB = termCtx(after);
    const locate = (ctx, origin) => {
      const n = dayNum(origin);
      if (!ctx || n === null) return null;
      return ctxUnitAt(ctx, n);
    };
    const cid = (before && before.id) || (after && after.id);
    const out = [];
    moveChains(moves, cid).forEach(ch => {
      const a = locate(ctxA, ch.origin);
      const b = locate(ctxB, ch.origin);
      const keyA = a ? a.unit.key : null, keyB = b ? b.unit.key : null;
      const limA = a ? a.unit.limit : null, limB = b ? b.unit.limit : null;
      if (keyA !== keyB || limA !== limB) out.push({ moveId: ch.tail.id, fromIdx: a ? a.term.idx : null, toIdx: b ? b.term.idx : null, from: a ? a.unit : null, to: b ? b.unit : null });
    });
    return out;
  }

  /** term プランの検証（validateData と共有）。エラー文字列の配列。pp は '.xxx' を付ける前のパス */
  function validateTermPlan(plan, pp, course) {
    pp = pp || 'plan';
    const errors = [];
    const add = message => errors.push(pp + message);
    if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return [pp + ' 格式錯誤'];
    // by：期数の単位（'month'＝週月制／'weeks'＝週数制）。v14 で必須化
    const byOk = plan.by === 'month' || plan.by === 'weeks';
    if (!byOk) add('.by 格式錯誤');
    const isWeeks = plan.by === 'weeks';
    const monthsOk = Number.isInteger(plan.months) && plan.months >= 1 && plan.months <= 12;
    const weeksOk = Number.isInteger(plan.weeks) && plan.weeks >= 1 && plan.weeks <= 52;
    if (byOk && !isWeeks && !monthsOk) add('.months 格式錯誤');
    if (isWeeks && !weeksOk) add('.weeks 格式錯誤');
    if (!Number.isInteger(plan.limit) || plan.limit < 0 || plan.limit > 99) add('.limit 格式錯誤');
    const wdOk = Number.isInteger(plan.wd) && plan.wd >= 0 && plan.wd <= 6;
    if (!wdOk) add('.wd 格式錯誤');
    const fromYm = parseYm(plan.from);
    const fromOk = fromYm !== null && fromYm >= 1000 * 12 && fromYm <= MAX_YM;
    if (byOk && !isWeeks && !fromOk) add('.from 格式錯誤');
    // 週数制：start は有効な日付で曜日が wd と一致していること
    const startOk = validDate(plan.start) && wdOk && wdOf(dayNum(plan.start)) === plan.wd;
    if (isWeeks && !startOk) add('.start 格式錯誤');
    if (byOk && isWeeks) {
      if (plan.months !== undefined) add('.months 不應存在');
      if (plan.from !== undefined) add('.from 不應存在');
    } else if (byOk) {
      if (plan.weeks !== undefined) add('.weeks 不應存在');
      if (plan.start !== undefined) add('.start 不應存在');
    }
    if (plan.quota !== 'term' && plan.quota !== 'month') add('.quota 格式錯誤');
    let adjOk = true;
    if (plan.adj !== undefined) {
      if (!Array.isArray(plan.adj) || plan.adj.length > MAX_ADJ) adjOk = false;
      else {
        let prevIdx = -1;
        plan.adj.forEach(item => {
          if (!item || typeof item !== 'object' || Array.isArray(item) || !Number.isInteger(item.idx) || item.idx < 0 || item.idx > MAX_ADJ_IDX ||
              !validDate(item.since) || item.idx <= prevIdx) adjOk = false;
          else prevIdx = item.idx;
        });
      }
      if (!adjOk) add('.adj 格式錯誤');
      // 週数制：adj.since も wd に揃っていること
      else if (isWeeks && wdOk && plan.adj.some(item => wdOf(dayNum(item.since)) !== plan.wd)) add('.adj 起日必須對齊週起日');
    }
    // lims：額度単位ごとの手動上限（省略可）。形だけを検証する。統計方式や期界の変更で該当単位が無くなったキーは
    // 参照されないだけなので拒否しない（旧版の端末が quota だけ書き換えても同期不能にならないようにする）
    if (plan.lims !== undefined) {
      let limsOk = Array.isArray(plan.lims) && plan.lims.length <= MAX_LIMS;
      if (limsOk) {
        let prevKey = null;
        plan.lims.forEach(item => {
          if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.k !== 'string' || !LIM_KEY_RE.test(item.k) ||
              !Number.isInteger(item.n) || item.n < 0 || item.n > 99 || (prevKey !== null && item.k <= prevKey)) limsOk = false;
          else prevKey = item.k;
        });
      }
      if (!limsOk) add('.lims 格式錯誤');
    }
    if (plan.since !== undefined) add('.since 不應存在');
    if (plan.low !== undefined) add('.low 不應存在');
    if (plan.starts !== undefined) add('.starts 不應存在');
    if (plan.dom !== undefined) add('.dom 不應存在');
    // 期界の単調性：起日列は「有限な厳密増加の前綴＋null の後綴」。第 0 期の自動起日は保存可能範囲内であること
    if (byOk && !isWeeks && monthsOk && wdOk && fromOk && adjOk) {
      const g0 = gridStartDay(plan, 0);
      if (g0 < MIN_DAY || g0 > MAX_DAY) add('.from 超出可儲存範圍');
      (plan.adj || []).forEach(item => {
        const since = dayNum(item.since);
        if (item.idx > 0) {
          const prev = monthTermStart(plan, item.idx - 1);
          if (prev === null || prev >= since) add('.adj 期界必須嚴格遞增（idx ' + item.idx + '）');
        }
        const next = monthTermStart(plan, item.idx + 1);
        if (next !== null && next <= since) add('.adj 期界必須嚴格遞增（idx ' + item.idx + '）');
      });
    }
    // 週数制：停課（course.offs）を考慮した起日列で同じ単調性を見る。起日の memo は max(adj.idx)+1 までしか伸ばさない。
    // 前の期が null（範囲外）の adj は拒否される（prev === null）
    if (byOk && isWeeks && weeksOk && wdOk && startOk && adjOk) {
      const ctx = termCtxOf(plan, course && course.offs);
      (plan.adj || []).forEach(item => {
        const since = dayNum(item.since);
        if (item.idx > 0) {
          const prev = ctxStart(ctx, item.idx - 1);
          if (prev === null || prev >= since) add('.adj 期界必須嚴格遞增（idx ' + item.idx + '）');
        }
        const next = ctxStart(ctx, item.idx + 1);
        if (next !== null && next <= since) add('.adj 期界必須嚴格遞增（idx ' + item.idx + '）');
      });
    }
    return errors;
  }

  // adj 操作の共通部：course.plan の adj を差し替えた新 plan を整体検証（停課は course.offs から）し、通れば plan、失敗は {error, errors}
  function withAdj(course, adj) {
    const next = Object.assign({}, course.plan, { adj });
    const errors = validateTermPlan(next, 'plan', course);
    return errors.length ? { error: errors[0], errors } : next;
  }

  function isTermPlan(plan) {
    if (!plan || plan.kind !== 'term' || !Number.isInteger(plan.wd) || plan.wd < 0 || plan.wd > 6 || (plan.adj !== undefined && !Array.isArray(plan.adj))) return false;
    if (plan.by === 'weeks') return Number.isInteger(plan.weeks) && plan.weeks >= 1 && plan.weeks <= 52 && dayNum(plan.start) !== null;
    return Number.isInteger(plan.months) && plan.months >= 1 && plan.months <= 12 && parseYm(plan.from) !== null;
  }

  /** 週数制で吸附（週起日／週末への丸め）が起きたとき、戻り値の plan に列挙不可のプロパティ snapped を付ける。
   *  snapped＝吸附後の「ユーザーが入力した欄の値」（起日編集なら起日、迄日編集・rebaseTermLength なら起日／迄日）の 'YYYY-MM-DD'。
   *  列挙不可なので JSON.stringify／Object.assign／スプレッドには乗らず、保存される plan を汚さない。吸附が無ければ undefined */
  function withSnapped(plan, snapped) {
    if (!plan.error && snapped) Object.defineProperty(plan, 'snapped', { value: snapped, enumerable: false, configurable: true });
    return plan;
  }

  /** 第 k 期の起日を since に上書きした新 plan。自動起日と同じ値なら上書きを外す。失敗は {error}。
   *  週数制は since を weekStartDay(since, wd) に吸附する（吸附したら plan.snapped に吸附後の起日。withSnapped 参照） */
  function setTermStartAdj(course, k, since) {
    const plan = course && course.plan;
    if (!isTermPlan(plan)) return { error: 'term プランではありません' };
    if (!Number.isInteger(k) || k < 0 || k > MAX_ADJ_IDX) return { error: '期の番号が範囲外です' };
    if (!validDate(since)) return { error: '日付が不正です' };
    const weeks = plan.by === 'weeks';
    const n = weeks ? weekStartDay(dayNum(since), plan.wd) : dayNum(since);
    const rest = (plan.adj || []).filter(item => item.idx !== k);
    // 自動起日（第 k 期の adj を外した状態で算出。週数制は前期の実起日から歩くので adj を除いた plan で ctx を作る）
    const auto = weeks ? ctxStart(termCtxOf(Object.assign({}, plan, { adj: rest }), course.offs), k) : gridStartDay(plan, k);
    const adj = rest.slice();
    if (n !== auto) adj.push({ idx: k, since: dateOf(n) });
    adj.sort((a, b) => a.idx - b.idx);
    if (adj.length > MAX_ADJ) return { error: '手動の期界が上限（200）を超えます' };
    const r = withAdj(course, adj);
    return withSnapped(r, weeks && dateOf(n) !== since ? dateOf(n) : null);
  }

  /** 第 k 期の迄日を until にした新 plan（＝第 k+1 期の起日を until の翌日にする）。失敗は {error}。
   *  週数制は迄日を「その週の週末」へ吸附する（次期起日＝weekStartDay(until)+7。吸附したら plan.snapped に吸附後の迄日） */
  function setTermEndAdj(course, k, until) {
    if (!validDate(until)) return { error: '日付が不正です' };
    const plan = course && course.plan;
    const weeks = isTermPlan(plan) && plan.by === 'weeks';
    const u = dayNum(until);
    const n = weeks ? weekStartDay(u, plan.wd) + 7 : u + 1;
    if (n > MAX_DAY) return { error: '日付が範囲外です' };
    const r = setTermStartAdj(course, k + 1, dateOf(n));
    return withSnapped(r, weeks && n - 1 !== u ? dateOf(n - 1) : null);
  }

  /** 額度単位キー（'t<idx>' / 't<idx>:YYYY-MM'）に対応する unit を返す。該当する期・単位が無ければ null */
  function unitByKey(ctx, key) {
    const m = typeof key === 'string' ? LIM_KEY_RE.exec(key) : null;
    if (!m) return null;
    const term = ctxTermByIdx(ctx, Number(m[1]));
    return term ? (term.units.find(x => x.key === key) || null) : null;
  }

  /** 額度単位 key の上限を n に手動設定した新 plan。n が null／自動算出の上限と同じなら手動設定を外す。失敗は {error}。
   *  key は現在の統計方式・期界で実在する単位でなければならない */
  function setUnitLimit(course, key, n) {
    const plan = course && course.plan;
    if (!isTermPlan(plan)) return { error: 'term プランではありません' };
    if (n !== null && (!Number.isInteger(n) || n < 0 || n > 99)) return { error: '上限が範囲外です' };
    const rest = (Array.isArray(plan.lims) ? plan.lims : []).filter(item => item && item.k !== key);
    const bare = Object.assign({}, plan, { lims: rest });
    const unit = unitByKey(termCtxOf(bare, course.offs), key);
    if (!unit) return { error: '額度単位が存在しません' };
    const lims = rest.slice();
    if (n !== null && n !== unit.limit) lims.push({ k: key, n });
    lims.sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
    if (lims.length > MAX_LIMS) return { error: '手動の上限が上限（200）を超えます' };
    const next = Object.assign({}, plan);
    if (lims.length) next.lims = lims; else delete next.lims;
    const errors = validateTermPlan(next, 'plan', course);
    return errors.length ? { error: errors[0], errors } : next;
  }

  /** 実在しない単位（統計方式・期界の変更で消えたもの）や自動算出と同じ値の手動上限を取り除いた新 plan。term でなければそのまま返す */
  function pruneTermLims(course) {
    const plan = course && course.plan;
    if (!isTermPlan(plan) || plan.lims === undefined) return plan;
    const list = Array.isArray(plan.lims) ? plan.lims : [];
    const bare = Object.assign({}, plan);
    delete bare.lims;
    const ctx = termCtxOf(bare, course.offs);
    const seen = new Set();
    const kept = [];
    list.forEach(item => {
      if (!item || typeof item !== 'object' || seen.has(item.k)) return;
      const unit = unitByKey(ctx, item.k);
      if (!unit || !Number.isInteger(item.n) || item.n < 0 || item.n > 99 || item.n === unit.limit) return;
      seen.add(item.k);
      kept.push({ k: item.k, n: item.n });
    });
    kept.sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
    if (kept.length) bare.lims = kept.slice(0, MAX_LIMS);
    return bare;
  }

  /** 第 fromIdx 期以降の手動期界を自動に戻す。{plan, cleared}。残した上書きが矛盾する場合は全消去して cleared:'all'。失敗は {error} */
  function resetTermAdj(course, fromIdx) {
    const plan = course && course.plan;
    if (!isTermPlan(plan)) return { error: 'term プランではありません' };
    if (!Number.isInteger(fromIdx) || fromIdx < 0) return { error: '期の番号が範囲外です' };
    const kept = withAdj(course, (plan.adj || []).filter(item => item.idx < fromIdx));
    if (!kept.error) return { plan: kept, cleared: null };
    const all = withAdj(course, []);
    return all.error ? all : { plan: all, cleared: 'all' };
  }

  /** 期の長さ（単位）の変更：今日の属する期（今日が首期より前なら第 1 期）の実起日を保ったまま、spec で組み直した新 plan。失敗は {error}。
   *  spec＝{by:'month', months} または {by:'weeks', weeks}。月↔週の制度切り替えにも使う（wd・quota・limit は引き継ぎ、adj はリセット）。
   *  →週数制：start＝weekStartDay(cur.since, wd)（吸附したら plan.snapped に吸附後の起日）。
   *  →週月制：from＝cur.since の週月、自動の第 1 期起日が cur.since と違えば adj=[{idx:0, since:cur.since}] */
  function rebaseTermLength(course, spec, today) {
    const plan = course && course.plan;
    if (!isTermPlan(plan)) return { error: 'term プランではありません' };
    if (!spec || (spec.by !== 'month' && spec.by !== 'weeks')) return { error: '期の長さが不正です' };
    if (spec.by === 'month' && (!Number.isInteger(spec.months) || spec.months < 1 || spec.months > 12)) return { error: '月数が不正です' };
    if (spec.by === 'weeks' && (!Number.isInteger(spec.weeks) || spec.weeks < 1 || spec.weeks > 52)) return { error: '週数が不正です' };
    const t = dayNum(today);
    if (t === null) return { error: '日付が不正です' };
    const ctx = termCtx(course);
    const idx = Math.max(ctxIdxAt(ctx, t), 0);
    const cur = ctxTermByIdx(ctx, idx);
    if (!cur) return { error: '日付が範囲外です' };
    const curStart = dayNum(cur.since);
    let next, snapped = null;
    if (spec.by === 'weeks') {
      const ws = weekStartDay(curStart, plan.wd);
      next = { kind: 'term', by: 'weeks', weeks: spec.weeks, wd: plan.wd, start: dateOf(ws), quota: plan.quota, limit: plan.limit, adj: [] };
      if (ws !== curStart) snapped = dateOf(ws);
    } else {
      next = { kind: 'term', by: 'month', months: spec.months, wd: plan.wd, from: ymString(weekMonthOf(curStart, plan.wd)), quota: plan.quota, limit: plan.limit, adj: [] };
      if (gridStartDay(next, 0) !== curStart) next.adj = [{ idx: 0, since: cur.since }];
    }
    const errors = validateTermPlan(next, 'plan', course);
    return errors.length ? { error: errors[0], errors } : withSnapped(next, snapped);
  }

  /** 紀錄の上課時間（分）。s／e が無い・不正・逆転なら 0 */
  function recordMinutes(record) {
    if (!record || !validTimeRange(record.s, record.e)) return 0;
    return (Number(record.e.slice(0, 2)) * 60 + Number(record.e.slice(3))) - (Number(record.s.slice(0, 2)) * 60 + Number(record.s.slice(3)));
  }

  /** コマ数制の個人課を時間で数える課程か（plan.ptime===true。買った数＝時間、出席は実際の上課時間を引く） */
  function packTimed(course, pool) {
    const plan = course && course.plan;
    return !!(plan && plan.kind === 'pack' && plan.ptime === true && pool === 'p');
  }

  /** 購入数 n（時間）を分に直す。時間制プールの残数は分の整数で計算して小数誤差を避ける */
  function hoursToMinutes(n) { return Math.round(Number(n) * 60); }

  /** 購入数として有効か。堂数は 1〜999 の整数、時間（timed）は 0 より大きく 999 以下で小数 2 桁まで（例 11.5） */
  function validBuyAmount(n, timed) {
    if (typeof n !== 'number' || !Number.isFinite(n) || n > 999) return false;
    if (!timed) return Number.isInteger(n) && n >= 1;
    return n > 0 && Math.abs(n * 100 - Math.round(n * 100)) < 1e-6 && hoursToMinutes(n) >= 1;
  }

  /** 1 件の出席記録が引く数。欠席 0／団体は n（無ければ 1）／個人は 1。
   *  course を渡し、その課程が個人課を時間で数える設定（packTimed）なら、個人課は上課時間（時間単位の小数）を引く */
  function packDeduction(record, course) {
    if (!record || record.st === 'absent') return 0;
    if (record.t === 'g') return record.n || 1;
    return packTimed(course, 'p') ? recordMinutes(record) / 60 : 1;
  }

  /** 課程型態に対する既定の購入種別（個人のみ→'p'、それ以外→'g'） */
  function buyTypeFor(course) {
    return course && course.types === 'p' ? 'p' : 'g';
  }

  /** コマ数制の残数（団体 g／個人 p の分離プール）。非 pack は null。
   *  購入は取消済みを除き日付を問わず全部計上（先に買って後日から通う運用のため）。出席だけ plan.since 以降を扣堂する。
   *  → {g:{bought, used, remaining, low, lastBuy, show, unit}, p:{…}}。show は表示要否。
   *  時間制（plan.ptime の個人プール）だけ unit:'h' が付き、分の整数で数えた boughtMin／usedMin／remainingMin を併せて返す
   *  （bought／used／remaining はその時間換算＝分÷60。low は時間単位で比べる） */
  function packStatus(course, records) {
    const plan = course && course.plan;
    if (!plan || plan.kind !== 'pack') return null;
    const fallbackType = buyTypeFor(course);
    const out = {};
    ['g', 'p'].forEach(pool => {
      const timed = packTimed(course, pool);
      const buys = (course.buys || []).filter(b => b && !b.cancelled && (b.t || fallbackType) === pool);
      let bought = 0;   // timed は分、それ以外は堂数
      let lastBuy = null;
      buys.forEach(b => {
        bought += timed ? hoursToMinutes(b.n) : b.n;
        if (!lastBuy || b.d > lastBuy.d || (b.d === lastBuy.d && (b.u || 0) > (lastBuy.u || 0))) lastBuy = b;
      });
      let used = 0;
      (records || []).forEach(r => {
        if (r && r.cid === course.id && r.t === pool && r.d >= plan.since && (r.st || 'attended') === 'attended') used += timed ? recordMinutes(r) : packDeduction(r);
      });
      const remaining = bought - used;
      const low = plan.low && typeof plan.low === 'object' ? plan.low[pool] : plan.low;
      const show = (typeof course.types === 'string' && course.types.includes(pool)) || buys.length > 0 || used > 0 || remaining !== 0;
      out[pool] = timed
        ? { bought: bought / 60, used: used / 60, remaining: remaining / 60, low, lastBuy, show, unit: 'h', boughtMin: bought, usedMin: used, remainingMin: remaining }
        : { bought, used, remaining, low, lastBuy, show };
    });
    return out;
  }

  function validateData(input) {
    const errors = [];
    const add = message => {
      if (errors.length < 100) errors.push(message);
    };
    if (!input || typeof input !== 'object' || Array.isArray(input)) return ['data 必須是物件'];
    if (hasInvalidUnicode(input)) add('data 包含無效 Unicode 字元');
    if (input._v !== DATA_V) add('_v 必須是 15');
    for (const key of ['courses', 'records', 'homeworks', 'moves', 'extras', 'tomb']) {
      if (!Array.isArray(input[key])) add(key + ' 必須是陣列');
    }
    if (errors.length) return errors;
    if (input.courses.length > 200) add('courses 超過上限');
    if (input.records.length > 20000) add('records 超過上限');
    if (input.homeworks.length > 5000) add('homeworks 超過上限');
    if (input.moves.length > 20000) add('moves 超過上限');
    if (input.extras.length > 5000) add('extras 超過上限');
    if (input.tomb.length > 50000) add('tomb 超過上限');

    const courseIds = new Set();
    input.courses.forEach((course, index) => {
      const p = `courses[${index}]`;
      if (!course || typeof course !== 'object' || Array.isArray(course)) return add(p + ' 格式錯誤');
      if (typeof course.id !== 'string' || !course.id) add(p + '.id 格式錯誤');
      else if (courseIds.has(course.id)) add(p + '.id 重複');
      else courseIds.add(course.id);
      if (!validUpdatedAt(course.u)) add(p + '.u 格式錯誤');
      if (typeof course.name !== 'string' || !course.name.trim() || course.name.length > 40) add(p + '.name 格式錯誤');
      if (typeof course.em !== 'string' || course.em.length > 32) add(p + '.em 格式錯誤');
      if (!['g', 'p', 'gp'].includes(course.types)) add(p + '.types 格式錯誤');
      if (!Number.isInteger(course.ci) || course.ci < 0 || course.ci > 100) add(p + '.ci 格式錯誤');
      if (typeof course.short !== 'boolean') add(p + '.short 格式錯誤');
      // hols：祝日は休講の期間リスト（v11 追加）。until 無し＝継続中で、必ず最後の 1 件だけ。昇順・重複なし。
      // boolean ではなく期間で持つのは、設定を切り替えても過去の祝日の扱い（当時の設定）を変えないため
      if (!Array.isArray(course.hols) || course.hols.length > 20) add(p + '.hols 格式錯誤');
      else course.hols.forEach((range, rangeIndex) => {
        const hp = `${p}.hols[${rangeIndex}]`;
        if (!range || typeof range !== 'object' || Array.isArray(range)) return add(hp + ' 格式錯誤');
        if (!validDate(range.since)) add(hp + '.since 格式錯誤');
        if (range.until !== undefined && !validDate(range.until)) add(hp + '.until 格式錯誤');
        if (validDate(range.since) && validDate(range.until) && range.until < range.since) add(hp + '.until 早於開始日');
        if (range.until === undefined && rangeIndex !== course.hols.length - 1) add(hp + ' 未結束的區間必須排在最後');
        const prev = rangeIndex > 0 ? course.hols[rangeIndex - 1] : null;
        if (prev && validDate(prev.until) && validDate(range.since) && range.since <= prev.until) add(p + '.hols 期間重疊');
      });
      if (course.short && !validDate(course.since)) add(p + '.since 格式錯誤');
      if (course.short && !validDate(course.until)) add(p + '.until 格式錯誤');
      if (course.short && validDate(course.since) && validDate(course.until) && course.until < course.since) add(p + '.until 早於開始日');
      if (!course.short && course.since !== undefined) add(p + '.since 不應存在');
      if (!course.short && course.until !== undefined) add(p + '.until 不應存在');
      if (!Array.isArray(course.leaves) || course.leaves.length > 100) add(p + '.leaves 格式錯誤');
      else {
        const leaveIds = new Set();
        const activeLeaves = [];
        course.leaves.forEach((leave, leaveIndex) => {
          const lp = `${p}.leaves[${leaveIndex}]`;
          if (!leave || typeof leave !== 'object' || Array.isArray(leave)) return add(lp + ' 格式錯誤');
          if (typeof leave.id !== 'string' || !leave.id || leaveIds.has(leave.id)) add(lp + '.id 格式錯誤或重複');
          else leaveIds.add(leave.id);
          if (!validUpdatedAt(leave.u)) add(lp + '.u 格式錯誤');
          if (!validDate(leave.since)) add(lp + '.since 格式錯誤');
          if (!validDate(leave.until)) add(lp + '.until 格式錯誤');
          if (validDate(leave.since) && validDate(leave.until) && leave.until < leave.since) add(lp + '.until 早於開始日');
          if (leave.cancelled !== undefined && leave.cancelled !== true) add(lp + '.cancelled 格式錯誤');
          if (!['g', 'p'].includes(leave.t)) add(lp + '.t 格式錯誤');
          else if (!leave.cancelled && typeof course.types === 'string' && !course.types.includes(leave.t)) add(lp + '.t 與課程型態不符');
          if (!leave.cancelled && validDate(leave.since) && validDate(leave.until)) activeLeaves.push(leave);
        });
        ['g', 'p'].forEach(type => {
          const sameType = activeLeaves.filter(leave => leave.t === type)
            .sort((a, b) => a.since.localeCompare(b.since) || a.until.localeCompare(b.until));
          for (let i = 1; i < sameType.length; i++) {
            if (sameType[i].since <= sameType[i - 1].until) add(p + '.leaves 期間重疊');
          }
        });
      }
      // offs：停課日期（v14 追加）。必須の配列。昇順・重複なし（since > 前の until）・50 件まで
      if (!Array.isArray(course.offs) || course.offs.length > 50) add(p + '.offs 格式錯誤');
      else {
        let prevUntil = null;
        course.offs.forEach((off, offIndex) => {
          const op = `${p}.offs[${offIndex}]`;
          if (!off || typeof off !== 'object' || Array.isArray(off)) return add(op + ' 格式錯誤');
          if (!validDate(off.since)) add(op + '.since 格式錯誤');
          if (!validDate(off.until)) add(op + '.until 格式錯誤');
          if (validDate(off.since) && validDate(off.until) && off.until < off.since) add(op + '.until 早於開始日');
          if (off.m !== undefined && (typeof off.m !== 'string' || off.m.length > 50)) add(op + '.m 格式錯誤');
          if (prevUntil !== null && validDate(off.since) && off.since <= prevUntil) add(p + '.offs 期間重疊或順序錯誤');
          if (validDate(off.until)) prevUntil = off.until;
        });
      }
      // plan：課程方案（v12 追加・v13 で週月制／分池へ改訂）。kind=term（期数制）／pack（コマ数制）。他方の制のフィールドが混入していたら不正。省略可
      if (course.plan !== undefined) {
        const pp = p + '.plan';
        const plan = course.plan;
        if (!plan || typeof plan !== 'object' || Array.isArray(plan)) add(pp + ' 格式錯誤');
        else if (plan.kind === 'term') validateTermPlan(plan, pp, course).forEach(add);
        else if (plan.kind === 'pack') {
          if (!validDate(plan.since)) add(pp + '.since 格式錯誤');
          const low = plan.low;
          if (!low || typeof low !== 'object' || Array.isArray(low)) add(pp + '.low 格式錯誤');
          else ['g', 'p'].forEach(pool => {
            if (!Number.isInteger(low[pool]) || low[pool] < 0 || low[pool] > 99) add(pp + '.low.' + pool + ' 格式錯誤');
          });
          // ptime：個人課を時間で数える（省略可。持つなら true のみ）
          if (plan.ptime !== undefined && plan.ptime !== true) add(pp + '.ptime 格式錯誤');
          ['months', 'limit', 'wd', 'from', 'quota', 'adj', 'starts'].forEach(key => {
            if (plan[key] !== undefined) add(pp + '.' + key + ' 不應存在');
          });
        } else add(pp + '.kind 格式錯誤');
      }
      // buys：購入台帳（v12 追加）。plan とは独立して存在できる。id は課程内で一意、cancelled は単方向フラグ。省略可
      if (course.buys !== undefined) {
        if (!Array.isArray(course.buys) || course.buys.length > 10000) add(p + '.buys 格式錯誤');
        else {
          const buyIds = new Set();
          course.buys.forEach((buy, buyIndex) => {
            const bp = `${p}.buys[${buyIndex}]`;
            if (!buy || typeof buy !== 'object' || Array.isArray(buy)) return add(bp + ' 格式錯誤');
            if (typeof buy.id !== 'string' || !buy.id || buy.id.length > 80 || buyIds.has(buy.id)) add(bp + '.id 格式錯誤或重複');
            else buyIds.add(buy.id);
            if (!validUpdatedAt(buy.u)) add(bp + '.u 格式錯誤');
            if (!validDate(buy.d)) add(bp + '.d 格式錯誤');
            // 個人プールの購入は時間（小数 2 桁まで）でも持てる。課程が時間制かどうかは問わない
            // （時間制を切った直後や旧版の端末が plan だけ書き換えた場合でも、同期不能なデータにしない。整数の強制は画面側で行う）
            if (!validBuyAmount(buy.n, buy.t === 'p')) add(bp + '.n 格式錯誤');
            if (!['g', 'p'].includes(buy.t)) add(bp + '.t 格式錯誤');
            if (buy.m !== undefined && (typeof buy.m !== 'string' || buy.m.length > 200)) add(bp + '.m 格式錯誤');
            if (buy.cancelled !== undefined && buy.cancelled !== true) add(bp + '.cancelled 格式錯誤');
          });
        }
      }
      if (!Array.isArray(course.sch) || course.sch.length > 2) add(p + '.sch 格式錯誤');
      else {
        const scheduleTypes = new Set();
        course.sch.forEach((schedule, scheduleIndex) => {
          const sp = `${p}.sch[${scheduleIndex}]`;
          if (!schedule || typeof schedule !== 'object' || Array.isArray(schedule)) return add(sp + ' 格式錯誤');
          if (!['g', 'p'].includes(schedule.t) || typeof course.types !== 'string' || !course.types.includes(schedule.t) || scheduleTypes.has(schedule.t)) add(sp + '.t 格式錯誤');
          else scheduleTypes.add(schedule.t);
          // wds は昇順・重複なしの曜日リスト(1〜7 個)。旧フィールド wd の残留は不正とする
          if (!Array.isArray(schedule.wds) || schedule.wds.length < 1 || schedule.wds.length > 7 ||
              schedule.wds.some((wd, i) => !Number.isInteger(wd) || wd < 0 || wd > 6 || (i > 0 && wd <= schedule.wds[i - 1]))) add(sp + '.wds 格式錯誤');
          if (schedule.wd !== undefined) add(sp + '.wd 不應存在');
          if (!validTimeRange(schedule.s, schedule.e)) add(sp + ' 時間格式錯誤');
          if (!validDate(schedule.from)) add(sp + '.from 格式錯誤');
          if (!Number.isInteger(schedule.every) || schedule.every < 1 || schedule.every > 52) add(sp + '.every 格式錯誤');
          if (schedule.t === 'g' && (!Number.isInteger(schedule.n) || schedule.n < 1 || schedule.n > 9)) add(sp + '.n 格式錯誤');
        });
      }
    });
    const entityIds = new Set();

    input.records.forEach((record, index) => {
      const p = `records[${index}]`;
      if (!record || typeof record !== 'object' || Array.isArray(record)) return add(p + ' 格式錯誤');
      if (typeof record.id !== 'string' || !record.id) add(p + '.id 格式錯誤');
      else if (entityIds.has(record.id)) add(p + '.id 重複');
      else entityIds.add(record.id);
      if (!validUpdatedAt(record.u)) add(p + '.u 格式錯誤');
      if (typeof record.cid !== 'string' || !record.cid) add(p + '.cid 格式錯誤');
      if (typeof record.c !== 'string' || record.c.length > 40) add(p + '.c 格式錯誤');
      if (!validDate(record.d)) add(p + '.d 格式錯誤');
      if (!['g', 'p'].includes(record.t)) add(p + '.t 格式錯誤');
      if (record.t === 'g' && (!Number.isInteger(record.n) || record.n < 1 || record.n > 99)) add(p + '.n 格式錯誤');
      if (record.t === 'g' && (record.s !== undefined || record.e !== undefined) && !validTimeRange(record.s, record.e)) add(p + ' 時間格式錯誤');
      if (record.t === 'p' && !validTimeRange(record.s, record.e)) add(p + ' 時間格式錯誤');
      if (!['attended', 'absent'].includes(record.st)) add(p + '.st 格式錯誤');
      if (!['manual', 'auto', 'quota'].includes(record.src)) add(p + '.src 格式錯誤');
      if (record.occ !== undefined && (typeof record.occ !== 'string' || !record.occ || record.occ.length > 200)) add(p + '.occ 格式錯誤');
      if (record.m !== undefined && (typeof record.m !== 'string' || record.m.length > 5000)) add(p + '.m 格式錯誤');
    });

    const moveOccurrences = new Set();
    input.moves.forEach((move, index) => {
      const p = `moves[${index}]`;
      if (!move || typeof move !== 'object' || Array.isArray(move)) return add(p + ' 格式錯誤');
      if (typeof move.id !== 'string' || !move.id) add(p + '.id 格式錯誤');
      else if (entityIds.has(move.id)) add(p + '.id 重複');
      else entityIds.add(move.id);
      if (!validUpdatedAt(move.u)) add(p + '.u 格式錯誤');
      if (typeof move.cid !== 'string' || !move.cid) add(p + '.cid 格式錯誤');
      if (typeof move.c !== 'string' || move.c.length > 40) add(p + '.c 格式錯誤');
      if (typeof move.occ !== 'string' || !move.occ || move.occ.length > 200) add(p + '.occ 格式錯誤');
      else if (moveOccurrences.has(move.occ)) add(p + '.occ 重複');
      else moveOccurrences.add(move.occ);
      // to が無い move は「日付未定」の調課。from / origin は必須
      if (!validDate(move.from) || (move.to !== undefined && !validDate(move.to)) || !validDate(move.origin)) add(p + ' 日期格式錯誤');
      if (!['g', 'p'].includes(move.t)) add(p + '.t 格式錯誤');
      if (move.t === 'g' && (!Number.isInteger(move.n) || move.n < 1 || move.n > 9)) add(p + '.n 格式錯誤');
      if (!validTimeRange(move.s, move.e)) add(p + ' 時間格式錯誤');
      if (!validTimeRange(move.os, move.oe)) add(p + ' 原時間格式錯誤');
      if (move.m !== undefined && (typeof move.m !== 'string' || move.m.length > 5000)) add(p + '.m 格式錯誤');
      // ost：手動紀錄から調課したときの元の状態（取消時の復元用）。省略可
      if (move.ost !== undefined && !['attended', 'absent'].includes(move.ost)) add(p + '.ost 格式錯誤');
    });

    // extras：臨時加課の予約（v15 追加）。id は records／moves／homeworks と共通で一意
    input.extras.forEach((extra, index) => {
      const p = `extras[${index}]`;
      if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return add(p + ' 格式錯誤');
      if (typeof extra.id !== 'string' || !extra.id) add(p + '.id 格式錯誤');
      else if (entityIds.has(extra.id)) add(p + '.id 重複');
      else entityIds.add(extra.id);
      if (!validUpdatedAt(extra.u)) add(p + '.u 格式錯誤');
      if (typeof extra.cid !== 'string' || !extra.cid) add(p + '.cid 格式錯誤');
      if (typeof extra.c !== 'string' || extra.c.length > 40) add(p + '.c 格式錯誤');
      if (!validDate(extra.d)) add(p + '.d 格式錯誤');
      if (!['g', 'p'].includes(extra.t)) add(p + '.t 格式錯誤');
      if (extra.t === 'g' && (!Number.isInteger(extra.n) || extra.n < 1 || extra.n > 9)) add(p + '.n 格式錯誤');
      // g は時間が任意（s / e のどちらか一方でもあれば両方必須）、p は必須
      if (extra.t === 'g' && (extra.s !== undefined || extra.e !== undefined) && !validTimeRange(extra.s, extra.e)) add(p + ' 時間格式錯誤');
      if (extra.t === 'p' && !validTimeRange(extra.s, extra.e)) add(p + ' 時間格式錯誤');
      if (extra.m !== undefined && (typeof extra.m !== 'string' || extra.m.length > 5000)) add(p + '.m 格式錯誤');
    });

    const logIds = new Set();
    input.homeworks.forEach((homework, index) => {
      const p = `homeworks[${index}]`;
      if (!homework || typeof homework !== 'object' || Array.isArray(homework)) return add(p + ' 格式錯誤');
      if (typeof homework.id !== 'string' || !homework.id) add(p + '.id 格式錯誤');
      else if (entityIds.has(homework.id)) add(p + '.id 重複');
      else entityIds.add(homework.id);
      if (!validUpdatedAt(homework.u)) add(p + '.u 格式錯誤');
      if (typeof homework.cid !== 'string' || !homework.cid) add(p + '.cid 格式錯誤');
      if (typeof homework.c !== 'string' || homework.c.length > 40) add(p + '.c 格式錯誤');
      if (!validDate(homework.d)) add(p + '.d 格式錯誤');
      if (typeof homework.txt !== 'string' || !homework.txt.trim() || homework.txt.length > 500) add(p + '.txt 格式錯誤');
      if (!['d', 't'].includes(homework.mode)) add(p + '.mode 格式錯誤');
      if (typeof homework.done !== 'boolean') add(p + '.done 格式錯誤');
      if (homework.doneAt !== undefined && !validDate(homework.doneAt)) add(p + '.doneAt 格式錯誤');
      if (!Array.isArray(homework.logs) || !Array.isArray(homework.dl)) return add(p + ' logs/dl 格式錯誤');
      homework.logs.forEach((log, logIndex) => {
        const lp = `${p}.logs[${logIndex}]`;
        if (!log || typeof log !== 'object' || Array.isArray(log)) return add(lp + ' 格式錯誤');
        if (typeof log.id !== 'string' || !log.id) add(lp + '.id 格式錯誤');
        else if (logIds.has(log.id)) add(lp + '.id 重複');
        else logIds.add(log.id);
        if (!validUpdatedAt(log.u)) add(lp + '.u 格式錯誤');
        if (!validDate(log.d)) add(lp + '.d 格式錯誤');
        if (homework.mode === 't' && (!Number.isInteger(log.m) || log.m < 1 || log.m > 1440)) add(lp + '.m 格式錯誤');
      });
      homework.dl.forEach((deleted, deletedIndex) => {
        const dp = `${p}.dl[${deletedIndex}]`;
        if (!deleted || typeof deleted !== 'object' || Array.isArray(deleted) || typeof deleted.id !== 'string' || !deleted.id || !validUpdatedAt(deleted.u)) add(dp + ' 格式錯誤');
      });
    });

    input.tomb.forEach((deleted, index) => {
      if (!deleted || typeof deleted !== 'object' || Array.isArray(deleted) || typeof deleted.id !== 'string' || !deleted.id || !validUpdatedAt(deleted.u)) add(`tomb[${index}] 格式錯誤`);
    });
    return errors;
  }

  // opts.prune === false のとき、墓碑（tomb）と作業ログ削除印（dl）の期限切れ掃除を行わない（端末時計が未検証の間に使う）。既定は従来どおり掃除する
  // opts.pruneNow（ms）があれば、掃除の期限計算だけ nowMs の代わりにこれを使う（nowMs は更新順序用の単調時間で、偏っていることがあるため）
  function normalize(input, nowMs, opts) {
    const prune = !(opts && opts.prune === false);
    const db = clone(input || emptyData());
    db.courses = Array.isArray(db.courses) ? db.courses : [];
    db.records = Array.isArray(db.records) ? db.records : [];
    db.homeworks = Array.isArray(db.homeworks) ? db.homeworks : [];
    db.moves = Array.isArray(db.moves) ? db.moves : [];
    db.extras = Array.isArray(db.extras) ? db.extras : [];
    db.tomb = Array.isArray(db.tomb) ? db.tomb : [];
    const pruneBase = opts && Number(opts.pruneNow) > 0 ? Number(opts.pruneNow) : nowMs;
    const cutoff = Number(pruneBase || Date.now()) - KEEP_DAYS * 86400000;
    if (prune) db.tomb = db.tomb.filter(item => item && item.id && (Number(item.u) || 0) >= cutoff);
    db.homeworks.forEach(homework => {
      homework.logs = Array.isArray(homework.logs) ? homework.logs : [];
      homework.dl = Array.isArray(homework.dl) ? (prune ? homework.dl.filter(item => item && item.id && (Number(item.u) || 0) >= cutoff) : homework.dl) : [];
    });
    db._v = DATA_V;
    return db;
  }

  function upgradeV5(input, nowMs, diag, opts) {
    const db = clone(input || {});
    db.courses = Array.isArray(db.courses) ? db.courses : [];
    db.records = Array.isArray(db.records) ? db.records : [];
    db.homeworks = Array.isArray(db.homeworks) ? db.homeworks : [];
    db.moves = Array.isArray(db.moves) ? db.moves : [];
    db.tomb = Array.isArray(db.tomb) ? db.tomb : [];
    db.courses.forEach(course => {
      const oldSchedules = Array.isArray(course.sch) ? course.sch : (course.sch ? [course.sch] : []);
      course.sch = oldSchedules.map(schedule => Object.assign({}, schedule, { every: Number.isInteger(schedule.every) ? schedule.every : 1 }));
      course.short = !!course.short;
      if (!course.short) delete course.until;
    });
    const upgradeOccurrence = (value, type) => {
      const match = /^s:([^:]+):(\d{4}-\d{2}-\d{2})$/.exec(String(value || ''));
      return match ? `s:${match[1]}:${type}:${match[2]}` : value;
    };
    db.records.forEach(record => {
      if (record.occ) record.occ = upgradeOccurrence(record.occ, record.t);
    });
    db.moves.forEach(move => {
      move.occ = upgradeOccurrence(move.occ, move.t);
      if (!move.origin) move.origin = move.from;
      if (!move.os) move.os = move.s;
      if (!move.oe) move.oe = move.e;
    });
    db._v = 6;
    return upgradeV6(db, nowMs, diag, opts);
  }

  function upgradeV6(input, nowMs, diag, opts) {
    const db = clone(input || {});
    db.courses = Array.isArray(db.courses) ? db.courses : [];
    db.courses.forEach(course => {
      if (course.short) {
        const starts = (Array.isArray(course.sch) ? course.sch : []).map(schedule => schedule.from).filter(validDate).sort();
        if (!validDate(course.since)) course.since = starts[0] || course.until;
      } else {
        delete course.since;
        delete course.until;
      }
    });
    db._v = 7;
    return upgradeV7(db, nowMs, diag, opts);
  }

  function upgradeV7(input, nowMs, diag, opts) {
    const db = clone(input || {});
    db.courses = Array.isArray(db.courses) ? db.courses : [];
    db.courses.forEach(course => {
      course.leaves = Array.isArray(course.leaves) ? course.leaves : [];
    });
    db._v = 8;
    return upgradeV8(db, nowMs, diag, opts);
  }

  /** v8→v9: 休假を授業型態ごとに持てるようにする。型態を跨いでいた休假は g/p に分割する */
  function upgradeV8(input, nowMs, diag, opts) {
    const db = clone(input || {});
    db.courses = Array.isArray(db.courses) ? db.courses : [];
    db.courses.forEach(course => {
      const types = typeof course.types === 'string' && course.types ? course.types.split('') : ['g'];
      const leaves = Array.isArray(course.leaves) ? course.leaves : [];
      const out = [];
      leaves.forEach(leave => {
        if (!leave || typeof leave !== 'object') return;
        if (['g', 'p'].includes(leave.t)) { out.push(leave); return; }
        types.forEach((type, index) => {
          const copy = Object.assign({}, leave, { t: type });
          if (index > 0) copy.id = leave.id + '-' + type;
          out.push(copy);
        });
      });
      course.leaves = out;
    });
    db._v = 9;
    return upgradeV9(db, nowMs, diag, opts);
  }

  /** v9→v10: 週間スケジュールの曜日を単一値 wd から複数曜日 wds(昇順配列)へ移行する */
  function upgradeV9(input, nowMs, diag, opts) {
    const db = clone(input || {});
    db.courses = Array.isArray(db.courses) ? db.courses : [];
    db.courses.forEach(course => {
      const schedules = Array.isArray(course.sch) ? course.sch : [];
      schedules.forEach(schedule => {
        if (!schedule || typeof schedule !== 'object') return;
        if (!Array.isArray(schedule.wds)) {
          schedule.wds = Number.isInteger(schedule.wd) ? [schedule.wd] : [];
        }
        schedule.wds = [...new Set(schedule.wds.filter(wd => Number.isInteger(wd) && wd >= 0 && wd <= 6))].sort((a, b) => a - b);
        delete schedule.wd;
      });
      course.sch = schedules;
    });
    db._v = 10;
    return upgradeV10(db, nowMs, diag, opts);
  }

  /** v10→v11: 課程に hols（祝日は休講の期間リスト）を追加する。既存課程は []（従来どおり祝日も授業あり） */
  function upgradeV10(input, nowMs, diag, opts) {
    const db = clone(input || {});
    db.courses = Array.isArray(db.courses) ? db.courses : [];
    db.courses.forEach(course => {
      if (!course || typeof course !== 'object') return;
      course.hols = Array.isArray(course.hols) ? course.hols : [];
      delete course.hol;  // 試作段階の boolean 形式は捨てる
    });
    db._v = 11;
    return upgradeV11(db, nowMs, diag, opts);
  }

  /** v11→v12: 課程に plan / buys を追加できるようにする。既存データは変更しない（空配列も補わない） */
  function upgradeV11(input, nowMs, diag, opts) {
    const db = clone(input || {});
    db._v = 12;
    return upgradeV12(db, nowMs, diag, opts);
  }

  /** v12→v13: term を週月制へ変換、pack の low を {g,p} 化、buys に t を付与する。
   *  term の変換結果が検証を通らなければその課程の plan を削除（持続化しない）。diag（任意の配列）へ {cid, kind, note} を積む */
  function upgradeV12(input, nowMs, diag, opts) {
    const db = clone(input || {});
    db.courses = Array.isArray(db.courses) ? db.courses : [];
    const note = (course, kind, text, extra) => { if (Array.isArray(diag)) diag.push(Object.assign({ cid: course.id, kind, note: text }, extra)); };
    db.courses.forEach(course => {
      if (!course || typeof course !== 'object') return;
      const plan = course.plan;
      if (plan && typeof plan === 'object' && plan.kind === 'term') {
        const starts = plan.starts;
        const startsOk = Array.isArray(starts) && starts.length >= 1 && starts.every(ds => dayNum(ds) !== null);
        let next = null;
        if (startsOk) {
          const s0 = dayNum(starts[0]);
          const wd = wdOf(s0);
          next = { kind: 'term', by: 'month', months: plan.months, wd, from: ymString(weekMonthOf(s0, wd)), quota: 'term', limit: plan.limit, adj: [] };
          if (Number.isInteger(next.months) && next.months >= 1 && next.months <= 12 && parseYm(next.from) !== null) {
            starts.forEach((ds, i) => { if (dayNum(ds) !== gridStartDay(next, i)) next.adj.push({ idx: i, since: ds }); });
          }
        }
        const errors = next ? validateTermPlan(next, 'plan', course) : ['starts 不正'];
        if (errors.length) {
          delete course.plan;
          note(course, 'term', 'plan を削除（週月制へ変換できない: ' + errors[0] + '）', { removed: true });
        } else {
          course.plan = next;
          note(course, 'term', '週月制へ変換（wd=' + next.wd + ', from=' + next.from + ', adj=' + next.adj.length + '）');
        }
      } else if (plan && typeof plan === 'object' && plan.kind === 'pack') {
        if (typeof plan.low === 'number') {
          plan.low = { g: plan.low, p: plan.low };
          note(course, 'pack', 'low を {g,p} に展開');
        }
      }
      if (Array.isArray(course.buys)) {
        course.buys.forEach(buy => { if (buy && typeof buy === 'object' && buy.t === undefined) buy.t = buyTypeFor(course); });
      }
    });
    db._v = 13;
    return upgradeV13(db, nowMs, diag, opts);
  }

  /** v14→v15（終点）: 臨時加課 extras を補う。既存の extras（配列）は保持（再実行で消さない）。冪等 */
  function upgradeV14(input, nowMs, diag, opts) {
    const db = clone(input || {});
    db.extras = Array.isArray(db.extras) ? db.extras : [];
    db._v = DATA_V;
    return normalize(db, nowMs, opts);
  }

  /** v13→v14: 課程に offs（停課日期）を補い、term プランに by:'month' を補う。既存の offs（配列）は保持。冪等 */
  function upgradeV13(input, nowMs, diag, opts) {
    const db = clone(input || {});
    db.courses = Array.isArray(db.courses) ? db.courses : [];
    db.courses.forEach(course => {
      if (!course || typeof course !== 'object') return;
      if (!Array.isArray(course.offs)) course.offs = [];
      const plan = course.plan;
      if (plan && typeof plan === 'object' && plan.kind === 'term' && plan.by === undefined) {
        plan.by = 'month';
      }
    });
    db._v = 14;
    return upgradeV14(db, nowMs, diag, opts);
  }

  function upgradeV4(input, nowMs, diag, opts) {
    const db = clone(input || {});
    db.courses = Array.isArray(db.courses) ? db.courses : [];
    db.records = Array.isArray(db.records) ? db.records : [];
    db.homeworks = Array.isArray(db.homeworks) ? db.homeworks : [];
    db.moves = Array.isArray(db.moves) ? db.moves : [];
    db.tomb = Array.isArray(db.tomb) ? db.tomb : [];
    db.records.forEach(record => {
      if (!record.st) record.st = 'attended';
      if (!record.src) record.src = 'manual';
    });
    db._v = 5;
    return upgradeV5(db, nowMs, diag, opts);
  }

  function upgradeV3(input, nowMs, diag, opts) {
    const db = clone(input || {});
    db.courses = Array.isArray(db.courses) ? db.courses.filter(item => item && typeof item === 'object' && item.name) : [];
    db.records = Array.isArray(db.records) ? db.records.filter(item => item && typeof item === 'object' && item.d && item.c && item.t) : [];
    db.homeworks = Array.isArray(db.homeworks) ? db.homeworks.filter(item => item && typeof item === 'object' && item.txt) : [];
    db.tomb = Array.isArray(db.tomb) ? db.tomb : [];
    const base = Number(db._ts) || Number(nowMs) || 1;
    backfillIds(db.courses, 'c', course => String(course.name || ''));
    backfillIds(db.records, 'r', recSig);
    backfillIds(db.homeworks, 'h', homework => recSig(homework) + SEP + (homework.txt || ''));
    db.courses.forEach(course => {
      if (!finiteNumber(course.u)) course.u = base;
      if (!Number.isInteger(course.ci)) course.ci = 0;
      if (!['g', 'p', 'gp'].includes(course.types)) course.types = 'g';
      if (!course.em) course.em = '⭐';
    });
    const byName = new Map(db.courses.map(course => [course.name, course.id]));
    db.records.forEach(record => {
      if (!finiteNumber(record.u)) record.u = base;
      record.cid = byName.get(record.c) || '';
      if (record.t === 'g') record.n = Math.max(1, Math.min(99, Number.parseInt(record.n, 10) || 1));
    });
    db.homeworks.forEach(homework => {
      if (!finiteNumber(homework.u)) homework.u = base;
      homework.cid = byName.get(homework.c) || '';
      homework.mode = homework.mode === 't' ? 't' : 'd';
      homework.done = !!homework.done;
      const oldDeleted = new Set(Array.isArray(homework.dl) ? homework.dl.filter(item => typeof item === 'string') : []);
      const seen = Object.create(null);
      const logs = [];
      (Array.isArray(homework.logs) ? homework.logs : []).forEach(log => {
        if (!log || !log.d) return;
        const oldKey = String(log.d) + '|' + (log.m || '');
        if (oldDeleted.has(oldKey)) return;
        const count = (seen[oldKey] = (seen[oldKey] || 0) + 1);
        const id = 'l' + hash36(homework.id + SEP + oldKey + SEP + count);
        const upgraded = { id, u: homework.u, d: String(log.d) };
        if (homework.mode === 't') upgraded.m = Math.max(1, Math.min(1440, Number.parseInt(log.m, 10) || 30));
        logs.push(upgraded);
      });
      homework.logs = logs;
      homework.dl = [];
    });
    db._v = 4;
    return upgradeV4(db, nowMs, diag, opts);
  }

  function stableValue(value) {
    if (Array.isArray(value)) return value.map(stableValue);
    if (!value || typeof value !== 'object') return value;
    const out = {};
    Object.keys(value).sort().forEach(key => {
      if (key === '_ts' || key === '_dirty') return;
      out[key] = stableValue(value[key]);
    });
    return out;
  }

  function stableStringify(value) {
    return JSON.stringify(stableValue(value));
  }

  function newer(a, b) {
    const ua = Number(a.u) || 0;
    const ub = Number(b.u) || 0;
    if (ub > ua) return b;
    if (ua > ub) return a;
    return stableStringify(b) > stableStringify(a) ? b : a;
  }

  /** 指定キーを除いた浅いコピーを返す関数を作る */
  function omitKeys(keys) {
    return x => { const o = Object.assign({}, x); keys.forEach(k => { delete o[k]; }); return o; };
  }

  /** newer と同じ決着だが、u 同値時の比較だけ strip 後の内容で行う（返すのは元の a か b） */
  function newerBy(a, b, strip) {
    const ua = Number(a.u) || 0;
    const ub = Number(b.u) || 0;
    if (ub > ua) return b;
    if (ua > ub) return a;
    return stableStringify(strip(b)) > stableStringify(strip(a)) ? b : a;
  }

  function newerRecord(a, b) {
    if (a.src === 'manual' && b.src !== 'manual') return a;
    if (b.src === 'manual' && a.src !== 'manual') return b;
    // manual > quota > auto。同順位は更新時刻で比べる（オフライン端末の auto が quota の欠席を上書きしない）
    const rank = r => r.src === 'manual' ? 2 : r.src === 'quota' ? 1 : 0;
    if (rank(a) !== rank(b)) return rank(a) > rank(b) ? a : b;
    return newer(a, b);
  }

  /** buys の和集合。同 id は cancelled が単方向で勝ち、他は u の大きい方。(d,id) 順。両方とも buys が無ければ undefined */
  function mergeBuys(a, b) {
    if (a === undefined && b === undefined) return undefined;
    const map = new Map();
    [].concat(a || [], b || []).forEach(buy => {
      if (!buy || !buy.id) return;
      const current = map.get(buy.id);
      if (!current) return map.set(buy.id, buy);
      // cancelled を除いた内容で勝者を決める（cancelled は後から OR で足すので、比較に含めると収束しない）
      const pickBuy = newerBy(current, buy, omitKeys(['cancelled']));
      if (current.cancelled === true || buy.cancelled === true) {
        map.set(buy.id, Object.assign({}, pickBuy, { cancelled: true }));
      } else map.set(buy.id, pickBuy);
    });
    return [...map.values()].sort((x, y) => String(x.d).localeCompare(String(y.d)) || String(x.id).localeCompare(String(y.id)));
  }

  function mergeDeleted(left, right) {
    const map = new Map();
    [].concat(left || [], right || []).forEach(item => {
      if (!item || !item.id) return;
      const current = map.get(item.id);
      if (!current || (Number(item.u) || 0) > (Number(current.u) || 0)) map.set(item.id, item);
    });
    return [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  function mergeHw(a, b) {
    const winner = newer(a, b);
    const out = Object.assign({}, winner);
    const deleted = mergeDeleted(a.dl, b.dl);
    const deletedById = new Map(deleted.map(item => [item.id, Number(item.u) || 0]));
    const logs = new Map();
    [].concat(a.logs || [], b.logs || []).forEach(log => {
      if (!log || !log.id) return;
      const current = logs.get(log.id);
      logs.set(log.id, current ? newer(current, log) : log);
    });
    out.logs = [...logs.values()]
      .filter(log => !deletedById.has(log.id) || deletedById.get(log.id) < (Number(log.u) || 0))
      .sort((x, y) => x.d.localeCompare(y.d) || x.id.localeCompare(y.id));
    out.dl = deleted;
    return out;
  }

  function mergeCourse(a, b) {
    // buys／leaves は別途和集合にするので、勝者の決着（u 同値時の内容比較）からは除く
    const out = Object.assign({}, newerBy(a, b, omitKeys(['buys', 'leaves'])));
    const leaves = new Map();
    [].concat(a.leaves || [], b.leaves || []).forEach(leave => {
      if (!leave || !leave.id) return;
      const current = leaves.get(leave.id);
      leaves.set(leave.id, current ? newer(current, leave) : leave);
    });
    out.leaves = [...leaves.values()].sort((x, y) => x.since.localeCompare(y.since) || x.id.localeCompare(y.id));
    // plan は newer の勝者ごと丸ごと動く。buys は plan と独立に和集合（両方に無ければフィールドを作らない）
    if (!out.plan) delete out.plan;
    const buys = mergeBuys(a.buys, b.buys);
    if (buys === undefined) delete out.buys;
    else out.buys = buys;
    return out;
  }

  // opts は normalize へそのまま渡す（{ prune: false } で墓碑・dl の掃除を止める）
  function mergeDB(localInput, remoteInput, nowMs, opts) {
    const local = normalize(localInput, nowMs, opts);
    const remote = normalize(remoteInput, nowMs, opts);
    const deleted = mergeDeleted(local.tomb, remote.tomb);
    const deletedById = new Map(deleted.map(item => [item.id, Number(item.u) || 0]));
    const alive = item => !deletedById.has(item.id) || deletedById.get(item.id) < (Number(item.u) || 0);
    const pick = (left, right, merge) => {
      const map = new Map();
      left.forEach(item => map.set(item.id, item));
      right.forEach(item => {
        const current = map.get(item.id);
        map.set(item.id, current ? (merge ? merge(current, item) : newer(current, item)) : item);
      });
      return [...map.values()].filter(alive);
    };
    // extras：LWW＋tomb（moves と同じ）。取消 tomb が古い extra に勝ち、新しい改期は tomb に勝って復活する。
    // 紀錄・moves の孤児判定に使うため、records／moves より先に確定させる
    const extras = pick(local.extras, remote.extras);
    const extrasById = new Map(extras.map(extra => [extra.id, extra]));
    // x: 紀錄は extra が生存し、かつ日付が現行の extra と一致するものだけ有効（改期と出席の競合対策）
    const xRecordValid = record => {
      const extra = extrasById.get(String(record.occ).slice(2));
      return !!extra && record.d === extra.d;
    };
    const pickRecords = (left, right) => {
      const map = new Map();
      // 墓碑で消された候補と、現行の extra に合わない x: 紀錄を先に除いてから「手動優先」で勝者を選ぶ。
      // 先に選ぶと、古い手動紀錄（または旧日付の x: 紀錄）が勝ってから消え、同じ回の有効な紀錄まで一緒に失われる
      [].concat(left || [], right || []).filter(alive)
        .filter(record => !String(record.occ || '').startsWith('x:') || xRecordValid(record)).forEach(record => {
        const key = record.occ ? 'occ:' + record.occ : 'id:' + record.id;
        const current = map.get(key);
        map.set(key, current ? newerRecord(current, record) : record);
      });
      return [...map.values()].filter(alive);
    };
    // x: の move は UI からは作られない。保険として extra が生存しないものと、その m: 子孫を鎖ごと捨てる
    let mergedMoves = pick(local.moves, remote.moves);
    let dropped = new Set(mergedMoves.filter(move => String(move.occ).startsWith('x:') && !extrasById.has(String(move.occ).slice(2))).map(move => move.id));
    while (dropped.size) {
      mergedMoves = mergedMoves.filter(move => !dropped.has(move.id));
      dropped = new Set(mergedMoves.filter(move => String(move.occ).startsWith('m:') && dropped.has(move.occ.slice(2))).map(move => move.id));
    }
    const movesById = new Map(mergedMoves.map(move => [move.id, move]));
    const rootCache = new Map();
    const moveRoot = move => {
      if (rootCache.has(move.id)) return rootCache.get(move.id);
      const seen = new Set();
      let current = move;
      while (String(current.occ || '').startsWith('m:')) {
        const parentId = current.occ.slice(2);
        if (seen.has(parentId) || !movesById.has(parentId)) break;
        seen.add(parentId);
        current = movesById.get(parentId);
      }
      const root = String(current.occ || 'm:' + current.id);
      rootCache.set(move.id, root);
      return root;
    };
    const moveGroups = new Map();
    mergedMoves.forEach(move => {
      const root = moveRoot(move);
      if (!moveGroups.has(root)) moveGroups.set(root, []);
      moveGroups.get(root).push(move);
    });
    const keptMoveIds = new Set();
    moveGroups.forEach(group => {
      const parentIds = new Set(group.filter(move => String(move.occ || '').startsWith('m:')).map(move => move.occ.slice(2)));
      const terminals = group.filter(move => !parentIds.has(move.id));
      const winner = (terminals.length ? terminals : group).reduce((current, move) => current ? newer(current, move) : move, null);
      let current = winner;
      const seen = new Set();
      while (current && !seen.has(current.id)) {
        keptMoveIds.add(current.id);
        seen.add(current.id);
        current = String(current.occ || '').startsWith('m:') ? movesById.get(current.occ.slice(2)) : null;
      }
    });
    const moves = mergedMoves.filter(move => keptMoveIds.has(move.id));
    const movedOccurrences = new Set(moves.map(move => move.occ));
    // adhoc:<recordId> の move が生きている間は、同 id の元紀錄（取消で復元されたもの等）を抑制する。
    // 取消（tomb）と別端末の更新が競合して move が勝った場合に、元日付と調課先の両方が残るのを防ぐ
    const adhocRecordIds = new Set(moves.filter(move => String(move.occ).startsWith('adhoc:')).map(move => move.occ.slice(6)));
    return {
      courses: pick(local.courses, remote.courses, mergeCourse),
      records: pickRecords(local.records, remote.records).filter(record => {
        if (!record.occ) return !adhocRecordIds.has(record.id);
        if (movedOccurrences.has(record.occ)) return false;
        if (record.occ.startsWith('x:')) return xRecordValid(record);  // pickRecords で除外済み（保険）
        return !record.occ.startsWith('m:') || keptMoveIds.has(record.occ.slice(2));
      }),
      homeworks: pick(local.homeworks, remote.homeworks, mergeHw),
      moves,
      extras,
      tomb: deleted,
      _v: DATA_V
    };
  }

  function sortEntities(list) {
    return list.map(item => {
      const copy = clone(item);
      if (Array.isArray(copy.logs)) copy.logs.sort((a, b) => String(a.id).localeCompare(String(b.id)));
      if (Array.isArray(copy.dl)) copy.dl.sort((a, b) => String(a.id).localeCompare(String(b.id)));
      return copy;
    }).sort((a, b) => String(a.id).localeCompare(String(b.id)));
  }

  function canonicalData(db) {
    return {
      courses: sortEntities(db.courses || []),
      records: sortEntities(db.records || []),
      homeworks: sortEntities(db.homeworks || []),
      moves: sortEntities(db.moves || []),
      extras: sortEntities(db.extras || []),
      tomb: sortEntities(db.tomb || []),
      _v: DATA_V
    };
  }

  function fingerprint(db) {
    return stableStringify(canonicalData(db));
  }

  function stripMeta(db) {
    return clone({
      courses: db.courses || [],
      records: db.records || [],
      homeworks: db.homeworks || [],
      moves: db.moves || [],
      extras: db.extras || [],
      tomb: db.tomb || [],
      _v: DATA_V
    });
  }

  function hasContent(db) {
    return !!db && ((db.courses || []).length > 0 || (db.records || []).length > 0 || (db.homeworks || []).length > 0 || (db.moves || []).length > 0 || (db.extras || []).length > 0);
  }

  return {
    DATA_V,
    KEEP_DAYS,
    hash36,
    recSig,
    emptyData,
    validDate,
    validTimeRange,
    addMonths,
    shiftDays,
    dayNum,
    dateOf,
    wdOf,
    weekStartDay,
    ymIndexOf,
    ymString,
    parseYm,
    weekStartOfYm,
    weekMonthOf,
    countWd,
    gridStartDay,
    termStart,
    termIdxAt,
    termByIdx,
    termUnitAt,
    termList,
    termAt,
    moveChains,
    termStatus,
    settledTails,
    retermPreview,
    setTermStartAdj,
    setUnitLimit,
    pruneTermLims,
    setTermEndAdj,
    resetTermAdj,
    rebaseTermLength,
    isOffDay,
    offWeekStarts,
    validateTermPlan,
    packDeduction,
    packTimed,
    recordMinutes,
    hoursToMinutes,
    validBuyAmount,
    packStatus,
    buyTypeFor,
    validateData,
    normalize,
    upgradeV12,
    upgradeV14,
    upgradeV13,
    upgradeV11,
    upgradeV10,
    upgradeV9,
    upgradeV8,
    upgradeV7,
    upgradeV6,
    upgradeV5,
    upgradeV4,
    upgradeV3,
    newer,
    newerRecord,
    mergeBuys,
    mergeCourse,
    mergeHw,
    mergeDB,
    fingerprint,
    stripMeta,
    hasContent
  };
});
