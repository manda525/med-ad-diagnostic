// 利用状況の集計（回数だけ）の回帰テスト。
//
//   npm run test:funnel
//
// Upstash は実際には呼ばない（fetch を偽物に差し替える）。外部通信も費用もかからない。
// 本番コードは ESM だが package.json は CJS 扱いなので、ソースを一時ディレクトリへ .mjs として
// 展開してから読み込む（tests/supervise-request.test.mjs と同じ方法）。

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "med-ad-funnel-test-"));

const REDIS_VARS = ["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "KV_REST_API_URL", "KV_REST_API_TOKEN",
  "UPSTASH_REDIS_REST_KV_REST_API_URL", "UPSTASH_REDIS_REST_KV_REST_API_TOKEN"];
// テスト用の値。本物の鍵の形に見えないよう、語をつないで作る（秘密情報の検査に掛けないため）
const dummy = (...words) => words.join("-");
process.env.APP_TOKEN_SECRET = dummy("unit", "check", "only", "value");
process.env.SUPERVISE_ADMIN_TOKEN = dummy("unit", "check", "admin", "value");
delete process.env.VERCEL_ENV;
for (const k of REDIS_VARS) delete process.env[k];

const LOCAL = ["supervise", "entitlement", "usage", "requestStore", "superviseRequest", "funnel", "track",
  "failure", "engine", "stripe"];
function stage(src, dest) {
  let code = fs.readFileSync(path.join(root, src), "utf8");
  code = code.replace(/from "((?:\.\.\/)*(?:\.\/)?(?:lib\/)?)(\w+)"/g, (m, _p, name) =>
    LOCAL.includes(name) ? `from "./${name}.mjs"` : m);
  fs.writeFileSync(path.join(tmp, dest), code);
}
for (const n of ["supervise", "entitlement", "usage", "requestStore", "superviseRequest", "funnel", "track", "failure"]) {
  stage(`lib/${n}.js`, `${n}.mjs`);
}
// 診断APIの「数え方」だけを見るための代役（照合エンジンと Stripe は本物を読まない）
fs.writeFileSync(path.join(tmp, "engine.mjs"),
  "export const OUTPUT_SCHEMA = {}; export const RULE_VER = 'vT'; export const RULE_COUNT = 0;\n" +
  "export function buildPrompt() { return { system: 's', user: 'u', matched: [], laws: [] }; }\n");
fs.writeFileSync(path.join(tmp, "stripe.mjs"), "export function getStripe() { throw new Error('not used in this test'); }\n");
stage("pages/api/ev.js", "h_ev.mjs");
stage("pages/api/funnel.js", "h_funnel.mjs");
stage("pages/api/diagnose.js", "h_diagnose.mjs");

const load = (n) => import(pathToFileURL(path.join(tmp, `${n}.mjs`)).href);
const F = await load("funnel");
const T = await load("track");
const R = await load("superviseRequest");
const Store = await load("requestStore");
const H = {
  ev: (await load("h_ev")).default,
  funnel: (await load("h_funnel")).default,
  diagnose: (await load("h_diagnose")).default,
};

let pass = 0, fail = 0;
const t = async (name, fn) => {
  try { await fn(); pass++; console.log(`  ok   ${name}`); }
  catch (e) { fail++; console.log(`  FAIL ${name}\n       ${e.message}`); }
};
const section = (s) => console.log(`\n[${s}]`);

const at = (iso) => Date.parse(iso);
const NOON = at("2026-12-22T03:00:00Z"); // 日本時間 12/22 12:00
const get = async (store, key) => (await store.mget([key]))[0];

function mockRes() {
  return {
    headers: {}, statusCode: null, body: undefined, ended: false,
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    end() { this.ended = true; return this; },
  };
}
const call = async (h, r) => { const res = mockRes(); await h(r, res); return res; };
const evReq = (body, over = {}) => ({
  method: "POST", headers: { "x-forwarded-for": "10.7.0.1", host: "radar.example", ...(over.headers || {}) },
  body, query: {}, socket: {}, ...over, headers: { "x-forwarded-for": "10.7.0.1", host: "radar.example", ...(over.headers || {}) },
});
// ローカルのメモリ保存（getFunnelStore が返す実体）を毎回まっさらにする
const freshGlobal = () => { delete globalThis.__madFunnelMemoryStore; return F.getFunnelStore(); };
const today = () => F.jstDay(); // 検査のたびに取り直す（数える瞬間と読む瞬間の間で日本時間0時をまたぐ場合だけは落ちる）

// ============================================================================
section("名前と区分の一覧");
await t("一覧に無い名前は数えない（キーを作らない）", async () => {
  const store = F.createMemoryFunnelStore();
  assert.deepEqual(F.keysFor("page_view", undefined, NOON), []);
  assert.equal(await F.bump("page_view", undefined, { store, now: NOON }), false);
  assert.equal(await F.bump("", undefined, { store, now: NOON }), false);
  assert.equal(await F.bump(null, undefined, { store, now: NOON }), false);
  assert.equal(await F.bump({ a: 1 }, undefined, { store, now: NOON }), false);
});
await t("オブジェクトが元から持つ名前（constructor・__proto__・toString）でも数えない", async () => {
  const store = F.createMemoryFunnelStore();
  for (const n of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    assert.equal(await F.bump(n, undefined, { store, now: NOON }), false, n);
    assert.equal(F.isClientEvent(n), false, n);
  }
});
await t("一覧にある名前は、名前のキーを1つ増やす", async () => {
  const store = F.createMemoryFunnelStore();
  assert.equal(await F.bump("dx_ok", undefined, { store, now: NOON }), true);
  assert.equal(await F.bump("dx_ok", undefined, { store, now: NOON }), true);
  assert.equal(await get(store, "mad:fn:local:2026-12-22:dx_ok"), 2);
});
await t("一覧にある区分は、名前の合計と区分の両方を増やす", async () => {
  const store = F.createMemoryFunnelStore();
  await F.bump("dx_fail", "timeout", { store, now: NOON });
  assert.equal(await get(store, "mad:fn:local:2026-12-22:dx_fail"), 1);
  assert.equal(await get(store, "mad:fn:local:2026-12-22:dx_fail:timeout"), 1);
});
await t("一覧に無い区分は区分だけ捨て、名前の合計には数える", async () => {
  const store = F.createMemoryFunnelStore();
  assert.deepEqual(F.keysFor("sup_pay_click", "footer", NOON), ["mad:fn:local:2026-12-22:sup_pay_click"]);
  // ほかの出来事の区分を借りても通らない
  assert.deepEqual(F.keysFor("sup_pay_click", "timeout", NOON), ["mad:fn:local:2026-12-22:sup_pay_click"]);
  // 区分に原稿やメールのような文字列を入れてもキーにならない
  assert.deepEqual(F.keysFor("dx_run", "someone@example.com", NOON), ["mad:fn:local:2026-12-22:dx_run"]);
  assert.deepEqual(F.keysFor("dx_run", { x: 1 }, NOON), ["mad:fn:local:2026-12-22:dx_run"]);
  await F.bump("sup_pay_click", "footer", { store, now: NOON });
  assert.equal(await get(store, "mad:fn:local:2026-12-22:sup_pay_click"), 1);
  assert.equal(await get(store, "mad:fn:local:2026-12-22:sup_pay_click:footer"), 0);
});
await t("サーバーだけが数える名前（s_ で始まる）は、画面から送れる一覧に入っていない", () => {
  for (const n of Object.keys(F.SERVER_EVENTS)) {
    assert.ok(n.startsWith("s_"), n);
    assert.equal(F.isClientEvent(n), false, n);
  }
  for (const n of Object.keys(F.CLIENT_EVENTS)) assert.ok(!n.startsWith("s_"), n);
});
await t("キーに入るのは日付・名前・区分だけ（人や原稿に結びつく値の入る場所が無い）", () => {
  const re = /^mad:fn:local:\d{4}-\d{2}-\d{2}:[a-z_]+(:[a-z0-9]+)?$/;
  for (const [name, dims] of Object.entries({ ...F.CLIENT_EVENTS, ...F.SERVER_EVENTS })) {
    for (const dim of [undefined, ...dims]) for (const k of F.keysFor(name, dim, NOON)) assert.match(k, re);
  }
});

