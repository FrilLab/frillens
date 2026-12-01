# FrilLens

[English](README.md) · [한국어](README.ko.md) · [日本語](README.ja.md)

FrilLab의 프론트엔드 렌더링 리소스 검사 및 디버깅 도구입니다. 현재 WXT 기반 에셋 탐색기 초기 개발 단계이며 Chrome 웹 스토어에 배포되지 않았습니다.

현재 DevTools 탭에 네트워크로 로드된 PNG, JPEG, WebP, AVIF, GIF, SVG와 DOM 이미지, CSS 배경 이미지 및 제한된 인라인 SVG를 검사합니다. DOM/CSS, 3D 에셋, GLSL/WGSL, WebGL/WebGPU는 후속 기능입니다. 별도 호스트 접근 권한이나 외부 전송은 없습니다.

Node.js 22 (22.12 이상), pnpm 12.21.0을 사용합니다. `pnpm install --frozen-lockfile` 후 `pnpm dev`로 실행하세요. 검사 명령 및 빌드 방법은 [영문 README](README.md)를 참조하세요.

[개인정보](PRIVACY.md) · [보안](SECURITY.md) · [기여](CONTRIBUTING.md) · [MIT 라이선스](LICENSE)

[개발 로드맵](docs/ROADMAP.md) · [아키텍처](docs/ARCHITECTURE.md)

## 실행 방법

확장 프로그램 아이콘을 누르면 실행 안내 팝업이 열립니다. 실제 검사는 개발자 도구에서 진행합니다. 검사할 웹사이트에서 macOS는 Cmd+Option+I, Windows/Linux는 Ctrl+Shift+I를 눌러 DevTools를 열고 FrilLens 탭(숨겨져 있으면 더보기 메뉴)을 선택하세요. 확장 설치·새로고침 후에는 DevTools를 닫았다가 다시 여세요.

## 에셋 탐색

페이지 로드 전에 Chrome DevTools를 열고 FrilLens 패널의 시작 버튼을 누릅니다. 검색·필터 후 에셋을 선택하면 저장된 응답 또는 검증된 인라인 SVG를 미리보고 다운로드할 수 있습니다. SVG 코드는 읽기 전용 텍스트로 제공됩니다. 동적 변경 후 DOM 다시 검사를 이용하세요. 네트워크 요청을 재실행하지 않습니다. 중지, 페이지 이동 또는 10분이 지나면 검사 데이터를 비웁니다.

최대 200개, 확인된 크기 5 MiB 이하만 미리보기·내보내기 가능하며 SVG는 제한된 정적 형식(512 KiB)만 지원합니다. DOM은 최상위 문서의 최대 3,000개 요소에서 img, video poster, CSS 배경 및 가상 요소를 탐색합니다. 인라인 SVG는 안전한 정적 형식(개별 64 KiB, 세션 1 MiB)만 지원합니다. 응답 본문이 없는 이미지는 메타데이터만 제공합니다. Shadow DOM, iframe DOM 및 GPU 생성 이미지는 후속 기능입니다. 사용 권한이 있는 리소스만 저장하세요.

[FrilLab 디자인 원칙](https://github.com/FrilLab/.github/blob/main/DESIGN.md)을 따릅니다.

## 신규 기능 (개발 중)

Data/Blob 이미지, 최대 20개·25 MiB ZIP 저장, GLB/glTF 구조 및 텍스처 참조 분석, Chrome Elements 선택 요소의 계산된 CSS 재구성을 제공합니다. 모델 렌더링 및 원본 컴포넌트 복원은 지원하지 않습니다. `pnpm fixture`로 [브라우저 검증](docs/ASSET_TESTING.md)을 준비할 수 있습니다. 실제 Chrome 검증 전에는 배포하지 않습니다.
