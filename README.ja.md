<p align="center">
  <img src="public/frillens.svg" alt="FrilLens by FrilLab" width="280">
</p>

<h1 align="center">FrilLens – Image &amp; Asset Downloader</h1>

<p align="center"><strong>Discover. Inspect. Export.</strong><br>See what the web is made of.</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.ko.md">한국어</a> · <a href="README.ja.md">日本語</a>
</p>

<p align="center">
  <a href="docs/ROADMAP.md">Roadmap</a> · <a href="docs/ARCHITECTURE.md">Architecture</a> · <a href="PRIVACY.md">Privacy</a> · <a href="LICENSE">MIT License</a>
</p>

---

FrilLens は、ウェブページで使用されるアセットを発見・検査・書き出すための [FrilLab](https://github.com/FrilLab) のローカル処理型ブラウザー拡張機能です。公開製品はツールバーのポップアップと Chrome サイドパネルで、ビジュアルアセットとフロントエンドの描画リソースに重点を置きます。

> **リリース方針:** 画像、SVG、アニメーション画像、3D モデル、テクスチャ、マテリアル、フォント、画像シーケンスが公開製品の対象です。動画・音声ダウンロード、ストリーミング処理、DevTools 専用インスペクターは別の FrilLens Plus 製品トラックに分離し、開発を保留します。公開ビルドはポップアップとサイドパネルに限定し、動画・音声専用の処理経路と DevTools ブリッジは分離作業で廃止します。リリース検証は未完了です。Chrome ウェブストアには未公開です。

## 主な機能

- **画像:** DOM 画像、CSS 背景、Data/Blob URL、対象となるリソースの検出、形式・寸法・チャンネルの検査。
- **SVG:** インライン・参照 SVG とスプライトの検査、対応ソースの編集、安全化・再構成したファイルの書き出し。
- **アニメーション画像:** Chrome の内蔵デコーダーが対応する GIF、WebP、APNG、AVIF のフレーム操作と現在フレームの PNG 保存。
- **3D モデル:** GLB/glTF のメタデータとローカルプレビュー、対応 Meshopt・Draco・内蔵 Basis テクスチャ、制限付き同一オリジン依存関係。
- **テクスチャ・マテリアル:** Radiance HDR、対応 KTX2、チャンネル、ミップレベル、露出、対象マテリアルのプレビュー。
- **フォント:** 検証済み TTF、OTF、WOFF、対応 WOFF2 のファミリー分類と隔離されたサンプル表示。
- **シーケンス・360°:** 検証済み画像フレームを操作し、現在のフレームや選択した原本を ZIP に保存。完全かつ規則的な角度範囲のみ 360° と表示します。
- **書き出し:** 検証済み原本、明示的に許可した対象原本 URL、ZIP、インスペクター PNG、静止 PNG/JPEG/WebP 変換。

対応状況はアクセス権限、検証結果、ブラウザー対応、リソース上限によって異なります。アニメーションの再エンコード、任意の外部モデル依存関係の復元、無制限のネットワーク収集には対応しません。

## 使用方法

1. HTTP(S) タブでポップアップまたはサイドパネルを開き、検出を **ON** にします。
2. 必要なアセット種別を選び、検索やグループの確認を行います。
3. アセットを選び、プレビュー、メタデータ、書き出し操作を確認します。
4. 検証済み原本を保存するか、明示的に区別された対象原本の未検証ダウンロードを許可します。
5. **OFF** で調査を終了します。別オリジンに移動すると検出が停止します。

## 開発・検証

Node.js 22 (22.22.2 以上)、pnpm 12.21.0、固定 Rust ツールチェーンを使用します。[英語 README](README.md#development) のセットアップを参照してください。

`pnpm dev`、`pnpm build`、`pnpm zip`、`pnpm verify:manifest` を使用し、展開済み拡張機能は `.output/chrome-mv3/` に生成されます。対象のリリース候補で視覚アセットのブラウザー検証と廃止機能の拒否テストを実行します。[ブラウザー検証手順](docs/ASSET_TESTING.md)

## プライバシーとリリース

調査は明示的に有効化されたタブに限定し、ローカルで処理します。オプションのホストアクセスにはユーザーの許可が必要です。リモート実行コードやテレメトリーは使用しません。許可されたアセットのみを利用してください。

[プライバシー](PRIVACY.md) · [セキュリティ](SECURITY.md) · [コントリビューション](CONTRIBUTING.md) · [変更履歴](CHANGELOG.md)

次の目標は検証済みのアセット専用リリース候補です。共通処理とセキュリティ機能を維持します。正確な候補コミットでのブラウザー検証とメンテナーの承認が必要です。[ロードマップ](docs/ROADMAP.md) · [リリース準備](docs/RELEASE.md)

## ライセンス

[MIT](LICENSE)
