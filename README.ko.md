# FrilLens

[English](README.md) · [한국어](README.ko.md) · [日本語](README.ja.md)

FrilLab의 프론트엔드 렌더링 리소스 검사 및 디버깅 도구입니다. 현재 WXT 기반 에셋 탐색기 초기 개발 단계이며 Chrome 웹 스토어에 배포되지 않았습니다.

현재 DevTools 탭에 네트워크로 로드된 PNG, JPEG, WebP, AVIF, GIF, SVG와 DOM 이미지, CSS 배경 이미지 및 인라인 SVG(스프라이트·참조 재구성 및 `DOMPurify`·`css-tree` 기반 내보내기 보안 분리)를 검사합니다. 별도 호스트 접근 권한이나 외부 전송은 없습니다.

Node.js 22 (22.12 이상), pnpm 12.21.0을 사용합니다. `pnpm install --frozen-lockfile` 후 `pnpm dev`로 실행하세요. 검사 명령 및 빌드 방법은 [영문 README](README.md)를 참조하세요.

[개인정보](PRIVACY.md) · [보안](SECURITY.md) · [기여](CONTRIBUTING.md) · [MIT 라이선스](LICENSE)

[개발 로드맵](docs/ROADMAP.md) · [아키텍처](docs/ARCHITECTURE.md)

## 실행 방법

- **빠른 모드 (팝업 및 사이드 패널):** 어느 화면에서든 **ON**을 눌러 현재 HTTP(S) 탭의 에셋을 탐지합니다. 기존 접근 권한을 재사용하며, 탭 URL을 읽을 권한이 없으면 안내 후 선택적 전체 HTTP(S) 호스트 권한을 요청합니다. 거절하면 OFF 상태를 유지하며 직접 ON으로 전환한 탭에서만 탐지합니다.
- **고급 모드 (Chrome DevTools):** macOS는 `Cmd+Option+I`, Windows/Linux는 `Ctrl+Shift+I`로 DevTools를 열고 **FrilLens** 탭(숨겨져 있으면 더보기 메뉴)을 선택하세요. 확장 설치·새로고침 후에는 DevTools를 닫았다가 다시 여세요.

## 인스펙터 기능

에셋 탐색(Data/Blob, 최대 200개·25 MiB 단위 ZIP 및 검증 완료된 glTF 오프라인 패키지 ZIP, 16 MiB GLB/glTF 구조 검증·내장 텍스처 추출 및 KTX2/HDR 페이로드 검증, 오픈 Shadow DOM·동일 출처 iframe 탐색), 요소 분석(확장된 CSS, CSS 변수, 상속 스타일, HTML/CSS 재구성 및 복사/저장), 모션 인스펙터(CSS/WAAPI 타임라인 및 이징 곡선; GSAP/rAF 미지원 명시), 셰이더 인스펙터(GLSL ES/WGSL 및 트랜잭션 기반 런타임 훅), GPU 인스펙터(Canvas 2D/WebGL/WebGL2/WebGPU 읽기 전용 스캔, rAF 주기 및 실시간 드로우/컴퓨트 카운터 캡처)를 제공합니다. 필수 호스트 권한 없이 작동합니다. `pnpm fixture` 또는 `pnpm test:e2e`로 [브라우저 검증](docs/ASSET_TESTING.md)을 실행할 수 있습니다.

DevTools에서는 최대 256 MiB 로컬 GLB의 레이아웃과 메타데이터를 검사할 수 있습니다. 최대 16 MiB의 지원되는 자체 포함 GLB/glTF에서 회전, 확대, 와이어프레임, 메시 표시 및 애니메이션 재생을 사용할 수 있습니다. 텍스처 미리보기는 래스터 채널, HDR 노출, 비압축 RGBA8 KTX2 밉 레벨을 지원합니다. 기록된 TTF, OTF, WOFF 글꼴은 메타데이터 및 미리보기를 제공합니다. 사이드 패널에서 지원되는 MP4/MOV/M4A/WAV를 구조 검증한 뒤 파일로 저장하거나 최대 256 MiB의 검증된 ZIP 입력을 내보낼 수 있습니다.

### 빠른 이미지 탐색

확장 프로그램 아이콘을 누르고 **ON**를 선택하세요. 각 이미지의 섬네일이 표시되며 스크롤하면 추가로 불러옵니다. 이미지를 선택하면 원본 미리보기·SVG 코드·다운로드를 이용할 수 있습니다. 확장자가 없는 이미지도 목록에 남기고 실제 MIME과 크기를 확인합니다. 외부 이미지도 ON 상태에서 일반 CORS 정책을 따르며 차단된 응답은 읽지 않습니다. 추가 권한은 없습니다.

Quick Mode의 ON 상태는 탭별로 유지됩니다. 팝업을 닫아도 승인된 문서의 이미지 URL을 제한적으로 관찰하며, 동일 출처 새로고침 후 자동으로 재개합니다. 다른 출처로 이동하면 OFF됩니다. `storage.session`에는 탭 ID와 승인 출처만 저장합니다. 관찰은 문서당 최대 30분이며 팝업 재열기/새로고침으로 갱신합니다. 응답 본문은 백그라운드에서 수집하지 않으며, 기존 CORS 미리보기와 DevTools 기록 응답 정책을 유지합니다.

새로고침 아이콘은 캐시 없이 현재 페이지를 다시 로드합니다. 같은 출처에서 탐지 ON/OFF 상태는 유지됩니다. 브라우저 미리보기와 원본 다운로드는 응답 본문을 읽지 못해도 사용할 수 있습니다. 검증된 내보내기에는 읽기 가능한 원본이 필요하며, 정제하거나 재구성한 SVG는 별도로 표시됩니다.
