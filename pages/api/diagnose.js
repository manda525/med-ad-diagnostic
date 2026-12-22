// v2 診断API — サーバー側でプロンプトを構築し claude-fable-5 で判定する
// - クライアントは {text, industry, sub, media, clientIndustry, clientSub} のみ送信（プロンプト・モデルはサーバーが所有）
// - Fable 5: thinking常時オン（パラメータ送信不可）・server-side fallbacks で refusal 時は opus-4-8 に自動退避
// - 構造化出力 output_config.format で JSON を保証（クライアント側の堅牢パーサ不要に）
// - 無料枠の回数はサーバー側で計上する。クライアントの申告値は使わない

import { verifyToken } from "../../lib/entitlement";
import { getStripe } from "../../lib/stripe";
import { buildPrompt, OUTPUT_SCHEMA, RULE_VER, RULE_COUNT } from "../../lib/engine";
import { classifyFailure } from "../../lib/failure";
import { bump } from "../../lib/funnel";
import {
  reserveQuota,
  releaseQuota,
  getClientIp,
  resolveVisitorId,
  isSecretConfigured,
} from "../../lib/usage";

// このプロジェクトの Function Max Duration の既定は 300秒（Vercelダッシュボードで確認）。
// 従来ここで 60 に上書きしていたため、思考時間の長いモデルでは必ず打ち切られていた。
// 既定に合わせて 300 とし、モデルを選べる状態にする。
export const config = { maxDuration: 300 };

const MODEL = process.env.DIAGNOSE_MODEL || "claude-fable-5";
const EFFORT = process.env.DIAGNOSE_EFFORT || "medium";

// プラットフォーム側で打ち切られる前に自分で止め、利用者に意味のある応答を返すための予算。
// maxDuration より短くしておかないと、504 だけが返って理由が分からなくなる。
const REQUEST_BUDGET_MS = 280_000;

// 利用状況の集計（回数だけ）。失敗の種類は画面と同じ分類（lib/failure.js）で数える。
// bump は例外を出さない。数えられなくても診断の応答は変わらない。
const countFail = (status) => bump("s_dx_fail", classifyFailure({ status }).kind);

