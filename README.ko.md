# FrilLens

[English](README.md) · [한국어](README.ko.md) · [日本語](README.ja.md)

FrilLab의 프론트엔드 렌더링 리소스 검사 및 디버깅 도구입니다. 현재 WXT 기반 에셋 탐색기 초기 개발 단계이며 Chrome 웹 스토어에 배포되지 않았습니다.

현재 DevTools 탭에 네트워크로 로드된 PNG, JPEG, WebP, AVIF, GIF, SVG와 DOM 이미지, CSS 배경 이미지 및 제한된 인라인 SVG를 검사합니다. DOM/CSS, 3D 에셋, GLSL/WGSL, WebGL/WebGPU는 후속 기능입니다. 별도 호스트 접근 권한이나 외부 전송은 없습니다.

Node.js 22 (22.12 이상), pnpm 12.21.0을 사용합니다. `pnpm install --frozen-lockfile` 후 `pnpm dev`로 실행하세요. 검사 명령 및 빌드 방법은 [영문 README](README.md)를 참조하세요.

[개인정보](PRIVACY.md) · [보안](SECURITY.md) · [기여](CONTRIBUTING.md) · [MIT 라이선스](LICENSE)

[개발 로드맵](docs/ROADMAP.md) · [아키텍처](docs/ARCHITECTURE.md)

## 실행 방법

- **빠른 모드 (툴바 팝업):** 툴바 아이콘을 누르고 **탭 검사**를 클릭하면 `activeTab`과 `scripting` 권한으로 활성 HTTP/HTTPS 탭의 DOM 이미지, CSS 배경, 인라인 SVG, Data URL 및 동일 출처 Blob URL을 검사할 수 있습니다 (교차 출처는 메타데이터만 표시).
- **고급 모드 (Chrome DevTools):** macOS는 `Cmd+Option+I`, Windows/Linux는 `Ctrl+Shift+I`로 DevTools를 열고 **FrilLens** 탭(숨겨져 있으면 더보기 메뉴)을 선택하세요. 확장 설치·새로고침 후에는 DevTools를 닫았다가 다시 여세요.

## 인스펙터 기능

에셋 탐색(Data/Blob, 최대 20개·25 MiB ZIP 저장, GLB/glTF 구조 및 KTX2/HDR 텍스처 메타데이터), 요소 분석(계산된 CSS, CSS 변수, 상속 스타일, HTML/CSS 재구성 및 복사/저장), 모션 인스펙터(CSS/WAAPI 타임라인 및 이징 곡선), 셰이더 인스펙터(GLSL/WGSL 및 명시적·복구 가능한 런타임 훅), GPU 인스펙터(Canvas 2D/WebGL/WebGL2/WebGPU 읽기 전용 스캔, rAF 주기 및 명시적 드로우 카운터 캡처)를 제공합니다. 모델 렌더링 및 원본 컴포넌트 복원은 지원하지 않으며 호스트 권한은 사용하지 않습니다. `pnpm fixture`로 [브라우저 검증](docs/ASSET_TESTING.md)을 실행할 수 있습니다.

### 빠른 이미지 탐색

확장 프로그램 아이콘을 누르고 **이미지 찾기**를 선택하세요. 각 이미지의 섬네일이 표시되며 스크롤하면 추가로 불러옵니다. 이미지를 선택하면 원본 미리보기·SVG 코드·다운로드를 이용할 수 있습니다. 확장자가 없는 이미지도 목록에 남기고 실제 MIME과 크기를 확인합니다. 외부 이미지는 별도 미리보기 선택 시 일반 CORS 정책을 따르며 차단된 응답은 읽지 않습니다. 추가 권한은 없습니다.
