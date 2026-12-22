#!/usr/bin/env node
// 利用状況の集計を読む（運営用）。診断→監修カード→依頼→支払いが、何件ずつ進んだか。
//
//   SUPERVISE_ADMIN_TOKEN=... node scripts/funnel-report.mjs            直近14日
//   SUPERVISE_ADMIN_TOKEN=... node scripts/funnel-report.mjs --days 30
//   SUPERVISE_ADMIN_TOKEN=... node scripts/funnel-report.mjs --daily    日ごとの表も出す
//   SUPERVISE_ADMIN_TOKEN=... node scripts/funnel-report.mjs --json     そのままのJSON
//
// 数えているのは回数だけ（名前の一覧は lib/funnel.js）。「s_」で始まるものはサーバーが数えた値で、こちらが正。
// トークンは環境変数でだけ受け取る（コマンド履歴に残さないため）。接続先は --base で変える。既定は本番。

const args = process.argv.slice(2);

function takeFlag(name) {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return undefined;
  const v = args[i + 1];
  // 値の書き忘れ（--days --daily など）で、次の指定を値として飲み込まない
  if (v === undefined || v.startsWith("--")) {
    console.error(`--${name} には値が要ります。`);
    process.exit(1);
  }
  args.splice(i, 2);
  return v;
}
function takeSwitch(name) {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return false;
  args.splice(i, 1);
  return true;
}

const DEFAULT_BASE = "https://med-ad-diagnostic.vercel.app";
const baseFlag = takeFlag("base");
const base = (baseFlag || process.env.SUPERVISE_BASE_URL || DEFAULT_BASE).replace(/\/$/, "");
const daysFlag = takeFlag("days");
const days = daysFlag === undefined || daysFlag === null ? 14 : Number(daysFlag);
if (!Number.isInteger(days) || days < 1 || days > 92) {
  console.error(`--days は 1〜92 の整数で指定してください（指定: ${daysFlag}）。`);
  process.exit(1);
}
const daily = takeSwitch("daily");
const asJson = takeSwitch("json");
const token = process.env.SUPERVISE_ADMIN_TOKEN;

if (args.length > 0) {
  console.error(`分からない指定です: ${args.join(" ")}`);
  process.exit(1);
}
if (!token) {
  console.error("SUPERVISE_ADMIN_TOKEN が設定されていません。");
  process.exit(1);
}

// 運営用のトークンを送るので、宛先を確かめる。https だけを許す（手元の確認用に localhost の http は通す）。
let target;
try { target = new URL(base); } catch { target = null; }
const isLocal = target && ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname);
if (!target || !(target.protocol === "https:" || (target.protocol === "http:" && isLocal))) {
  console.error(`接続先が https ではありません: ${base}（トークンを送らずに止めました）`);
  process.exit(1);
}
// 環境変数に残っていた宛先へ、気づかないままトークンを送らない。既定（本番）と手元以外は --base で明示する。
if (!baseFlag && !isLocal && target.origin !== new URL(DEFAULT_BASE).origin) {
  console.error(`接続先が既定と違います: ${target.origin}（SUPERVISE_BASE_URL）。ここへ送るなら --base で指定してください。トークンは送っていません。`);
  process.exit(1);
}
console.error(`接続先: ${target.origin}`);

let res;
try {
  // 転送は追いかけない（確かめた宛先とは別の所へ、トークンを付けたまま行かないように）
  res = await fetch(`${base}/api/funnel?days=${days}`, { headers: { Authorization: `Bearer ${token}` }, redirect: "error" });
} catch (e) {
  console.error(`失敗（接続できません）: ${(e && e.cause && e.cause.code) || (e && e.message) || e}`);
  process.exit(2);
}
const body = await res.json().catch(() => ({}));
if (!res.ok) {
  console.error(`失敗 (${res.status}): ${body.error || res.statusText}`);
  process.exit(2);
}
if (!Array.isArray(body.days) || body.days.length === 0 || !Array.isArray(body.funnel) || !body.events || typeof body.events !== "object") {
  console.error("応答の形が違います（接続先が薬機レーダーの /api/funnel か確かめてください）。");
  process.exit(2);
}
if (asJson) {
  console.log(JSON.stringify(body, null, 2));
  process.exit(0);
}

const LABEL = {
  dx_run: "診断を実行（押した）",
  dx_ok: "結果が出た（画面）",
  dx_fail: "診断できなかった（画面）",
  guide_shown: "3回目以降の案内が出た",
  limit_shown: "上限のお知らせが出た",
  sup_seen: "監修カードが画面に入った",
  sup_pay_click: "「依頼してお支払いへ」",
  sup_mail_click: "「支払いは後で（メール）」",
  sup_resume_click: "支払いを開き直した（画面）",
  consult_open: "ナビの「監修相談」を開いた",
  consult_mail_click: "無料相談・メールで相談",
  line_click: "LINE",
  pro_click: "有料プランのボタン",
  hist_open: "履歴へ移動",
  hist_restore: "履歴から戻した",
  pdf_save: "PDFで保存",
  s_dx_ok: "診断できた（サーバー）",
  s_dx_fail: "診断の失敗（サーバー）",
  s_sup_created: "依頼を作った（サーバー）",
  s_sup_resume: "支払いを開き直した（サーバー）",
  s_sup_paid: "監修の支払い済み（サーバー）",
  s_pro_checkout: "有料プランの支払い画面（サーバー）",
  s_pro_paid: "有料プランの支払い済み（サーバー）",
};

