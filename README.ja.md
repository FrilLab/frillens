# FrilLens

[English](README.md) · [한국어](README.ko.md) · [日本語](README.ja.md)

FrilLab の Chrome 向けフロントエンド描画リソース検査ツールです。公開版はツールバーのポップアップとサイドパネルのクイックモードを対象とし、Chrome ウェブストアには未公開です。

[プライバシー](PRIVACY.md) · [セキュリティ](SECURITY.md) · [コントリビューション](CONTRIBUTING.md) · [MIT ライセンス](LICENSE)

[ロードマップ](docs/ROADMAP.md) · [アーキテクチャ](docs/ARCHITECTURE.md)

## 起動方法

Node.js 22 (22.22.2 以上)、pnpm 12.21.0、固定バージョンの Rust ツールチェーンを使用します。セットアップは [英語 README](README.md) を参照してください。

- **Quick プロファイル（既定・公開版）**は `pnpm dev`、`pnpm build`、`pnpm zip`、`pnpm verify:manifest` を使用します。展開済みの拡張機能は `.output/chrome-mv3/` に生成されます。
- **Full プロファイル（内部開発用）**は `pnpm dev:full`、`pnpm build:full`、`pnpm zip:full`、`pnpm verify:manifest:full` を使用します。`.output/full/chrome-mv3/` を読み込み、Chrome DevTools を開き直すと、従来のインスペクターと記録済みリソースのブリッジを利用できます。両プロファイルは同じリポジトリで処理・描画エンジンを共有します。DevTools 専用の拡張機能は公開していません。

## クイックモード

ポップアップまたはサイドパネルで **ON** を押すと、現在の HTTP(S) タブで観測された画像、CSS 背景、インライン SVG、一般的なメディア、対応するモデル、テクスチャ、フォントを調査できます。ブラウザーのネットワーク記録にしかないリソースやレスポンス本文は Full で利用できます。

どちらの画面でもプレビューやメタデータを確認し、検証済みのファイルを単体または ZIP で保存できます。Chrome が保存先の選択に対応している場合は、対応する大容量メディアや ZIP も保存できます。選択をサイドパネルに引き継ぎ、ユーザー操作で処理を再開できます。未検証の元ファイルのダウンロードは区別して表示されます。

調査の許可はタブとオリジンごとに管理します。ポップアップを閉じた後も、そのドキュメントで制限付きの URL 情報を保持します。**OFF** または別オリジンへの移動で調査が停止します。オプションのホストアクセスは説明を確認して明示的に許可します。 [ブラウザー検証手順](docs/ASSET_TESTING.md)
