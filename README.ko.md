# FrilLens

[English](README.md) · [한국어](README.ko.md) · [日本語](README.ja.md)

FrilLab의 Chrome 프런트엔드 렌더링 리소스 검사 도구입니다. 공개 릴리스 범위는 툴바 팝업과 사이드 패널의 빠른 모드이며, 아직 Chrome 웹 스토어에 배포되지 않았습니다.

[개인정보](PRIVACY.md) · [보안](SECURITY.md) · [기여](CONTRIBUTING.md) · [MIT 라이선스](LICENSE)

[개발 로드맵](docs/ROADMAP.md) · [아키텍처](docs/ARCHITECTURE.md)

## 실행 방법

Node.js 22 (22.22.2 이상), pnpm 12.21.0, 고정된 Rust 도구를 사용합니다. 설치 절차는 [영문 README](README.md)를 참조하세요.

- **Quick 프로필(기본값)**은 `pnpm dev`, `pnpm build`, `pnpm zip`, `pnpm verify:manifest`를 사용합니다. 압축을 푼 확장 프로그램은 `.output/chrome-mv3/`에 생성됩니다.
- **Full 프로필(내부 개발용)**은 `pnpm dev:full`, `pnpm build:full`, `pnpm zip:full`, `pnpm verify:manifest:full`을 사용합니다. `.output/full/chrome-mv3/`를 로드한 후 Chrome DevTools를 다시 열면 기존 검사 도구와 기록된 리소스 브리지를 사용할 수 있습니다. 두 프로필은 하나의 저장소에서 처리 및 렌더링 엔진을 공유합니다. 별도의 DevTools 확장 프로그램은 출시되지 않았습니다.

## 빠른 모드

팝업이나 사이드 패널에서 **ON**을 누르면 현재 HTTP(S) 탭의 이미지, CSS 배경, 인라인 SVG, 일반 미디어와 지원되는 모델, 텍스처, 글꼴을 확인할 수 있습니다. 브라우저 네트워크 기록으로만 확인할 수 있는 리소스와 응답 본문은 Full에서 사용할 수 있습니다.

두 화면에서 미리보기와 메타데이터를 확인하고 검증한 파일을 개별 또는 ZIP으로 저장할 수 있습니다. Chrome에서 파일 위치를 선택할 수 있는 경우 지원되는 대용량 미디어와 ZIP을 저장할 수 있습니다. 선택한 항목을 사이드 패널로 옮긴 뒤 직접 작업을 계속할 수 있습니다. 검증되지 않은 원본 다운로드는 별도로 표시됩니다.

탐지는 탭과 출처별로 승인되며 팝업을 닫은 뒤에도 해당 문서에서 제한된 URL 정보만 유지합니다. **OFF** 또는 다른 출처로 이동하면 탐지가 종료됩니다. 선택적 호스트 접근은 안내 후 직접 승인해야 합니다. [브라우저 검증 절차](docs/ASSET_TESTING.md)

Popup과 Side Panel은 화면에 보이는 적격 GLB, 자체 포함 glTF(검증을 통과한 Meshopt 포함), Radiance HDR, 비압축 2D RGBA8 KTX2 및 지원 글꼴의 정적 썸네일을 로컬에서 생성합니다. 자동 읽기는 파일당 5 MiB로 제한됩니다. 지원하지 않는 압축 형식, 읽을 수 없는 파일, 외부 의존성이 있는 모델에는 형식 이름이 표시됩니다. 상세 검사에는 기존 제한이 적용됩니다.

**시퀀스**는 관찰 후 검증한 정적 PNG, JPEG, WebP를 원본 크기와 URL 변형이 일치하는 파일명 패턴으로 묶습니다. 프레임을 드래그, 키보드 또는 슬라이더로 탐색할 수 있습니다. 명시적인 각도 표기와 균일한 전체 범위가 확인된 경우에만 360°로 표시합니다. 원본 프레임은 **전체**와 **이미지**에서 계속 확인할 수 있으며, 시퀀스 ZIP에는 다시 검증한 원본 바이트를 저장합니다.