async function isProRequest(req) {
  const payload = verifyToken(req.headers["x-entitlement-token"]);
  if (!payload || !payload.s) return false;
  try {
    const sub = await getStripe().subscriptions.retrieve(payload.s);
    return !!sub && (sub.status === "active" || sub.status === "trialing");
  } catch (e) {
    console.error("subscription check failed:", e.message);
    return false;
  }
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  // APP_TOKEN_SECRET が無いと Cookie の署名も IP の秘匿も成立しない。
  // 既定値へフォールバックすると利用枠の判定が骨抜きになるため、停止する。
  if (!isSecretConfigured()) {
    console.error("APP_TOKEN_SECRET is not set — refusing to serve diagnoses");
    await countFail(503);
    return res.status(503).json({
      error: "サーバー設定が未完了のため、現在ご利用いただけません。しばらくしてからお試しください。",
    });
  }

  const pro = await isProRequest(req);
  res.setHeader("x-pro", pro ? "1" : "0");

  const ip = getClientIp(req);
  const visitorId = resolveVisitorId(req, res);

  // AI を呼ぶ前に枠を予約する。失敗したら finally 相当の経路で戻す。
  const quota = await reserveQuota({ visitorId, ip, pro });
  if (!quota.allowed) {
    await countFail(quota.status);
    return res.status(quota.status).json({
      error: quota.error,
      requireUpgrade: quota.requireUpgrade,
      usage: { ...quota.usage, pro },
    });
  }
  const reservation = quota.reservation;
  // 予約を戻したうえで応答する（AI が結果を返せなかった場合に回数を減らさない）
  const failWith = async (status, payload) => {
    await releaseQuota(reservation);
    await countFail(status);
    return res.status(status).json(payload);
  };

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return failWith(500, { error: "ANTHROPIC_API_KEY が設定されていません。" });
  }

  const { text, industry, sub, media, clientIndustry, clientSub } = req.body || {};
  if (!text || !String(text).trim()) {
    return failWith(400, { error: "広告文が空です。" });
  }
  if (String(text).length > 8000) {
    return failWith(400, { error: "広告文が長すぎます（8,000文字まで）。分割してお試しください。" });
  }

  const { system, user, matched, laws } = buildPrompt(String(text), {
    industryId: industry || "E",
    subId: sub || null,
    mediaId: media || null,
    clientIndustryId: clientIndustry || null,
    clientSubId: clientSub || null,
  });

  try {
    const headers = {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    };
    const body = {
      model: MODEL,
      max_tokens: 8000,
      // Fable 5 は thinking 常時オン（パラメータ省略）
      output_config: {
        effort: EFFORT,
        format: { type: "json_schema", schema: OUTPUT_SCHEMA },
      },
      system,
      messages: [{ role: "user", content: user }],
    };
    // server-side fallbacks は Fable 5 系だけが受け付ける。他のモデルに付けると400になるため、
    // DIAGNOSE_MODEL を切り替えたときに壊れないよう対象モデルのときだけ付ける。
    if (MODEL === "claude-fable-5" || MODEL === "claude-mythos-5") {
      // refusal 時は opus-4-8 が同一リクエスト内で引き継ぐ
      body.fallbacks = [{ model: "claude-opus-4-8" }];
      headers["anthropic-beta"] = "server-side-fallback-2026-06-01";
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_BUDGET_MS);
    let response;
    try {
      response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    const data = await response.json();
    if (!response.ok) {
      console.error("anthropic error:", JSON.stringify(data).slice(0, 500));
      return failWith(response.status, { error: data?.error?.message || "AI診断でエラーが発生しました。" });
    }

    // refusal（フォールバック含め全滅）チェック — content を読む前に必ず判定
    if (data.stop_reason === "refusal") {
      return failWith(422, {
        error: "この内容はAIによる自動診断の対象外と判定されました。監修相談をご利用ください。",
      });
    }

    const raw = (data.content || []).find((c) => c.type === "text")?.text || "";
    let analysis;
    try {
      analysis = JSON.parse(raw);
    } catch {
      return failWith(502, { error: "AI応答の解析に失敗しました。もう一度お試しください。" });
    }

    // ここまで来たら成功。予約はそのまま消費として確定させる。
    const usage = quota.usage;
    // 利用状況の集計（回数だけ）。区分は、その訪問者の何回目の診断か（n1 の回数が「診断した人」の延べ数になる）
    const nth = Math.min(5, Math.max(1, Number(usage && usage.used) || 1));
    await bump("s_dx_ok", pro ? "pro" : `n${nth}`);

    return res.status(200).json({
      analysis,
      matches: matched.slice(0, 30).map((m) => ({
        id: m.id, ng: m.ng, risk: m.risk, genre: m.genre,
        comment: m.comment, ok: m.ok, law_ids: m.law_ids, jcia: m.jcia, src: m.src,
      })),
      matchCount: matched.length,
      laws: laws.map((l) => ({ id: l.id, title: l.title, article: l.article, source_urls: l.source_urls })),
      usage: { ...usage, pro },
      engine: {
        model: data.model || MODEL,
        rulebook: `${RULE_VER}/${RULE_COUNT}`,
        fallback: (data.usage?.iterations || []).some((i) => i.type === "fallback_message") || undefined,
      },
    });
  } catch (error) {
    if (error?.name === "AbortError") {
      console.error("diagnose timed out after", REQUEST_BUDGET_MS, "ms");
      return failWith(504, {
        error: "判定に時間がかかりすぎたため中断しました。広告文を短くして分割するか、しばらく置いてお試しください。",
      });
    }
    console.error("diagnose failed:", error);
    return failWith(500, { error: error.message });
  }
}
