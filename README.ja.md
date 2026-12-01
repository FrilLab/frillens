# FrilLens

[English](README.md) · [한국어](README.ko.md) · [日本語](README.ja.md)

FrilLab のフロントエンド描画リソース検査・デバッグツールです。現在は WXT ベースのアセット検査の初期開発段階で、Chrome ウェブストアには未公開です。

DevTools のネットワーク画像（PNG、JPEG、WebP、AVIF、GIF、SVG）、DOM画像、CSS背景、対応する静的インラインSVGを検査します。DOM/CSS、3D アセット、GLSL/WGSL、WebGL/WebGPU は今後の機能です。ホスト権限の追加や外部送信はありません。

Node.js 22 (22.12 以上) と pnpm 12.21.0 を使用します。`pnpm install --frozen-lockfile` の後、`pnpm dev` を実行してください。検証とビルドについては [英語 README](README.md) を参照してください。

[プライバシー](PRIVACY.md) · [セキュリティ](SECURITY.md) · [コントリビューション](CONTRIBUTING.md) · [MIT ライセンス](LICENSE)

[ロードマップ](docs/ROADMAP.md) · [アーキテクチャ](docs/ARCHITECTURE.md)

## 起動方法

拡張機能のアイコンを押すと使用案内のポップアップが開きます。検査はDevTools内で行います。macOSではCmd+Option+I、Windows/LinuxではCtrl+Shift+Iを押してDevToolsを開き、FrilLensタブ（非表示の場合はオーバーフローメニュー）を選択してください。拡張機能を再読み込みした後はDevToolsを開き直してください。

## アセット検査

ページ読み込み前に Chrome DevTools を開き、FrilLens パネルで開始してください。検索・フィルタで絞り込み、選択した画像の保存済みレスポンスまたは検証済みインラインSVGをプレビューできます。SVGソースは読み取り専用テキストで表示します。動的な変更後はDOMを再検査してください。リクエストの再送信は行いません。停止、ページ移動、または10分経過時にデータを消去します。

最大200件、サイズが判明している5 MiB以下の画像（SVGは限定された静的形式、512 KiBまで）に対応します。トップ文書の最大3,000要素からimg、video poster、CSS背景と疑似要素を検査します。インラインSVGは静的な形式に限定し、各64 KiB、セッション全体で1 MiBまでです。レスポンスのない画像はメタデータのみです。Shadow DOM、iframe DOM、GPU生成画像は今後の機能です。使用許可のある画像のみ保存してください。

[FrilLab デザイン原則](https://github.com/FrilLab/.github/blob/main/DESIGN.md)に従います。

## 新機能（開発中）

Data/Blob画像、最大20件・25 MiBのZIP保存、GLB/glTF構造・テクスチャ参照の解析、Chrome Elementsで選択した要素の計算済みCSSの再構成。モデル描画や元のコンポーネント復元は対象外です。`pnpm fixture`と[ブラウザ検証手順](docs/ASSET_TESTING.md)を利用してください。実際のChrome検証が必要です。