// ============================================================================
section("環境ごとに欄を分ける");
const withEnv = async (vars, fn) => {
  const keep = {};
  for (const [k, v] of Object.entries(vars)) { keep[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); }
  finally { for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
};
await t("本番だけが mad:fn: に数える。プレビュー・開発・手元は別の頭", async () => {
  assert.equal(F.keyPrefix({ VERCEL_ENV: "production" }), "mad:fn:");
  assert.equal(F.keyPrefix({ VERCEL_ENV: "preview" }), "mad:fn:preview:");
  assert.equal(F.keyPrefix({ VERCEL_ENV: "development" }), "mad:fn:development:");
  assert.equal(F.keyPrefix({}), "mad:fn:local:");
  assert.equal(F.keyPrefix({ VERCEL_ENV: "x:y z" }), "mad:fn:local:"); // 知らない値をキーに入れない
  assert.equal(F.scopeName({ VERCEL_ENV: "production" }), "production");
  assert.equal(F.scopeName({}), "local");
  assert.equal((await F.readFunnel({ store: F.createMemoryFunnelStore(), days: 1, now: NOON })).scope, "local");
});
await t("同じ保存先でも、プレビューの数は本番の集計に出ない。印も環境ごと", async () => {
  const store = F.createMemoryFunnelStore();
  const o = { store, now: NOON };
  await withEnv({ VERCEL_ENV: "preview" }, async () => {
    await F.bump("s_dx_ok", "n1", o);
    assert.equal(await F.countSupervisePaid("SV-ENV-0001", o), true);
    assert.equal((await F.readFunnel({ store, days: 1, now: NOON })).events.s_dx_ok.total, 1);
  });
  await withEnv({ VERCEL_ENV: "production" }, async () => {
    const out = await F.readFunnel({ store, days: 1, now: NOON });
    assert.equal(out.events.s_dx_ok.total, 0);
    assert.equal(out.events.s_sup_paid.total, 0);
    await F.bump("s_dx_ok", "n1", o);
    assert.equal(await get(store, "mad:fn:2026-12-22:s_dx_ok"), 1);
    // プレビューで付いた印は、本番の同じ依頼IDを止めない
    assert.equal(await F.countSupervisePaid("SV-ENV-0001", o), true);
    assert.equal(await get(store, "mad:fn:2026-12-22:s_sup_paid"), 1);
  });
  assert.equal(await get(store, "mad:fn:preview:2026-12-22:s_dx_ok"), 1);
});
await t("本番の欄には、テスト用の支払い画面（cs_test_…）の支払いを数えない。鍵でなく支払い画面のIDで決める", async () => {
  assert.equal(F.isTestSession("cs_test_a1B2"), true);
  assert.equal(F.isTestSession("cs_live_a1B2"), false);
  assert.equal(F.isTestSession(undefined), false);
  assert.equal(F.countsAsPayment("cs_test_x", { VERCEL_ENV: "production" }), false);
  assert.equal(F.countsAsPayment("cs_live_x", { VERCEL_ENV: "production" }), true);
  assert.equal(F.countsAsPayment("cs_test_x", { VERCEL_ENV: "preview" }), true);   // プレビューの欄には数える
  assert.equal(F.countsAsPayment("cs_test_x", {}), true);                          // 手元の欄にも数える
  const store = F.createMemoryFunnelStore();
  const o = { store, now: NOON };
  const liveKey = ["sk", "live", "localcheck"].join("_");
  // 鍵を本番用に替えた後で、試しの依頼（テスト用の支払い画面）が開かれても数えない
  await withEnv({ VERCEL_ENV: "production", STRIPE_SECRET_KEY: liveKey }, async () => {
    assert.equal(await F.countSupervisePaid("SV-TEST-0001", { ...o, sessionId: "cs_test_old" }), false);
    assert.equal(await F.countSupervisePaid("SV-TEST-0001", { ...o, sessionId: "cs_test_old" }), false);
    assert.equal(await get(store, "mad:fn:2026-12-22:s_sup_paid"), 0);
    assert.equal(await F.countSupervisePaid("SV-LIVE-0001", { ...o, sessionId: "cs_live_new" }), true);
    assert.equal(await get(store, "mad:fn:2026-12-22:s_sup_paid"), 1);
  });
  // プレビューでは、テスト用の支払いをプレビューの欄に数える（流れを確かめられる）
  await withEnv({ VERCEL_ENV: "preview" }, async () => {
    assert.equal(await F.countSupervisePaid("SV-TEST-0001", { ...o, sessionId: "cs_test_old" }), true);
    assert.equal(await get(store, "mad:fn:preview:2026-12-22:s_sup_paid"), 1);
  });
  await withEnv({ VERCEL_ENV: "production" }, async () => {
    assert.equal(await get(store, "mad:fn:2026-12-22:s_sup_paid"), 1);
  });
});
await t("本番がテスト用の鍵で動いているあいだは、読む口がそれを伝える（testPayments）", async () => {
  const testKey = ["sk", "test", "localcheck"].join("_");
  const liveKey = ["sk", "live", "localcheck"].join("_");
  assert.equal(F.paymentsAreTest({ VERCEL_ENV: "production", STRIPE_SECRET_KEY: testKey }), true);
  assert.equal(F.paymentsAreTest({ VERCEL_ENV: "production", STRIPE_SECRET_KEY: liveKey }), false);
  assert.equal(F.paymentsAreTest({ VERCEL_ENV: "preview", STRIPE_SECRET_KEY: testKey }), false);
  assert.equal(F.paymentsAreTest({}), false);
  const store = F.createMemoryFunnelStore();
  await withEnv({ VERCEL_ENV: "production", STRIPE_SECRET_KEY: testKey }, async () => {
    assert.equal((await F.readFunnel({ store, days: 1, now: NOON })).testPayments, true);
  });
  assert.equal((await F.readFunnel({ store, days: 1, now: NOON })).testPayments, false);
});

section("日付は日本時間で切り替わる");
await t("日本時間の23:59:59は当日、0:00:00は翌日", () => {
  assert.equal(F.jstDay(at("2026-12-22T14:59:59Z")), "2026-12-22");
  assert.equal(F.jstDay(at("2026-12-22T15:00:00Z")), "2026-12-23");
});
await t("年をまたぐ：UTCの12/31 15:00は日本の1/1", () => {
  assert.equal(F.jstDay(at("2026-12-31T14:59:59Z")), "2026-12-31");
  assert.equal(F.jstDay(at("2026-12-31T15:00:00Z")), "2027-01-01");
});
await t("同じ出来事でも、日付が変われば別のキーに数える", async () => {
  const store = F.createMemoryFunnelStore();
  await F.bump("s_dx_ok", undefined, { store, now: at("2026-12-22T14:59:59Z") });
  await F.bump("s_dx_ok", undefined, { store, now: at("2026-12-22T15:00:00Z") });
  assert.equal(await get(store, "mad:fn:local:2026-12-22:s_dx_ok"), 1);
  assert.equal(await get(store, "mad:fn:local:2026-12-23:s_dx_ok"), 1);
});

// ============================================================================
section("計測の失敗で本体を止めない");
await t("保存先が使えないときは何もしない（例外を出さず false）", async () => {
  assert.equal(await F.bump("dx_ok", undefined, { store: { backend: "none", available: () => false } }), false);
});
await t("保存先が例外を出しても、外へ出さず false", async () => {
  const broken = { available: () => true, incr: async () => { throw new Error("upstash is down"); }, incrOnce: async () => { throw new Error("down"); } };
  const quiet = console.error; console.error = () => {};
  try {
    assert.equal(await F.bump("dx_ok", undefined, { store: broken }), false);
    assert.equal(await F.bumpOnce("evt_1", "s_pro_paid", undefined, { store: broken }), false);
  } finally { console.error = quiet; }
});
await t("保存先が固まって返事をしなくても、待つのは決めた時間まで（本体を待たせない）", async () => {
  const hung = { available: () => true, incr: () => new Promise(() => {}), incrOnce: () => new Promise(() => {}) };
  const quiet = console.error; console.error = () => {};
  try {
    const t0 = Date.now();
    assert.equal(await F.bump("s_dx_ok", undefined, { store: hung, timeoutMs: 40 }), false);
    assert.equal(await F.bumpOnce("evt_hung", "s_pro_paid", undefined, { store: hung, timeoutMs: 40 }), false);
    assert.ok(Date.now() - t0 < 1000, "待ちすぎ");
    assert.ok(F.BUMP_TIMEOUT_MS <= 2000);
  } finally { console.error = quiet; }
});
await t("Vercel 上で Upstash が無いときは数えない（メモリには数えない）", async () => {
  process.env.VERCEL_ENV = "production";
  try {
    assert.equal(F.getFunnelStore().available(), false);
    assert.equal(await F.bump("dx_ok"), false);
  } finally { delete process.env.VERCEL_ENV; }
});
await t("保存期間は400日", async () => {
  let seen = null;
  const spy = { available: () => true, incr: async (_keys, ttl) => { seen = ttl; } };
  await F.bump("dx_ok", undefined, { store: spy });
  assert.equal(seen, 400 * 24 * 60 * 60);
});

// ============================================================================
section("同じ印は1回だけ数える（Stripe の通知の再送）");
await t("同じイベントIDは2回目から数えない。別のIDは数える", async () => {
  const store = F.createMemoryFunnelStore();
  assert.equal(await F.bumpOnce("evt_A", "s_pro_paid", undefined, { store, now: NOON }), true);
  assert.equal(await F.bumpOnce("evt_A", "s_pro_paid", undefined, { store, now: NOON }), false);
  assert.equal(await F.bumpOnce("evt_B", "s_pro_paid", undefined, { store, now: NOON }), true);
  assert.equal(await get(store, "mad:fn:local:2026-12-22:s_pro_paid"), 2);
});
await t("印が空・名前が一覧に無いときは数えない", async () => {
  const store = F.createMemoryFunnelStore();
  assert.equal(await F.bumpOnce("", "s_pro_paid", undefined, { store }), false);
  assert.equal(await F.bumpOnce("evt_C", "nope", undefined, { store }), false);
});
await t("数え損なったときに印だけ残らない（再送が来たら数え直せる）", async () => {
  // 最初の2回（1回目とそのやり直し）だけ保存先が失敗する。
  // 印を付けるのと数えるのは1つの操作なので、失敗した回は印も付かない。
  const inner = F.createMemoryFunnelStore();
  let calls = 0;
  const flaky = {
    ...inner,
    incrOnce: async (...a) => { if (++calls <= 2) throw new Error("timeout"); return inner.incrOnce(...a); },
  };
  const quiet = console.error; console.error = () => {};
  try {
    assert.equal(await F.bumpOnce("cs_retry", "s_pro_paid", undefined, { store: flaky, now: NOON }), false);
  } finally { console.error = quiet; }
  assert.equal(await get(inner, "mad:fn:local:2026-12-22:s_pro_paid"), 0);
  assert.equal(await F.bumpOnce("cs_retry", "s_pro_paid", undefined, { store: flaky, now: NOON }), true);  // 再送
  assert.equal(await F.bumpOnce("cs_retry", "s_pro_paid", undefined, { store: flaky, now: NOON }), false); // さらに再送
  assert.equal(await get(inner, "mad:fn:local:2026-12-22:s_pro_paid"), 1);
});
await t("印は元の値のまま保存しない（支払い画面のIDは、一方向に変換した値だけを持つ）", async () => {
  const sessionId = "cs_" + "live" + "_a1B2c3D4e5F6g7H8i9J0";
  const key = F.markKeyFor(sessionId);
  assert.match(key, /^mad:fn:local:seen:[0-9a-f]{32}$/);
  assert.ok(!key.includes("cs_"));
  assert.equal(F.markKeyFor(sessionId), key);
  assert.notEqual(F.markKeyFor(sessionId + "x"), key);
  const seenKeys = [];
  const spy = { available: () => true, incrOnce: async (markKey) => { seenKeys.push(markKey); return true; } };
  await F.bumpOnce(`pro:${sessionId}`, "s_pro_paid", undefined, { store: spy });
  assert.equal(seenKeys.length, 1);
  assert.ok(!seenKeys[0].includes(sessionId));
});
await t("監修の支払い済み：依頼1件につき1回。どこから何度呼んでも増えない", async () => {
  const store = F.createMemoryFunnelStore();
  const o = { store, now: NOON };
  assert.equal(await F.countSupervisePaid("SV-AAAA-BBBB-CCCC", o), true);
  assert.equal(await F.countSupervisePaid("SV-AAAA-BBBB-CCCC", o), false);
  assert.equal(await F.countSupervisePaid("SV-AAAA-BBBB-DDDD", o), true);
  assert.equal(await F.countSupervisePaid("", o), false);
  assert.equal(await get(store, "mad:fn:local:2026-12-22:s_sup_paid"), 2);
});
await t("印つきの加算は、1回目が失敗したら1度だけやり直す。2回とも失敗したら、次に呼ばれたとき取り戻せる", async () => {
  const inner = F.createMemoryFunnelStore();
  let failNext = 0, calls = 0;
  const flaky = { ...inner, incrOnce: async (...a) => { calls++; if (failNext > 0) { failNext--; throw new Error("blip"); } return inner.incrOnce(...a); } };
  const o = { store: flaky, now: NOON };
  const quiet = console.error; console.error = () => {};
  try {
    failNext = 1; calls = 0;
    assert.equal(await F.countSupervisePaid("SV-RETRY-0001", o), true);   // 失敗→やり直しで数える
    assert.equal(calls, 2);
    calls = 0;
    assert.equal(await F.countSupervisePaid("SV-RETRY-0001", o), false);  // もう数えてある→やり直さない
    assert.equal(calls, 1);
    failNext = 2;
    assert.equal(await F.countSupervisePaid("SV-RETRY-0002", o), false);  // 2回とも失敗
    assert.equal(await get(inner, "mad:fn:local:2026-12-22:s_sup_paid"), 1);
    assert.equal(await F.countSupervisePaid("SV-RETRY-0002", o), true);   // 通知の再送などで取り戻す
  } finally { console.error = quiet; }
  assert.equal(await get(inner, "mad:fn:local:2026-12-22:s_sup_paid"), 2);
});
await t("やり直しなし（retry: false）を指定したら、失敗しても1回しか試さない", async () => {
  const inner = F.createMemoryFunnelStore();
  let calls = 0;
  const down = { ...inner, incrOnce: async () => { calls++; throw new Error("down"); } };
  const quiet = console.error; console.error = () => {};
  try {
    assert.equal(await F.countSupervisePaid("SV-NORETRY-01", { store: down, now: NOON, retry: false }), false);
    assert.equal(calls, 1);
    assert.equal(await F.countSupervisePaid("SV-NORETRY-01", { store: down, now: NOON }), false);
    assert.equal(calls, 3);
  } finally { console.error = quiet; }
});
await t("印つきでも、区分のある出来事は合計と区分の両方を1回だけ増やす", async () => {
  const store = F.createMemoryFunnelStore();
  await F.bumpOnce("m1", "s_pro_checkout", "individual", { store, now: NOON });
  await F.bumpOnce("m1", "s_pro_checkout", "individual", { store, now: NOON });
  assert.equal(await get(store, "mad:fn:local:2026-12-22:s_pro_checkout"), 1);
  assert.equal(await get(store, "mad:fn:local:2026-12-22:s_pro_checkout:individual"), 1);
});

// ============================================================================
section("支払い済みは、依頼1件につき1回だけ数える");
const mkRecord = (id) => ({ id, status: "awaiting_payment", createdAt: new Date().toISOString(), sessionId: "cs_1", total: 11000, history: [] });
await t("お支払い待ち→受付済みに変えた呼び出しでだけ onPaid が呼ばれる", async () => {
  const store = Store.createMemoryStore();
  await store.create(mkRecord("SV-AAAA-BBBB-CCCC"));
  let n = 0;
  const onPaid = () => { n++; };
  assert.equal((await R.markPaid({ store, id: "SV-AAAA-BBBB-CCCC", sessionId: "cs_1", onPaid })).status, "paid");
  assert.equal(n, 1);
  await R.markPaid({ store, id: "SV-AAAA-BBBB-CCCC", sessionId: "cs_1", onPaid }); // 通知の再送
  await R.markPaid({ store, id: "SV-AAAA-BBBB-CCCC", sessionId: "cs_1", onPaid }); // 状況画面からの照会
  assert.equal(n, 1);
});
await t("依頼が無いときは呼ばれない。onPaid を渡さなくても動く", async () => {
  const store = Store.createMemoryStore();
  let n = 0;
  assert.equal(await R.markPaid({ store, id: "SV-ZZZZ-ZZZZ-ZZZZ", onPaid: () => { n++; } }), null);
  assert.equal(n, 0);
  await store.create(mkRecord("SV-AAAA-BBBB-DDDD"));
  assert.equal((await R.markPaid({ store, id: "SV-AAAA-BBBB-DDDD" })).status, "paid");
});
await t("onPaid が失敗しても、支払いの反映はそのまま成立する", async () => {
  const store = Store.createMemoryStore();
  await store.create(mkRecord("SV-AAAA-BBBB-EEEE"));
  const quiet = console.error; console.error = () => {};
  try {
    const next = await R.markPaid({ store, id: "SV-AAAA-BBBB-EEEE", onPaid: async () => { throw new Error("counter down"); } });
    assert.equal(next.status, "paid");
  } finally { console.error = quiet; }
  assert.equal((await store.get("SV-AAAA-BBBB-EEEE")).status, "paid");
});
await t("書き込みが競り負けてやり直したとき、相手が先に受付済みにしていれば呼ばれない", async () => {
  // update が fn を2回呼ぶ保存先（1回目は競り負け、2回目は相手が書いた後の値）
  const paid = { ...mkRecord("SV-AAAA-BBBB-FFFF"), status: "paid" };
  const racy = {
    async update(_id, fn) { fn(mkRecord("SV-AAAA-BBBB-FFFF")); return fn(paid); },
  };
  let n = 0;
  await R.markPaid({ store: racy, id: "SV-AAAA-BBBB-FFFF", onPaid: () => { n++; } });
  assert.equal(n, 0);
});

// ============================================================================
section("集計を読む（日付×名前の表）");
await t("直近N日を古い順に並べ、名前ごと・区分ごとの回数を返す", async () => {
  const store = F.createMemoryFunnelStore();
  const d = (iso) => ({ store, now: at(iso) });
  await F.bump("s_dx_ok", undefined, d("2026-12-20T03:00:00Z"));
  await F.bump("s_dx_ok", undefined, d("2026-12-22T03:00:00Z"));
  await F.bump("s_dx_ok", undefined, d("2026-12-22T04:00:00Z"));
  await F.bump("dx_fail", "busy", d("2026-12-21T03:00:00Z"));
  await F.bump("s_dx_ok", undefined, d("2026-12-10T03:00:00Z")); // 範囲の外
  const out = await F.readFunnel({ store, days: 3, now: NOON });
  assert.deepEqual(out.days, ["2026-12-20", "2026-12-21", "2026-12-22"]);
  assert.deepEqual(out.events.s_dx_ok.byDay, [1, 0, 2]);
  assert.equal(out.events.s_dx_ok.total, 3);
  assert.deepEqual(out.events.dx_fail.byDay, [0, 1, 0]);
  assert.deepEqual(out.events.dx_fail.dims.busy.byDay, [0, 1, 0]);
  assert.equal(out.events.dx_fail.dims.timeout.total, 0);
  assert.equal(out.events.s_sup_paid.total, 0);
});
await t("表には一覧の名前がすべて載る（0回でも行がある）", async () => {
  const out = await F.readFunnel({ store: F.createMemoryFunnelStore(), days: 1, now: NOON });
  assert.deepEqual(Object.keys(out.events).sort(), Object.keys({ ...F.CLIENT_EVENTS, ...F.SERVER_EVENTS }).sort());
});
await t("日数は1〜92に収める。数字でなければ14", () => {
  assert.equal(F.clampDays("30"), 30);
  assert.equal(F.clampDays("0"), 14);
  assert.equal(F.clampDays("-5"), 14);
  assert.equal(F.clampDays("abc"), 14);
  assert.equal(F.clampDays(undefined), 14);
  assert.equal(F.clampDays("9999"), 92);
});
await t("診断→監修カード→支払いへのボタン→依頼の作成→支払い の件数と割合。診断した人は別に返す", async () => {
  const store = F.createMemoryFunnelStore();
  const o = { store, now: NOON };
  // 診断は100回、そのうち訪問者ごとの1回目は40回（＝診断した人の延べ数）
  for (let i = 0; i < 40; i++) await F.bump("s_dx_ok", "n1", o);
  for (let i = 0; i < 35; i++) await F.bump("s_dx_ok", "n2", o);
  for (let i = 0; i < 25; i++) await F.bump("s_dx_ok", "n3", o);
  for (let i = 0; i < 20; i++) await F.bump("sup_seen", undefined, o);
  for (let i = 0; i < 3; i++) await F.bump("sup_pay_click", "card", o);
  for (let i = 0; i < 1; i++) await F.bump("sup_mail_click", "card", o);
  for (let i = 0; i < 2; i++) await F.bump("s_sup_created", undefined, o);
  for (let i = 0; i < 1; i++) await F.bump("s_sup_paid", undefined, o);
  // カードの外のボタン（上限のお知らせ・依頼状況の画面）は「カードが画面に入った」を通らないので、段には足さない
  for (let i = 0; i < 7; i++) await F.bump("sup_mail_click", "limit", o);
  for (let i = 0; i < 5; i++) await F.bump("sup_mail_click", "status", o);
  const { funnel, events } = await F.readFunnel({ store, days: 1, now: NOON });
  assert.equal(events.sup_mail_click.total, 13);
  // 段に入るボタンは、カードの「依頼してお支払いへ」だけ（メールで申し込むボタンは依頼を作らないので別に返す）
  // 段は診断1回を単位にそろえる（最初の段は診断の回数。人の数は people として別に返す）
  assert.deepEqual(funnel.map((s) => s.key), ["diagnosed", "card_seen", "pay_click", "request_created", "paid"]);
  assert.equal(events.s_dx_ok.total, 100);
  assert.equal((await F.readFunnel({ store, days: 1, now: NOON })).people, 40);
  assert.deepEqual(funnel.map((s) => s.count), [100, 20, 3, 2, 1]);
  assert.deepEqual(funnel.map((s) => s.source), ["server", "client", "client", "server", "server"]);
  assert.equal((await F.readFunnel({ store, days: 1, now: NOON })).mailClicks, 1);
  assert.equal(funnel[0].ofPrev, null);
  assert.equal(funnel[1].ofPrev, 0.2);   // カードが画面に入った回数 ÷ 診断の回数（どちらも診断1回が単位）
  assert.equal(funnel[2].ofPrev, 0.15);
  assert.equal(funnel[4].ofFirst, 1 / 100);
});
await t("前の段が0件なら割合は出さない（0で割らない）", async () => {
  const { funnel } = await F.readFunnel({ store: F.createMemoryFunnelStore(), days: 1, now: NOON });
  assert.ok(funnel.every((s) => s.ofPrev === null && s.ofFirst === null));
});
await t("保存先が使えなくても、0の表を返す", async () => {
  const out = await F.readFunnel({ store: { backend: "none", available: () => false }, days: 2, now: NOON });
  assert.equal(out.days.length, 2);
  assert.equal(out.events.s_dx_ok.total, 0);
});

// ============================================================================
section("Upstash に送る命令の形");
await t("加算は1往復（EVAL・キーの数・キー・期限）、読むのは MGET、印つきの加算も1往復", async () => {
  const data = new Map();
  const ttl = new Map();
  const commands = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const cmd = JSON.parse(init.body);
    commands.push(cmd);
    let result = null;
    if (cmd[0] === "EVAL") {
      const n = Number(cmd[2]);
      let keys = cmd.slice(3, 3 + n);
      const args = cmd.slice(3 + n);
      const once = cmd[1].includes("'NX'"); // 印つきのスクリプト（1つ目のキーが印）
      if (once && data.has(keys[0])) {
        result = 0;
      } else {
        if (once) { data.set(keys[0], 1); ttl.set(keys[0], args[0]); keys = keys.slice(1); }
        for (const k of keys) {
          const v = (data.get(k) || 0) + 1;
          data.set(k, v);
          if (v === 1) ttl.set(k, args[args.length - 1]);
        }
        result = once ? 1 : n;
      }
    } else if (cmd[0] === "MGET") {
      result = cmd.slice(1).map((k) => (data.has(k) ? String(data.get(k)) : null));
    }
    return { ok: true, json: async () => ({ result }) };
  };
  process.env.UPSTASH_REDIS_REST_URL = "https://fake.upstash.invalid";
  process.env.UPSTASH_REDIS_REST_TOKEN = dummy("fake", "store", "value");
  try {
    const store = F.getFunnelStore();
    assert.equal(store.backend, "redis");
    assert.equal(await F.bump("sup_pay_click", "card", { now: NOON }), true);
    assert.equal(await F.bump("sup_pay_click", "card", { now: NOON }), true);
    const ev = commands.filter((c) => c[0] === "EVAL");
    assert.equal(ev.length, 2);
    assert.ok(!ev[0][1].includes("'NX'"));
    assert.deepEqual(ev[0].slice(2), ["2", "mad:fn:local:2026-12-22:sup_pay_click", "mad:fn:local:2026-12-22:sup_pay_click:card", String(400 * 86400)]);
    assert.equal(ttl.get("mad:fn:local:2026-12-22:sup_pay_click"), String(400 * 86400));
    assert.equal(await F.bumpOnce("evt_R", "s_pro_paid", undefined, { now: NOON }), true);
    assert.equal(await F.bumpOnce("evt_R", "s_pro_paid", undefined, { now: NOON }), false);
    const once = commands.filter((c) => c[0] === "EVAL" && c[1].includes("'NX'"));
    assert.equal(once.length, 2, "印つきは1回の呼び出しにつき1往復");
    // キーは「印、数えるキー…」、引数は「印の期限、回数の期限」（どちらも400日）
    const markKey = F.markKeyFor("evt_R");
    assert.deepEqual(once[0].slice(2), ["2", markKey, "mad:fn:local:2026-12-22:s_pro_paid", String(400 * 86400), String(400 * 86400)]);
    assert.equal(ttl.get(markKey), String(400 * 86400));
    // 保存先へ送るどの命令にも、印の元の値（支払い画面のIDなど）は載らない
    assert.ok(!commands.some((c) => JSON.stringify(c).includes("evt_R")), "印の元の値を保存先へ送っている");
    assert.equal(ttl.get("mad:fn:local:2026-12-22:s_pro_paid"), String(400 * 86400));
    assert.ok(!commands.some((c) => c[0] === "SET"), "印だけを先に付ける命令は送らない");
    assert.equal(F.TTL_SEC, 400 * 86400);
    const out = await F.readFunnel({ days: 92, now: NOON });
    assert.equal(out.backend, "redis");
    assert.equal(out.events.sup_pay_click.total, 2);
    assert.equal(out.events.sup_pay_click.dims.card.total, 2);
    assert.equal(out.events.s_pro_paid.total, 1);
    const mgets = commands.filter((c) => c[0] === "MGET");
    assert.ok(mgets.length > 1, "92日ぶんは分けて読む");
    assert.ok(mgets.every((c) => c.length - 1 <= 400));
    // 読んだ数が合わない応答（null・短い配列）は、詰めてずらさずに失敗にする
    const okFetch = globalThis.fetch;
    for (const bad of [null, ["1"]]) {
      globalThis.fetch = async (url, init) => (JSON.parse(init.body)[0] === "MGET"
        ? { ok: true, json: async () => ({ result: bad }) }
        : okFetch(url, init));
      await assert.rejects(() => F.readFunnel({ days: 2, now: NOON }), /unexpected reply/);
    }
    globalThis.fetch = okFetch;
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
  }
});

