// 画面側の計測。決めた出来事の名前（と区分）だけを /api/ev へ送る。
// 広告文・入力内容・メールアドレスは送らない。数える内容と一覧は lib/funnel.js。
//
// 計測のせいで画面を止めない：サーバー側の描画では何もしない。送信は待たない。失敗は握りつぶす。

const ENDPOINT = "/api/ev";

export function track(name, dim) {
  if (typeof window === "undefined" || typeof name !== "string" || !name) return;
  try {
    const body = JSON.stringify(dim ? { name, dim: String(dim) } : { name });
    let queued = false;
    try {
      if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
        queued = navigator.sendBeacon(ENDPOINT, new Blob([body], { type: "application/json" })) === true;
      }
    } catch {
      queued = false; // sendBeacon が断る・例外を出す環境では、下の fetch で送る
    }
    if (queued) return;
    if (typeof fetch === "function") {
      fetch(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        keepalive: true,
      }).catch(() => {});
    }
  } catch {
    /* 計測の失敗で本体を止めない */
  }
}

// その日の何回目の診断か（区分）。有料プランは回数を数えていないので別の区分にする。
export function attemptDim(usedBefore, isPro) {
  if (isPro) return "pro";
  const n = Math.min(5, Math.max(1, (Number(usedBefore) || 0) + 1));
  return `n${n}`;
}
