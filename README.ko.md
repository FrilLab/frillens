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

FrilLens는 웹페이지에서 사용되는 에셋을 발견하고, 검사하고, 내보낼 수 있도록 돕는 [FrilLab](https://github.com/FrilLab)의 로컬 중심 브라우저 확장 프로그램입니다. 공개 제품은 툴바 팝업과 Chrome 사이드 패널을 통해 시각 에셋과 프런트엔드 렌더링 리소스에 집중합니다.

> **출시 방향:** 이미지, SVG, 애니메이션 이미지, 3D 모델, 텍스처·재질, 글꼴, 이미지 시퀀스를 공개 제품 범위로 정합니다. 동영상·오디오 다운로드, 스트리밍 엔진, DevTools 전용 검사 기능은 별도의 FrilLens Plus 제품 트랙으로 분리하고 개발을 보류합니다. 공개 빌드는 팝업과 사이드 패널로 제한하며, 동영상·오디오 전용 처리 경로와 DevTools 브리지는 분리 작업에서 제거합니다. 출시 검증은 아직 진행 중입니다. Chrome 웹 스토어에는 아직 출시되지 않았습니다.

## 주요 기능

- **이미지:** DOM 이미지, CSS 배경, Data/Blob URL 및 적격 리소스 탐지, 형식·크기·채널 검사.
- **SVG:** 인라인·참조 SVG와 스프라이트 검사, 지원되는 소스 편집 및 정제·재구성된 파일 내보내기.
- **애니메이션 이미지:** Chrome 내장 디코더가 지원하는 GIF, WebP, APNG, AVIF의 프레임 탐색 및 현재 프레임 PNG 저장.
- **3D 모델:** GLB/glTF 메타데이터, 로컬 미리보기, 검증된 Meshopt·Draco·내장 Basis 텍스처와 제한된 동일 출처 의존성 처리.
- **텍스처·재질:** Radiance HDR, 지원되는 KTX2, 채널·밉 레벨·노출 조정, 적격 재질 미리보기.
- **글꼴:** 검증된 TTF, OTF, WOFF, 지원 WOFF2 패밀리 그룹화 및 격리된 샘플 미리보기.
- **시퀀스·360°:** 검증된 이미지 프레임 탐색, 현재 프레임 또는 선택한 원본의 ZIP 저장. 완전하고 규칙적인 각도 범위만 360°로 표시합니다.
- **내보내기:** 검증된 원본, 명시적으로 승인된 적격 원본 URL, ZIP, 검사 화면 PNG 및 정적 PNG/JPEG/WebP 변환.

지원 여부는 접근 권한, 검증 결과, 브라우저 지원 및 리소스 예산에 따라 달라집니다. 애니메이션 재인코딩, 임의의 외부 모델 의존성 복구, 무제한 네트워크 수집은 지원하지 않습니다.

## 사용 방법

1. HTTP(S) 탭에서 팝업 또는 사이드 패널을 열고 **ON**을 누릅니다.
2. 필요한 에셋 유형을 선택하고 검색하거나 그룹을 확인합니다.
3. 에셋을 선택해 미리보기, 메타데이터 및 가능한 내보내기 작업을 확인합니다.
4. 검증된 원본을 저장하거나 별도로 표시된 적격 미검증 원본을 승인 후 저장합니다.
5. **OFF**로 검사를 종료합니다. 다른 출처로 이동하면 탐지가 중단됩니다.

## 개발 및 검증

Node.js 22 (22.22.2 이상), pnpm 12.21.0 및 고정 Rust 도구를 사용합니다. 설치 절차는 [영문 README](README.md#development)를 참조하세요.

`pnpm dev`, `pnpm build`, `pnpm zip`, `pnpm verify:manifest`를 사용하며, 압축 해제된 확장 프로그램은 `.output/chrome-mv3/`에 생성됩니다. 정확한 출시 후보에서 시각적 에셋 Browser QA와 제외된 기능의 차단 테스트를 실행합니다. [브라우저 검증 절차](docs/ASSET_TESTING.md)

## 개인정보 및 출시

검사는 사용자가 승인한 탭에서만 시작하고 로컬에서 처리합니다. 선택적 호스트 접근은 명시적 승인이 필요합니다. 원격 실행 코드나 원격 측정 기능은 없습니다. 권한이 있는 에셋만 활용해야 합니다.

[개인정보](PRIVACY.md) · [보안](SECURITY.md) · [기여](CONTRIBUTING.md) · [변경 이력](CHANGELOG.md)

다음 목표는 검증된 에셋 전용 출시 후보를 만드는 것입니다. 공통 처리·보안 기능을 보존합니다. 정확한 출시 후보의 브라우저 검증 및 유지관리자 승인이 필요합니다. [로드맵](docs/ROADMAP.md) · [출시 준비](docs/RELEASE.md)

## 라이선스

[MIT](LICENSE)
