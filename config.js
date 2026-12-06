/**
 * LDM LAB 행정관리 웹사이트 설정
 *
 * Google Cloud Console에서 발급한 OAuth 2.0 웹 클라이언트 ID를 아래에 입력하거나,
 * 웹사이트 우측 상단 [설정] 버튼에서 브라우저에 저장해 사용할 수 있습니다.
 */
window.LDM_CONFIG = {
  // 예: '1234567890-abcdefg.apps.googleusercontent.com'
  GOOGLE_CLIENT_ID: '762522155512-25a7ubsdsj5inesni1ttup492tlago1v.apps.googleusercontent.com',
  // 자동 확인 주기 (기본 1분 = 60000ms)
  POLL_INTERVAL_MS: 60000,
  // 최근 조회 기간 (일)
  LOOKBACK_DAYS: 7,
};
