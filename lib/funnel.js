// 利用状況の集計（回数だけ）。
//
// 知りたいのは1つ：診断した人のうち、どれだけが監修の依頼と支払いまで進んだか。
// 人は追いかけない。決めた出来事が起きた回数を日ごとに数え、件数で見る
// （人の数は「訪問者ごとの1回目の診断」の回数で代える。下の funnelSteps）。数えるのは回数だけで、
// IP・訪問者ID・広告文・メールアドレスなど、人や原稿に結びつくものは保存しない。
//
//   キー  mad:fn:<日本時間の日付 YYYY-MM-DD>:<名前>[:<区分>]
//   値    回数（整数）
//   期限  400日
//
// 本番（Vercel の production）だけが上のキーに数える。プレビュー・開発・手元は mad:fn:<環境>:… に数える
// （保存先を本番と共有していても、プレビューや手元で起きた出来事は本番の件数に入らない。下の keyPrefix）。
// 支払い済みは、本番ではテスト用の支払い画面のものを数えない（下の countsAsPayment）。
//
// ほかに持つのは「二重に数えないための印」だけ（mad:fn:seen:<一方向に変換した値>・回数と同じ400日）。
// 元の値（依頼ID・Stripe の支払い画面のID）は、ここには保存しない。
//
// 名前も区分も、下の一覧にあるものだけを数える。一覧に無い名前は捨てる。
// 一覧に無い区分は区分だけを捨て、名前の合計には数える（古い画面が残っていても合計は合う）。
//
// 計測の失敗で本体を止めない。保存先が使えないときは何もしない。例外は外へ出さない。

import crypto from "crypto";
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
  guide_shown: [],                          // 3回目以降の案内（LINE）が出た（ページを開いている間に1回）
  limit_shown: [],                          // 上限のお知らせが出た（ページを開くたびに1回。開き直せばまた数える）
  sup_seen: [],                             // 結果の下の監修カードが画面に入った（いま診断した結果につき1回）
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
  s_dx_ok: ATTEMPTS,                        // 診断APIが結果を返した（区分＝その訪問者の何回目か。n1 の回数が「診断した人」の目安）
  s_dx_fail: FAIL_KINDS,                    // 診断APIが失敗を返した
  s_sup_created: [],                        // 監修の依頼を作った（支払い画面のURLを返した）
  s_sup_resume: [],                         // 支払い画面を開き直した
  s_sup_paid: [],                           // 監修の支払いが済んだ（依頼1件につき1回。countSupervisePaid）
  s_pro_checkout: ["individual", "corporate"], // 有料プランの支払い画面を作った
  s_pro_paid: [],                           // 有料プランの支払いが済んだ（このアプリが作った支払い画面1件につき1回。全額割引など支払いの無い成立は数えない）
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

// 環境ごとにキーの頭を分ける。本番だけが mad:fn:、ほかは mad:fn:preview:／mad:fn:development:／mad:fn:local:。
// 読む側（readFunnel）も同じ頭を使うので、プレビューの読む口はプレビューの数だけを返す。
export function scopeName(env = process.env) {
  const v = env.VERCEL_ENV;
  return v === "production" || v === "preview" || v === "development" ? v : "local";
}
export function keyPrefix(env = process.env) {
  const scope = scopeName(env);
  return scope === "production" ? KEY_PREFIX : `${KEY_PREFIX}${scope}:`;
}

// 本番の欄には、Stripe のテスト用の支払い画面（cs_test_…）で払われたものを数えない。
// いまの鍵でなく、その支払い画面のIDで決める。鍵を本番用に替えた後で試しの依頼が開かれても、プレビューで
// 作った依頼が本番のドメインで開かれても（依頼の記録は環境で分かれていない）、本番の件数には入らない。
// プレビュー・手元の欄には数える（流れを確かめられるように）。
// 支払い画面のIDが分からないときは数える（支払い済みの依頼には必ず支払い画面のIDが残るので、ふつうは起きない。
// 分からないときに数えない側へ倒すと、呼ぶ側の渡し忘れで本番の件数が黙って0になる）。
// 依頼の作成やボタンの回数は、利用者が実際に進んだ数なので、鍵がテスト用でも数える。
export function isTestSession(sessionId) {
  return typeof sessionId === "string" && sessionId.startsWith("cs_test_");
}
export function countsAsPayment(sessionId, env = process.env) {
  return !(keyPrefix(env) === KEY_PREFIX && isTestSession(sessionId));
}

// いま本番が Stripe のテスト用の鍵で動いているか（読む口が「支払いの段は数えていない」と伝えるため）。
export function paymentsAreTest(env = process.env) {
  return env.VERCEL_ENV === "production" && /^(sk|rk)_test_/.test(env.STRIPE_SECRET_KEY || "");
}

