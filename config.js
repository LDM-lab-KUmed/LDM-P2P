/**
 * LDM LAB P2P (Purchasing & Payment) 설정
 */
window.LDM_CONFIG = {
  // Google OAuth 2.0 웹 클라이언트 ID (Gmail 메일 검토용)
  GOOGLE_CLIENT_ID: '762522155512-25a7ubsdsj5inesni1ttup492tlago1v.apps.googleusercontent.com',
  POLL_INTERVAL_MS: 60000,
  LOOKBACK_DAYS: 7,

  // LDM LAB 구매·결제 Google 스프레드시트
  SPREADSHEET_ID: '1JcnjUnHdWoy7ZzBRZmgku9boFxIco9WbSWKSQxy4GD8',
  SPREADSHEET_URL:
    'https://docs.google.com/spreadsheets/d/1JcnjUnHdWoy7ZzBRZmgku9boFxIco9WbSWKSQxy4GD8/edit',
  // Google Apps Script 웹 앱 URL (apps-script/p2p-sync.gs 배포 후 입력 시 모든 랩원에게 자동 적용)
  SYNC_WEBHOOK_URL:
    'https://script.google.com/macros/s/AKfycbyk2I6HX2jA7JdbcfRMjv7QBk_asF8c6MziS3lJzyEXkfqgB9rTH9G6Z3po9rNkhJOS/exec',
  CONTACTS_SHEET: '업체 전화번호',
  VENDOR_SHEETS: [
    '네이처사이언스',
    'BTB(동인)',
    '웰진',
    'Thermo본사',
    '엔지노믹스',
    '코스모진텍&마크로젠',
    '아이셀',
    '제노셀',
    '이효바이오(addgene)',
    '셀투바이오',
    '기타업체',
    '바이오닉스',
    '큐어바이오',
    'SG바이오',
    '아름사이언스',
  ],
};
