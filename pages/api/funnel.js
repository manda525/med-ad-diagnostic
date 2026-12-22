// 運営用：利用状況の集計を読む（回数だけ。lib/funnel.js）。
//   GET /api/funnel?days=14
// 認証は Authorization: Bearer <SUPERVISE_ADMIN_TOKEN>（監修の依頼の運営用と同じ）。未設定なら止まる。

import { getStore } from "../../lib/requestStore";
import { getClientIp, hashIp, isSecretConfigured } from "../../lib/usage";
import { checkAdminToken } from "../../lib/superviseRequest";
import { clampDays, getFunnelStore, readFunnel } from "../../lib/funnel";

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Method not allowed" });
  }
  try {
    const auth = checkAdminToken(req.headers.authorization, process.env.SUPERVISE_ADMIN_TOKEN);
    if (auth === "disabled" || !isSecretConfigured()) {
      return res.status(503).json({ error: "disabled" });
    }
    if (auth === "denied") {
      // 総当たりは10分に10回まで（監修の運営用と同じ数え方・同じ枠）
      const rl = getStore();
      const ok = rl && rl.available()
        ? await rl.hit(`mad:sup:rl:adminfail:${hashIp(getClientIp(req))}`, 10, 600)
        : true;
      return res.status(ok ? 401 : 429).json({ error: "unauthorized" });
    }
    const store = getFunnelStore();
    if (!store.available()) return res.status(503).json({ error: "保存先が使えません。" });
    const days = clampDays(Array.isArray(req.query.days) ? req.query.days[0] : req.query.days);
    return res.status(200).json(await readFunnel({ store, days }));
  } catch (e) {
    console.error("funnel read failed:", e && e.message);
    return res.status(500).json({ error: "処理に失敗しました。" });
  }
}
