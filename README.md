# キャラクターシート帳

シートはNotionのデータベースで管理しています。

紹介ページ: https://shizaki-kanoto.is-a.dev/works/trpg_charsheet_book/

閲覧ページには立ち絵が並ぶため、著作権に配慮して URL は公開していません。

- `extension/` — Chrome 拡張機能「シート帳へ送る」。各サイトのシートをNotionへ直接追加します。インストール方法は `extension/README.md` を参照してください。
- `tools/migrate-to-notion.js` — 旧シート帳の書き出しデータをNotionへコピーしたスクリプト（移行済み）。
- `web/index.html` — Notionのシート帳を見るための閲覧ページ。Claude の Artifact として使っています。
  - 見る人のNotionコネクタでデータベースを読みます（読み取りのみ）。HPやメモの編集はNotionで行います。

## GitHub Pages で公開する

`.github/workflows/pages.yml` が3時間ごと（と手動実行・mainへのpush時）にNotionを読み、`tools/build-site.js` で `site/index.html` と `site/data.json` を作ってGitHub Pagesに置きます。ページはURLを知っていれば誰でも見られるので、URLは公開していません（検索エンジンには noindex を指定）。

1. リポジトリの Settings → Secrets and variables → Actions に `NOTION_TOKEN`（拡張機能と同じNotionの連携トークン）を登録する
2. Settings → Pages の Source を「GitHub Actions」にする
3. Actions タブの「シート帳をGitHub Pagesに公開」を Run workflow で実行する

公開ページの「Notionから更新」ボタンでも、このワークフローを実行できます。最初に押したときに GitHub のトークンを聞かれるので、公開リポジトリだけを対象に「Actions: Read and write」の権限を付けた fine-grained トークンを作って貼り付けてください。トークンはそのブラウザの localStorage にだけ保存されます（Shift を押しながらボタンを押すと設定画面が開き、消せます）。

公開リポジトリ: https://github.com/shizaki-kanoto-lab/trpg_charsheet_book （このリポジトリ g16qa/charsheet-book は非公開。mainを両方にpushする）

ギャラリーの「年ごとの集計を見る」から開くのは、人に見せる用の `year.html`（年を指定するなら `year2025/`）です。立ち絵の集合写真（その年にロストしたキャラも、モノクロで一緒に並びます。キャラの通過記録がなく卓報告だけの年は、集合写真なしで卓数などを出します）と、その年に作ったキャラ・続けて遊んだキャラ、卓報告から数えたシステムごとの卓数とPL／GMの割合と前年比（1マス1卓、日付順。KP・DL・SKPはGM）、卓のあった日のカレンダー（卓報告の日付・通過日・セッション日程）、その年の卓納め（卓報告がまだない卓は「卓予定」「セッション日程」から「予定」として出す。GMと、通過記録がなくキャラの分からないPLの卓には卓報告のカバー画像を出す）を出します。日付の分からない通過の注記があるリンクを共有したときのサムネは、公開のたびに `tools/year-thumbs.js` がその年の集合写真を撮って作ります。キャラにカーソルをのせると、その年に行った卓のカバー画像（`tools/covers.js` が小さくしたもの。ない卓はシナリオ名）が広がります。自分用の集計は `gallery.html#year` で（その年の卓数をコピーして投稿できるテキストもここ）、シート帳の「年ごとの集計」から開きます。人数はどちらも同じ数え方で、集計の関数はギャラリーからの写しなので、直すときは両方を直します。

## Notion のデータベース

ケダモノオペラCS・ほうかご探報・マモノスクランブルCS は、それぞれのデータベースをそのまま読みます。通過記録は「卓報告」欄で選んだ卓（と、本文にリンクした卓報告）から作り、日付は卓報告の日付を使います。シート帳にあるシステムがケダモノオペラのページは、Notion の「通過記録」の「キャラ」欄で選ぶために卓通知Bot が作るもので、公開ページでは読み飛ばします（元はケダモノオペラCS）。データベースごとに、`NOTION_TOKEN` の連携を接続しておく必要があります。

- **タグ**（マルチセレクト）: 6版・7版・〇〇コンバート・CoC転生・要確認だけ。選択肢が増えすぎないようにしている
- **シナリオ**（テキスト）: シナリオ名とHOなど。1行に1つ。公開ページのシナリオ一覧はここから作る
- **立ち絵**（URL）: シートの画像。いあきゃら・キャラッシュ・vinsanet・ゆとシートは拡張機能が入れる

## 一度だけ使う整理用スクリプト

どれも起動するとNotionのトークンを聞きます（入力は表示されません）。`--dry-run` を付けると書き込まずに内容だけ表示します。

- `node tools/move-scenarios.js` … タグに入っているシナリオ名・HOを「シナリオ」へ移す
- `node tools/fill-images.js` … 立ち絵が空のシートに、元のサイトから画像URLを入れる
- `node tools/fix-tags.js tools/tag-fixes.json` … 分かれてしまったタグをつなぐ・表記ゆれを直す
