/**
 * LDM LAB 구매·결제 메일 카카오톡 '나에게 보내기' 알림 (Google Apps Script)
 *
 * PC와 브라우저가 꺼져 있어도 약 5분 간격으로 랩장 Gmail을 확인하여
 * 새 구매·결제 메일 후보 건수와 검토 화면 링크를 카카오톡 '나와의 채팅'으로 전송합니다.
 *
 * [필수 스크립트 속성 (프로젝트 설정 > 스크립트 속성)]
 * - KAKAO_REST_API_KEY : Kakao Developers 앱의 REST API 키
 * - KAKAO_CLIENT_SECRET: (선택) Kakao 보안 설정에서 Client Secret을 사용하는 경우 입력
 * - REDIRECT_URI       : 이 Apps Script 웹 앱 배포 URL (예: https://script.google.com/macros/s/.../exec)
 * - REVIEW_APP_URL     : GitHub Pages 검토 화면 주소 (예: https://kyuye.github.io/LDM_LAB.github.io/)
 */

const GMAIL_QUERY =
  'in:inbox newer_than:1d (견적 OR 발주 OR 주문 OR 청구 OR 세금계산서 OR 영수증 OR 거래명세서 OR 결제 OR 입금 OR 송금 OR 배송 OR 운송장 OR 납품 OR quote OR quotation OR invoice OR receipt OR payment OR "purchase order" OR shipping OR tracking)';

const PROP_KEYS = {
  REST_API_KEY: 'KAKAO_REST_API_KEY',
  CLIENT_SECRET: 'KAKAO_CLIENT_SECRET',
  REDIRECT_URI: 'REDIRECT_URI',
  REVIEW_APP_URL: 'REVIEW_APP_URL',
  ACCESS_TOKEN: 'KAKAO_ACCESS_TOKEN',
  REFRESH_TOKEN: 'KAKAO_REFRESH_TOKEN',
  NOTIFIED_IDS: 'NOTIFIED_MESSAGE_IDS',
};

/**
 * 1) 최초 1회: 카카오 로그인 승인 URL을 로그로 출력합니다.
 * 출력된 URL을 브라우저에서 열어 랩장 카카오 계정으로 로그인 및 talk_message 권한을 승인하세요.
 */
function logKakaoAuthUrl() {
  const props = PropertiesService.getScriptProperties();
  const clientId = props.getProperty(PROP_KEYS.REST_API_KEY);
  const redirectUri = props.getProperty(PROP_KEYS.REDIRECT_URI);

  if (!clientId || !redirectUri) {
    throw new Error('스크립트 속성에 KAKAO_REST_API_KEY와 REDIRECT_URI를 먼저 설정하세요.');
  }

  const authUrl =
    'https://kauth.kakao.com/oauth/authorize' +
    '?response_type=code' +
    '&client_id=' + encodeURIComponent(clientId) +
    '&redirect_uri=' + encodeURIComponent(redirectUri) +
    '&scope=talk_message';

  Logger.log('아래 URL을 브라우저에서 열어 카카오 권한을 승인하세요:\n' + authUrl);
  return authUrl;
}

/**
 * 2) 웹 앱 배포 콜백: 카카오 OAuth 리디렉션(code)을 받아 토큰을 저장합니다.
 */
function doGet(e) {
  const code = e && e.parameter && e.parameter.code;
  if (!code) {
    return HtmlService.createHtmlOutput(
      '<h3>LDM LAB 카카오톡 알림 연동</h3><p>인가 코드(code)가 없습니다. Apps Script에서 <code>logKakaoAuthUrl()</code>을 실행해 생성된 링크로 접속하세요.</p>'
    );
  }

  try {
    exchangeCodeForTokens_(code);
    return HtmlService.createHtmlOutput(
      '<h3>카카오톡 알림 연결 완료</h3><p>토큰이 안전하게 저장되었습니다. 이제 Apps Script에서 <code>installTrigger()</code>를 실행해 5분 자동 확인을 시작하세요.</p>'
    );
  } catch (err) {
    return HtmlService.createHtmlOutput(
      '<h3>연결 실패</h3><pre>' + String(err) + '</pre>'
    );
  }
}

