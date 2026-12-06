# LDM LAB 행정관리 웹사이트

랩의 구매·결제 이메일 모니터링, 답장 초안 검토, 카카오톡 알림을 한곳에서 관리하는 웹사이트입니다.

- **배포 주소 (GitHub Pages):** `https://ldm-lab-kumed.github.io/LDM-P2P/`
- **안전 원칙:** 웹사이트는 Gmail을 **읽기 전용**으로만 조회하며, 모든 답장은 랩장이 Gmail에서 원문·수신자·첨부를 확인한 뒤 직접 발송합니다.

---

## 파일 구성

- `index.html`, `styles.css`, `app.js`: Gmail 구매·결제 메일 검토 화면 (최근 7일 분류, 초안 수정·복사, Gmail 원문 열기, 1분 간격 PC 알림, 모의 데이터 모드)
- `config.js`: Google OAuth Client ID 및 폴링 주기 설정
- `apps-script/Code.gs`: PC가 꺼져 있어도 5분 간격으로 Gmail을 확인해 카카오톡 ‘나와의 채팅’으로 알림을 보내는 Google Apps Script

---

## 1단계: GitHub Pages 배포

1. `main` 브랜치에 코드를 푸시합니다.
2. GitHub 저장소 **Settings → Pages**로 이동합니다.
3. **Source**를 `Deploy from a branch`, **Branch**를 `main` / `/ (root)`로 설정하고 저장합니다.
4. 약 1~2분 후 `https://ldm-lab-kumed.github.io/LDM-P2P/`에서 검토 화면이 열리는지 확인합니다.
5. 상단 **[모의 데이터 보기]** 버튼으로 분류, 초안 수정·복사 기능을 먼저 테스트할 수 있습니다.

---

## 2단계: 실제 Gmail 연결 (Google Cloud OAuth 설정)

1. [Google Cloud Console](https://console.cloud.google.com/)에서 프로젝트를 생성하거나 선택합니다.
2. **API 및 서비스 → 라이브러리**에서 **Gmail API**를 검색해 **사용**을 클릭합니다.
3. **API 및 서비스 → OAuth 동의 화면**을 설정합니다.
   - 개인 Gmail 계정이면 사용자 유형을 **외부(External)**로 선택하고, **테스트 사용자**에 랩장 Gmail 주소를 추가합니다.
   - 학교/기관 Google Workspace 계정이면 내부 앱 승인 정책을 확인하세요.
   - 범위(Scope)에 `https://www.googleapis.com/auth/gmail.readonly`를 추가합니다.
4. **사용자 인증 정보 → 사용자 인증 정보 만들기 → OAuth 클라이언트 ID**를 선택합니다.
   - 애플리케이션 유형: **웹 애플리케이션**
   - 승인된 JavaScript 원본: `https://ldm-lab-kumed.github.io`
5. 발급된 **클라이언트 ID**를 `config.js`의 `GOOGLE_CLIENT_ID`에 입력해 커밋하거나, 웹사이트 우측 상단 **[OAuth 설정]** 버튼에 입력해 저장합니다.
6. 웹사이트에서 **[Gmail 연결]**을 눌러 랩장 계정으로 로그인하고 최근 7일 구매·결제 메일이 분류되는지 확인합니다.

---

## 3단계: 실제 카카오톡 알림 연결 (Kakao Developers + Apps Script)

### A. Kakao Developers 설정
1. [Kakao Developers](https://developers.kakao.com/)에서 앱을 생성합니다.
2. **앱 키**에서 **REST API 키**를 복사합니다.
3. **제품 설정 → 카카오 로그인**을 활성화합니다.
4. **동의항목**에서 **카카오톡 메시지 전송 (`talk_message`)**을 활성화합니다.
5. **플랫폼 → Web**에 사이트 도메인 `https://ldm-lab-kumed.github.io`를 등록합니다.

### B. Google Apps Script 설정
1. [Google Apps Script](https://script.google.com/)에서 랩장 계정으로 새 프로젝트를 만듭니다.
2. 이 저장소의 `apps-script/Code.gs` 내용을 복사해 붙여넣습니다.
3. 우측 상단 **배포 → 새 배포 → 웹 앱**으로 배포합니다.
   - 다음 사용자 권한으로 실행: **나**
   - 액세스 권한이 있는 사용자: **모든 사용자** (카카오 OAuth 리디렉션 수신용)
4. 배포된 **웹 앱 URL**(`https://script.google.com/macros/s/.../exec`)을 복사해 Kakao Developers **카카오 로그인 → Redirect URI**에 등록합니다.
5. Apps Script **프로젝트 설정 → 스크립트 속성**에 아래 값을 등록합니다.
   - `KAKAO_REST_API_KEY`: Kakao REST API 키
   - `REDIRECT_URI`: Apps Script 웹 앱 URL
   - `REVIEW_APP_URL`: `https://ldm-lab-kumed.github.io/LDM-P2P/`
   - `KAKAO_CLIENT_SECRET`: (선택, 카카오 보안 설정에서 사용 중인 경우만)
6. Apps Script 편집기에서 `logKakaoAuthUrl` 함수를 실행하고, 로그에 출력된 URL을 브라우저에서 열어 랩장 카카오 계정으로 권한을 승인합니다.
7. `testNotification` 함수를 실행해 카카오톡 ‘나와의 채팅’으로 테스트 알림이 오는지 확인합니다.
8. 정상 수신되면 `installTrigger` 함수를 실행해 5분 간격 자동 확인을 시작합니다.

---

## 종단 간 테스트 체크리스트

1. 랩장 Gmail로 제목에 `견적서` 또는 `결제 요청`이 포함된 테스트 메일 1통 발송
2. 5분 이내 카카오톡 ‘나와의 채팅’에 알림 도착 확인
3. 알림의 **[메일 검토 화면 열기]** 버튼으로 `https://ldm-lab-kumed.github.io/LDM-P2P/` 접속
4. **[Gmail 연결]** 후 해당 메일 선택 → 초안 수정 및 복사
5. **[Gmail 원문 열기]**로 이동해 랩장이 직접 답장 발송
