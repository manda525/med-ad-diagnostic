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
import { bump, isClientEvent } from "../../lib/funnel";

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

// よそのサイトの画面から送られたものは数えない（Origin が付いていて、ホストが違うとき）
function fromOtherSite(req) {
  const origin = req.headers.origin;
  if (!origin || typeof origin !== "string") return false;
  try {
    const host = req.headers["x-forwarded-host"] || req.headers.host;
    return new URL(origin).host !== host;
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
        const ok = await store.hit(`mad:fn:rl:${hashIp(getClientIp(req))}`, PER_IP_PER_HOUR, 3600);
        if (ok) await bump(name, typeof dim === "string" ? dim : undefined);
      }
    }
  } catch (e) {
    console.error("ev failed:", e && e.message);
  }
  return res.status(204).end();
}
