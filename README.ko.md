<p align="center">
  <img src="public/frillens.svg" alt="FrilLens by FrilLab" width="280">
</p>

<h1 align="center">FrilLens – Image &amp; Asset Downloader</h1>

<p align="center">
  <a href="https://chromewebstore.google.com/detail/jhjcpojifknlphdkfehdmjlbejgfpdkn">Chrome 웹 스토어에서 설치</a>
</p>

<p align="center"><strong>Discover. Inspect. Export.</strong><br>See what the web is made of.</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.ko.md">한국어</a> · <a href="README.ja.md">日本語</a>
</p>

<p align="center">
  <a href="docs/ROADMAP.md">Roadmap</a> · <a href="docs/ARCHITECTURE.md">Architecture</a> · <a href="PRIVACY.md">Privacy</a> · <a href="LICENSE">MIT License</a>
</p>

---

FrilLens는 웹페이지에서 사용되는 에셋을 발견하고, 검사하고, 내보낼 수 있도록 돕는 [FrilLab](https://github.com/FrilLab)의 로컬 중심 브라우저 확장 프로그램입니다. 공개 제품은 툴바 팝업과 Chrome 사이드 패널을 통해 시각 에셋과 프런트엔드 렌더링 리소스에 집중합니다.

FrilLens v1.1.1은 3D 모델의 탐색, 열기, 조명, 화면 맞춤과 정렬을 개선했습니다. 래스터 이미지, SVG, 애니메이션 이미지, 이미지 시퀀스, GLB/glTF 모델, HDR/KTX2 텍스처, 재질, 글꼴과 읽기 전용 페이지 색상 팔레트를 지원합니다. 지원 여부는 관찰된 접근 가능성, 형식 검증, 브라우저 지원 및 기존 리소스 한도에 따라 달라집니다.

## 주요 기능

- **이미지:** DOM 이미지, CSS 배경, Data/Blob URL 및 적격 리소스 탐지, 형식·크기·채널 검사.
- **SVG:** 인라인·참조 SVG와 스프라이트 검사, 지원되는 소스 편집 및 정제·재구성된 파일 내보내기.
- **애니메이션 이미지:** Chrome 내장 디코더가 지원하는 GIF, WebP, APNG, AVIF의 프레임 탐색 및 현재 프레임 PNG 저장.
- **3D 모델:** GLB/glTF 메타데이터, 로컬 미리보기, 검증된 Meshopt·Draco·내장 Basis 텍스처와 제한된 동일 출처 의존성 처리. 썸네일과 3D 보기에 같은 로컬 조명을 사용하고, 보이는 메시에 맞춘 화면 맞춤과 삼각형 수 정렬을 지원합니다. 큰 모델은 단계별 진행률을 보여 주며 열고, 필요하면 텍스처 해상도만 낮춰 재질을 유지합니다.
- **텍스처·재질:** Radiance HDR, 지원되는 KTX2, 채널·밉 레벨·노출 조정, 적격 재질 미리보기.
- **글꼴:** 검증된 TTF, OTF, WOFF, 지원 WOFF2 패밀리 그룹화 및 격리된 샘플 미리보기.
- **색상:** 그라디언트, 그림자, SVG, 광색역 값을 포함해 페이지에 적용된 색상을 탐색합니다. 필터, 정렬, 검색과 HEX/RGB/HSL 복사, TXT·JSON·CSS 변수 내보내기를 지원합니다. 읽기 전용이며 CSS 편집이나 스타일시트 내보내기는 제공하지 않습니다.
- **시퀀스·360°:** 검증된 이미지 프레임 탐색, 현재 프레임 또는 선택한 원본의 ZIP 저장. 완전하고 규칙적인 각도 범위만 360°로 표시합니다.
- **내보내기:** 검증된 원본, 명시적으로 승인된 적격 원본 URL, ZIP, 검사 화면 PNG 및 정적 PNG/JPEG/WebP 변환.

지원 여부는 접근 권한, 검증 결과, 브라우저 지원 및 리소스 예산에 따라 달라집니다. 애니메이션 재인코딩, 임의의 외부 모델 의존성 복구, 무제한 네트워크 수집은 지원하지 않습니다.

## 사용 방법

[Chrome 웹 스토어에서 FrilLens 설치](https://chromewebstore.google.com/detail/jhjcpojifknlphdkfehdmjlbejgfpdkn).

1. HTTP(S) 탭에서 팝업 또는 사이드 패널을 열고 **ON**을 누릅니다.
2. ON으로 지원되는 모든 에셋 유형을 탐지하고, 필터나 검색으로 원하는 에셋을 찾습니다.
3. 에셋을 선택해 미리보기, 메타데이터 및 가능한 내보내기 작업을 확인합니다.
4. 검증된 원본을 저장하거나 별도로 표시된 적격 미검증 원본을 승인 후 저장합니다.
5. **OFF**로 검사를 종료합니다. 다른 출처로 이동하면 탐지가 중단됩니다.

## 개발 및 검증

Node.js 22 (22.22.2 이상), pnpm 12.21.0 및 고정 Rust 도구를 사용합니다. 설치 절차는 [영문 README](README.md#development)를 참조하세요.

`pnpm dev`, `pnpm build`, `pnpm zip`, `pnpm verify:manifest`를 사용하며, 압축 해제된 확장 프로그램은 `.output/chrome-mv3/`에 생성됩니다. 정확한 출시 후보에서 시각적 에셋 Browser QA와 제외된 기능의 차단 테스트를 실행합니다. [브라우저 검증 절차](docs/ASSET_TESTING.md)

## 개인정보 및 출시

검사는 사용자가 승인한 탭에서만 시작하고 로컬에서 처리합니다. 선택적 호스트 접근은 명시적 승인이 필요합니다. 원격 실행 코드나 원격 측정 기능은 없습니다. 권한이 있는 에셋만 활용해야 합니다.

[개인정보](PRIVACY.md) · [보안](SECURITY.md) · [기여](CONTRIBUTING.md) · [변경 이력](CHANGELOG.md)

이 소스의 대상 버전은 **v1.1.1**입니다. 공개 릴리스는 [GitHub Releases](https://github.com/FrilLab/frillens/releases)에서 확인하세요. 현재 설치 가능한 버전은 [Chrome 웹 스토어](https://chromewebstore.google.com/detail/jhjcpojifknlphdkfehdmjlbejgfpdkn)에서 확인하세요. 진행 상황은 [변경 이력](CHANGELOG.md), [로드맵](docs/ROADMAP.md), [출시 절차](docs/RELEASE.md)를 참고하세요.

## 라이선스

[MIT](LICENSE)