// ============================================================================
section("受け口 /api/ev");
await t("一覧にある名前は 204 で数える", async () => {
  const store = freshGlobal();
  const res = await call(H.ev, evReq({ name: "sup_pay_click", dim: "card" }));
  assert.equal(res.statusCode, 204);
  assert.ok(res.ended);
  assert.equal(res.body, undefined);
  assert.equal(await get(store, `mad:fn:local:${today()}:sup_pay_click`), 1);
  assert.equal(await get(store, `mad:fn:local:${today()}:sup_pay_click:card`), 1);
});
await t("一覧に無い名前・サーバーだけの名前は 204 で捨てる", async () => {
  const store = freshGlobal();
  for (const body of [{ name: "evil" }, { name: "s_sup_paid" }, { name: "s_dx_ok" }, {}, { name: 123 }, { name: ["dx_ok"] }, null]) {
    const res = await call(H.ev, evReq(body, { headers: { "x-forwarded-for": "10.7.1.1" } }));
    assert.equal(res.statusCode, 204);
  }
  const out = await F.readFunnel({ store, days: 1 });
  assert.equal(Object.values(out.events).reduce((s, e) => s + e.total, 0), 0);
});
await t("本文が文字列で届いても読める（sendBeacon が text/plain で送る環境）", async () => {
  const store = freshGlobal();
  await call(H.ev, evReq(JSON.stringify({ name: "pdf_save" }), { headers: { "x-forwarded-for": "10.7.2.1" } }));
  await call(H.ev, evReq("not json", { headers: { "x-forwarded-for": "10.7.2.1" } }));
  await call(H.ev, evReq("x".repeat(5000), { headers: { "x-forwarded-for": "10.7.2.1" } }));
  assert.equal(await get(store, `mad:fn:local:${today()}:pdf_save`), 1);
});
await t("POST 以外は 405", async () => {
  const res = await call(H.ev, evReq({ name: "dx_ok" }, { method: "GET" }));
  assert.equal(res.statusCode, 405);
});
await t("よそのサイトから送られたもの（Origin のホストが違う）は数えない。同じホストは数える", async () => {
  const store = freshGlobal();
  await call(H.ev, evReq({ name: "dx_ok" }, { headers: { "x-forwarded-for": "10.7.3.1", origin: "https://evil.example" } }));
  await call(H.ev, evReq({ name: "dx_ok" }, { headers: { "x-forwarded-for": "10.7.3.1", origin: "not a url" } }));
  assert.equal(await get(store, `mad:fn:local:${today()}:dx_ok`), 0);
  await call(H.ev, evReq({ name: "dx_ok" }, { headers: { "x-forwarded-for": "10.7.3.1", origin: "https://radar.example" } }));
  assert.equal(await get(store, `mad:fn:local:${today()}:dx_ok`), 1);
});
await t("ブラウザが別サイト発と申告した要求（Sec-Fetch-Site）は数えない。same-origin は数える", async () => {
  const store = freshGlobal();
  for (const site of ["cross-site", "same-site", "none"]) {
    await call(H.ev, evReq({ name: "dx_ok" }, { headers: { "x-forwarded-for": "10.7.3.2", "sec-fetch-site": site } }));
  }
  assert.equal(await get(store, `mad:fn:local:${today()}:dx_ok`), 0);
  await call(H.ev, evReq({ name: "dx_ok" }, { headers: { "x-forwarded-for": "10.7.3.2", "sec-fetch-site": "same-origin", origin: "https://radar.example" } }));
  assert.equal(await get(store, `mad:fn:local:${today()}:dx_ok`), 1);
});
await t("転送ホストが複数の値で届いても、自分のホスト名なら数える（大文字小文字も区別しない）", async () => {
  const store = freshGlobal();
  await call(H.ev, evReq({ name: "dx_ok" }, { headers: {
    "x-forwarded-for": "10.7.3.3", host: "internal.local", "x-forwarded-host": "Radar.Example, proxy.internal", origin: "https://radar.example",
  } }));
  assert.equal(await get(store, `mad:fn:local:${today()}:dx_ok`), 1);
  await call(H.ev, evReq({ name: "dx_ok" }, { headers: {
    "x-forwarded-for": "10.7.3.3", host: "internal.local", "x-forwarded-host": "radar.example, proxy.internal", origin: "https://other.example",
  } }));
  assert.equal(await get(store, `mad:fn:local:${today()}:dx_ok`), 1);
});
await t("同じIPからは1時間に120回まで数える。別のIPは別枠", async () => {
  const store = freshGlobal();
  for (let i = 0; i < 125; i++) {
    const res = await call(H.ev, evReq({ name: "dx_run", dim: "n1" }, { headers: { "x-forwarded-for": "10.7.4.1" } }));
    assert.equal(res.statusCode, 204);
  }
  assert.equal(await get(store, `mad:fn:local:${today()}:dx_run`), 120);
  await call(H.ev, evReq({ name: "dx_run", dim: "n1" }, { headers: { "x-forwarded-for": "10.7.4.2" } }));
  assert.equal(await get(store, `mad:fn:local:${today()}:dx_run`), 121);
});
await t("APP_TOKEN_SECRET が無いときは数えず、204 を返す（落ちない）", async () => {
  const store = freshGlobal();
  const keep = process.env.APP_TOKEN_SECRET;
  delete process.env.APP_TOKEN_SECRET;
  try {
    const res = await call(H.ev, evReq({ name: "dx_ok" }, { headers: { "x-forwarded-for": "10.7.5.1" } }));
    assert.equal(res.statusCode, 204);
  } finally { process.env.APP_TOKEN_SECRET = keep; }
  assert.equal(await get(store, `mad:fn:local:${today()}:dx_ok`), 0);
});
await t("保存先が無い（Vercel 上で Upstash なし）ときも 204", async () => {
  process.env.VERCEL_ENV = "production";
  try {
    const res = await call(H.ev, evReq({ name: "dx_ok" }, { headers: { "x-forwarded-for": "10.7.6.1" } }));
    assert.equal(res.statusCode, 204);
  } finally { delete process.env.VERCEL_ENV; }
});
await t("応答に回数や内部の情報を載せない（本文なし・キャッシュさせない）", async () => {
  freshGlobal();
  const res = await call(H.ev, evReq({ name: "dx_ok" }, { headers: { "x-forwarded-for": "10.7.7.1" } }));
  assert.equal(res.body, undefined);
  assert.equal(res.headers["Cache-Control"], "no-store");
});

