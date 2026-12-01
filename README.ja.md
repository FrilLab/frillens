# FrilLens

[English](README.md) · [한국어](README.ko.md) · [日本語](README.ja.md)

FrilLab のフロントエンド描画リソース検査・デバッグツールです。現在は WXT ベースのアセット検査の初期開発段階で、Chrome ウェブストアには未公開です。

DevTools のネットワークで読み込まれた PNG、JPEG、WebP、AVIF、GIF、SVG を検査します。DOM/CSS、3D アセット、GLSL/WGSL、WebGL/WebGPU は今後の機能です。ホスト権限の追加や外部送信はありません。

Node.js 22 (22.12 以上) と pnpm 12.21.0 を使用します。`pnpm install --frozen-lockfile` の後、`pnpm dev` を実行してください。検証とビルドについては [英語 README](README.md) を参照してください。

[プライバシー](PRIVACY.md) · [セキュリティ](SECURITY.md) · [コントリビューション](CONTRIBUTING.md) · [MIT ライセンス](LICENSE)

[ロードマップ](docs/ROADMAP.md) · [アーキテクチャ](docs/ARCHITECTURE.md)

## アセット検査

ページ読み込み前に Chrome DevTools を開き、FrilLens パネルで開始してください。検索・フィルタで絞り込み、選択した画像の保存済みレスポンスをプレビューできます。リクエストの再送信は行いません。停止、ページ移動、または10分経過時にデータを消去します。

最大200件、サイズが判明している5 MiB以下の画像（SVGは限定された静的形式、512 KiBまで）に対応します。インライン SVG、data/blob URL、GPU生成画像は今後の機能です。使用許可のある画像のみ保存してください。

[FrilLab デザイン原則](https://github.com/FrilLab/.github/blob/main/DESIGN.md)に従います。
