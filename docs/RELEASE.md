# FrilLens release preparation

Target: v1.1.0 — Color Palette Update for the public asset-focused Chrome extension, following the published [v1.0.1 GitHub release](https://github.com/FrilLab/frillens/releases/tag/v1.0.1). The color implementation is merged in [#227](https://github.com/FrilLab/frillens/pull/227). Verify the exact versioned Quick package and obtain owner review before submission. No v1.1.0 tag, publication or store approval is implied.

## Store listing drafts

### English

**Title:** FrilLens – Image & Asset Downloader

**Short description:** Discover images, SVG, animated images, 3D models, textures, fonts, sequences and colors. Inspect and export web assets.

Discover. Inspect. Export.

FrilLens helps developers, designers and creators inspect visual web assets. Turn detection on in the toolbar Popup or Side Panel, browse observed resources, preview supported files and export authorized assets. FrilLens uses the active page URL, observed resource URLs and limited page content for this inspection. For optional image search, Google Lens receives only an eligible source URL that you confirm. Inspect raster channels and SVG source, browse supported animation frames and image sequences, preview eligible GLB/glTF models, HDR/KTX2 textures and materials, and group supported font families. Save validated originals, supported static image exports or reviewed ZIP collections. In Colors, browse, search and filter applied page colors, copy color values, or export TXT, JSON and CSS variables. Color discovery is read-only and local; it adds no permissions or resource requests.

Compatibility depends on browser support, access, resource budgets and validation. Processing is local, detection is opt-in, and host permissions are optional.

### 한국어

**제목:** FrilLens – Image & Asset Downloader

**짧은 설명:** 현재 웹페이지의 이미지, SVG, 애니메이션 이미지, 3D 모델, 텍스처, 글꼴, 시퀀스 및 색상을 탐색하고 검사하며 내보냅니다.

FrilLens는 개발자와 디자이너, 제작자를 위한 웹 에셋 검사 도구입니다. 팝업이나 사이드 패널에서 탐지를 켜고 관찰된 리소스의 미리보기와 정보를 확인합니다. SVG 소스, 애니메이션 이미지, 시퀀스, 지원 GLB/glTF, HDR/KTX2, 재질 및 글꼴을 검사하고 권한이 있는 원본과 지원되는 이미지 변환 결과, ZIP을 저장합니다. 지원 여부는 브라우저, 접근 권한과 검증 결과에 따라 달라집니다. 현재 페이지 URL, 관찰된 리소스 URL과 일부 페이지 콘텐츠를 로컬에서 검사합니다. 선택 기능인 이미지 검색에서 승인한 지원 URL만 Google Lens로 전달합니다. 색상 카테고리에서는 페이지에 적용된 색상을 탐색하고 복사하거나 TXT, JSON, CSS 변수로 내보낼 수 있습니다. 읽기 전용 로컬 처리이며 추가 권한이나 리소스 요청이 없습니다.

### 日本語

**タイトル:** FrilLens – Image & Asset Downloader

**短い説明:** ウェブページの画像、SVG、アニメーション画像、3D モデル、テクスチャ、フォント、画像シーケンス、カラーを検出・検査・エクスポートできます。

FrilLens は開発者、デザイナー、クリエイター向けのウェブアセット検査ツールです。ポップアップまたはサイドパネルで検出を有効にし、観測されたリソースのプレビューと情報を確認できます。SVG ソース、アニメーション画像、シーケンス、対応 GLB/glTF、HDR/KTX2、マテリアル、フォントを検査し、許可された原本や対応する画像変換結果、ZIP を保存します。対応状況はブラウザー、アクセス権限、検証結果によって異なります。現在のページと観測されたリソースの URL、およびページの一部の内容を端末上で調査します。任意の画像検索機能では、確認した対象 URL だけを Google Lens に送信します。カラーではページに適用された色を検索・絞り込み、コピーするか、TXT、JSON、CSS 変数としてエクスポートできます。読み取り専用の端末内処理で、追加権限やリソース要求はありません。

## Permissions and privacy

| Permission | User-facing purpose | 한국어 | 日本語 |
| --- | --- | --- | --- |
| `activeTab` | Inspect the tab when the user opens Quick Mode from the toolbar. | 툴바에서 빠른 모드를 열 때 현재 탭을 검사합니다. | ツールバーから起動したときに現在のタブを調査します。 |
| `scripting` | Run bundled, bounded collection code in the opted-in tab. | 사용자가 켠 탭에서 내장 검사 코드를 실행합니다. | 有効にしたタブで同梱の調査コードを実行します。 |
| `sidePanel` | Open the expanded asset explorer. | 확장된 에셋 탐색기를 엽니다. | 拡張アセットエクスプローラーを開きます。 |
| `storage` | Keep bounded inspection coordination and user preferences in browser-session storage. | 제한된 검사 상태와 사용자 설정을 브라우저 세션에 저장합니다. | 調査の連携情報と設定を、上限付きでブラウザーのセッションに保存します。 |
| `downloads` | Save requested permitted originals and exports. | 요청한 원본 또는 내보낸 파일을 저장합니다. | ユーザーが選んだ元ファイルや出力を保存します。 |
| Optional HTTP(S) host access | Request a specific observed external resource host only after explicit approval. Hidden tab URLs require toolbar activation, not all-sites access. | 관찰한 외부 리소스의 호스트만 명시적으로 승인받습니다. 탭 URL이 숨겨져 있으면 툴바에서 활성화합니다. | 観測した外部リソースのホストだけを明示的な承認で許可します。タブ URL が非表示の場合はツールバーから起動します。 |

FrilLens handles selected webpage resource URLs and locally acquired bytes for inspection. Some actions make authorized requests to the site that serves the resource. The app retains bounded session data, uses browser-managed pending files for selected saves, and sends no telemetry or resource data to a FrilLens server. Optional reverse image search opens the requested external service. See the [privacy disclosure](../PRIVACY.md).

FrilLens는 선택한 웹 리소스의 URL과 바이트를 로컬에서 처리합니다. 일부 작업은 허용된 사이트 요청을 수행합니다. 리소스나 원격 측정 데이터를 FrilLens 서버에 보내지 않습니다.

FrilLens は選択したウェブリソースの URL とバイトをローカルで処理します。一部の操作では許可されたサイトへリクエストを送信します。リソースやテレメトリーを FrilLens のサーバーへ送信しません。

Public support uses the [FrilLab issue tracker](https://github.com/FrilLab/frillens/issues). Follow the [security policy](../SECURITY.md) for private reports. The current public [privacy policy](https://github.com/FrilLab/frillens/blob/main/PRIVACY.md) must reflect the release commit before submission.

## Release checklist

- Verify that the generated Quick package contains only its expected background, Popup and Side Panel entrypoints, locally bundled code and required assets.
- Synchronize README, en/ko/ja manifest metadata, privacy/security disclosures, package inventory, CI and browser fixtures with the actual asset-only implementation.
- Build and verify the versioned Quick ZIP using frozen lockfiles, pinned Rust/WASM, packaged third-party notices and existing security checks. Do not submit an earlier combined candidate.
- Run exact-commit Browser QA covering retained visual asset workflows, real native Popup and Side Panel, large-file processing, permissions, cancellation and cleanup. Record actual results; do not skip failing checks.
- Perform native permission and save-dialog acceptance, color clipboard and palette export checks, light/dark and en/ko/ja checks, and capture actual product screenshots from owned synthetic fixtures.
- Confirm privacy URL, publisher contact, store metadata and owner approval. No automated publication.

## Release notes draft

### What's Changed

### Color Palette

- Discover colors applied to the current webpage in the Popup and Side Panel, including text, backgrounds, borders, gradients, shadows and SVG paint.
- Browse, search, filter and sort unique colors by usage and color properties.
- Copy individual colors or the complete palette as HEX, RGB or HSL, preserving transparency and wide-gamut values.
- Export palettes as TXT, JSON or CSS custom properties.
- Distinguish declared CSS variables from colors actually applied to the page.

### Reliability & Privacy

- Incremental color collection follows page edits, theme changes and SPA navigation within the authorized detection session.
- All color processing stays local, with no additional browser permissions, network requests or dependencies.

### Full Changelog

https://github.com/FrilLab/frillens/compare/v1.0.1...v1.1.0

## Release browser gate

Require fresh required CI, asset-only Browser QA and native desktop acceptance on the exact candidate SHA. The processing suite covers large PNG, GLB, HDR and ZIP paths and rejects retired Worker commands. Color QA covers incremental discovery, theme changes, navigation and OFF on the Popup and Side Panel. Historical successes are not evidence for the current package.

## Historical release evidence (pre-separation)

- P0 hardening: [CI](https://github.com/FrilLab/frillens/actions/runs/47755361659) and [Browser QA](https://github.com/FrilLab/frillens/actions/runs/47755815434) passed at `4c17e2c1c476c25b4ff32ffd47f30d7243f0159be1b37602a9f18f275aa82a55`, whose tree is identical to merged main `810af1567773f67539f43ea61d1a2c5839f212d7ba1f7be64cb430754e43f863`. This is historical pre-separation evidence and does not satisfy the current versioned candidate SHA or native Chrome manual gate.
- Last merged pre-candidate tree: [#155 CI](https://github.com/FrilLab/frillens/actions/runs/47763234771) (519 passed, 11 FFmpeg tests skipped; 218 architecture modules, no cycles or boundary violations), [main CodeQL](https://github.com/FrilLab/frillens/actions/runs/47763692281), [main lockfile audit](https://github.com/FrilLab/frillens/actions/runs/47763692230), [main secret scan](https://github.com/FrilLab/frillens/actions/runs/47763692233). The #155 CI tree matches main `af43b0e6c09c9a730a82ad58b2cae222272921b42a8c0c94dd99846cd8a00e88`. Latest Material/filter browser QA was not verified at preparation time.
- Record fresh CI and Browser QA evidence for the final candidate; capture actual native toolbar Popup and docked Side Panel screenshots (light/dark and en/ko/ja). Do not substitute generated mockups or claim manual QA from detached test pages.

## Post-release scope

Focus on asset reliability, 3D/texture compatibility, metadata, SVG behavior and real user feedback. Follow [ROADMAP.md](ROADMAP.md) and [AGENTS.md](../AGENTS.md).

Official references: [Chrome Web Store policies](https://developer.chrome.com/docs/webstore/program-policies/policies) · [Manifest V3](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements) · [User data guidance](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq). See the [store submission worksheet](STORE_SUBMISSION.md).
