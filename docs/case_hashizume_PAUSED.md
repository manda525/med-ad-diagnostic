# 事例1号（橋詰調剤の求人動画）：一時停止

停止日：2026-12-09（まさの指示で畳む）

## 止めた時点の状態

| 項目 | 状態 |
|---|---|
| 求人リール（しみず薬局の実写真2枚・31.5秒） | 2026-10-02に完成。検収NGなし。未公開 |
| 投稿文案 | `docs/case_hashizume_reel_caption.md` |
| 募集要項（動画のリンク先） | 未作成。労働条件の聞き取りが済んでいない |
| このブランチ | mainに未マージ。PRなし |

完成した動画ファイルは当時の作業環境にだけあり、リポジトリには入れていない（公開リポジトリで、店舗写真を含むため）。チャットで送った `hashizume_reel.mp4` が手元の控えになる。作り直す場合は、写真（ドライブの `628529493820309625.jpg`＝斜めの外観、`IMG_0554.jpg`＝正面の外観）から次の手順で同じものができる。

```bash
# ポスター消しの前処理は docs/case_hashizume_recruit_veo.md §6
python3 scripts/photo-motion.py docs/case_hashizume_reel_shots.json --dir 写真 --outdir 出力 \
  --grade "eq=contrast=1.04:saturation=1.10,colorbalance=rm=0.02:bm=-0.02,vignette=PI/6"
npm run assemble:video -- docs/case_hashizume_reel.json --dir 出力 --out 完成.mp4
```

## 再開するときに決めること

1. 労働条件の聞き取り（`docs/case_hashizume_boshu_yoko.md` にLINE用の13問）
2. テロップ「在宅訪問」を残すか。母の方針（2026-10-02：在宅は誘引的に書かない）と合わせるなら「調剤／服薬指導」までにする
3. なかむら薬局・店内の写真を足すか
4. このブランチの仕組み（動画の検収・仕上げ・写真の動画化）をmainへ入れるか。mainは先に進んでいるため、生成データで競合の解消が要る

## このブランチで作ったもの（事例と切り離しても使える）

- 動画テロップの検収：`npm run audit:video`（`lib/videoAudit.js`）
- 動画の仕上げ：`npm run assemble:video`（`lib/videoAssemble.js`）
- 写真の動画化：`scripts/photo-motion.py`
- 法令マスターの動画ノード3件（`verified: false`＝一次ソース原文の確認待ち）
- 運用設計：`docs/video_ops.md`、意思決定：`governance/DECISIONS.md` D-008（検討中）
