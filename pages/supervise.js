import Head from "next/head";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  STATUS, STATUS_LABEL, isTerminal, yen, buildSubject, buildMetaLines, buildApplyText, buildMailto,
} from "../lib/supervise";
import { getStorage, readLocal, getLocal, removeLocal } from "../lib/superviseLocal";
import { track } from "../lib/track";
import { RADAR_CSS, RADAR_FONT_HREF } from "../components/radarTheme";

// 監修の依頼の状況ページ。/supervise?id=SV-XXXX-XXXX-XXXX
// 依頼IDを知っている人にだけ状態を見せる。IDなしで開くと、この端末で依頼した一覧を出す。
// 原稿はこの端末のブラウザにだけある（サーバーには保存しない）。

const CONTACT_EMAIL = "masa@med-ad-masa.com";
const POLL_MS = 60 * 1000;

// 進み具合の4段階。取消はこの流れの外に出す。
const STEPS = [
  { key: STATUS.AWAITING_PAYMENT, label: "お支払い" },
  { key: STATUS.PAID, label: "原稿のご送付" },
  { key: STATUS.REVIEWING, label: "確認中" },
  { key: STATUS.DELIVERED, label: "納品" },
];

function formatAt(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 状態ごとの「次にすること」。画面の文言はここに集めておく。
function nextAction(status) {
  switch (status) {
    case STATUS.AWAITING_PAYMENT:
      return { title: "お支払いがまだ確認できていません", body: "お支払い画面を閉じてしまった場合は、下のボタンから開き直せます。お支払いが済んでいる場合は、少し待ってから「状態を更新」を押してください。" };
    case STATUS.PAID:
      return { title: "原稿をメールでお送りください", body: "お支払いを確認しました。下のボタンで申込内容（原稿の全文つき）をコピーしてメールを開き、本文に貼り付けて送信してください。原稿を受け取ると、状態が「確認中」に変わります。納品の目安は原稿の受領から2営業日です。" };
    case STATUS.REVIEWING:
      return { title: "確認中です", body: "原稿を受け取り、監修を進めています。納品の目安は原稿の受領から2営業日です。納品はメールでお送りします。" };
    case STATUS.DELIVERED:
      return { title: "納品しました", body: `納品はメールでお送りしています。届いていない場合は、迷惑メールフォルダをご確認のうえ、${CONTACT_EMAIL} までご連絡ください（件名に依頼IDを添えてください）。` };
    case STATUS.CANCELLED:
      return { title: "この依頼は取り消されました", body: `お支払い済みの場合の返金については、${CONTACT_EMAIL} までご連絡ください（件名に依頼IDを添えてください）。` };
    default:
      return null;
  }
}

function Timeline({ status, history }) {
  const at = Object.fromEntries((history || []).map((h) => [h.status, h.at]));
  const currentIndex = STEPS.findIndex((s) => s.key === status);
  // 時刻を出せる段階だけ出す。お支払い＝受付済みになった時刻、確認中・納品＝それぞれになった時刻
  const stamp = [at[STATUS.PAID], null, at[STATUS.REVIEWING], at[STATUS.DELIVERED]];
  return (
    <ol className="sv-steps">
      {STEPS.map((s, i) => {
        // 納品済みなら全段階が完了。それ以外は現在より前の段階が完了
        const done = i < currentIndex || status === STATUS.DELIVERED;
        const current = i === currentIndex && status !== STATUS.DELIVERED;
        const label = current && s.key === STATUS.PAID ? "原稿のご送付（お待ちしています）" : s.label;
        return (
          <li key={s.key} className={done ? "done" : current ? "cur" : ""} aria-current={current ? "step" : undefined}>
            <span className="n" aria-hidden="true">{done ? "済" : `0${i + 1}`}</span>
            <span className="t">{label}{done && <span className="sv-vh">（済み）</span>}</span>
            {stamp[i] && (done || current) && <span className="at">{formatAt(stamp[i])}</span>}
          </li>
        );
      })}
    </ol>
  );
}

export default function SupervisePage() {
  const [ready, setReady] = useState(false);
  const [id, setId] = useState("");
  const [inputId, setInputId] = useState("");
  const [view, setView] = useState(null); // 取得済みの依頼（公開用の見え方）
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [locals, setLocals] = useState([]);
  const [local, setLocal] = useState(null); // この端末にある原稿つきの控え
  const [copyState, setCopyState] = useState("");
  const [showText, setShowText] = useState(false);
  const [payBusy, setPayBusy] = useState(false);
  const [payError, setPayError] = useState("");
  const timer = useRef(null);

  const load = useCallback(async (targetId, { quiet = false } = {}) => {
    if (!quiet) setLoading(true);
    try {
      const r = await fetch(`/api/supervise/status?id=${encodeURIComponent(targetId)}`);
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        setView(null);
        setError(data.error || "状態を取得できませんでした。");
      } else {
        setView(data);
        setError("");
      }
    } catch {
      if (!quiet) setError("通信に失敗しました。電波の良いところでもう一度お試しください。");
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  // 初回：URLのIDを読み、この端末の控えを読む
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const q = (params.get("id") || "").trim();
    const storage = getStorage();
    setLocals(readLocal(storage));
    if (q) {
      setId(q);
      setInputId(q);
      setLocal(getLocal(storage, q.toUpperCase()));
      load(q);
    }
    setReady(true);
  }, [load]);

  // 終わっていない依頼は、画面を開いている間だけ1分ごとに更新する
  useEffect(() => {
    clearInterval(timer.current);
    if (!id || !view || isTerminal(view.status)) return undefined;
    timer.current = setInterval(() => {
      if (document.visibilityState === "visible") load(id, { quiet: true });
    }, POLL_MS);
    return () => clearInterval(timer.current);
  }, [id, view, load]);

  const open = useCallback((targetId) => {
    const next = targetId.trim();
    if (!next) return;
    window.history.replaceState({}, "", `/supervise?id=${encodeURIComponent(next)}`);
    setId(next);
    setView(null);
    setError("");
    setCopyState("");
    setShowText(false);
    setLocal(getLocal(getStorage(), next.toUpperCase()));
    load(next);
  }, [load]);

  // 申込内容（依頼ID・支払い済みの旨つき）。原稿が端末にあるときだけ作れる。
  const apply = useMemo(() => {
    if (!view || !local) return null;
    const common = { ...local.meta, requestId: view.id, paidTotal: view.total };
    return {
      text: buildApplyText({ metaLines: buildMetaLines(common), text: local.text }),
      mailto: buildMailto({ email: CONTACT_EMAIL, subject: buildSubject(common) }),
    };
  }, [view, local]);

  const copyAndOpenMail = useCallback(async () => {
    if (!apply) return;
    track("sup_mail_click", "status"); // 利用状況の集計（回数だけ）
    let ok = false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(apply.text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    setCopyState(ok ? "ok" : "fail");
    if (ok) window.location.href = apply.mailto;
    else setShowText(true);
  }, [apply]);

  const resumePayment = useCallback(async () => {
    if (!view || payBusy) return;
    track("sup_resume_click", "status"); // 利用状況の集計（回数だけ）
    setPayBusy(true);
    setPayError("");
    try {
      const r = await fetch("/api/supervise/resume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: view.id }),
      });
      const data = await r.json().catch(() => ({}));
      if (r.ok && data.url) {
        window.location.href = data.url;
        return;
      }
      if (r.ok) {
        await load(view.id, { quiet: true }); // すでに支払い済みだった
      } else {
        setPayError(data.error || "お支払いの画面を開けませんでした。");
      }
    } catch {
      setPayError("通信に失敗しました。もう一度お試しください。");
    }
    setPayBusy(false);
  }, [view, payBusy, load]);

  const deleteLocalCopy = useCallback(() => {
    if (!view) return;
    removeLocal(getStorage(), view.id);
    setLocal(null);
    setLocals(readLocal(getStorage()));
    setShowText(false);
    setCopyState("");
  }, [view]);

  const action = view ? nextAction(view.status) : null;
  const backToList = (e) => {
    e.preventDefault();
    window.history.replaceState({}, "", "/supervise");
    setId(""); setView(null); setError(""); setLocals(readLocal(getStorage()));
  };

  return (
    <>
      <Head>
        <title>監修の依頼状況 | 薬機レーダー</title>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        {/* 書体はトップと同じ3書体 */}
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link rel="stylesheet" href={RADAR_FONT_HREF} />
      </Head>
      <main className="rd-main">
        <div className="rd">
          <style dangerouslySetInnerHTML={{ __html: RADAR_CSS }} />

          <header className="nav">
            <div className="wrap">
              <div className="brand">
                <a className="logo" href="https://med-ad-masa.com" target="_blank" rel="noopener noreferrer" aria-label="Pharma-Ad Lab">
                  <svg viewBox="0 0 512 512" aria-hidden="true">
                    <rect width="512" height="512" rx="112" fill="#0f5b4e" />
                    <rect x="196" y="74" width="120" height="58" rx="16" fill="#f3f1e9" />
                    <rect x="182" y="148" width="148" height="298" rx="70" fill="#f3f1e9" />
                    <path d="M182 326h148v50a70 70 0 0 1-70 70h-8a70 70 0 0 1-70-70z" fill="#d4451b" />
                  </svg>
                  <span>Pharma<span className="ad">-Ad</span><span className="lab">Lab</span></span>
                </a>
                <Link className="tool" href="/">薬機レーダー</Link>
              </div>
              <nav className="navlinks" aria-label="主なメニュー">
                <Link className="navlink" href="/">診断ツールに戻る</Link>
                <Link className="navlink" href="/consult">監修サービスのご案内</Link>
              </nav>
            </div>
          </header>

          <div className="wrap top">
            <div className="mast mono">
              <span>Pharma-Ad Lab</span>
              <span>薬剤師による監修</span>
              <span>依頼状況</span>
            </div>

            <div className="sv-col">
              <div>
                <h1 className="sv-h1">監修の依頼状況<span className="sig">。</span></h1>
                <p className="sv-lead">依頼IDを知っている方だけが、この画面で状態を確認できます。</p>
              </div>

              {!ready && <p className="sv-msg">読み込み中…</p>}

              {ready && !id && (
                <>
                  <div className="blk">
                    <label className="blk-h" htmlFor="sv-id">依頼IDで確認する</label>
                    <form className="sv-form" onSubmit={(e) => { e.preventDefault(); open(inputId); }}>
                      <input
                        id="sv-id"
                        className="sv-id"
                        value={inputId}
                        onChange={(e) => setInputId(e.target.value)}
                        placeholder="SV-XXXX-XXXX-XXXX"
                        autoCapitalize="characters"
                        autoComplete="off"
                        spellCheck={false}
                      />
                      <button type="submit" className="btn btn-fill btn-sm">確認する</button>
                    </form>
                  </div>
                  <div className="blk">
                    <p className="blk-h">この端末で依頼したもの</p>
                    {locals.length === 0 && (
                      <p className="blk-p">
                        この端末には依頼の控えがありません。ほかの端末で依頼した場合は、依頼IDを入力してください。
                      </p>
                    )}
                    {locals.length > 0 && (
                      <div className="sv-list">
                        {locals.map((e) => (
                          <button key={e.id} type="button" className="sv-row" onClick={() => open(e.id)}>
                            <span className="sv-rid">{e.id}</span>
                            <span className="sv-rmeta">
                              {formatAt(e.createdAt)}・{(e.meta && e.meta.length ? e.meta.length.toLocaleString() : "")}文字
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}

              {ready && id && loading && !view && <p className="sv-msg" role="status">確認しています…</p>}

              {ready && id && error && !view && (
                <div className="blk tint danger" role="alert">
                  <p className="blk-p strong">{error}</p>
                  <div className="acts">
                    <button type="button" className="btn btn-rule btn-sm" onClick={() => load(id)}>もう一度確認する</button>
                    <a className="link-btn" href="/supervise" onClick={backToList}>別の依頼IDで確認する</a>
                  </div>
                </div>
              )}

              {view && (
                <>
                  <div className="blk">
                    <p className="mono sv-k">依頼ID</p>
                    <p className="sv-idv">{view.id}</p>
                    <div className="sv-state">
                      <span className={`sv-badge ${view.status === STATUS.CANCELLED ? "cancelled" : ""}`}>
                        {STATUS_LABEL[view.status] || view.status}
                      </span>
                      <span className="sv-upd">最終更新 <span className="num">{formatAt(view.updatedAt)}</span></span>
                      <button type="button" className="link-btn" onClick={() => load(view.id)} disabled={loading}>
                        {loading ? "更新中…" : "状態を更新"}
                      </button>
                    </div>
                    {view.status !== STATUS.CANCELLED && <Timeline status={view.status} history={view.history} />}
                  </div>

                  {action && (
                    <div className="blk apply">
                      <p className="apply-h">{action.title}</p>
                      <p className="blk-p">{action.body}</p>

                      {view.status === STATUS.AWAITING_PAYMENT && (
                        <>
                          <div className="acts">
                            <button type="button" className="btn btn-fill btn-sm" onClick={resumePayment} disabled={payBusy}>
                              {payBusy ? "お支払い画面を開いています…" : "お支払いに進む"}
                            </button>
                          </div>
                          {payError && <p role="alert" className="copy sup-err">{payError}</p>}
                        </>
                      )}

                      {view.status === STATUS.PAID && (
                        <>
                          {apply ? (
                            <>
                              <div className="acts">
                                <button type="button" className="btn btn-fill btn-sm" onClick={copyAndOpenMail}>申込内容をコピーしてメールを開く</button>
                              </div>
                              {copyState === "ok" && (
                                <p className="copy ok">
                                  ✓ 申込内容（原稿の全文つき）をコピーしました。開いたメールの本文に貼り付けて送信してください。
                                </p>
                              )}
                              {copyState === "fail" && (
                                <p className="copy fail">
                                  自動コピーができませんでした。下の内容を選択してコピーし、{CONTACT_EMAIL} 宛にお送りください。
                                </p>
                              )}
                              <p style={{ margin: "10px 0 0" }}>
                                <button type="button" className="link-btn muted" onClick={() => setShowText((v) => !v)}>
                                  {showText ? "申込内容を隠す" : "メールが開かない場合はこちら（申込内容を表示）"}
                                </button>
                              </p>
                              {showText && (
                                <textarea readOnly className="apply-text" value={apply.text} onFocus={(e) => e.target.select()} />
                              )}
                            </>
                          ) : (
                            <p className="blk-p ink" style={{ marginTop: 12 }}>
                              この端末には原稿が残っていません。依頼した端末で開くか、
                              <a className="src" href={`mailto:${CONTACT_EMAIL}?subject=${encodeURIComponent(`【監修申込 ${view.id}】原稿のご送付`)}`}>
                                {CONTACT_EMAIL}
                              </a>
                              へ、件名に依頼IDを入れて原稿をお送りください。
                            </p>
                          )}
                        </>
                      )}
                    </div>
                  )}

                  <div className="blk">
                    <p className="blk-h">依頼の内容</p>
                    <dl className="sv-dl">
                      <dt>原稿の分量</dt><dd><span className="num">{view.length.toLocaleString()}</span>文字</dd>
                      <dt>業種・媒体</dt>
                      <dd>{view.industryLabel}{view.subLabel ? `（${view.subLabel}）` : ""}／{view.mediaLabel || "未指定"}</dd>
                      <dt>AI一次判定</dt>
                      <dd>{view.judgment}{view.riskScore != null ? `（リスクスコア ${view.riskScore}）` : ""}</dd>
                      <dt>監修料金</dt><dd><span className="num">¥{yen(view.fee)}</span>（税別）</dd>
                      <dt>消費税</dt><dd><span className="num">¥{yen(view.tax)}</span></dd>
                      <dt>お支払い額</dt><dd className="total"><span className="num">¥{yen(view.total)}</span>（税込）</dd>
                    </dl>
                    {local && (
                      <p className="sv-note">
                        この端末に原稿の控えがあります（サーバーには保存していません）。
                        {" "}
                        <button type="button" className="link-btn muted" onClick={deleteLocalCopy}>この端末から消す</button>
                      </p>
                    )}
                  </div>

                  <p className="sv-note">
                    お問い合わせは {CONTACT_EMAIL} へ（件名に依頼IDを添えてください）。{" "}
                    <Link className="src" href="/tokushoho">特定商取引法に基づく表記</Link>
                    {" ・ "}
                    <a className="src" href="/supervise" onClick={backToList}>別の依頼を見る</a>
                  </p>
                </>
              )}
            </div>

            <p className="sign">
              Pharma-Ad Lab｜医療広告・薬機法コンサルタント まさ（薬剤師）
            </p>
          </div>
        </div>
      </main>
    </>
  );
}
