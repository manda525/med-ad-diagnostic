// 利用状況の集計（回数だけ）。
//
// 知りたいのは1つ：診断した人のうち、何人が監修の依頼と支払いまで進んだか。
// そのために、決めた出来事が起きた回数を日ごとに数える。数えるのは回数だけで、
// IP・訪問者ID・広告文・メールアドレスなど、人や原稿に結びつくものは保存しない。
//
//   キー  mad:fn:<日本時間の日付 YYYY-MM-DD>:<名前>[:<区分>]
//   値    回数（整数）
//   期限  400日
//
// 名前も区分も、下の一覧にあるものだけを数える。一覧に無い名前は捨てる。
// 一覧に無い区分は区分だけを捨て、名前の合計には数える（古い画面が残っていても合計は合う）。
//
// 計測の失敗で本体を止めない。保存先が使えないときは何もしない。例外は外へ出さない。

import { redisConfigured, redisCommand } from "./usage";

export const KEY_PREFIX = "mad:fn:";
export const TTL_SEC = 60 * 60 * 24 * 400;
export const MAX_DAYS = 92;

const FAIL_KINDS = ["network", "limit", "busy", "refused", "timeout", "parse", "input", "config", "system"];
const ATTEMPTS = ["n1", "n2", "n3", "n4", "n5", "pro"];

// 画面側（ブラウザ）から送ってよい出来事。値はその出来事で使える区分。
export const CLIENT_EVENTS = {
  dx_run: ATTEMPTS,                         // 「リスク診断を実行」を押した（その日の何回目か）
  dx_ok: [],                                // 結果が画面に出た
  dx_fail: FAIL_KINDS,                      // 診断できなかった（lib/failure.js の分類）
  guide_shown: [],                          // 3回目以降の案内（LINE）が出た
  limit_shown: [],                          // 上限のお知らせが出た
  sup_seen: [],                             // 結果の下の監修カードが画面に入った
  sup_pay_click: ["card"],                  // 「依頼してお支払いへ」
  sup_mail_click: ["card", "limit", "status"], // 「支払いは後で（メール）」／上限のお知らせ・依頼状況の画面から
  sup_resume_click: ["status"],             // 依頼状況の画面で支払いを開き直した
  consult_open: ["header"],                 // ナビの「監修相談」を開いた
  consult_mail_click: ["card", "header", "consult"], // 「まずは無料で相談」「メールで相談」
  line_click: ["guide", "consult"],         // LINE
  pro_click: ["top", "soudan"],             // 有料プランの購入ボタン（2026-09-24 から画面に出していない）
  hist_open: [],                            // 「履歴 N件」
  hist_restore: ["result", "input"],        // 履歴から結果・入力を戻した
  pdf_save: [],                             // 「PDFで保存」
};

// サーバーだけが数える出来事（こちらが正）。画面からは送れない。
export const SERVER_EVENTS = {
  s_dx_ok: [],                              // 診断APIが結果を返した
  s_dx_fail: FAIL_KINDS,                    // 診断APIが失敗を返した
  s_sup_created: [],                        // 監修の依頼を作った（支払い画面のURLを返した）
  s_sup_resume: [],                         // 支払い画面を開き直した
  s_sup_paid: [],                           // 監修の支払いが済んだ（依頼1件につき1回）
  s_pro_checkout: ["individual", "corporate"], // 有料プランの支払い画面を作った
  s_pro_paid: [],                           // 有料プランの支払いが済んだ
};

const ALL_EVENTS = { ...CLIENT_EVENTS, ...SERVER_EVENTS };

export function isClientEvent(name) {
  return typeof name === "string" && Object.prototype.hasOwnProperty.call(CLIENT_EVENTS, name);
}

function knownEvent(name) {
  return typeof name === "string" && Object.prototype.hasOwnProperty.call(ALL_EVENTS, name);
}

function knownDim(name, dim) {
  return typeof dim === "string" && ALL_EVENTS[name].includes(dim);
}

