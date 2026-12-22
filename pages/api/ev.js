// 利用状況の集計の受け口（回数だけ。lib/funnel.js）。
//
//   POST /api/ev  { name, dim? }
//
// 一覧に無い名前は捨てる。広告文・メールアドレス・IPは受け取らないし保存もしない
// （IPは回数制限の判定にだけ使い、鍵つきで変換した値を1時間だけ持つ）。
// 受け取れた要求への応答はいつも 204（数えても捨てても同じ）。計測のために画面を待たせたり、
// 失敗を画面へ返したりしない。壊れたJSONと1kb超だけは、ここへ来る前に Next が 400／413 で返す。

import { getStore } from "../../lib/requestStore";
import { getClientIp, hashIp, isSecretConfigured } from "../../lib/usage";
import { bump, isClientEvent, keyPrefix } from "../../lib/funnel";

export const config = { api: { bodyParser: { sizeLimit: "1kb" } } };

// 1つのIPから1時間に受け付ける回数。ふつうに使って届く数ではない（連打・いたずらの抑止）。
const PER_IP_PER_HOUR = 120;

function readBody(req) {
  const b = req.body;
  if (b && typeof b === "object") return b;
  if (typeof b === "string" && b.length <= 400) {
    try { return JSON.parse(b) || {}; } catch { return {}; }
  }
  return {};
}

// よそのサイトの画面から送られたものは数えない。
// - ブラウザが「別サイト発」と申告している（Sec-Fetch-Site が same-origin 以外）
// - Origin が付いていて、こちらのホスト名のどれとも一致しない
// どちらのヘッダーも無い要求（古いブラウザ・ブラウザ以外）は通す。ここは偽装できるので、いたずらの抑止は
// 回数制限と「一覧にある名前だけ」に任せ、確かな数はサーバー側で数えた値（s_ で始まる名前）で見る。
function hostNames(req) {
  const out = [];
  for (const h of [req.headers["x-forwarded-host"], req.headers.host]) {
    for (const part of String(h || "").split(",")) {
      const v = part.trim().toLowerCase();
      if (v) out.push(v);
    }
  }
  return out;
}

// 画面と受け口が同じオリジンにある前提。画面を別のサブドメインに置く構成にしたら、ここを見直す
// （same-site の送信も捨てるので、そのままだと画面の回数が0になる）。
function fromOtherSite(req) {
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string" && site && site !== "same-origin") return true;
  const origin = req.headers.origin;
  if (!origin || typeof origin !== "string") return false;
  try {
    return !hostNames(req).includes(new URL(origin).host.toLowerCase());
  } catch {
    return true;
  }
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).end();
  }
  try {
    const { name, dim } = readBody(req);
    if (isClientEvent(name) && !fromOtherSite(req) && isSecretConfigured()) {
      const store = getStore();
      if (store && store.available()) {
        const ok = await store.hit(`${keyPrefix()}rl:${hashIp(getClientIp(req))}`, PER_IP_PER_HOUR, 3600);
        if (ok) await bump(name, typeof dim === "string" ? dim : undefined);
      }
    }
  } catch (e) {
    console.error("ev failed:", e && e.message);
  }
  return res.status(204).end();
}