// ============================================================================
section("診断API：成功と失敗をサーバーが数える");
// AI の呼び出しは偽物に差し替える（外へは出ない）。
const realFetchDx = globalThis.fetch;
const aiAnswer = { mode: "ok" };
const fakeAi = async () => {
  if (aiAnswer.mode === "throw") throw new Error("socket hang up");
  if (aiAnswer.mode === "abort") { const e = new Error("aborted"); e.name = "AbortError"; throw e; }
  if (aiAnswer.mode === "http") return { ok: false, status: aiAnswer.status, json: async () => ({ error: { message: "upstream" } }) };
  if (aiAnswer.mode === "refusal") return { ok: true, status: 200, json: async () => ({ stop_reason: "refusal", content: [] }) };
  if (aiAnswer.mode === "broken") return { ok: true, status: 200, json: async () => ({ content: [{ type: "text", text: "{not json" }] }) };
  return { ok: true, status: 200, json: async () => ({ model: "m", content: [{ type: "text", text: JSON.stringify({ final_judgment: "要修正" }) }] }) };
};
let dxIp = 0;
const dx = async (mode, { body = { text: "見本の広告文" }, status, ip, cookie } = {}) => {
  aiAnswer.mode = mode; aiAnswer.status = status;
  const quiet = console.error; console.error = () => {};
  globalThis.fetch = fakeAi;
  try {
    return await call(H.diagnose, {
      method: "POST", body, query: {}, socket: {},
      headers: {
        "x-forwarded-for": ip || `10.6.${Math.floor(dxIp / 200)}.${(dxIp++ % 200) + 1}`,
        ...(cookie ? { cookie } : {}),
      },
    });
  } finally { globalThis.fetch = realFetchDx; console.error = quiet; }
};
const nonZero = (dims) => Object.fromEntries(Object.entries(dims).filter(([, v]) => v.total).map(([k, v]) => [k, v.total]));
const dxCounts = async (store) => {
  const { events } = await F.readFunnel({ store, days: 1 });
  return { ok: events.s_dx_ok.total, fail: events.s_dx_fail.total, fails: nonZero(events.s_dx_fail.dims) };
};
const dxNth = async (store) => nonZero((await F.readFunnel({ store, days: 1 })).events.s_dx_ok.dims);
process.env.ANTHROPIC_API_KEY = dummy("fake", "ai", "value");
await t("結果を返したら s_dx_ok が1増える（失敗の数は増えない）", async () => {
  const store = freshGlobal();
  const res = await dx("ok");
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.analysis.final_judgment, "要修正");
  assert.deepEqual(await dxCounts(store), { ok: 1, fail: 0, fails: {} });
});
await t("失敗は、画面と同じ分類で s_dx_fail に数える（成功の数は増えない）", async () => {
  const store = freshGlobal();
  assert.equal((await dx("ok", { body: { text: "" } })).statusCode, 400);          // 入力
  assert.equal((await dx("http", { status: 429 })).statusCode, 429);               // 混雑
  assert.equal((await dx("http", { status: 529 })).statusCode, 529);               // 相手側の障害
  assert.equal((await dx("refusal")).statusCode, 422);                             // 対象外
  assert.equal((await dx("broken")).statusCode, 502);                              // 応答が読めない
  assert.equal((await dx("abort")).statusCode, 504);                               // 時間切れ
  assert.equal((await dx("throw")).statusCode, 500);                               // その他
  const c = await dxCounts(store);
  assert.equal(c.ok, 0);
  assert.equal(c.fail, 7);
  assert.deepEqual(c.fails, { busy: 1, refused: 1, timeout: 1, parse: 1, input: 1, system: 2 });
});
await t("無料枠を使い切ったあとの診断は limit に数える", async () => {
  const store = freshGlobal();
  const ip = "10.6.250.1";
  // 同じ訪問者として続けて診断する（1回目に配られた Cookie を持ち回る）
  const first = await dx("ok", { ip });
  assert.equal(first.statusCode, 200);
  const cookie = String(first.headers["Set-Cookie"]).split(";")[0];
  let last = first;
  let okCount = 1;
  for (let i = 0; i < 8; i++) {
    last = await dx("ok", { ip, cookie });
    if (last.statusCode !== 200) break;
    okCount++;
  }
  assert.equal(okCount, 5);
  assert.equal(last.statusCode, 402);
  assert.deepEqual(await dxCounts(store), { ok: 5, fail: 1, fails: { limit: 1 } });
  // 同じ訪問者の5回は、1回目〜5回目に1つずつ入る（n1 が「診断した人」の数になる）
  assert.deepEqual(await dxNth(store), { n1: 1, n2: 1, n3: 1, n4: 1, n5: 1 });
  const out = await F.readFunnel({ store, days: 1 });
  assert.equal(out.funnel[0].count, 5);
  assert.equal(out.people, 1);
});
await t("別の訪問者の診断は、それぞれ1回目（n1）に数える。失敗して戻した回は数に入らない", async () => {
  const store = freshGlobal();
  await dx("ok"); await dx("ok"); await dx("ok");          // 3人が1回ずつ
  const a = await dx("http", { status: 529, ip: "10.6.251.1" }); // 4人目は1回目が失敗（枠は戻る）
  const cookie = String(a.headers["Set-Cookie"]).split(";")[0];
  await dx("ok", { ip: "10.6.251.1", cookie });            // やり直しが、その人の1回目
  assert.deepEqual(await dxNth(store), { n1: 4 });
});
await t("鍵が未設定（503）は config に数える", async () => {
  const store = freshGlobal();
  const keep = process.env.APP_TOKEN_SECRET;
  delete process.env.APP_TOKEN_SECRET;
  try { assert.equal((await dx("ok")).statusCode, 503); } finally { process.env.APP_TOKEN_SECRET = keep; }
  assert.deepEqual((await dxCounts(store)).fails, { config: 1 });
});
await t("集計の保存先が壊れていても、診断は結果を返す", async () => {
  globalThis.__madFunnelMemoryStore = {
    backend: "memory", available: () => true,
    incr: async () => { throw new Error("counter is down"); },
    mget: async (keys) => keys.map(() => 0),
  };
  try {
    const res = await dx("ok");
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.analysis.final_judgment, "要修正");
    assert.equal((await dx("http", { status: 429 })).statusCode, 429);
  } finally { delete globalThis.__madFunnelMemoryStore; }
});
await t("集計の保存先が固まっていても、診断は決めた時間のうちに結果を返す", async () => {
  globalThis.__madFunnelMemoryStore = { backend: "memory", available: () => true, incr: () => new Promise(() => {}), mget: async (k) => k.map(() => 0) };
  try {
    const t0 = Date.now();
    const res = await dx("ok");
    assert.equal(res.statusCode, 200);
    assert.ok(Date.now() - t0 < F.BUMP_TIMEOUT_MS + 1500, "待ちすぎ");
  } finally { delete globalThis.__madFunnelMemoryStore; }
});
delete process.env.ANTHROPIC_API_KEY;