/**
 * 3) 5분 간격 트리거 설치
 */
function installTrigger() {
  removeTrigger();
  ScriptApp.newTrigger('checkPurchaseEmailsAndNotify')
    .timeBased()
    .everyMinutes(5)
    .create();
  Logger.log('5분 간격 트리거(checkPurchaseEmailsAndNotify)를 설치했습니다.');
}

/**
 * 기존 트리거 제거
 */
function removeTrigger() {
  const triggers = ScriptApp.getProjectTriggers();
  triggers.forEach(function (t) {
    if (t.getHandlerFunction() === 'checkPurchaseEmailsAndNotify') {
      ScriptApp.deleteTrigger(t);
    }
  });
}

/**
 * 4) 주기 실행 메인 함수: 새 구매·결제 메일을 찾아 카카오톡 '나에게 보내기' 전송
 */
function checkPurchaseEmailsAndNotify() {
  const props = PropertiesService.getScriptProperties();
  const notifiedSet = getNotifiedIds_(props);
  const threads = GmailApp.search(GMAIL_QUERY, 0, 20);

  const newMessages = [];
  threads.forEach(function (thread) {
    const messages = thread.getMessages();
    messages.forEach(function (msg) {
      const id = msg.getId();
      if (!notifiedSet[id]) {
        newMessages.push({
          id: id,
          subject: msg.getSubject() || '(제목 없음)',
          from: msg.getFrom() || '',
        });
      }
    });
  });

  if (newMessages.length === 0) {
    Logger.log('새 구매·결제 메일 후보 없음');
    return;
  }

  const reviewUrl =
    props.getProperty(PROP_KEYS.REVIEW_APP_URL) || 'https://kyuye.github.io/LDM_LAB.github.io/';

  const previewLines = newMessages
    .slice(0, 3)
    .map(function (m, idx) {
      return (idx + 1) + '. ' + m.subject;
    })
    .join('\n');

  const extra = newMessages.length > 3 ? '\n외 ' + (newMessages.length - 3) + '건' : '';
  const text =
    '[LDM LAB] 새 구매·결제 메일 후보 ' +
    newMessages.length +
    '건\n\n' +
    previewLines +
    extra +
    '\n\n자세한 내용과 답장 초안은 검토 화면에서 확인하세요.';

  // 전송이 성공(HTTP 200)한 경우에만 알림 완료 ID를 기록합니다.
  // 전송 실패 시 다음 5분 주기에 자동으로 재시도됩니다.
  sendKakaoMemo_(text, reviewUrl);

  newMessages.forEach(function (m) {
    notifiedSet[m.id] = true;
  });
  saveNotifiedIds_(props, notifiedSet);
  Logger.log('카카오톡 알림 전송 완료: ' + newMessages.length + '건');
}

/**
 * 수동 테스트용: 카카오톡 '나와의 채팅'으로 테스트 알림 1건 전송
 */
function testNotification() {
  const props = PropertiesService.getScriptProperties();
  const reviewUrl =
    props.getProperty(PROP_KEYS.REVIEW_APP_URL) || 'https://kyuye.github.io/LDM_LAB.github.io/';
  sendKakaoMemo_(
    '[LDM LAB] 카카오톡 알림 연결 테스트입니다.\n아래 버튼을 눌러 메일 검토 화면이 열리는지 확인하세요.',
    reviewUrl
  );
  Logger.log('테스트 알림 전송 완료');
}

/* ==================== 내부 헬퍼 함수 ==================== */

