# FrilLens

[English](README.md) · [한국어](README.ko.md) · [日本語](README.ja.md)

FrilLab のフロントエンド描画リソース検査・デバッグツールです。現在は WXT ベースのアセット検査の初期開発段階で、Chrome ウェブストアには未公開です。

DevTools のネットワーク画像（PNG、JPEG、WebP、AVIF、GIF、SVG）、DOM画像、CSS背景、インラインSVG（スプライト・参照の再構成および `DOMPurify`・`css-tree` によるエクスポートセキュリティ分離）を検査します。ホスト権限の追加や外部送信はありません。

Node.js 22 (22.12 以上) と pnpm 12.21.0 を使用します。`pnpm install --frozen-lockfile` の後、`pnpm dev` を実行してください。検証とビルドについては [英語 README](README.md) を参照してください。

[プライバシー](PRIVACY.md) · [セキュリティ](SECURITY.md) · [コントリビューション](CONTRIBUTING.md) · [MIT ライセンス](LICENSE)

[ロードマップ](docs/ROADMAP.md) · [アーキテクチャ](docs/ARCHITECTURE.md)

## 起動方法

- **クイックモード（ツールバーポップアップ）:** アイコンを押して **タブを検査** をクリックすると、`activeTab` と `scripting` 権限で現在の HTTP/HTTPS タブの DOM 画像、CSS 背景、インライン SVG、Data URL、同一オリジン Blob URL を検査できます（クロスオリジンはメタデータのみ表示）。
- **アドバンスモード（Chrome DevTools）:** macOSでは `Cmd+Option+I`、Windows/Linuxでは `Ctrl+Shift+I` でDevToolsを開き、**FrilLens** タブ（非表示の場合はオーバーフローメニュー）を選択してください。拡張機能を再読み込みした後はDevToolsを開き直してください。

## インスペクター機能

アセット検査（Data/Blob、最大20件・25 MiB ZIPおよび検証済みglTFオフラインパッケージZIP、16 MiB GLB/glTF構造検証・埋め込みテクスチャ抽出、KTX2/HDRペイロード検証、オープンShadow DOM・同一オリジンiframe走査）、要素インスペクター（拡張CSS、CSS変数、継承スタイル、安全なHTML/CSS再構成とコピー/保存）、モーションインスペクター（CSS/WAAPIタイムラインとイージング曲線、GSAP/rAF非対応を明記）、シェーダーインスペクター（GLSL ES/WGSLおよびトランザクション型ランタイムフック）、GPUインスペクター（Canvas 2D/WebGL/WebGL2/WebGPU読み取り専用スキャン、rAF計測、リアルタイムドロー/コンピュートカウンター取得）を提供します。ホスト権限は不要で、モデル描画や元コンポーネントの復元は行いません。`pnpm fixture` や `pnpm test:e2e` と [ブラウザ検証手順](docs/ASSET_TESTING.md) をご利用ください。

### クイック画像検査

拡張機能アイコンから**ON**を選択すると、表示範囲のサムネイルを順次読み込みます。画像を選択して元画像・SVGソース・ダウンロードを利用できます。拡張子のない画像も候補に含め、取得時にMIMEとサイズを確認します。外部プレビューもON時のみ、通常のCORSに従います。追加権限はありません。

Quick Mode の ON 状態はタブ単位で保持されます。同一オリジンでポップアップを閉じても画像 URL を限定的に観測し、再読み込み後に再開します。異なるオリジンでは OFF になります。storage.session にはタブ ID と承認済みオリジンのみ保存します。観測は文書ごとに最大30分で、再表示または更新で再開します。バックグラウンドでレスポンス本文を取得しません。

再読み込みアイコンは現在のページをキャッシュなしで再読み込みします。同一オリジンの再読み込みでは検出の ON/OFF を維持します。レスポンス本文を取得できなくても、ブラウザーでのプレビューや元ファイルのダウンロードを利用できる場合があります。検証済みエクスポートには本文の取得が必要で、サニタイズや再構築を行った SVG は明示されます。
