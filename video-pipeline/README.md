# 棒人間解説動画パイプライン（試作）

台本と自分の声の録音から、1シーン1枚の棒人間画像を秒数どおりに並べた解説動画（1920x1080・字幕つき）を書き出す。
元ネタは「Claude Code + Higgsfield で棒人間チャンネルを量産する」という海外の解説動画。そこで手作業だった2つの工程を自動化している。

| 工程 | 元の手法 | このパイプライン |
|---|---|---|
| 文字起こし・タイムスタンプ | TurboScribe（1日3回まで無料） | Whisper をローカルで実行。台本を渡すと字幕は台本どおりになる |
| 画像生成 | Higgsfield（有料クレジット） | Claude Code が SVG で描く（追加費用なし）。外部サービスの画像も差し込める |
| 編集 | 編集ソフトで1枚ずつ手で並べる | ffmpeg が秒数どおりに自動で並べ、音声と字幕を合わせて書き出す |

## 必要なもの

- Python 3.10 以上：`pip install faster-whisper`（試作用の合成音声も使うなら `pyopenjtalk-plus` も）
- ffmpeg（libass 付き）、Node.js と Playwright（SVG を PNG にするため）
- 日本語フォント（IPAゴシック または Noto Sans CJK JP）

## 使い方

```bash
# 1. 台本を書き、自分の声で読んで録音する（wav / m4a / mp3 どれでも可）
#    録音がない段階で試すだけなら、合成音声で代用できる
python3 pipeline.py tts 台本.txt work/

# 2. 文字起こし → シーン分割（2〜6秒ごと、句読点の位置で区切る）
python3 pipeline.py transcribe 録音.m4a work/ --script 台本.txt

# 3. Claude Code への作画指示を書き出す
python3 pipeline.py brief work/
#    → Claude Code に「work/brief.md に従って、1行1枚でSVGを描いて」と頼む

# 4. SVG → PNG（手描き風に線をゆらす）、欠けがないか確認
python3 pipeline.py draw work/
python3 pipeline.py check work/

# 5. 動画を書き出す
python3 pipeline.py render work/ out.mp4 --subs
```

`work/` の中身：

- `voice.wav`：録音
- `scenes.json`：シーンごとの開始・終了の秒数と文章
- `subs.srt`：字幕
- `brief.md`：作画指示
- `svg/`、`png/`：画像（ファイル名は `s001_0000.00` のように、番号と開始秒）

## 調整できるところ

- 絵柄：[MASTER_PROMPT.md](MASTER_PROMPT.md) を書き換える。
- 画像の切り替え間隔：`transcribe --min 2 --max 6`。元のチャンネルは2〜3秒ごと。
- 線のゆらぎ：`draw --wobble 2.2`。0 にすると無効。
- 外部サービスの画像を使う：`work/png/` に、`scenes.json` の `file` と同じ名前の PNG を置けば、`render` がそのまま使う。

## 注意

- YouTube の収益化ポリシーは、量産型・テンプレート型の動画（inauthentic content）を収益化の対象外にしている。台本と声は自分で用意し、1本ずつ中身を作ることが前提。
- 医療・健康の話題は YouTube の医療誤情報ポリシーの対象になる。台本は公開前に薬機法・景表法の観点でチェックする。
- `samples/demo_script.txt` は動作確認用の文章で、リーガルチェックは済ませていない。