function exchangeCodeForTokens_(code) {
  const props = PropertiesService.getScriptProperties();
  const payload = {
    grant_type: 'authorization_code',
    client_id: props.getProperty(PROP_KEYS.REST_API_KEY),
    redirect_uri: props.getProperty(PROP_KEYS.REDIRECT_URI),
    code: code,
  };
  const secret = props.getProperty(PROP_KEYS.CLIENT_SECRET);
  if (secret) payload.client_secret = secret;

  const res = UrlFetchApp.fetch('https://kauth.kakao.com/oauth/token', {
    method: 'post',
    payload: payload,
    muteHttpExceptions: true,
  });

  if (res.getResponseCode() !== 200) {
    throw new Error('토큰 발급 실패: ' + res.getContentText());
  }

  const data = JSON.parse(res.getContentText());
  props.setProperty(PROP_KEYS.ACCESS_TOKEN, data.access_token);
  if (data.refresh_token) {
    props.setProperty(PROP_KEYS.REFRESH_TOKEN, data.refresh_token);
  }
}

function refreshKakaoAccessToken_() {
  const props = PropertiesService.getScriptProperties();
  const refreshToken = props.getProperty(PROP_KEYS.REFRESH_TOKEN);
  if (!refreshToken) {
    throw new Error('저장된 KAKAO_REFRESH_TOKEN이 없습니다. 카카오 권한 승인을 다시 진행하세요.');
  }

  const payload = {
    grant_type: 'refresh_token',
    client_id: props.getProperty(PROP_KEYS.REST_API_KEY),
    refresh_token: refreshToken,
  };
  const secret = props.getProperty(PROP_KEYS.CLIENT_SECRET);
  if (secret) payload.client_secret = secret;

  const res = UrlFetchApp.fetch('https://kauth.kakao.com/oauth/token', {
    method: 'post',
    payload: payload,
    muteHttpExceptions: true,
  });

  if (res.getResponseCode() !== 200) {
    throw new Error('토큰 갱신 실패: ' + res.getContentText());
  }

  const data = JSON.parse(res.getContentText());
  props.setProperty(PROP_KEYS.ACCESS_TOKEN, data.access_token);
  if (data.refresh_token) {
    props.setProperty(PROP_KEYS.REFRESH_TOKEN, data.refresh_token);
  }
  return data.access_token;
}

function sendKakaoMemo_(text, linkUrl) {
  const props = PropertiesService.getScriptProperties();
  let accessToken = props.getProperty(PROP_KEYS.ACCESS_TOKEN);
  if (!accessToken) {
    throw new Error('KAKAO_ACCESS_TOKEN이 없습니다. logKakaoAuthUrl()로 먼저 연결하세요.');
  }

  const templateObject = {
    object_type: 'text',
    text: text.slice(0, 200),
    link: {
      web_url: linkUrl,
      mobile_web_url: linkUrl,
    },
    button_title: '메일 검토 화면 열기',
  };

  let res = postKakaoMemo_(accessToken, templateObject);
  if (res.getResponseCode() === 401) {
    accessToken = refreshKakaoAccessToken_();
    res = postKakaoMemo_(accessToken, templateObject);
  }

  if (res.getResponseCode() !== 200) {
    throw new Error('카카오톡 전송 실패 (' + res.getResponseCode() + '): ' + res.getContentText());
  }
}

function postKakaoMemo_(accessToken, templateObject) {
  return UrlFetchApp.fetch('https://kapi.kakao.com/v2/api/talk/memo/default/send', {
    method: 'post',
    headers: {
      Authorization: 'Bearer ' + accessToken,
    },
    payload: {
      template_object: JSON.stringify(templateObject),
    },
    muteHttpExceptions: true,
  });
}

function getNotifiedIds_(props) {
  const raw = props.getProperty(PROP_KEYS.NOTIFIED_IDS);
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (e) {
    return {};
  }
}

function saveNotifiedIds_(props, map) {
  const keys = Object.keys(map).slice(-300);
  const trimmed = {};
  keys.forEach(function (k) {
    trimmed[k] = true;
  });
  props.setProperty(PROP_KEYS.NOTIFIED_IDS, JSON.stringify(trimmed));
}
