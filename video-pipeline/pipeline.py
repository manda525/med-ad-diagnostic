#!/usr/bin/env python3
"""棒人間解説動画パイプライン（試作）

台本 → 音声 → タイムスタンプ → 1シーン1枚の画像 → mp4 を、手作業の編集なしでつなぐ。

  python3 pipeline.py tts        台本.txt  work/          # 試作用の合成音声（本番は自分の声の録音を使う）
  python3 pipeline.py transcribe work/voice.wav work/     # Whisperで文字起こし → シーン分割（scenes.json / subs.srt）
  python3 pipeline.py brief      work/                    # Claude Code に渡す作画指示（work/brief.md）を書き出す
  python3 pipeline.py draw       work/                    # work/svg/*.svg → work/png/*.png（手描き風のゆらぎを付ける）
  python3 pipeline.py check      work/                    # 画像が欠けているシーンを一覧
  python3 pipeline.py render     work/ out.mp4 [--subs]   # 画像を秒数どおりに並べ、音声と字幕を合わせて書き出す

画像はどこで作ってもよい。work/png/ に scenes.json の file 名どおりのPNGを置けば render が拾う
（Higgsfield などの外部サービスで作った画像も、名前を合わせて置くだけで使える）。
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import wave
from pathlib import Path

HERE = Path(__file__).resolve().parent
# Hugging Face のモデル取得を通常のHTTPで行う（xet経由の取得は閉じたネットワークで失敗しやすい）。import より前に設定する
os.environ.setdefault("HF_HUB_DISABLE_XET", "1")
SENTENCE_END = tuple("。！？!?」.")
CLAUSE_END = tuple("、，,;:")


def ts(sec: float) -> str:
    """ファイル名用のタイムスタンプ（0007.50 のような 秒.百分の一秒）"""
    return f"{sec:07.2f}"


def srt_time(sec: float) -> str:
    ms = int(round(sec * 1000))
    h, ms = divmod(ms, 3600_000)
    m, ms = divmod(ms, 60_000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def wav_duration(path: Path) -> float:
    with wave.open(str(path)) as w:
        return w.getnframes() / w.getframerate()


def load_scenes(work: Path) -> dict:
    p = work / "scenes.json"
    if not p.exists():
        sys.exit(f"{p} がありません。先に transcribe を実行してください。")
    return json.loads(p.read_text(encoding="utf-8"))


# ---------------------------------------------------------------- tts
def script_lines(text: str):
    """台本を読み上げ単位（1行＝1文程度）に分ける。空行は無視。"""
    text = text.replace("。", "。\n")
    return [l.strip() for l in text.splitlines() if l.strip() and not l.lstrip().startswith("#")]


def write_wav(path: Path, audio, sr: int):
    import numpy as np
    audio = np.asarray(audio, dtype=np.float64)
    audio = np.clip(audio / max(1e-9, np.abs(audio).max()) * 30000, -32768, 32767).astype(np.int16)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr); w.writeframes(audio.tobytes())
    return len(audio) / sr


def tts_openjtalk(lines, a):
    import numpy as np
    import pyopenjtalk
    sr, chunks = 48000, []
    for line in lines:
        x, sr = pyopenjtalk.tts(line, speed=a.speed)
        chunks += [x, np.zeros(int(sr * 0.35))]
    return np.concatenate(chunks), sr


def tts_piper(lines, a):
    """確認用の英語合成音声（オフライン）。声のモデルは Hugging Face から1回だけ取得する。"""
    import numpy as np
    from huggingface_hub import hf_hub_download
    from piper import PiperVoice
    lang, rest = a.voice.split("-", 1)
    sub = f"{lang.split('_')[0]}/{lang}/{rest.rsplit('-', 1)[0]}/{rest.rsplit('-', 1)[1]}"
    onnx = hf_hub_download("rhasspy/piper-voices", f"{sub}/{a.voice}.onnx")
    hf_hub_download("rhasspy/piper-voices", f"{sub}/{a.voice}.onnx.json")
    voice = PiperVoice.load(onnx)
    sr, chunks = voice.config.sample_rate, []
    for line in lines:
        pcm = b"".join(c.audio_int16_bytes for c in voice.synthesize(line))
        chunks += [np.frombuffer(pcm, dtype=np.int16).astype(np.float64), np.zeros(int(sr * 0.35))]
    return np.concatenate(chunks), sr


def tts_elevenlabs(lines, a):
    """ElevenLabs。APIキーは環境のネットワーク設定（api.elevenlabs.io の xi-api-key）から自動で付く。
    手元で使うときは ELEVENLABS_API_KEY を設定する。"""
    import io
    import urllib.request
    import numpy as np
    key = os.environ.get("ELEVENLABS_API_KEY", "set-by-proxy")
    url = f"https://api.elevenlabs.io/v1/text-to-speech/{a.voice}?output_format=pcm_24000"
    # 全文を1回で読ませると抑揚が自然につながる。前後の文脈も渡せるが、試作では全文一括にする
    body = json.dumps({"text": "\n".join(lines), "model_id": a.model,
                       "voice_settings": {"stability": 0.5, "similarity_boost": 0.75}}).encode()
    req = urllib.request.Request(url, data=body, method="POST",
                                 headers={"xi-api-key": key, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=600) as r:
            pcm = r.read()
    except urllib.error.HTTPError as e:
        sys.exit(f"ElevenLabs がエラーを返しました（{e.code}）：{e.read()[:300].decode(errors='ignore')}")
    return np.frombuffer(pcm, dtype=np.int16).astype(np.float64), 24000


TTS = {"openjtalk": tts_openjtalk, "piper": tts_piper, "elevenlabs": tts_elevenlabs}
TTS_DEFAULT_VOICE = {"openjtalk": "", "piper": "en_US-ryan-high", "elevenlabs": "JBFqnCBsd6RMkjVDRZzb"}


def cmd_tts(a):
    """台本を読み上げて work/voice.wav を作る。本番は自分の録音か elevenlabs、確認用は openjtalk / piper。"""
    work = Path(a.work)
    work.mkdir(parents=True, exist_ok=True)
    lines = script_lines(Path(a.script).read_text(encoding="utf-8"))
    a.voice = a.voice or TTS_DEFAULT_VOICE[a.engine]
    audio, sr = TTS[a.engine](lines, a)
    out = work / "voice.wav"
    print(f"{out}  {write_wav(out, audio, sr):.1f}秒（{a.engine}）")


# ---------------------------------------------------------------- transcribe
def align_to_script(words, script: str, language: str = "ja"):
    """Whisperの単語時刻を台本の文字に写す。返り値は (開始, 終了, 台本の文字列) の並び。

    聞き間違い（例：ビフォーアフター→ミフォアフター）があっても、
    文字の対応を difflib で取り、時刻だけを借りるので字幕は台本どおりになる。
    """
    import difflib

    # 日本語は行をそのままつなぎ、英語などは行の間に空白を入れる
    orig = ("" if language in ("ja", "zh") else " ").join(script_lines(script))
    pos = [i for i, ch in enumerate(orig) if not ch.isspace()]  # 照合は空白を除いた文字で行う
    S = "".join(orig[i] for i in pos)
    W, owner = "", []
    for i, w in enumerate(words):
        t = "".join(w.word.split())
        W += t
        owner += [i] * len(t)
    # 台本の各文字 → Whisper側の文字位置（一致ブロックの間は線形に補う）
    blocks = difflib.SequenceMatcher(None, S, W, autojunk=False).get_matching_blocks()
    s2w = [None] * len(S)
    for b in blocks:
        for k in range(b.size):
            s2w[b.a + k] = b.b + k
    known = [(i, j) for i, j in enumerate(s2w) if j is not None]
    if not known:
        sys.exit("台本と音声がまったく一致しません。台本ファイルを確認してください。")
    for i in range(len(S)):
        if s2w[i] is None:
            prev = max((k for k in known if k[0] < i), default=known[0], key=lambda k: k[0])
            nxt = min((k for k in known if k[0] > i), default=known[-1], key=lambda k: k[0])
            if nxt[0] == prev[0]:
                s2w[i] = prev[1]
            else:
                s2w[i] = round(prev[1] + (nxt[1] - prev[1]) * (i - prev[0]) / (nxt[0] - prev[0]))
        s2w[i] = min(max(s2w[i], 0), len(owner) - 1)
    # 台本の文字を、対応するWhisper単語ごとにまとめる
    out, k = [], 0
    for j, ch in enumerate(orig):
        if ch.isspace():  # 空白は直前のかたまりに付けて残す（英語の単語間）
            if out:
                out[-1][2] += ch
            continue
        wi = owner[s2w[k]]; k += 1
        if out and out[-1][3] >= wi and not out[-1][2].rstrip().endswith(SENTENCE_END + CLAUSE_END):
            out[-1][2] += ch
        else:
            out.append([words[wi].start, words[wi].end, ch, wi])
    # 時刻が逆戻りしないように整える
    res, last = [], 0.0
    for st, en, txt, _ in out:
        st = max(st, last); en = max(en, st)
        res.append((st, en, txt)); last = st
    return res


def to_16k_mono(src: Path, dst: Path):
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(src), "-ac", "1", "-ar", "16000", str(dst)], check=True)


def cmd_transcribe(a):
    import numpy as np
    from faster_whisper import WhisperModel

    work = Path(a.work)
    work.mkdir(parents=True, exist_ok=True)
    src = Path(a.audio)
    voice = work / "voice.wav"
    if src.resolve() != voice.resolve():
        to_16k_mono(src, voice)
    tmp = work / ".voice16k.wav"
    to_16k_mono(voice, tmp)
    with wave.open(str(tmp)) as w:
        audio = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
    tmp.unlink()

    model = WhisperModel(a.model, device="cpu", compute_type="int8")
    segs, info = model.transcribe(audio, language=a.language, vad_filter=True, word_timestamps=True,
                                  initial_prompt=a.hint)
    words = [w for s in segs for w in (s.words or [])]
    total = wav_duration(voice)
    if not words:
        sys.exit("音声から言葉を拾えませんでした。")

    # 台本があれば、文字はすべて台本から取る（Whisperは時刻合わせにだけ使う）
    script = Path(a.script).read_text(encoding="utf-8") if a.script else None
    if script:
        words = align_to_script(words, script, a.language)
    else:
        words = [(w.start, w.end, w.word) for w in words]

    # シーン：min〜max秒。区切るのは句読点のところだけ（言葉の途中では切らない）
    groups, buf = [], []
    for w in words:
        buf.append(w)
        dur = w[1] - buf[0][0]
        if dur >= a.min and w[2].strip().endswith(SENTENCE_END):
            groups.append(buf); buf = []
        elif dur >= a.max:
            def last_cut(ends, shortest):
                return max((i for i, x in enumerate(buf[:-1]) if x[2].strip().endswith(ends)
                            and x[1] - buf[0][0] >= shortest), default=None)
            # 文の終わりを優先（短い一文でも1シーンにしてよい）。なければ読点で切る
            k = last_cut(SENTENCE_END, min(1.2, a.min))
            if k is None:
                k = last_cut(CLAUSE_END, a.min)
            if k is not None:
                groups.append(buf[:k + 1]); buf = buf[k + 1:]
    if buf:
        if groups and buf[-1][1] - buf[0][0] < a.min / 2:
            groups[-1] += buf  # 末尾の切れ端は前のシーンに足す
        else:
            groups.append(buf)

    scenes = [{"start": g[0][0], "spoken_end": g[-1][1], "text": "".join(x[2] for x in g).strip()} for g in groups]
    scenes[0]["start"] = 0.0
    for i, s in enumerate(scenes):
        s["end"] = scenes[i + 1]["start"] if i + 1 < len(scenes) else total
        s["id"] = f"s{i + 1:03d}"
        s["file"] = f"{s['id']}_{ts(s['start'])}"

    # 字幕：シーンと同じ区切り。話し終わりから次のシーンまでは消さずに残す
    srt = [f"{i}\n{srt_time(max(s['start'], 0))} --> {srt_time(s['end'])}\n{s['text']}\n"
           for i, s in enumerate(scenes, 1)]
    (work / "subs.srt").write_text("\n".join(srt), encoding="utf-8")

    data = {"language": info.language, "duration": total, "text_source": "script" if script else "whisper",
            "scenes": scenes}
    (work / "scenes.json").write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    for s in scenes:
        print(f"{s['file']}  {s['end'] - s['start']:4.1f}s  {s['text']}")
    print(f"\n{len(scenes)}シーン / {total:.1f}秒 → {work / 'scenes.json'}, {work / 'subs.srt'}")


# ---------------------------------------------------------------- brief
def cmd_brief(a):
    work = Path(a.work)
    data = load_scenes(work)
    master = (HERE / "MASTER_PROMPT.md").read_text(encoding="utf-8")
    rows = [f"- {s['file']}.svg  （{s['start']:.1f}〜{s['end']:.1f}秒）  {s['text']}" for s in data["scenes"]]
    if data.get("language") != "ja":
        master += ("\n\n## この動画の言語\n\n視聴者は日本語が読めない。画像内の文字（看板・吹き出し・ラベル）はすべて英語にする。"
                   "日本の制度名など、日本語を見せたい場合だけ英語に添えて小さく入れてよい。")
    body = f"{master}\n\n## 今回のシーン一覧（{len(rows)}枚）\n\n保存先：{(work / 'svg').resolve()}/\n\n" + "\n".join(rows) + "\n"
    (work / "brief.md").write_text(body, encoding="utf-8")
    (work / "svg").mkdir(exist_ok=True)
    print(f"{work / 'brief.md'} を書き出しました。Claude Code に「brief.md に従ってSVGを描いて」と頼んでください。")


# ---------------------------------------------------------------- draw
def cmd_draw(a):
    work = Path(a.work)
    (work / "png").mkdir(exist_ok=True)
    cmd = ["node", str(HERE / "render_svg.mjs"), str(work / "svg"), str(work / "png"), str(a.wobble)]
    subprocess.run(cmd, check=True)


# ---------------------------------------------------------------- check
def missing(work: Path, data: dict):
    return [s for s in data["scenes"] if not (work / "png" / f"{s['file']}.png").exists()]


def cmd_check(a):
    work = Path(a.work)
    data = load_scenes(work)
    miss = missing(work, data)
    for s in miss:
        print(f"未作成: {s['file']}  {s['text']}")
    print(f"{len(data['scenes']) - len(miss)}/{len(data['scenes'])} 枚そろっています")
    return 1 if miss else 0


# ---------------------------------------------------------------- render
def cmd_render(a):
    work = Path(a.work)
    data = load_scenes(work)
    miss = missing(work, data)
    if miss:
        sys.exit(f"画像が {len(miss)} 枚足りません（check で確認できます）。")
    lst = work / "concat.txt"
    lines = []
    for s in data["scenes"]:
        lines += [f"file 'png/{s['file']}.png'", f"duration {s['end'] - s['start']:.3f}"]
    lines.append(f"file 'png/{data['scenes'][-1]['file']}.png'")  # concat の仕様で最後の1枚を重ねる
    lst.write_text("\n".join(lines) + "\n", encoding="utf-8")

    vf = "scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:white,fps=30,format=yuv420p"
    if a.subs:
        srt = (work / "subs.srt").resolve()
        font = "IPAGothic" if data.get("language") == "ja" else "DejaVu Sans"
        style = (f"FontName={font},FontSize=16,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,"
                 "BorderStyle=3,Outline=1,Shadow=0,MarginV=18")
        vf += f",subtitles='{srt}':force_style='{style}'"
    out = Path(a.out).resolve()
    cmd = ["ffmpeg", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", str(lst.name),
           "-i", str((work / "voice.wav").resolve()), "-vf", vf,
           "-c:v", "libx264", "-tune", "stillimage", "-preset", "veryfast", "-crf", "20",
           "-c:a", "aac", "-b:a", "160k", "-shortest", "-movflags", "+faststart", str(out)]
    subprocess.run(cmd, check=True, cwd=work)
    print(f"{out}  {data['duration']:.1f}秒 / {len(data['scenes'])}シーン")


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("tts"); s.add_argument("script"); s.add_argument("work")
    s.add_argument("--engine", choices=list(TTS), default="openjtalk",
                   help="openjtalk=日本語の確認用 / piper=英語の確認用 / elevenlabs=本番用")
    s.add_argument("--voice", default="", help="piper の声の名前、または ElevenLabs の voice_id")
    s.add_argument("--model", default="eleven_multilingual_v2", help="ElevenLabs のモデル")
    s.add_argument("--speed", type=float, default=1.05, help="openjtalk の話す速さ"); s.set_defaults(f=cmd_tts)

    s = sub.add_parser("transcribe"); s.add_argument("audio"); s.add_argument("work")
    s.add_argument("--model", default="small"); s.add_argument("--language", default="ja")
    s.add_argument("--min", type=float, default=2.0, help="1シーンの最短秒数")
    s.add_argument("--max", type=float, default=6.0, help="1シーンの最長秒数")
    s.add_argument("--script", help="台本ファイル。指定すると字幕・シーンの文字を台本どおりにする（推奨）")
    s.add_argument("--hint", default="薬機法、景品表示法、健康食品、サプリメント、広告。",
                   help="専門用語の聞き取りを助ける語句")
    s.set_defaults(f=cmd_transcribe)

    s = sub.add_parser("brief"); s.add_argument("work"); s.set_defaults(f=cmd_brief)
    s = sub.add_parser("draw"); s.add_argument("work")
    s.add_argument("--wobble", type=float, default=2.2, help="線のゆらぎの強さ（0で無効）"); s.set_defaults(f=cmd_draw)
    s = sub.add_parser("check"); s.add_argument("work"); s.set_defaults(f=cmd_check)
    s = sub.add_parser("render"); s.add_argument("work"); s.add_argument("out")
    s.add_argument("--subs", action="store_true", help="字幕を焼き込む"); s.set_defaults(f=cmd_render)

    a = p.parse_args()
    if not shutil.which("ffmpeg"):
        sys.exit("ffmpeg が必要です。")
    sys.exit(a.f(a) or 0)


if __name__ == "__main__":
    main()