// ============================================================================
section("読む口 /api/funnel");
const adminReq = (over = {}) => ({
  method: "GET", query: {}, socket: {},
  headers: { "x-forwarded-for": "10.8.0.1", authorization: `Bearer ${process.env.SUPERVISE_ADMIN_TOKEN}` },
  ...over,
});
await t("正しいトークンで、日付×名前の表と段ごとの件数が返る", async () => {
  const store = freshGlobal();
  await F.bump("s_dx_ok", "n1", { store });
  await F.bump("s_dx_ok", "n2", { store });
  const res = await call(H.funnel, adminReq({ query: { days: "3" } }));
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.days.length, 3);
  assert.equal(res.body.events.s_dx_ok.total, 2);
  assert.equal(res.body.funnel[0].count, 2);
  assert.equal(res.body.people, 1);
  assert.equal(res.headers["Cache-Control"], "no-store");
});
await t("トークンが違う・無いときは 401（表は返さない）", async () => {
  const bad = await call(H.funnel, adminReq({ headers: { "x-forwarded-for": "10.8.1.1", authorization: "Bearer wrong" } }));
  assert.equal(bad.statusCode, 401);
  assert.equal(bad.body.events, undefined);
  const none = await call(H.funnel, adminReq({ headers: { "x-forwarded-for": "10.8.1.2" } }));
  assert.equal(none.statusCode, 401);
});
await t("トークンの総当たりは10分に10回まで。超えたら 429", async () => {
  let last;
  for (let i = 0; i < 11; i++) {
    last = await call(H.funnel, adminReq({ headers: { "x-forwarded-for": "10.8.2.1", authorization: `Bearer guess-${i}` } }));
  }
  assert.equal(last.statusCode, 429);
});
await t("SUPERVISE_ADMIN_TOKEN が未設定なら止まる（503）", async () => {
  const keep = process.env.SUPERVISE_ADMIN_TOKEN;
  delete process.env.SUPERVISE_ADMIN_TOKEN;
  try {
    const res = await call(H.funnel, adminReq({ headers: { "x-forwarded-for": "10.8.3.1", authorization: `Bearer ${keep}` } }));
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.events, undefined);
  } finally { process.env.SUPERVISE_ADMIN_TOKEN = keep; }
});
await t("GET 以外は 405", async () => {
  const res = await call(H.funnel, adminReq({ method: "POST" }));
  assert.equal(res.statusCode, 405);
});