// 日本時間の日付（YYYY-MM-DD）。日付の切り替わりは日本時間の0時。
export function jstDay(now = Date.now()) {
  return new Date(now + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function keyFor(day, name, dim) {
  return `${KEY_PREFIX}${day}:${name}${dim ? `:${dim}` : ""}`;
}

// 数えるキーの一覧を返す。一覧に無い名前なら空。
export function keysFor(name, dim, now = Date.now()) {
  if (!knownEvent(name)) return [];
  const day = jstDay(now);
  const keys = [keyFor(day, name)];
  if (knownDim(name, dim)) keys.push(keyFor(day, name, dim));
  return keys;
}

// ---- 保存先 -----------------------------------------------------------------

const INCR_LUA = `
for i = 1, #KEYS do
  local v = redis.call('INCR', KEYS[i])
  if v == 1 then redis.call('EXPIRE', KEYS[i], ARGV[1]) end
end
return #KEYS
`;

function redisFunnelStore() {
  return {
    backend: "redis",
    available: () => true,
    async incr(keys, ttlSec) {
      await redisCommand(["EVAL", INCR_LUA, String(keys.length), ...keys, String(ttlSec)]);
    },
    async mget(keys) {
      const out = [];
      for (let i = 0; i < keys.length; i += 400) {
        const part = await redisCommand(["MGET", ...keys.slice(i, i + 400)]);
        for (const v of part || []) out.push(parseInt(v || "0", 10) || 0);
      }
      return out;
    },
    // 同じ印は1回だけ通す（Stripe の通知の再送で二重に数えないため）
    async once(key, ttlSec) {
      const ok = await redisCommand(["SET", key, "1", "NX", "EX", String(ttlSec)]);
      return ok === "OK";
    },
  };
}

// ローカル開発とテスト用。インスタンスをまたいで共有されない。
export function createMemoryFunnelStore() {
  const counts = new Map();
  const seen = new Set();
  return {
    backend: "memory",
    available: () => true,
    async incr(keys) {
      for (const k of keys) counts.set(k, (counts.get(k) || 0) + 1);
    },
    async mget(keys) {
      return keys.map((k) => counts.get(k) || 0);
    },
    async once(key) {
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    },
  };
}

const unavailableStore = { backend: "none", available: () => false };
const MEMORY_SLOT = "__madFunnelMemoryStore";

// Upstash があればそれ。無ければ、ローカルのときだけメモリ。
// Vercel 上で Upstash が無いときは数えない（インスタンスごとのメモリに数えても読めないため）。
export function getFunnelStore() {
  if (redisConfigured()) return redisFunnelStore();
  if (!process.env.VERCEL_ENV) {
    if (!globalThis[MEMORY_SLOT]) globalThis[MEMORY_SLOT] = createMemoryFunnelStore();
    return globalThis[MEMORY_SLOT];
  }
  return unavailableStore;
}

// ---- 数える -----------------------------------------------------------------

// 保存先の応答を待つ上限。診断や支払いの処理の途中で呼ぶので、保存先が固まっても本体を待たせない。
export const BUMP_TIMEOUT_MS = 1500;

function within(promise, ms) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ms}ms`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// 1回数える。数えたら true。どんな失敗でも例外を出さず false を返す。
export async function bump(name, dim, { store, now, timeoutMs = BUMP_TIMEOUT_MS } = {}) {
  try {
    const keys = keysFor(name, dim, now);
    if (keys.length === 0) return false;
    const s = store || getFunnelStore();
    if (!s || !s.available()) return false;
    await within(s.incr(keys, TTL_SEC), timeoutMs);
    return true;
  } catch (e) {
    console.error("funnel bump failed:", e && e.message);
    return false;
  }
}

// 同じ印（Stripe のイベントIDなど）につき1回だけ数える。
export async function bumpOnce(mark, name, dim, { store, now, timeoutMs = BUMP_TIMEOUT_MS } = {}) {
  try {
    if (!knownEvent(name) || !mark) return false;
    const s = store || getFunnelStore();
    if (!s || !s.available()) return false;
    const first = await within(s.once(`${KEY_PREFIX}seen:${String(mark).slice(0, 80)}`, 60 * 60 * 24 * 30), timeoutMs);
    if (!first) return false;
    return bump(name, dim, { store: s, now, timeoutMs });
  } catch (e) {
    console.error("funnel bumpOnce failed:", e && e.message);
    return false;
  }
}

// ---- 読む -------------------------------------------------------------------

export function clampDays(raw) {
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return 14;
  return Math.min(MAX_DAYS, n);
}

// 直近 days 日ぶんを、日付×名前の表にして返す（今日を含む。古い日が先）。
export async function readFunnel({ store, days = 14, now = Date.now() } = {}) {
  const s = store || getFunnelStore();
  const span = clampDays(days);
  const dayList = [];
  for (let i = span - 1; i >= 0; i--) dayList.push(jstDay(now - i * 24 * 60 * 60 * 1000));

  const slots = []; // [name, dim|null, dayIndex]
  const keys = [];
  for (const [name, dims] of Object.entries(ALL_EVENTS)) {
    for (const dim of [null, ...dims]) {
      dayList.forEach((day, di) => {
        slots.push([name, dim, di]);
        keys.push(keyFor(day, name, dim));
      });
    }
  }
  const values = s && s.available() ? await s.mget(keys) : keys.map(() => 0);

  const events = {};
  for (const [name, dims] of Object.entries(ALL_EVENTS)) {
    events[name] = { total: 0, byDay: dayList.map(() => 0), dims: {} };
    for (const dim of dims) events[name].dims[dim] = { total: 0, byDay: dayList.map(() => 0) };
  }
  slots.forEach(([name, dim, di], i) => {
    const v = values[i] || 0;
    const row = dim ? events[name].dims[dim] : events[name];
    row.byDay[di] = v;
    row.total += v;
  });

  return { days: dayList, events, funnel: funnelSteps(events), backend: s ? s.backend : "none" };
}

// 診断 → 監修カード → 依頼 → 支払い の段と、前の段に対する割合。
export function funnelSteps(events) {
  const n = (name) => (events[name] ? events[name].total : 0);
  const steps = [
    { key: "diagnosed", label: "診断できた（サーバー）", count: n("s_dx_ok") },
    { key: "card_seen", label: "監修カードが画面に入った", count: n("sup_seen") },
    { key: "apply_click", label: "依頼のボタンを押した（支払いへ＋メール）", count: n("sup_pay_click") + n("sup_mail_click") },
    { key: "request_created", label: "依頼を作った（支払い画面へ・サーバー）", count: n("s_sup_created") },
    { key: "paid", label: "支払いが済んだ（サーバー）", count: n("s_sup_paid") },
  ];
  const first = steps[0].count;
  return steps.map((step, i) => ({
    ...step,
    ofPrev: i === 0 || steps[i - 1].count === 0 ? null : step.count / steps[i - 1].count,
    ofFirst: i === 0 || first === 0 ? null : step.count / first,
  }));
}
