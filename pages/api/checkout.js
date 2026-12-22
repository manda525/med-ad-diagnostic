import { getStripe } from "../../lib/stripe";
import { getBaseUrl } from "../../lib/baseUrl";
import { bump } from "../../lib/funnel";

const PRICE_BY_PLAN = {
  individual: process.env.STRIPE_PRICE_INDIVIDUAL,
  corporate: process.env.STRIPE_PRICE_CORPORATE,
};
// 決済後に戻るページ。任意のURLへ飛ばさないよう許可リストで固定する
const RETURN_PATHS = new Set(["/", "/soudan"]);

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const { plan, returnTo } = req.body || {};
  const priceId = PRICE_BY_PLAN[plan];
  if (!priceId) {
    return res.status(400).json({ error: "Invalid plan" });
  }
  const back = RETURN_PATHS.has(returnTo) ? returnTo : "/";

  // 安全ガード：本番(production)以外のデプロイ（プレビュー等）では live 鍵での本番決済をブロック（誤課金防止）。
  // その環境にテストモードの鍵(sk_test_)を設定すれば、テスト決済は通常どおり動作する。
  const sk = process.env.STRIPE_SECRET_KEY || "";
  if (process.env.VERCEL_ENV && process.env.VERCEL_ENV !== "production" && sk.startsWith("sk_live")) {
    return res.status(403).json({
      error: "プレビュー環境では本番決済を無効化しています（誤課金防止）。",
    });
  }

  try {
    const stripe = getStripe();
    const baseUrl = getBaseUrl(req);
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${baseUrl}${back}?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${baseUrl}${back}?checkout=cancel`,
      allow_promotion_codes: true,
      locale: "ja",
      // このアプリが作った有料プランの支払い画面だと、通知の側で見分けるための目印（利用状況の集計用）
      metadata: { kind: "pro", plan: String(plan) },
    });
    await bump("s_pro_checkout", String(plan)); // 利用状況の集計（回数だけ）
    return res.status(200).json({ url: session.url });
  } catch (e) {
    console.error("checkout error:", e);
    return res.status(500).json({ error: "Checkout session creation failed" });
  }
}
