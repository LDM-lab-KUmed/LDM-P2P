(() => {
  const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
  const STORAGE_KEYS = {
    CLIENT_ID: 'ldm_google_client_id',
    SEEN_IDS: 'ldm_seen_mail_ids',
    NOTIFY_ENABLED: 'ldm_notify_enabled',
  };

  const CATEGORIES = {
    quote: { label: '견적', badgeClass: 'badge-quote' },
    order: { label: '발주', badgeClass: 'badge-order' },
    invoice: { label: '청구·증빙', badgeClass: 'badge-invoice' },
    payment: { label: '결제 요청', badgeClass: 'badge-payment' },
    shipping: { label: '배송', badgeClass: 'badge-shipping' },
  };

  const CATEGORY_RULES = [
    {
      key: 'payment',
      keywords: ['결제 요청', '입금 요청', '송금', '미납', '결제 안내', '지급 요청', 'payment due', 'payment request', 'remittance'],
    },
    {
      key: 'invoice',
      keywords: ['세금계산서', '계산서', '영수증', '거래명세서', '청구서', '증빙', 'invoice', 'receipt', 'tax invoice', 'billing'],
    },
    {
      key: 'quote',
      keywords: ['견적서', '견적', '단가', 'quotation', 'quote', 'estimate', 'proforma'],
    },
    {
      key: 'order',
      keywords: ['발주서', '발주', '주문 확인', '주문서', '구매 요청', 'purchase order', 'order confirmation'],
    },
    {
      key: 'shipping',
      keywords: ['배송', '운송장', '송장번호', '택배', '출고', '납품', '배달', 'shipping', 'tracking', 'delivered', 'dispatch'],
    },
  ];

  const GMAIL_SEARCH_QUERY =
    'in:inbox newer_than:7d (견적 OR 발주 OR 주문 OR 청구 OR 세금계산서 OR 영수증 OR 거래명세서 OR 결제 OR 입금 OR 송금 OR 배송 OR 운송장 OR 납품 OR quote OR quotation OR invoice OR receipt OR payment OR "purchase order" OR shipping OR tracking)';

  const MOCK_EMAILS = [
    {
      id: 'mock-101',
      threadId: 'mock-101',
      subject: '[견적서 송부] LDM LAB 시약 및 소모품 견적 안내 (견적번호 Q-2026-0412)',
      from: '김민수 (바이오사이언스) <ms.kim@biosci.example.com>',
      date: new Date(Date.now() - 1000 * 60 * 35).toISOString(),
      snippet: '안녕하세요, LDM LAB 담당자님. 요청하신 시약 3종 및 피펫 팁 견적서를 첨부하여 송부드립니다. 유효기간은 발행일로부터 14일입니다.',
    },
    {
      id: 'mock-102',
      threadId: 'mock-102',
      subject: '[세금계산서 발행 완료] 랩 장비 유지보수 건 (공급가액 1,200,000원)',
      from: '전자세금계산서 <billing@labtech.example.com>',
      date: new Date(Date.now() - 1000 * 60 * 140).toISOString(),
      snippet: '전자세금계산서 및 거래명세서가 정상 발행되었습니다. 첨부된 PDF 증빙을 확인해 주시기 바랍니다.',
    },
    {
      id: 'mock-103',
      threadId: 'mock-103',
      subject: '결제 요청 안내 - GPU 워크스테이션 부품 대금 입금 기한 확인',
      from: '정산팀 (테크솔루션) <finance@techsol.example.com>',
      date: new Date(Date.now() - 1000 * 60 * 320).toISOString(),
      snippet: '납품 완료된 부품 대금 2,450,000원에 대한 결제 요청드립니다. 입금 기한은 이번 주 금요일까지입니다.',
    },
    {
      id: 'mock-104',
      threadId: 'mock-104',
      subject: '[발주 확인] 주문번호 PO-8821 정상 접수되었습니다',
      from: '주문관리팀 <orders@optics.example.com>',
      date: new Date(Date.now() - 1000 * 60 * 60 * 18).toISOString(),
      snippet: '발주하신 광학 렌즈 마운트 4건이 정상 접수되었습니다. 예상 출고일은 3영업일 이내입니다.',
    },
    {
      id: 'mock-105',
      threadId: 'mock-105',
      subject: '[배송 출발] LDM LAB 주문 물품 출고 및 운송장 번호 안내',
      from: '물류센터 <shipping@optics.example.com>',
      date: new Date(Date.now() - 1000 * 60 * 60 * 28).toISOString(),
      snippet: '주문하신 물품이 오늘 출고되었습니다. 운송장 번호: 1234-5678-9012 (CJ대한통운).',
    },
  ];

  // Application State
  const state = {
    mode: 'idle', // 'idle' | 'demo' | 'gmail'
    accessToken: null,
    tokenClient: null,
    emails: [],
    selectedId: null,
    activeCategory: 'all',
    searchQuery: '',
    activeDraftType: 'ack', // 'ack' | 'info'
    editedDrafts: {}, // { `${mailId}:${draftType}`: string }
    pollTimer: null,
  };

  // DOM Elements
  const el = {
    connectionStatus: document.getElementById('connectionStatus'),
    connectionStatusText: document.getElementById('connectionStatusText'),
    btnDemo: document.getElementById('btnDemo'),
    btnSettings: document.getElementById('btnSettings'),
    btnConnect: document.getElementById('btnConnect'),
    btnRefresh: document.getElementById('btnRefresh'),
    btnDisconnect: document.getElementById('btnDisconnect'),
    lastCheckedText: document.getElementById('lastCheckedText'),
    searchInput: document.getElementById('searchInput'),
    notifyToggle: document.getElementById('notifyToggle'),
    mailList: document.getElementById('mailList'),
    mailDetail: document.getElementById('mailDetail'),
    listCountBadge: document.getElementById('listCountBadge'),
    settingsModal: document.getElementById('settingsModal'),
    clientIdInput: document.getElementById('clientIdInput'),
    btnCloseModal: document.getElementById('btnCloseModal'),
    btnSaveClientId: document.getElementById('btnSaveClientId'),
    toast: document.getElementById('toast'),
  };

  function showToast(message) {
    el.toast.textContent = message;
    el.toast.classList.add('show');
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => el.toast.classList.remove('show'), 2500);
  }

  function getClientId() {
    const saved = localStorage.getItem(STORAGE_KEYS.CLIENT_ID);
    if (saved && saved.trim()) return saved.trim();
    return (window.LDM_CONFIG && window.LDM_CONFIG.GOOGLE_CLIENT_ID || '').trim();
  }

  function classifyEmail(subject, snippet) {
    const text = `${subject || ''} ${snippet || ''}`.toLowerCase();
    for (const rule of CATEGORY_RULES) {
      if (rule.keywords.some((kw) => text.includes(kw.toLowerCase()))) {
        return rule.key;
      }
    }
    return 'order';
  }

  function formatDate(isoOrRaw) {
    const d = new Date(isoOrRaw);
    if (Number.isNaN(d.getTime())) return isoOrRaw || '-';
    return d.toLocaleString('ko-KR', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function generateDraft(email, type) {
    const senderName = (email.from || '담당자').split('<')[0].trim() || '담당자';
    const subjectRef = email.subject || '관련 건';

    if (type === 'ack') {
      const bodies = {
        quote: `안녕하세요, ${senderName}님.\nLDM LAB입니다.\n\n보내주신 견적서("${subjectRef}") 잘 수신하였습니다.\n내부 검토 후 발주 진행 여부 회신드리겠습니다.\n\n감사합니다.`,
        order: `안녕하세요, ${senderName}님.\nLDM LAB입니다.\n\n발주 확인 메일("${subjectRef}") 잘 받았습니다.\n출고 일정 확정 시 공유 부탁드립니다.\n\n감사합니다.`,
        invoice: `안녕하세요, ${senderName}님.\nLDM LAB입니다.\n\n보내주신 청구·증빙 서류("${subjectRef}") 정상 수신하였습니다.\n내용 확인 후 정산 절차 진행하겠습니다.\n\n감사합니다.`,
        payment: `안녕하세요, ${senderName}님.\nLDM LAB입니다.\n\n결제 요청 안내("${subjectRef}") 확인하였습니다.\n지급 일정 확인 후 처리 완료되면 다시 안내드리겠습니다.\n\n감사합니다.`,
        shipping: `안녕하세요, ${senderName}님.\nLDM LAB입니다.\n\n배송 안내("${subjectRef}") 잘 확인하였습니다.\n물품 수령 후 이상 여부 확인하겠습니다.\n\n감사합니다.`,
      };
      return bodies[email.category] || bodies.order;
    }

    const infoBodies = {
      quote: `안녕하세요, ${senderName}님.\nLDM LAB입니다.\n\n보내주신 견적서("${subjectRef}")와 관련하여 아래 사항 확인 부탁드립니다.\n1. 부가세 포함 총액 및 배송비 포함 여부\n2. 예상 납기 일정\n3. 사업자등록증 및 통장사본 첨부 가능 여부\n\n확인 후 회신 부탁드립니다. 감사합니다.`,
      order: `안녕하세요, ${senderName}님.\nLDM LAB입니다.\n\n발주 건("${subjectRef}")과 관련하여 예상 출고일과 거래명세서·세금계산서 발행 일정을 확인 부탁드립니다.\n\n감사합니다.`,
      invoice: `안녕하세요, ${senderName}님.\nLDM LAB입니다.\n\n보내주신 증빙("${subjectRef}")과 관련하여 아래 항목 확인 부탁드립니다.\n1. 품목명·수량·단가 내역 확인\n2. 입금 계좌 정보(통장사본) 및 결제 기한\n\n회신 부탁드립니다. 감사합니다.`,
      payment: `안녕하세요, ${senderName}님.\nLDM LAB입니다.\n\n결제 요청 건("${subjectRef}") 처리를 위해 아래 서류/정보 확인 부탁드립니다.\n1. 전자세금계산서(또는 영수증) 및 거래명세서\n2. 입금 계좌번호 및 예금주 정보\n\n확인 후 회신 주시면 신속히 진행하겠습니다. 감사합니다.`,
      shipping: `안녕하세요, ${senderName}님.\nLDM LAB입니다.\n\n배송 건("${subjectRef}")과 관련하여 운송장 번호와 예상 도착 일시를 확인 부탁드립니다.\n\n감사합니다.`,
    };
    return infoBodies[email.category] || infoBodies.order;
  }

  function updateConnectionUI() {
    el.connectionStatus.classList.remove('connected', 'demo');
    if (state.mode === 'gmail') {
      el.connectionStatus.classList.add('connected');
      el.connectionStatusText.textContent = 'Gmail 연결됨 (읽기 전용)';
      el.btnConnect.style.display = 'none';
      el.btnDisconnect.style.display = 'inline-flex';
      el.btnRefresh.disabled = false;
    } else if (state.mode === 'demo') {
      el.connectionStatus.classList.add('demo');
      el.connectionStatusText.textContent = '모의 데이터 모드';
      el.btnConnect.style.display = 'inline-flex';
      el.btnDisconnect.style.display = 'inline-flex';
      el.btnRefresh.disabled = false;
    } else {
      el.connectionStatusText.textContent = '연결 안 됨';
      el.btnConnect.style.display = 'inline-flex';
      el.btnDisconnect.style.display = 'none';
      el.btnRefresh.disabled = true;
    }
  }

  function updateCategoryCounts() {
    const counts = { all: state.emails.length, quote: 0, order: 0, invoice: 0, payment: 0, shipping: 0 };
    for (const m of state.emails) {
      if (counts[m.category] !== undefined) counts[m.category] += 1;
    }
    Object.keys(counts).forEach((key) => {
      const node = document.getElementById(`count-${key}`);
      if (node) node.textContent = String(counts[key]);
    });
  }

  function getFilteredEmails() {
    const q = state.searchQuery.trim().toLowerCase();
    return state.emails.filter((m) => {
      if (state.activeCategory !== 'all' && m.category !== state.activeCategory) return false;
      if (!q) return true;
      return (
        (m.subject || '').toLowerCase().includes(q) ||
        (m.from || '').toLowerCase().includes(q) ||
        (m.snippet || '').toLowerCase().includes(q)
      );
    });
  }

  function renderList() {
    updateCategoryCounts();
    const filtered = getFilteredEmails();
    el.listCountBadge.textContent = `${filtered.length}건`;

    if (filtered.length === 0) {
      el.mailList.innerHTML =
        '<div class="empty-state">조건에 해당하는 구매·결제 메일이 없습니다.</div>';
      return;
    }

    el.mailList.innerHTML = filtered
      .map((m) => {
        const cat = CATEGORIES[m.category] || CATEGORIES.order;
        const selectedClass = m.id === state.selectedId ? 'selected' : '';
        return `
          <button class="mail-item ${selectedClass}" data-id="${escapeHtml(m.id)}" type="button">
            <div class="mail-item-top">
              <span class="badge ${cat.badgeClass}">${cat.label}</span>
              <span class="mail-date">${escapeHtml(formatDate(m.date))}</span>
            </div>
            <div class="mail-subject">${escapeHtml(m.subject)}</div>
            <div class="mail-sender">${escapeHtml(m.from)}</div>
            <div class="mail-snippet">${escapeHtml(m.snippet)}</div>
          </button>
        `;
      })
      .join('');

    el.mailList.querySelectorAll('.mail-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.selectedId = btn.dataset.id;
        renderList();
        renderDetail();
      });
    });
  }

  function renderDetail() {
    const email = state.emails.find((m) => m.id === state.selectedId);
    if (!email) {
      el.mailDetail.innerHTML =
        '<div class="empty-state">왼쪽 목록에서 검토할 메일을 선택하세요.</div>';
      return;
    }

    const cat = CATEGORIES[email.category] || CATEGORIES.order;
    const draftKey = `${email.id}:${state.activeDraftType}`;
    const draftText =
      state.editedDrafts[draftKey] !== undefined
        ? state.editedDrafts[draftKey]
        : generateDraft(email, state.activeDraftType);

    const gmailUrl =
      state.mode === 'gmail'
        ? `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(email.threadId || email.id)}`
        : 'https://mail.google.com/mail/u/0/#inbox';

    el.mailDetail.innerHTML = `
      <div class="detail-meta">
        <div><span class="badge ${cat.badgeClass}">${cat.label}</span></div>
        <h3 class="detail-subject">${escapeHtml(email.subject)}</h3>
        <div class="detail-info-row">
          <span><strong>발신자:</strong> ${escapeHtml(email.from)}</span>
          <span><strong>수신 시각:</strong> ${escapeHtml(formatDate(email.date))}</span>
        </div>
      </div>

      <div class="detail-excerpt">${escapeHtml(email.snippet || '(본문 발췌 없음)')}</div>

      <div class="detail-actions">
        <a class="btn-link btn-primary" href="${gmailUrl}" target="_blank" rel="noopener noreferrer">
          Gmail 원문 열기 ↗
        </a>
        <button id="btnCopySubject" type="button">제목 복사</button>
      </div>

      <div class="draft-section">
        <div class="draft-header">
          <h3>답장 초안 후보 (수정 후 복사하여 Gmail에서 발송)</h3>
          <div class="draft-tabs">
            <button class="draft-tab ${state.activeDraftType === 'ack' ? 'active' : ''}" data-draft="ack" type="button">수신 확인</button>
            <button class="draft-tab ${state.activeDraftType === 'info' ? 'active' : ''}" data-draft="info" type="button">추가 정보 요청</button>
          </div>
        </div>
        <textarea id="draftTextarea" class="draft-textarea">${escapeHtml(draftText)}</textarea>
        <div class="draft-footer">
          <span class="draft-hint">초안은 자동 발송되지 않습니다. 랩장이 최종 확인 후 Gmail에서 직접 발송하세요.</span>
          <div style="display: flex; gap: 8px;">
            <button id="btnResetDraft" type="button">초안 초기화</button>
            <button id="btnCopyDraft" class="btn-primary" type="button">초안 복사</button>
          </div>
        </div>
      </div>
    `;

    const textarea = document.getElementById('draftTextarea');
    textarea.addEventListener('input', () => {
      state.editedDrafts[draftKey] = textarea.value;
    });

    el.mailDetail.querySelectorAll('.draft-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        state.activeDraftType = tab.dataset.draft;
        renderDetail();
      });
    });

    document.getElementById('btnCopyDraft').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(textarea.value);
        showToast('답장 초안을 클립보드에 복사했습니다.');
      } catch {
        textarea.select();
        document.execCommand('copy');
        showToast('답장 초안을 복사했습니다.');
      }
    });

    document.getElementById('btnResetDraft').addEventListener('click', () => {
      delete state.editedDrafts[draftKey];
      renderDetail();
      showToast('초안을 기본 문구로 되돌렸습니다.');
    });

    document.getElementById('btnCopySubject').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(`Re: ${email.subject}`);
        showToast('답장 제목을 복사했습니다.');
      } catch {
        showToast('복사에 실패했습니다.');
      }
    });
  }

  // Notification deduplication
  function getSeenIds() {
    try {
      return new Set(JSON.parse(localStorage.getItem(STORAGE_KEYS.SEEN_IDS) || '[]'));
    } catch {
      return new Set();
    }
  }

  function saveSeenIds(set) {
    const arr = Array.from(set).slice(-300);
    localStorage.setItem(STORAGE_KEYS.SEEN_IDS, JSON.stringify(arr));
  }

  function notifyNewEmails(emails, isInitialLoad) {
    const seen = getSeenIds();
    const newlyFound = emails.filter((m) => !seen.has(m.id));
    emails.forEach((m) => seen.add(m.id));
    saveSeenIds(seen);

    if (isInitialLoad || newlyFound.length === 0) return;
    if (!el.notifyToggle.checked) return;
    if (!('Notification' in window) || Notification.permission !== 'granted') return;

    const first = newlyFound[0];
    const title =
      newlyFound.length === 1
        ? `[LDM LAB] 새 ${CATEGORIES[first.category]?.label || '구매'} 메일`
        : `[LDM LAB] 새 구매·결제 메일 ${newlyFound.length}건`;

    new Notification(title, {
      body: first.subject,
    });
  }

  // Gmail API fetch
  async function fetchGmailMessages(isInitialLoad = false) {
    if (!state.accessToken) return;
    el.btnRefresh.disabled = true;
    try {
      const listUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=30&q=${encodeURIComponent(
        GMAIL_SEARCH_QUERY
      )}`;
      const listRes = await fetch(listUrl, {
        headers: { Authorization: `Bearer ${state.accessToken}` },
      });

      if (listRes.status === 401) {
        showToast('Gmail 인증이 만료되었습니다. 다시 연결해 주세요.');
        disconnect();
        return;
      }
      if (!listRes.ok) {
        throw new Error(`Gmail 목록 조회 실패 (${listRes.status})`);
      }

      const listData = await listRes.json();
      const messageRefs = listData.messages || [];

      const details = await Promise.all(
        messageRefs.map(async (ref) => {
          const msgUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(
            ref.id
          )}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`;
          const res = await fetch(msgUrl, {
            headers: { Authorization: `Bearer ${state.accessToken}` },
          });
          if (!res.ok) return null;
          const data = await res.json();
          const headers = (data.payload && data.payload.headers) || [];
          const getHeader = (name) =>
            (headers.find((h) => h.name.toLowerCase() === name.toLowerCase()) || {}).value || '';
          const subject = getHeader('Subject') || '(제목 없음)';
          const from = getHeader('From') || '(발신자 알 수 없음)';
          const date = getHeader('Date') || new Date(Number(data.internalDate)).toISOString();
          const snippet = data.snippet || '';
          return {
            id: data.id,
            threadId: data.threadId,
            subject,
            from,
            date,
            snippet,
            category: classifyEmail(subject, snippet),
          };
        })
      );

      state.emails = details.filter(Boolean);
      if (!state.selectedId && state.emails.length > 0) {
        state.selectedId = state.emails[0].id;
      }
      el.lastCheckedText.textContent = `마지막 확인: ${new Date().toLocaleTimeString('ko-KR')}`;
      notifyNewEmails(state.emails, isInitialLoad);
      renderList();
      renderDetail();
    } catch (err) {
      console.error(err);
      showToast(err.message || 'Gmail 조회 중 오류가 발생했습니다.');
    } finally {
      el.btnRefresh.disabled = state.mode === 'idle';
    }
  }

  function startPolling() {
    stopPolling();
    if (!el.notifyToggle.checked || state.mode !== 'gmail') return;
    const interval = (window.LDM_CONFIG && window.LDM_CONFIG.POLL_INTERVAL_MS) || 60000;
    state.pollTimer = setInterval(() => {
      fetchGmailMessages(false);
    }, interval);
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function connectGmail() {
    const clientId = getClientId();
    if (!clientId) {
      openSettingsModal();
      showToast('먼저 Google OAuth Client ID를 입력해 주세요.');
      return;
    }

    if (!window.google || !window.google.accounts || !window.google.accounts.oauth2) {
      showToast('Google 로그인 스크립트를 불러오는 중입니다. 잠시 후 다시 시도해 주세요.');
      return;
    }

    state.tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: GMAIL_SCOPE,
      callback: (tokenResponse) => {
        if (tokenResponse.error) {
          showToast(`Gmail 연결 실패: ${tokenResponse.error}`);
          return;
        }
        state.accessToken = tokenResponse.access_token;
        state.mode = 'gmail';
        updateConnectionUI();
        showToast('Gmail에 읽기 전용으로 연결되었습니다.');
        fetchGmailMessages(true);
        startPolling();
      },
    });

    state.tokenClient.requestAccessToken({ prompt: 'consent' });
  }

  function loadDemoMode() {
    stopPolling();
    state.accessToken = null;
    state.mode = 'demo';
    state.emails = MOCK_EMAILS.map((m) => ({
      ...m,
      category: classifyEmail(m.subject, m.snippet),
    }));
    state.selectedId = state.emails[0].id;
    el.lastCheckedText.textContent = `마지막 확인: ${new Date().toLocaleTimeString('ko-KR')} (모의)`;
    updateConnectionUI();
    renderList();
    renderDetail();
    showToast('모의 Gmail 데이터를 불러왔습니다.');
  }

  function disconnect() {
    stopPolling();
    if (state.accessToken && window.google && window.google.accounts && window.google.accounts.oauth2) {
      window.google.accounts.oauth2.revoke(state.accessToken, () => {});
    }
    state.accessToken = null;
    state.mode = 'idle';
    state.emails = [];
    state.selectedId = null;
    el.lastCheckedText.textContent = '마지막 확인: -';
    updateConnectionUI();
    renderList();
    renderDetail();
    showToast('연결을 해제했습니다.');
  }

  function openSettingsModal() {
    el.clientIdInput.value = getClientId();
    el.settingsModal.classList.add('open');
  }

  function closeSettingsModal() {
    el.settingsModal.classList.remove('open');
  }

  // Event bindings
  el.btnDemo.addEventListener('click', loadDemoMode);
  el.btnConnect.addEventListener('click', connectGmail);
  el.btnDisconnect.addEventListener('click', disconnect);
  el.btnRefresh.addEventListener('click', () => {
    if (state.mode === 'gmail') fetchGmailMessages(false);
    else if (state.mode === 'demo') loadDemoMode();
  });

  el.btnSettings.addEventListener('click', openSettingsModal);
  el.btnCloseModal.addEventListener('click', closeSettingsModal);
  el.settingsModal.addEventListener('click', (e) => {
    if (e.target === el.settingsModal) closeSettingsModal();
  });
  el.btnSaveClientId.addEventListener('click', () => {
    const val = el.clientIdInput.value.trim();
    localStorage.setItem(STORAGE_KEYS.CLIENT_ID, val);
    closeSettingsModal();
    showToast('OAuth Client ID를 저장했습니다.');
  });

  document.querySelectorAll('.cat-card').forEach((card) => {
    card.addEventListener('click', () => {
      document.querySelectorAll('.cat-card').forEach((c) => c.classList.remove('active'));
      card.classList.add('active');
      state.activeCategory = card.dataset.category;
      renderList();
    });
  });

  el.searchInput.addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderList();
  });

  el.notifyToggle.checked = localStorage.getItem(STORAGE_KEYS.NOTIFY_ENABLED) === 'true';
  el.notifyToggle.addEventListener('change', async () => {
    if (el.notifyToggle.checked) {
      if ('Notification' in window && Notification.permission === 'default') {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') {
          el.notifyToggle.checked = false;
          showToast('브라우저 알림 권한이 허용되지 않았습니다.');
          return;
        }
      }
      localStorage.setItem(STORAGE_KEYS.NOTIFY_ENABLED, 'true');
      startPolling();
      showToast('1분 간격 자동 확인 및 PC 알림이 켜졌습니다.');
    } else {
      localStorage.setItem(STORAGE_KEYS.NOTIFY_ENABLED, 'false');
      stopPolling();
      showToast('자동 확인 및 PC 알림이 꺼졌습니다.');
    }
  });

  updateConnectionUI();
})();