// 全角を2桁ぶんとして幅をそろえる
const width = (s) => [...String(s)].reduce((n, ch) => n + (ch.charCodeAt(0) > 0xff ? 2 : 1), 0);
const padEnd = (s, n) => String(s) + " ".repeat(Math.max(0, n - width(s)));
const padStart = (s, n) => " ".repeat(Math.max(0, n - width(s))) + String(s);
const pct = (v) => (v == null ? "―" : `${(v * 100).toFixed(1)}%`);

const { days: dayList, events, funnel, mailClicks, people, testPayments, scope } = body;
const scopeLabel = { production: "本番", preview: "プレビュー", development: "開発", local: "手元" }[scope] || "不明";
console.log(`薬機レーダー 利用状況（${scopeLabel}・${dayList[0]} 〜 ${dayList[dayList.length - 1]}・${dayList.length}日・日本時間）\n`);

console.log("診断から支払いまで");
for (const step of funnel) {
  console.log(`  ${padEnd(step.label, 58)} ${padStart(step.count, 6)}   前の段の ${padStart(pct(step.ofPrev), 6)}   診断1回あたり ${padStart(pct(step.ofFirst), 6)}`);
}
// どの段も回数で、同じ人・同じ依頼を追いかけた数ではない。読み違えないよう、比の意味を書いて出す。
const stepOf = (key) => funnel.find((s) => s.key === key) || { count: 0 };
const ratio = (a, b) => (b > 0 ? pct(a / b) : "―");
const who = Number(people) || 0, made = stepOf("request_created").count, paid = stepOf("paid").count;
console.log(`\n  診断した人・のべ（訪問者ごとの1回目の診断。同じ人も24時間たつと数え直す・サーバー） ${who}`);
console.log(`  診断した人（のべ）に対する件数の比： 依頼を作った ${ratio(made, who)} ／ 支払いが済んだ ${ratio(paid, who)}　　依頼を作ったうち支払いが済んだ ${ratio(paid, made)}`);
console.log("  比は「同じ期間の件数どうし」で、同じ人・同じ依頼を追った数ではない（前の期間に作った依頼の支払いも混ざる）。件数が少ないうちは大きく揺れ、100%を超えることがある。");
console.log("  「のべ」は人数ではない。同じ人が別の日にまた診断すれば、その日ごとに1と数える（14日なら最大14）。区切りは最初の利用から24時間で、日付とは合わない。7日以上の範囲で読む。");
console.log("  薬のリスト整理（/soudan）を先に使った人と有料プランの利用者は入らない（少なめ）。Cookie を返さないクライアントは毎回入る（多め）。");
console.log("  （画面）の段は画面から届いた回数。取りこぼしがあり、同じ人が2回押せば2になる。");
console.log("  「支払いが済んだ」は、あとから増えることがある（数え損ねた分を、依頼の状況の画面が開かれたときに、受付済みに変わった日の件数として足す）。この集計を入れる前の日は、依頼を作った数を数えていない。");
if (scope === "production") {
  console.log("  本番の件数だけを出している（プレビューや手元の試しは別の欄）。Stripe のテスト用の支払い画面での支払いは数えていない。");
  if (testPayments) console.log("  ※ いま本番の Stripe はテスト用の鍵。支払いの段（支払いが済んだ）は数えていないので、0 は「支払いが無い」の意味ではない。");
} else {
  console.log(`  ※ これは本番ではなく「${scopeLabel}」の件数。試しの診断・依頼・テスト用の支払いを数えたもの。`);
}
console.log(`  段に入れていない申込の入口：カードの「支払いは後で（メールで申し込む）」 ${mailClicks ?? 0} 回（依頼は作られない。届いたかはメールで確かめる）`);

console.log("\n出来事ごとの回数");
for (const [name, row] of Object.entries(events)) {
  console.log(`  ${padEnd(LABEL[name] || name, 40)} ${padStart(row.total, 6)}   ${name}`);
  for (const [dim, d] of Object.entries(row.dims)) {
    if (d.total > 0) console.log(`      ${padEnd(dim, 36)} ${padStart(d.total, 6)}`);
  }
}

if (daily) {
  const names = Object.keys(events).filter((n) => events[n].total > 0);
  console.log("\n日ごと（回数が0でないものだけ）");
  const col = (n) => Math.max(8, n.length + 2); // 名前の長さに合わせる（長い名前で列がずれないように）
  console.log(`  ${padEnd("日付", 12)}${names.map((n) => padStart(n, col(n))).join("")}`);
  dayList.forEach((d, i) => {
    console.log(`  ${padEnd(d, 12)}${names.map((n) => padStart(events[n].byDay[i], col(n))).join("")}`);
  });
}
