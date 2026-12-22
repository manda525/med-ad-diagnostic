import { getStripe } from "../../lib/stripe";
import { getStore } from "../../lib/requestStore";
import { handlePaidSession } from "../../lib/superviseRequest";
import { bumpOnce, countSupervisePaid, countsAsPayment } from "../../lib/funnel";

export const config = { api: { bodyParser: false } };

async function readRawBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    console.error("STRIPE_WEBHOOK_SECRET is not set");
    return res.status(500).json({ error: "Webhook not configured" });
  }
  const sig = req.headers["stripe-signature"];
  let event;
  try {
    const stripe = getStripe();
    const raw = await readRawBody(req);
    event = stripe.webhooks.constructEvent(raw, sig, secret);
  } catch (e) {
    console.error("webhook signature verification failed:", e.message);
    return res.status(400).json({ error: `Webhook Error: ${e.message}` });
  }

  // 監修の依頼（単発の支払い）。サブスクの処理とは別に、支払い済みなら依頼を受付済みにする。
  // 保存先に書けなかったときは 500 を返し、Stripe に再送してもらう。
  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    const session = event.data.object;
    if (session.metadata && session.metadata.kind === "supervise") {
      try {
        const r = await handlePaidSession({ store: getStore(), session });
        if (!r.ok) console.error("[webhook] supervise payment not applied:", r.reason, r.id || "");
        // 利用状況の集計：依頼1件につき1回数える。受付済みに変えたのがこの通知でなくても呼ぶ
        // （印で二重には数えない）。ここで数え損ねても通知は 200 で返す（集計のために再送させない）。
        // そのときは、利用者が依頼の状況の画面を開いたときに取り戻す。
        // 支払い済みにならなかった依頼（支払いより先に取消にされていた等）は数えない。
        if (r.ok && r.handled && r.paidAtMs) await countSupervisePaid(r.id, { now: r.paidAtMs, sessionId: session.id });
      } catch (e) {
        console.error("[webhook] supervise payment store error:", e.message);
        return res.status(500).json({ error: "Store unavailable" });
      }
      return res.status(200).json({ received: true });
    }
  }

  // 有料プラン（サブスク）の支払い済み。支払いが済んだ通知だけを数える（後払い型で未払いのまま届く completed は数えず、
  // あとから届く async_payment_succeeded で数える）。通知は再送されるので、支払い画面（セッション）1件につき1回。
  // 同じ Stripe アカウントのほかの商品の支払いを数えないよう、このアプリが付けた目印（metadata.kind）で見分ける。
  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    const s = event.data.object;
    const ours = s && s.mode === "subscription" && s.metadata && s.metadata.kind === "pro";
    // 本番では、テスト用の支払い画面のものは数えない（試しの支払いを本番の件数に入れない）。
    if (ours && s.payment_status === "paid" && s.id && countsAsPayment(s.id)) {
      await bumpOnce(`pro:${s.id}`, "s_pro_paid");
    }
  }

  switch (event.type) {
    case "checkout.session.completed":
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const obj = event.data.object;
      // TODO(step 4): persist entitlement to a datastore (Vercel KV / Upstash),
      // keyed by customer/subscription, so /api/diagnose can verify per request.
      console.log(`[webhook] ${event.type}`, obj.id, obj.customer || "");
      break;
    }
    default:
      console.log(`[webhook] unhandled event: ${event.type}`);
  }

  return res.status(200).json({ received: true });
}