export function keyFor(day, name, dim) {
  return `${keyPrefix()}${day}:${name}${dim ? `:${dim}` : ""}`;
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

const INCR_ONCE_LUA = `
if redis.call('SET', KEYS[1], '1', 'NX', 'EX', ARGV[1]) then
  for i = 2, #KEYS do
    local v = redis.call('INCR', KEYS[i])
    if v == 1 then redis.call('EXPIRE', KEYS[i], ARGV[2]) end
  end
  return 1
end
return 0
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
        const slice = keys.slice(i, i + 400);
        const part = await redisCommand(["MGET", ...slice]);
        // 返ってきた数が合わないまま詰めると、後ろの値が別の出来事・別の日の欄にずれる。間違った表を返さずに止める。
        if (!Array.isArray(part) || part.length !== slice.length) throw new Error("funnel mget: unexpected reply");
        for (const v of part) out.push(parseInt(v || "0", 10) || 0);
      }
      return out;
    },
    // 同じ印につき1回だけ数える（Stripe の通知の再送で二重に数えないため）。
    // 印を付けるのと数えるのを1つのスクリプトで行う。印だけ付いて数え損なう、が起きない。
    async incrOnce(markKey, markTtlSec, keys, ttlSec) {
      const r = await redisCommand([
        "EVAL", INCR_ONCE_LUA, String(keys.length + 1), markKey, ...keys, String(markTtlSec), String(ttlSec),
      ]);
      return Number(r) === 1;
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
    async incrOnce(markKey, _markTtlSec, keys) {
      if (seen.has(markKey)) return false;
      seen.add(markKey);
      for (const k of keys) counts.set(k, (counts.get(k) || 0) + 1);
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

// 時間切れで諦めても、保存先への要求は取り消せない。後から届いて数えられることがある
// （bump が false を返しても「数えていない」とは限らない。戻り値を件数の判断に使わない）。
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

// 同じ印（Stripe の支払い画面のIDなど）につき1回だけ数える。数えたら true。
// 印を付けるのと数えるのは保存先の中で1つの操作（片方だけ起きることはない）。
// 印は元の値のまま保存しない。支払い画面のIDは Stripe の側で支払った人につながるので、
// 一方向に変換した値（SHA-256 の先頭32桁）だけを持つ。元のIDは長い乱数で、変換後の値からは戻せない。
// 印の期限は回数と同じ400日（支払い済みの依頼の保管期間と同じ。印が先に切れて数え直す、が起きない）。
// 鍵つきの変換（HMAC）にはしていない。鍵を替えると印が全部変わり、状況の画面が開かれるたびに数え直すことになる。
// 依頼IDは同じ保存先に依頼の記録として元からあるので、印から新しく分かることは無い。
const MARK_TTL_SEC = TTL_SEC;

export function markKeyFor(mark) {
  const digest = crypto.createHash("sha256").update(String(mark)).digest("hex").slice(0, 32);
  return `${keyPrefix()}seen:${digest}`;
}
// 結果は4通り：counted（いま数えた）／seen（もう数えてある）／skipped（数える対象でない・保存先なし）／failed（失敗）
async function onceResult(mark, name, dim, { store, now, timeoutMs = BUMP_TIMEOUT_MS } = {}) {
  try {
    if (!mark) return "skipped";
    const keys = keysFor(name, dim, now);
    if (keys.length === 0) return "skipped";
    const s = store || getFunnelStore();
    if (!s || !s.available()) return "skipped";
    const first = await within(s.incrOnce(markKeyFor(mark), MARK_TTL_SEC, keys, TTL_SEC), timeoutMs);
    return first === true ? "counted" : "seen";
  } catch (e) {
    console.error("funnel bumpOnce failed:", e && e.message);
    return "failed";
  }
}

// 支払いの件数に使うので、失敗（保存先の一時的な不調・時間切れ）のときは1度だけやり直す。
// 印と加算は1つの操作なので、1回目が実は届いていても、やり直しで二重には数えない。
// opts.retry === false ならやり直さない（何度も呼ばれる所で、応答を待たせないため）。
export async function bumpOnce(mark, name, dim, opts) {
  let r = await onceResult(mark, name, dim, opts);
  if (r === "failed" && !(opts && opts.retry === false)) r = await onceResult(mark, name, dim, opts);
  return r === "counted";
}

// 監修の支払い済みを、依頼1件につき1回数える。数えたら true。
// 印は依頼ID。次の3か所から呼ばれ、どこから何度呼ばれても1回しか数えない。
// 数えるのは「一度でも支払い済みになった依頼」（その後に取消・返金になっても、支払いがあった件数として残す）。
// どこから呼んでも、now に支払い済みになった時刻を、sessionId にその依頼の支払い画面のIDを渡す
// （数える日をそろえるため／本番の欄にテスト用の支払いを入れないため）。
//   - Stripe の通知（webhook）：受付済みに変えたのがその通知でなくても、毎回呼ぶ
//   - 状況の照会（status）：開くたびに呼ぶ（やり直しなし）
//   - 支払いの開き直し（resume）：そこで支払い済みが見つかったとき
// やり直しても数え損ねたとき（通知は 200 を返すので Stripe は再送しない）は、利用者が依頼の状況の画面を
// 開いたときに取り戻す。支払いのあとは状況の画面へ戻るので、ふつうはその場で取り戻せる。
// 取り戻した件数は、開いた日でなく、依頼が受付済み（支払い済み）に変わった日に入る。この仕組みを入れる前に
// 支払いが済んでいた依頼も、状況の画面が開かれたときに、その日の件数として入る（その日の「依頼を作った」は
// 数えていないので0のまま）。「受付済みに変わった日」は、こちらが支払いを確かめた日。通知が届かず、利用者が
// 数日後に状況の画面を開いて初めて確かめられた依頼は、その開いた日になる。
export async function countSupervisePaid(requestId, opts = {}) {
  if (!requestId) return false;
  const { sessionId, ...rest } = opts || {};
  if (!countsAsPayment(sessionId)) return false;
  return bumpOnce(`sup:${requestId}`, "s_sup_paid", undefined, rest);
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

  return {
    days: dayList,
    events,
    funnel: funnelSteps(events),
    // 診断した人の目安（訪問者ごとの1回目の診断の回数。段の最初は、何回目かを問わない診断の回数）
    people: events.s_dx_ok.dims.n1.total,
    // どの環境の件数か（production／preview／development／local）
    scope: scopeName(),
    // 本番が Stripe のテスト用の鍵で動いているあいだは true（テスト用の支払いは本番の件数に数えない）
    testPayments: paymentsAreTest(),
    // 段に入れない申込の入口：カードの「支払いは後で（メールで申し込む）」を押した回数
    mailClicks: events.sup_mail_click.dims.card.total,
    backend: s ? s.backend : "none",
  };
}

// 診断 → 監修カード → 依頼 → 支払い の段と、前の段に対する割合。
//
// 読むときの注意（source を付けてある）：
// - どの段も「回数」で、同じ人・同じ依頼を追いかけた数ではない。段は診断1回を単位にそろえてある
//   （診断できた回数 → その結果のカードが画面に入った回数 → …）。人の数と回数を同じ列で割らない。
// - server の段はサーバーが数えた件数。client の段は画面から届いた回数で、広告ブロックや通信の中断で
//   少なめに出る。押した回数なので、同じ人が2回押せば2になる。
// - 割合は「同じ期間の件数どうしの比」。支払いは通知が届いた日に数えるので、前の期間に作った依頼の
//   支払いが混ざる。件数が少ないうちは大きく揺れ、100% を超えることがある。転換率の目安として読む。
//
// 「診断した人」は段に入れず、readFunnel が people として別に返す（s_dx_ok の n1＝訪問者ごとの1回目の診断）。
// これも目安：訪問者は Cookie で見分け、最初の利用から24時間で数え直す（日付の区切りとは合わないので、
// 1日だけの集計では崩れる。7日以上で読む）。
//   多めに出る：Cookie を返さないクライアントは毎回1回目として数えられる。利用回数の保存先が不調のあいだも同じ。
//   少なめに出る：「何回目か」は無料枠の数で、薬のリスト整理（/soudan）と共有している。そちらを先に使った人の
//   最初の診断は2回目以降に入る。有料プランの利用者（pro）も入らない。
// 画面の段は、同じIPから1時間120回までしか受け取らない（/api/ev）。大勢が同じ出口から使うと少なめに出る。
// - 段に入れるボタンは、監修カードの「依頼してお支払いへ」だけ。次の段（依頼を作った）につながるのが
//   これだけだから。「支払いは後で（メール）」は依頼を作らないので段には入れず、mailClicks として別に返す
//   （メールが実際に届いたかは、メールの側で確かめる）。上限のお知らせ・依頼状況の画面のボタンも入れない。
export function funnelSteps(events) {
  const n = (name) => (events[name] ? events[name].total : 0);
  const d = (name, dim) => (events[name] && events[name].dims[dim] ? events[name].dims[dim].total : 0);
  const steps = [
    { key: "diagnosed", source: "server", label: "診断できた回数（サーバー）", count: n("s_dx_ok") },
    { key: "card_seen", source: "client", label: "監修カードが画面に入った（画面）", count: n("sup_seen") },
    { key: "pay_click", source: "client", label: "カードの「依頼してお支払いへ」を押した回数（画面）", count: d("sup_pay_click", "card") },
    { key: "request_created", source: "server", label: "依頼を作った（支払い画面へ・サーバー）", count: n("s_sup_created") },
    { key: "paid", source: "server", label: "支払いが済んだ（サーバー）", count: n("s_sup_paid") },
  ];
  const first = steps[0].count;
  return steps.map((step, i) => ({
    ...step,
    ofPrev: i === 0 || steps[i - 1].count === 0 ? null : step.count / steps[i - 1].count,
    ofFirst: i === 0 || first === 0 ? null : step.count / first,
  }));
}