// ============================================================================
section("画面側の送信（lib/track.js）");
await t("サーバー側の描画（window なし）では何もしない", () => {
  assert.equal(typeof globalThis.window, "undefined");
  T.track("dx_ok"); // 例外が出なければよい
});
await t("sendBeacon があればそれで送る。本文は名前と区分だけ", async () => {
  const sent = [];
  globalThis.window = {};
  const nav = { sendBeacon: (url, blob) => { sent.push([url, blob]); return true; } };
  Object.defineProperty(globalThis, "navigator", { value: nav, configurable: true });
  try {
    T.track("sup_pay_click", "card");
    assert.equal(sent.length, 1);
    assert.equal(sent[0][0], "/api/ev");
    assert.equal(sent[0][1].type, "application/json");
    assert.deepEqual(JSON.parse(await sent[0][1].text()), { name: "sup_pay_click", dim: "card" });
    T.track("dx_ok");
    assert.deepEqual(JSON.parse(await sent[1][1].text()), { name: "dx_ok" });
  } finally { delete globalThis.window; delete globalThis.navigator; }
});
await t("sendBeacon が無い・断られたときは fetch（keepalive）で送る", async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.window = {};
  Object.defineProperty(globalThis, "navigator", { value: { sendBeacon: () => false }, configurable: true });
  globalThis.fetch = (url, init) => { calls.push([url, init]); return Promise.resolve({ ok: true }); };
  try {
    T.track("pdf_save");
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1].keepalive, true);
    assert.equal(calls[0][1].method, "POST");
    assert.deepEqual(JSON.parse(calls[0][1].body), { name: "pdf_save" });
  } finally { globalThis.fetch = realFetch; delete globalThis.window; delete globalThis.navigator; }
});
await t("sendBeacon が例外を出す環境では、fetch で送り直す", async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.window = {};
  Object.defineProperty(globalThis, "navigator", { value: { sendBeacon: () => { throw new TypeError("blob type refused"); } }, configurable: true });
  globalThis.fetch = (url, init) => { calls.push([url, init]); return Promise.resolve({ ok: true }); };
  try {
    T.track("sup_pay_click", "card");
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(calls[0][1].body), { name: "sup_pay_click", dim: "card" });
  } finally { globalThis.fetch = realFetch; delete globalThis.window; delete globalThis.navigator; }
});
await t("送信が失敗しても例外を出さない（sendBeacon も fetch も失敗する）", async () => {
  const realFetch = globalThis.fetch;
  globalThis.window = {};
  Object.defineProperty(globalThis, "navigator", { value: { sendBeacon: () => { throw new Error("blocked"); } }, configurable: true });
  try {
    globalThis.fetch = () => { throw new Error("fetch refused"); };
    T.track("dx_ok");
    Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true });
    globalThis.fetch = () => Promise.reject(new Error("offline"));
    T.track("dx_ok");
    await new Promise((r) => setTimeout(r, 5)); // 握りつぶされた失敗が未処理の例外にならないこと
  } finally { globalThis.fetch = realFetch; delete globalThis.window; delete globalThis.navigator; }
});
await t("何回目の診断かの区分：1〜5回目は n1〜n5、有料は pro", () => {
  assert.equal(T.attemptDim(0, false), "n1");
  assert.equal(T.attemptDim(4, false), "n5");
  assert.equal(T.attemptDim(9, false), "n5");
  assert.equal(T.attemptDim(undefined, false), "n1");
  assert.equal(T.attemptDim(2, true), "pro");
  for (const d of ["n1", "n5", "pro"]) assert.ok(F.CLIENT_EVENTS.dx_run.includes(d));
});

console.log(`\n=== pass ${pass} / fail ${fail} ===`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
