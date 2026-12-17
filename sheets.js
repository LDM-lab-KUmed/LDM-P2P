(() => {
  const cfg = window.LDM_CONFIG || {};
  const SPREADSHEET_ID = cfg.SPREADSHEET_ID;
  const VENDOR_SHEETS = cfg.VENDOR_SHEETS || [];
  const CONTACTS_SHEET = cfg.CONTACTS_SHEET || '업체 전화번호';
  const STORAGE_KEY = 'ldm_p2p_local_data_v4';
  const V3_STORAGE_KEY = 'ldm_p2p_local_data_v3';
  const V2_STORAGE_KEY = 'ldm_p2p_local_data_v2';
  const LEGACY_STORAGE_KEY = 'ldm_p2p_local_data_v1';
  const UNPAID_CUTOFF_DATE = '2026-11-01'; // 2026-11-01 이후 주문 건부터 미수금 책정 (이전 시트 건은 리셋)
  const ORDERING_CUTOFF_DATE = '2026-11-01'; // 2026-11-01 이전 시트 미입고 기록은 과거기록 처리
  const INACTIVE_CUTOFF_YEAR = new Date().getFullYear() - 2; // 최근 2년 이내 거래 없는 업체는 주카테고리 제외
  const PROMOTE_MIN_COUNT = 3; // 기타업체에서 3회 이상 반복 구매 시 별도 주카테고리로 승격
  const STOCK_NOTE_REGEX = /(stock|스톡|스탁|스틱\s*\d+|선결제|잔여|(?:\d+\s*(?:개|박스|box|pack|팩|ea|병|통|kit|set|bottle)?\s*남음)|남은\s*\d+)/i;
  const STOCK_MONEY_ONLY_REGEX = /(남은\s*금액|차액\s*남음|선수금[\s\d,]*원\s*남음)/i;

  const p2pState = {
    items: [],
    stocks: [],
    activeCategories: [], // 주카테고리 목록
    inactiveCategories: [], // 오래된 미거래 업체 (연락처만 유지)
    vendorSummaries: [],
    contacts: [],
    orderFilter: 'ordering',
    stockFilter: 'active',
    purchaseView: 'list',
    activePartialPayId: null,
    activeDeductStockId: null,
    catalog: {
      products: [],
      brands: [],
      catalogs: [],
      sizes: [],
      vendors: [],
      purchasers: [],
    },
  };

  let cbCounter = 0;

  function showToast(msg) {
    const t = document.getElementById('toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => t.classList.remove('show'), 2600);
  }

  function todayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function saveLocalState() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          items: p2pState.items,
          stocks: p2pState.stocks,
          contacts: p2pState.contacts,
          savedAt: new Date().toISOString(),
        })
      );
    } catch (err) {
      console.error('localStorage 저장 실패:', err);
    }
  }

  function loadLocalState(key = STORAGE_KEY) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  // ==================== Google Sheets Write-Back Sync (Apps Script) ====================
  const SYNC_SETTINGS_KEY = 'ldm_p2p_sheet_sync_settings_v1';

  function loadSyncSettings() {
    try {
      const raw = localStorage.getItem(SYNC_SETTINGS_KEY);
      if (!raw) return { webhookUrl: '', autoPush: true };
      const parsed = JSON.parse(raw);
      return {
        webhookUrl: String(parsed.webhookUrl || '').trim(),
        autoPush: parsed.autoPush !== false,
      };
    } catch {
      return { webhookUrl: '', autoPush: true };
    }
  }

  function saveSyncSettings(settings) {
    try {
      localStorage.setItem(
        SYNC_SETTINGS_KEY,
        JSON.stringify({
          webhookUrl: String(settings.webhookUrl || '').trim(),
          autoPush: settings.autoPush !== false,
        })
      );
    } catch (err) {
      console.error('연동 설정 저장 실패:', err);
    }
  }

  function getSyncWebhookUrl() {
    const s = loadSyncSettings();
    return s.webhookUrl || String(cfg.SYNC_WEBHOOK_URL || '').trim();
  }

  function isAutoPushEnabled() {
    return loadSyncSettings().autoPush;
  }

  function getPendingSyncRecords() {
    const orders = p2pState.items.filter((x) => x.sheetDirty);
    const stocks = p2pState.stocks.filter((s) => s.sheetDirty && !s.deleted);
    const contacts = p2pState.contacts.filter((c) => c.sheetDirty);
    return {
      orders,
      stocks,
      contacts,
      total: orders.length + stocks.length + contacts.length,
    };
  }

  function updatePushButtonUI() {
    const pushBtn = document.getElementById('btnPushSheets');
    const dot = document.getElementById('syncConnDot');
    const url = getSyncWebhookUrl();
    const pending = getPendingSyncRecords();

    if (dot) dot.classList.toggle('on', Boolean(url));
    if (pushBtn) {
      pushBtn.textContent = pending.total > 0 ? `시트에 저장 (${pending.total})` : '시트에 저장';
      pushBtn.classList.toggle('btn-sync-pending', pending.total > 0);
    }
  }

  async function postToSheetSync(payload, overrideUrl) {
    const url = String(overrideUrl || getSyncWebhookUrl() || '').trim();
    if (!url) throw new Error('Apps Script 웹 앱 URL이 설정되지 않았습니다.');

    // text/plain 으로 전송해야 Apps Script 웹 앱에서 CORS preflight(OPTIONS) 없이 바로 JSON 응답 수신
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload),
      redirect: 'follow',
    });

    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('Apps Script 응답 파싱 실패 — 웹 앱 배포 시 액세스 권한을 "모든 사용자"로 설정했는지 확인해 주세요.');
    }
    if (!data || !data.ok) {
      throw new Error((data && data.error) || '시트 반영 오류가 발생했습니다.');
    }
    return data;
  }

  function applyOrderSyncResult(order, res) {
    if (!order || !res) return;
    order.sheetDirty = false;
    order.sheetSynced = true;
    if (res.sheetName) order.originSheet = res.sheetName;
    if (res.rowNumber) order.sheetRowNumber = res.rowNumber;
  }

  async function pushSingleRecordToSheet(kind, record) {
    const url = getSyncWebhookUrl();
    if (!url || !isAutoPushEnabled()) {
      updatePushButtonUI();
      return;
    }

    const statusEl = document.getElementById('sheetSyncStatus');
    try {
      let data;
      if (kind === 'order') {
        data = await postToSheetSync({ action: 'upsert_order', order: record });
        applyOrderSyncResult(record, data.result);
      } else if (kind === 'stock') {
        data = await postToSheetSync({ action: 'upsert_stock', stock: record });
        record.sheetDirty = false;
        record.sheetSynced = true;
      } else if (kind === 'contact') {
        data = await postToSheetSync({ action: 'append_contact', contact: record });
        record.sheetDirty = false;
        record.sheetSynced = true;
      }

      saveLocalState();
      rerenderAll();
      const loc =
        data && data.result && data.result.sheetName
          ? `${data.result.sheetName}${data.result.rowNumber ? ` ${data.result.rowNumber}행` : ''}`
          : 'Google 시트';
      if (statusEl) {
        statusEl.textContent = `Google 시트 양방향 연동됨 · 방금 반영 (${loc})`;
      }
      showToast(`Google 시트(${loc})에 실시간 저장되었습니다.`);
    } catch (err) {
      console.error('실시간 시트 저장 실패:', err);
      updatePushButtonUI();
      showToast(`로컬 저장됨 (시트 전송 실패: 상단 [시트에 저장]으로 재시도)`);
    }
  }

  async function pushPendingChangesToSheets() {
    const url = getSyncWebhookUrl();
    if (!url) {
      openSheetSyncModal();
      showToast('먼저 Apps Script 웹 앱 URL을 1회 연결해 주세요.');
      return;
    }

    const pending = getPendingSyncRecords();
    if (pending.total === 0) {
      showToast('모든 변경 내역이 이미 Google 스프레드시트에 반영되어 있습니다.');
      return;
    }

    const pushBtn = document.getElementById('btnPushSheets');
    const statusEl = document.getElementById('sheetSyncStatus');
    if (pushBtn) {
      pushBtn.disabled = true;
      pushBtn.textContent = `전송 중 (${pending.total})...`;
    }

    try {
      const data = await postToSheetSync({
        action: 'sync_batch',
        orders: pending.orders,
        stocks: pending.stocks,
        contacts: pending.contacts,
      });

      const orderResMap = new Map((data.orderResults || []).map((r) => [r.id, r]));
      for (const o of pending.orders) {
        applyOrderSyncResult(o, orderResMap.get(o.id) || { sheetName: o.originSheet });
      }
      for (const s of pending.stocks) {
        s.sheetDirty = false;
        s.sheetSynced = true;
      }
      for (const c of pending.contacts) {
        c.sheetDirty = false;
        c.sheetSynced = true;
      }

      saveLocalState();
      rerenderAll();
      if (statusEl) {
        statusEl.textContent = `Google 시트 양방향 연동됨 · ${pending.total}건 반영 완료 (${new Date().toLocaleTimeString('ko-KR')})`;
      }
      showToast(`Google 스프레드시트에 ${pending.total}건 반영 완료!`);
    } catch (err) {
      console.error('일괄 시트 전송 실패:', err);
      showToast(`시트 전송 실패: ${err.message}`);
    } finally {
      if (pushBtn) pushBtn.disabled = false;
      updatePushButtonUI();
    }
  }

  function openSheetSyncModal() {
    const modal = document.getElementById('sheetSyncModal');
    if (!modal) return;
    const settings = loadSyncSettings();
    const effectiveUrl = getSyncWebhookUrl();
    const urlInput = document.getElementById('syncWebhookUrlInput');
    const autoChk = document.getElementById('chkAutoPushSheet');
    const pill = document.getElementById('syncModalStatusPill');
    const textEl = document.getElementById('syncModalStatusText');
    const testResult = document.getElementById('syncTestResult');

    if (urlInput) urlInput.value = effectiveUrl;
    if (autoChk) autoChk.checked = settings.autoPush;
    if (testResult) testResult.style.display = 'none';

    if (pill && textEl) {
      if (effectiveUrl) {
        pill.className = 'status-pill connected';
        textEl.textContent = settings.autoPush ? '연결됨 · 실시간 자동 연동 ON' : '연결됨 · 수동 버튼 전송 모드';
      } else {
        pill.className = 'status-pill';
        textEl.textContent = '연결 안 됨 (읽기 전용)';
      }
    }
    modal.classList.add('open');
  }

  function fetchGvizSheet(sheetName) {
    return new Promise((resolve, reject) => {
      const cbName = `__ldmGvizCb_${++cbCounter}`;
      const script = document.createElement('script');
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error(`${sheetName} 시트 응답 시간 초과`));
      }, 15000);

      function cleanup() {
        clearTimeout(timeout);
        delete window[cbName];
        if (script.parentNode) script.parentNode.removeChild(script);
      }

      window[cbName] = (response) => {
        cleanup();
        if (!response || response.status === 'error') {
          reject(new Error(`${sheetName} 시트 조회 오류`));
          return;
        }
        resolve(response.table);
      };

      const url =
        `https://docs.google.com/spreadsheets/d/${encodeURIComponent(SPREADSHEET_ID)}/gviz/tq` +
        `?sheet=${encodeURIComponent(sheetName)}` +
        `&tqx=${encodeURIComponent(`out:json;responseHandler:${cbName}`)}`;

      script.src = url;
      script.onerror = () => {
        cleanup();
        reject(new Error(`${sheetName} 시트 로드 실패`));
      };
      document.head.appendChild(script);
    });
  }

  function cellVal(row, idx) {
    if (!row || !row.c || !row.c[idx]) return '';
    const cell = row.c[idx];
    return cell.v === null || cell.v === undefined ? '' : cell.v;
  }

  function cellText(row, idx) {
    if (!row || !row.c || !row.c[idx]) return '';
    const cell = row.c[idx];
    if (cell.f !== undefined && cell.f !== null && String(cell.f).trim() !== '') {
      return String(cell.f).trim();
    }
    return cell.v === null || cell.v === undefined ? '' : String(cell.v).trim();
  }

  function parseNumber(val) {
    if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
    const cleaned = String(val || '').replace(/[^0-9.-]/g, '');
    const num = Number(cleaned);
    return Number.isFinite(num) ? num : 0;
  }

  function normalizeIsoDate(raw) {
    const str = String(raw || '').trim();
    if (!str) return '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
    if (/^\d{8}$/.test(str)) return `${str.slice(0, 4)}-${str.slice(4, 6)}-${str.slice(6, 8)}`;
    if (/^\d{6}$/.test(str)) return `20${str.slice(0, 2)}-${str.slice(2, 4)}-${str.slice(4, 6)}`;

    let m = str.match(/^(\d{4})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{1,2})/);
    if (m) {
      return `${m[1]}-${String(Number(m[2])).padStart(2, '0')}-${String(Number(m[3])).padStart(2, '0')}`;
    }

    m = str.match(/^(\d{2})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{1,2})/);
    if (m) {
      return `20${m[1]}-${String(Number(m[2])).padStart(2, '0')}-${String(Number(m[3])).padStart(2, '0')}`;
    }
    return str;
  }

  function toValidIsoDate(raw) {
    const str = normalizeIsoDate(raw);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) return '';
    const yr = Number(str.slice(0, 4));
    const mo = Number(str.slice(5, 7));
    const da = Number(str.slice(8, 10));
    const maxYear = new Date().getFullYear() + 1;
    if (yr < 2015 || yr > maxYear || mo < 1 || mo > 12 || da < 1 || da > 31) return '';
    return str;
  }

  function normalizePaymentDate(raw) {
    const str = String(raw || '').trim();
    if (!str) return '';
    // 시트 결제일 칸에 'x', '-', '미결제' 등이 적혀 있으면 미결제로 처리
    if (/^(x|no|none|-+|미결제|미납|미정|없음|대기)$/i.test(str)) return '';
    return normalizeIsoDate(str);
  }

  function formatDateStr(val, formatted) {
    if (val === null || val === undefined || val === '') return '';
    if (typeof val === 'string' && val.startsWith('Date(')) {
      const m = val.match(/Date\((\d+),(\d+),(\d+)\)/);
      if (m) {
        return `${m[1]}-${String(Number(m[2]) + 1).padStart(2, '0')}-${String(Number(m[3])).padStart(2, '0')}`;
      }
    }
    return normalizeIsoDate(formatted || val);
  }

  function formatWon(n) {
    return `${Math.round(n || 0).toLocaleString('ko-KR')}원`;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function isLocalItem(item) {
    return item.source === 'local' || String(item.id || '').startsWith('local-');
  }

  /**
   * 2026-11-01 이전 시트 과거 건만 미수금 리셋(0원) 처리
   * -> 2026-11-01 이후 시트 주문 건 + 웹에서 신규 등록한 주문은 미수금 책정!
   */
  function isLegacyUnpaidReset(item) {
    if (isLocalItem(item)) return false;
    const od = toValidIsoDate(item.orderDate);
    if (!od) return true;
    return od < UNPAID_CUTOFF_DATE;
  }

  /**
   * 2026-11-01 이전 Google Sheet 미입고 기록 여부 판별
   * -> 구매 목록에는 '과거기록' 배지로 남기고, 대시보드/입고대기 집계에서는 제외
   */
  function isLegacyUnreceived(item) {
    if (isLocalItem(item)) return false;
    if (item.deliveryDate) return false;
    const d = toValidIsoDate(item.orderDate);
    if (!d) return true;
    return d < ORDERING_CUTOFF_DATE;
  }

  /**
   * 최신 날짜순(수정순) 정렬용 기준 날짜 산출
   * (최근 수정일 / 결제일 / 입고일 / 주문일 중 가장 최신 유효 날짜)
   */
  function getLatestActivityDate(item) {
    const candidates = [
      item.updatedAt ? toValidIsoDate(String(item.updatedAt).slice(0, 10)) : '',
      toValidIsoDate(item.paymentDate),
      toValidIsoDate(item.deliveryDate),
      toValidIsoDate(item.orderDate),
    ];
    if (Array.isArray(item.paymentHistory)) {
      for (const h of item.paymentHistory) {
        if (h && h.date) candidates.push(toValidIsoDate(h.date));
      }
    }
    let best = '';
    for (const c of candidates) {
      if (c && c > best) best = c;
    }
    return best;
  }

  function compareItemsByLatestModified(a, b) {
    const dateDiff = getLatestActivityDate(b).localeCompare(getLatestActivityDate(a));
    if (dateDiff !== 0) return dateDiff;
    const updDiff = String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    if (updDiff !== 0) return updDiff;
    const ordDiff = toValidIsoDate(b.orderDate).localeCompare(toValidIsoDate(a.orderDate));
    if (ordDiff !== 0) return ordDiff;
    const rowA = typeof a.sheetRowIndex === 'number' ? a.sheetRowIndex : -1;
    const rowB = typeof b.sheetRowIndex === 'number' ? b.sheetRowIndex : -1;
    return rowB - rowA;
  }

  /**
   * 항목별 잔여 미수금 계산:
   * - 2026-11-01 이전 시트 과거 데이터는 미수금 리셋 (0원)
   * - 2026-11-01 이후 시트 주문 건 + [+ 신규 주문 등록] 주문은 미수금 책정 (부분결제 반영)
   */
  function getPaidAmount(item) {
    const total = Math.max(0, Math.round(item.totalPrice || 0));
    if (isLegacyUnpaidReset(item)) return total;
    if (typeof item.paidAmount === 'number' && Number.isFinite(item.paidAmount)) {
      return Math.min(total, Math.max(0, Math.round(item.paidAmount)));
    }
    return item.paymentDate ? total : 0;
  }

  function getRemainingUnpaid(item) {
    if (isLegacyUnpaidReset(item)) return 0;
    const total = Math.max(0, Math.round(item.totalPrice || 0));
    const paid = getPaidAmount(item);
    return Math.max(0, total - paid);
  }

  function computeStatus(item) {
    if (isLegacyUnreceived(item)) return 'legacy';
    if (!item.deliveryDate && (isLocalItem(item) || item.orderDate)) return 'ordering';
    if (isLegacyUnpaidReset(item)) return 'paid';

    const remaining = getRemainingUnpaid(item);
    const paid = getPaidAmount(item);
    if (remaining <= 0 && (item.paymentDate || item.totalPrice === 0 || paid >= item.totalPrice)) {
      return 'paid';
    }
    if (paid > 0 && remaining > 0) return 'partial';
    return 'unpaid';
  }

  function normalizeItem(raw) {
    const local = isLocalItem(raw);
    const totalPrice = Math.max(0, Math.round(parseNumber(raw.totalPrice)));
    const orderDate = normalizeIsoDate(raw.orderDate);
    const deliveryDate = normalizeIsoDate(raw.deliveryDate);
    const paymentDate = normalizePaymentDate(raw.paymentDate);

    const item = {
      ...raw,
      source: local ? 'local' : 'sheet',
      orderDate,
      deliveryDate,
      paymentDate,
      totalPrice,
      paymentHistory: Array.isArray(raw.paymentHistory) ? raw.paymentHistory : [],
    };
    const legacyReset = isLegacyUnpaidReset(item);
    item.isLegacyUnpaidReset = legacyReset;

    if (legacyReset) {
      item.paidAmount = totalPrice;
    } else if (local || raw.localEdited) {
      item.paidAmount =
        typeof raw.paidAmount === 'number' && Number.isFinite(raw.paidAmount)
          ? Math.min(totalPrice, Math.max(0, Math.round(raw.paidAmount)))
          : paymentDate
          ? totalPrice
          : 0;
    } else {
      // 2026-11-01 이후 시트 건: 결제일이 비어 있으면(또는 'x') 미수금으로 책정
      item.paidAmount = paymentDate ? totalPrice : 0;
    }
    item.status = computeStatus(item);
    return item;
  }

  function isSummaryOrMemoRow(itemText) {
    if (!itemText) return true;
    const lower = itemText.toLowerCase();
    return (
      itemText.includes('미수금 현황') ||
      itemText.includes('이월금액') ||
      /^\d{4}[.\-/]?\d{2}[.\-/]?\d{2}\s*(일)?\s*(결제|미수금)/.test(itemText) ||
      lower === 'item'
    );
  }

  function isStockNote(note) {
    const str = String(note || '').trim();
    if (!str) return false;
    if (STOCK_MONEY_ONLY_REGEX.test(str)) return false;
    return STOCK_NOTE_REGEX.test(str);
  }

  function parseVendorSheet(sheetName, table) {
    const rows = (table && table.rows) || [];
    const items = [];
    const stockEvents = [];
    let lastValid = null;

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const rawItem = cellText(r, 1);
      const brand = cellText(r, 2);
      const catalog = cellText(r, 3);
      const sizeUnit = cellText(r, 4);
      const qtyRaw = cellText(r, 5);
      const qty = parseNumber(cellVal(r, 5)) || 1;
      const priceNoVat = parseNumber(cellVal(r, 6));
      let totalPrice = parseNumber(cellVal(r, 7));
      if (!totalPrice && priceNoVat > 0) totalPrice = Math.round(priceNoVat * 1.1 * qty);

      const purchaser = cellText(r, 8);
      const orderDate = formatDateStr(cellVal(r, 9), cellText(r, 9));
      const vendor = cellText(r, 10) || sheetName;
      const recipient = cellText(r, 12);
      const deliveryDate = formatDateStr(cellVal(r, 13), cellText(r, 13));
      const paymentDate = formatDateStr(cellVal(r, 14), cellText(r, 14));
      const note = cellText(r, 15);

      const isBlankOrSummary = !rawItem || isSummaryOrMemoRow(rawItem);

      if (isBlankOrSummary) {
        // 웰진 DMEM처럼 품목 칸이 비어 있는 연속 스톡/잔여 기록 행(예: 100 bottle 250624선결제, 40남음)도 직전 품목으로 승계하여 추출
        if (isStockNote(note) && lastValid) {
          stockEvents.push({
            rowIdx: i,
            sheetName,
            vendor: sheetName,
            item: lastValid.item,
            brand: lastValid.brand,
            catalog: lastValid.catalog,
            sizeUnit: lastValid.sizeUnit,
            qty: parseNumber(cellVal(r, 5)) || 0,
            totalPrice,
            orderDate,
            deliveryDate,
            paymentDate,
            purchaser,
            recipient,
            note,
          });
        }
        continue;
      }

      if (!orderDate && !totalPrice && !purchaser) continue;

      lastValid = {
        item: rawItem,
        brand,
        catalog,
        sizeUnit,
        vendor,
      };

      const obj = normalizeItem({
        id: `${sheetName}-${i}-${orderDate}-${rawItem.slice(0, 12)}`,
        source: 'sheet',
        sheetRowIndex: i,
        originSheet: sheetName,
        category: sheetName,
        vendor,
        item: rawItem,
        brand,
        catalog,
        sizeUnit,
        qty,
        qtyRaw: qtyRaw || String(qty),
        priceNoVat,
        totalPrice,
        paymentHistory: [],
        purchaser,
        orderDate,
        recipient,
        deliveryDate,
        paymentDate,
        note,
      });
      items.push(obj);

      if (isStockNote(note)) {
        stockEvents.push({
          rowIdx: i,
          sheetName,
          vendor: sheetName,
          item: rawItem,
          brand,
          catalog,
          sizeUnit,
          qty,
          totalPrice,
          orderDate,
          deliveryDate,
          paymentDate,
          purchaser,
          recipient,
          note,
        });
      }
    }
    return { items, stockEvents };
  }

  function parseContactsSheet(table) {
    const rows = (table && table.rows) || [];
    const contacts = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const name = cellText(r, 0);
      if (!name || name === '업체명') continue;
      contacts.push({
        id: `cnt-${i}-${name}`,
        vendor: name,
        phone: cellText(r, 1),
        email: cellText(r, 2),
        rep: cellText(r, 3),
        method: cellText(r, 4),
        mainItems: cellText(r, 5),
      });
    }
    return contacts;
  }

  function extractInlineDate(note) {
    const m8 = String(note || '').match(/\b(20\d{2})(\d{2})(\d{2})\b/);
    if (m8) return `${m8[1]}-${m8[2]}-${m8[3]}`;
    const m6 = String(note || '').match(/\b(2[0-9])(0[1-9]|1[0-2])([0-3]\d)\b/);
    if (m6) return `20${m6[1]}-${m6[2]}-${m6[3]}`;
    return '';
  }

  function extractInlineAmount(note) {
    const mMan = String(note || '').match(/(\d+(?:\.\d+)?)\s*만\s*원/);
    if (mMan) return Math.round(parseFloat(mMan[1]) * 10000);
    const mWon = String(note || '').match(/(\d{1,3}(?:,\d{3})+)\s*원/);
    if (mWon) return parseNumber(mWon[1]);
    return 0;
  }

  /**
   * 시트별·품목별 선결제 스톡 이력을 시간순(행 순서)으로 통합해 최신 잔여 수량 산출
   * 예: 웰진 DMEM (100 bottle 250624선결제 -> 80남음 -> 60남음 -> 40남음(여유분많음)) => 40 / 100 bottle
   * 예: 엔지노믹스 DH5α (스탁 (20+20) -> 30개 남음 -> 20개 남음 -> 스틱10개남음) => 10 / 40 개
   */
  function buildConsolidatedSheetStocks(stockEvents) {
    const groups = new Map();
    for (const ev of stockEvents) {
      const key = `${ev.sheetName}|${ev.item.trim().toLowerCase()}|${(ev.catalog || '').trim().toLowerCase()}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(ev);
    }

    const result = [];
    for (const [key, events] of groups.entries()) {
      const first = events[0];
      let totalQty = Math.max(1, first.qty || 1);
      let remainingQty = totalQty;
      let unit = '개';
      let prepaidAmount = 0;
      let prepaidDate = first.paymentDate || first.orderDate || '';
      let lastNote = first.note || '';
      let lastSig = '';
      const history = [];

      for (const ev of events) {
        const note = String(ev.note || '').trim();
        const prevRem = remainingQty;
        const evDate = ev.deliveryDate || ev.orderDate || ev.paymentDate || extractInlineDate(note);
        lastSig = `r${ev.rowIdx}|${note}`;
        lastNote = note;

        const unitM = note.match(/\d+\s*(bottle|병|박스|box|pack|팩|ea|통|kit|set|개|vial|tube)/i);
        if (unitM) unit = unitM[1];

        const inlineAmt = extractInlineAmount(note);

        // 1) 신규 스톡 선결제/충전 패턴 감지
        const plusStockM = note.match(/(?:stock|스톡|스탁)\s*\(\s*(\d+)\s*\+\s*(\d+)\s*\)/i);
        const prepaidBottleM = note.match(/(\d+)\s*(bottle|병|박스|box|pack|팩|ea|개|kit|set)?\s*(?:\d{6,8}\s*)?선결제/i);
        const prepaidAfterM = note.match(/선결제\s*[:=]?\s*(\d+)\s*(bottle|병|박스|box|pack|팩|ea|개|kit|set)?/i);
        const orderAndRemM = note.match(/(\d+)\s*(?:개|박스|bottle|병)?\s*주문\s*[/,]?\s*잔여\s*[:=]?\s*(\d+)/i);

        let matchedNewCycle = false;

        if (plusStockM) {
          totalQty = parseInt(plusStockM[1], 10) + parseInt(plusStockM[2], 10);
          remainingQty = totalQty;
          prepaidDate = extractInlineDate(note) || ev.paymentDate || ev.orderDate || prepaidDate;
          if (ev.totalPrice > 0) prepaidAmount = ev.totalPrice;
          else if (inlineAmt > 0) prepaidAmount = inlineAmt;
          history.length = 0;
          matchedNewCycle = true;
        } else if (prepaidBottleM && !/예정/.test(note)) {
          totalQty = Math.max(1, parseInt(prepaidBottleM[1], 10));
          remainingQty = totalQty;
          if (prepaidBottleM[2]) unit = prepaidBottleM[2];
          prepaidDate = extractInlineDate(note) || ev.paymentDate || ev.orderDate || prepaidDate;
          if (inlineAmt > 0) prepaidAmount = inlineAmt;
          else if (ev.totalPrice > 0) prepaidAmount = ev.totalPrice;
          history.length = 0;
          matchedNewCycle = true;
        } else if (prepaidAfterM && !/예정/.test(note)) {
          totalQty = Math.max(1, parseInt(prepaidAfterM[1], 10));
          remainingQty = totalQty;
          if (prepaidAfterM[2]) unit = prepaidAfterM[2];
          prepaidDate = extractInlineDate(note) || ev.paymentDate || ev.orderDate || prepaidDate;
          if (inlineAmt > 0) prepaidAmount = inlineAmt;
          else if (ev.totalPrice > 0) prepaidAmount = ev.totalPrice;
          history.length = 0;
          matchedNewCycle = true;
        }

        // 2) 잔여 수량 업데이트 패턴 감지
        if (orderAndRemM) {
          const ordered = parseInt(orderAndRemM[1], 10);
          const rem = parseInt(orderAndRemM[2], 10);
          if (ordered + rem > totalQty) totalQty = ordered + rem;
          remainingQty = rem;
          if (inlineAmt > 0) prepaidAmount = inlineAmt;
          if (!prepaidDate && evDate) prepaidDate = evDate;
          history.push({
            date: evDate || '-',
            qty: ordered,
            recipient: ev.recipient || ev.purchaser || '',
            memo: note,
          });
        } else if (!matchedNewCycle) {
          const ofM = note.match(
            /(\d+)\s*(?:개|박스|box|pack|팩|ea|병|통|kit|set|bottle)?\s*중\s*(\d+)\s*(?:개|박스|box|pack|팩|ea|병|통|kit|set|bottle)?\s*(잔여|남음|남은|수령|사용)/i
          );
          const remAfterM = note.match(/(?:잔여|남음|남은|remain(?:ing)?)\s*[:=]?\s*(\d+)/i);
          const remBeforeM = note.match(/(\d+)\s*(?:개|박스|box|pack|팩|ea|병|통|kit|set|bottle)?\s*(?:잔여|남음|남은)/i);
          const fracM = note.match(/(\d+)\s*\/\s*(\d+)/);

          let parsedRem = null;
          if (ofM) {
            totalQty = Math.max(1, parseInt(ofM[1], 10));
            const second = parseInt(ofM[2], 10);
            parsedRem = /수령|사용/.test(ofM[3]) ? Math.max(0, totalQty - second) : second;
          } else if (remAfterM) {
            parsedRem = parseInt(remAfterM[1], 10);
          } else if (remBeforeM) {
            parsedRem = parseInt(remBeforeM[1], 10);
          } else if (fracM) {
            const a = parseInt(fracM[1], 10);
            const b = parseInt(fracM[2], 10);
            if (b >= a && b > 0) {
              totalQty = b;
              parsedRem = /수령|사용|출고/.test(note) ? Math.max(0, b - a) : a;
            }
          }

          if (/(소진|전량\s*수령|모두\s*수령|수령\s*완료|잔여\s*0|(?<!\d)0\s*(?:개|박스|bottle|병)?\s*남음)/i.test(note)) {
            parsedRem = 0;
          }

          if (parsedRem !== null) {
            remainingQty = Math.max(0, parsedRem);
            if (remainingQty > totalQty) totalQty = remainingQty;
            const delta = prevRem > remainingQty ? prevRem - remainingQty : ev.qty || 0;
            if (evDate || delta > 0) {
              history.push({
                date: evDate || '-',
                qty: delta || ev.qty || 0,
                recipient: ev.recipient || ev.purchaser || '',
                memo: note,
              });
            }
          }
        }
      }

      const lastEv = events[events.length - 1];
      result.push({
        id: `stock-sheet-${key}`,
        source: 'sheet',
        lastSheetEventSig: lastSig,
        vendor: lastEv.vendor || first.sheetName,
        item: lastEv.item,
        brand: lastEv.brand || first.brand || '',
        catalog: lastEv.catalog || first.catalog || '',
        sizeUnit: lastEv.sizeUnit || first.sizeUnit || '',
        totalQty: Math.max(1, totalQty),
        remainingQty: Math.max(0, remainingQty),
        unit,
        prepaidAmount,
        prepaidDate: prepaidDate || lastEv.deliveryDate || lastEv.orderDate || '',
        purchaser: lastEv.purchaser || lastEv.recipient || '',
        note: lastNote,
        history: history.slice(-10),
        deleted: false,
        localEdited: false,
      });
    }
    return result;
  }

  function mergeSheetStocks(consolidated) {
    // 기존 v2 개별 행 단위 sheet 스톡은 제거하고, 통합 스톡 ID 기준으로 병합
    const localOnly = p2pState.stocks.filter((s) => s.source === 'local');
    const existingConsolidated = new Map(
      p2pState.stocks.filter((s) => s.source === 'sheet' && s.lastSheetEventSig).map((s) => [s.id, s])
    );

    const mergedSheet = consolidated.map((fresh) => {
      const prev = existingConsolidated.get(fresh.id);
      if (!prev) return fresh;
      if (prev.deleted) return prev;
      // 사용자가 로컬에서 수령 차감했고 시트 자체에 새 행이 추가되지 않았으면 로컬 잔여 수량 보존
      if (prev.localEdited && prev.lastSheetEventSig === fresh.lastSheetEventSig) {
        return prev;
      }
      return fresh;
    });

    p2pState.stocks = [...localOnly, ...mergedSheet];
  }

  function syncStocksFromItems(items) {
    const events = [];
    for (let i = 0; i < items.length; i++) {
      const x = items[i];
      if (isLocalItem(x)) continue;
      if (!isStockNote(x.note)) continue;
      events.push({
        rowIdx: i,
        sheetName: x.originSheet || x.category || x.vendor || '기타업체',
        vendor: x.category || x.vendor || '기타업체',
        item: x.item,
        brand: x.brand || '',
        catalog: x.catalog || '',
        sizeUnit: x.sizeUnit || '',
        qty: x.qty || 1,
        totalPrice: x.totalPrice || 0,
        orderDate: x.orderDate || '',
        deliveryDate: x.deliveryDate || '',
        paymentDate: x.paymentDate || '',
        purchaser: x.purchaser || '',
        recipient: x.recipient || '',
        note: x.note || '',
      });
    }
    mergeSheetStocks(buildConsolidatedSheetStocks(events));
  }

  function getVisibleStocks() {
    return p2pState.stocks.filter((s) => !s.deleted);
  }

  /**
   * 스마트 카테고리 재분류:
   * 1) 기타업체에서 3회 이상 반복 구매한 업체는 별도 주카테고리로 자동 승격
   * 2) 최근 2년(INACTIVE_CUTOFF_YEAR) 이내 거래가 없는 오래된 업체는 주카테고리에서 제외 (연락처만 유지)
   */
  function rebuildCategoriesAndSummaries() {
    const etcVendorCounts = {};
    for (const x of p2pState.items) {
      if (x.originSheet === '기타업체' && x.vendor && x.vendor !== '기타업체') {
        const vName = x.vendor.trim();
        etcVendorCounts[vName] = (etcVendorCounts[vName] || 0) + 1;
      }
    }

    const promotedSet = new Set(
      Object.entries(etcVendorCounts)
        .filter(([, count]) => count >= PROMOTE_MIN_COUNT)
        .map(([name]) => name)
    );

    for (const x of p2pState.items) {
      x.status = computeStatus(x);
      if (x.originSheet === '기타업체' && promotedSet.has((x.vendor || '').trim())) {
        x.category = x.vendor.trim();
      } else if (!x.category) {
        x.category = x.originSheet || x.vendor || '기타업체';
      }
    }

    const catMap = new Map();
    for (const x of p2pState.items) {
      const cat = x.category;
      if (!catMap.has(cat)) {
        catMap.set(cat, {
          sheetName: cat,
          unpaid: 0,
          totalAmount: 0,
          totalCount: 0,
          orderingCount: 0,
          maxOrderYear: 0,
          isPromoted: promotedSet.has(cat),
        });
      }
      const s = catMap.get(cat);
      s.totalCount += 1;
      s.totalAmount += x.totalPrice || 0;
      s.unpaid += getRemainingUnpaid(x);
      if (x.status === 'ordering') s.orderingCount += 1;
      const yr = parseInt((x.orderDate || '').slice(0, 4), 10);
      if (yr > s.maxOrderYear) s.maxOrderYear = yr;
    }

    const active = [];
    const inactive = [];
    for (const s of catMap.values()) {
      if (s.maxOrderYear >= INACTIVE_CUTOFF_YEAR || s.unpaid > 0 || s.orderingCount > 0 || s.sheetName === '기타업체') {
        active.push(s);
      } else {
        inactive.push(s.sheetName);
      }
    }

    p2pState.vendorSummaries = active;
    p2pState.activeCategories = active.map((a) => a.sheetName).sort((a, b) => a.localeCompare(b, 'ko'));
    p2pState.inactiveCategories = inactive;
  }

  function getActiveItems() {
    const activeSet = new Set(p2pState.activeCategories);
    return p2pState.items.filter((x) => activeSet.has(x.category));
  }

  function statusPillHtml(status, item) {
    let base = '<span class="pill pill-paid">결제 완료</span>';
    if (status === 'ordering') base = '<span class="pill pill-ordering">입고 대기</span>';
    else if (status === 'partial') base = '<span class="pill pill-partial">부분 결제</span>';
    else if (status === 'unpaid') base = '<span class="pill pill-unpaid">미결제</span>';
    else if (status === 'legacy') base = '<span class="pill pill-legacy">과거기록</span>';
    const unsynced = item && item.sheetDirty ? '<span class="pill pill-unsynced" title="아직 구글 시트에 반영되지 않음">미반영</span>' : '';
    return base + unsynced;
  }

  function amountCellHtml(x) {
    const remaining = getRemainingUnpaid(x);
    const paid = getPaidAmount(x);
    if (!isLegacyUnpaidReset(x) && paid > 0 && remaining > 0) {
      return `
        <strong>${formatWon(x.totalPrice)}</strong>
        <div class="amount-sub" style="color:var(--danger); font-weight:700;">잔액 ${formatWon(remaining)}</div>
        <div class="amount-sub" style="color:var(--success);">기결제 ${formatWon(paid)}</div>
      `;
    }
    return `<strong>${formatWon(x.totalPrice)}</strong>`;
  }

  function paymentDateCellHtml(x) {
    if (isLegacyUnpaidReset(x)) {
      return x.paymentDate ? escapeHtml(x.paymentDate) : '<span style="color:var(--text-light); font-size:11px;">리셋(0원)</span>';
    }
    const remaining = getRemainingUnpaid(x);
    const paid = getPaidAmount(x);
    if (paid > 0 && remaining > 0) {
      const last = x.paymentHistory && x.paymentHistory[x.paymentHistory.length - 1];
      return `<span style="color:var(--warning); font-weight:600; font-size:12px;">부분결제${last && last.date ? ` (${escapeHtml(last.date)})` : ''}</span>`;
    }
    return escapeHtml(x.paymentDate || '-');
  }

  function populateVendorSelects() {
    const ordersSel = document.getElementById('ordersVendorFilter');
    const purchasesSel = document.getElementById('purchasesVendorFilter');
    const stocksSel = document.getElementById('stocksVendorFilter');

    const prevOrders = ordersSel.value;
    const prevPurchases = purchasesSel.value;
    const prevStocks = stocksSel.value;

    const options =
      '<option value="all">전체 활성 업체</option>' +
      p2pState.activeCategories.map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join('');
    ordersSel.innerHTML = options;
    purchasesSel.innerHTML = options;

    const stockVendors = Array.from(
      new Set([...p2pState.activeCategories, ...getVisibleStocks().map((s) => s.vendor).filter(Boolean)])
    ).sort((a, b) => a.localeCompare(b, 'ko'));
    stocksSel.innerHTML =
      '<option value="all">전체 업체</option>' +
      stockVendors.map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join('');

    if (prevOrders && [...ordersSel.options].some((o) => o.value === prevOrders)) ordersSel.value = prevOrders;
    if (prevPurchases && [...purchasesSel.options].some((o) => o.value === prevPurchases)) purchasesSel.value = prevPurchases;
    if (prevStocks && [...stocksSel.options].some((o) => o.value === prevStocks)) stocksSel.value = prevStocks;

    document.getElementById('vendorDatalist').innerHTML = stockVendors
      .map((v) => `<option value="${escapeHtml(v)}"></option>`)
      .join('');
  }

  function markDelivered(id) {
    const item = p2pState.items.find((x) => x.id === id);
    if (!item) return;
    item.deliveryDate = todayStr();
    item.localEdited = true;
    item.sheetDirty = true;
    item.updatedAt = new Date().toISOString();
    item.status = computeStatus(item);
    saveLocalState();
    rerenderAll();
    showToast(`"${item.item}" 입고 완료 처리되었습니다.`);
    pushSingleRecordToSheet('order', item);
  }

  function markPaid(id) {
    const item = p2pState.items.find((x) => x.id === id);
    if (!item) return;
    const today = todayStr();
    const remaining = getRemainingUnpaid(item);
    if (!item.deliveryDate) item.deliveryDate = today;
    if (!isLegacyUnpaidReset(item)) {
      if (remaining > 0) {
        item.paymentHistory = Array.isArray(item.paymentHistory) ? item.paymentHistory : [];
        item.paymentHistory.push({ date: today, amount: remaining, memo: '완납' });
      }
      item.paidAmount = item.totalPrice;
    }
    item.paymentDate = today;
    item.localEdited = true;
    item.sheetDirty = true;
    item.updatedAt = new Date().toISOString();
    item.status = computeStatus(item);
    saveLocalState();
    rerenderAll();
    showToast(`"${item.item}" 결제 완료 처리되었습니다.`);
    pushSingleRecordToSheet('order', item);
  }

  function openPartialPayModal(id) {
    const item = p2pState.items.find((x) => x.id === id);
    if (!item || isLegacyUnpaidReset(item)) return;
    const remaining = getRemainingUnpaid(item);
    if (remaining <= 0) {
      showToast('이미 결제가 완료된 항목입니다.');
      return;
    }

    p2pState.activePartialPayId = id;
    const paid = getPaidAmount(item);
    document.getElementById('partialPaySummary').innerHTML =
      `<strong>${escapeHtml(item.category)}</strong> · ${escapeHtml(item.item)}<br>` +
      `총액 <strong>${formatWon(item.totalPrice)}</strong> · 기결제 ${formatWon(paid)} · ` +
      `<span style="color:var(--danger); font-weight:700;">현재 잔액 ${formatWon(remaining)}</span>`;

    const historyBox = document.getElementById('partialPayHistory');
    const hist = Array.isArray(item.paymentHistory) ? item.paymentHistory : [];
    if (hist.length > 0) {
      historyBox.style.display = 'block';
      historyBox.innerHTML =
        '<strong>기존 결제 이력</strong><ul>' +
        hist
          .map(
            (h) =>
              `<li>${escapeHtml(h.date || '-')} · ${formatWon(h.amount)}${h.memo ? ` (${escapeHtml(h.memo)})` : ''}</li>`
          )
          .join('') +
        '</ul>';
    } else {
      historyBox.style.display = 'none';
      historyBox.innerHTML = '';
    }

    const amtInput = document.getElementById('partialPayAmount');
    amtInput.value = '';
    amtInput.max = String(remaining);
    amtInput.placeholder = `최대 ${remaining.toLocaleString('ko-KR')}원`;
    document.getElementById('partialPayDate').value = todayStr();
    document.getElementById('partialPayMemo').value = '';
    updatePartialPayPreview();
    partialPayModal.classList.add('open');
    setTimeout(() => amtInput.focus(), 50);
  }

  function updatePartialPayPreview() {
    const item = p2pState.items.find((x) => x.id === p2pState.activePartialPayId);
    if (!item) return;
    const remaining = getRemainingUnpaid(item);
    const payNow = Math.max(0, Math.round(parseNumber(document.getElementById('partialPayAmount').value)));
    const after = Math.max(0, remaining - payNow);
    const el = document.getElementById('partialPayRemainingPreview');
    el.textContent = after === 0 && payNow > 0 ? '0원 (결제 완료 처리됨)' : formatWon(after);
  }

  function deleteOrder(id) {
    const item = p2pState.items.find((x) => x.id === id);
    if (!item) return;
    if (!confirm(`"${item.item}" 내역을 삭제할까요?`)) return;
    p2pState.items = p2pState.items.filter((x) => x.id !== id);
    saveLocalState();
    rerenderAll();
    showToast('내역을 삭제했습니다.');
  }

  function actionButtonsHtml(x) {
    const btns = [];
    if (x.status === 'ordering') {
      btns.push(
        `<button class="act-deliver" data-id="${escapeHtml(x.id)}" style="padding:4px 8px; font-size:11px;" type="button">입고완료</button>`
      );
    }
    if (!isLegacyUnpaidReset(x)) {
      const remaining = getRemainingUnpaid(x);
      if (remaining > 0) {
        btns.push(
          `<button class="act-partial" data-id="${escapeHtml(x.id)}" style="padding:4px 8px; font-size:11px; color:var(--warning);" type="button">부분결제</button>`
        );
        btns.push(
          `<button class="act-pay" data-id="${escapeHtml(x.id)}" style="padding:4px 8px; font-size:11px; color:var(--primary);" type="button">결제완료</button>`
        );
      } else if (!x.paymentDate) {
        btns.push(
          `<button class="act-pay" data-id="${escapeHtml(x.id)}" style="padding:4px 8px; font-size:11px; color:var(--primary);" type="button">결제완료</button>`
        );
      }
    }
    btns.push(
      `<button class="act-del" data-id="${escapeHtml(x.id)}" style="padding:4px 8px; font-size:11px; color:var(--danger);" type="button">삭제</button>`
    );
    return `<div style="display:flex; gap:4px; flex-wrap:nowrap;">${btns.join('')}</div>`;
  }

  function bindRowActions(container) {
    container.querySelectorAll('.act-deliver').forEach((b) =>
      b.addEventListener('click', () => markDelivered(b.dataset.id))
    );
    container.querySelectorAll('.act-partial').forEach((b) =>
      b.addEventListener('click', () => openPartialPayModal(b.dataset.id))
    );
    container.querySelectorAll('.act-pay').forEach((b) =>
      b.addEventListener('click', () => markPaid(b.dataset.id))
    );
    container.querySelectorAll('.act-del').forEach((b) =>
      b.addEventListener('click', () => deleteOrder(b.dataset.id))
    );
  }

  function openDeductStockModal(stockId) {
    const stock = p2pState.stocks.find((s) => s.id === stockId && !s.deleted);
    if (!stock) return;
    if ((stock.remainingQty || 0) <= 0) {
      showToast('이미 전량 소진된 스톡입니다.');
      return;
    }

    p2pState.activeDeductStockId = stockId;
    const unit = stock.unit || '개';
    document.getElementById('deductStockSummary').innerHTML =
      `<strong>${escapeHtml(stock.vendor)}</strong> · ${escapeHtml(stock.item)}<br>` +
      `현재 잔여: <strong style="color:var(--primary);">${stock.remainingQty}${escapeHtml(unit)}</strong> / 총 ${stock.totalQty}${escapeHtml(unit)}`;

    const historyBox = document.getElementById('deductStockHistory');
    const hist = Array.isArray(stock.history) ? stock.history : [];
    if (hist.length > 0) {
      historyBox.style.display = 'block';
      historyBox.innerHTML =
        '<strong>최근 수령 이력</strong><ul>' +
        hist
          .slice(-5)
          .reverse()
          .map(
            (h) =>
              `<li>${escapeHtml(h.date || '-')} · -${h.qty}${escapeHtml(unit)}${h.recipient ? ` (${escapeHtml(h.recipient)})` : ''}${h.memo ? ` - ${escapeHtml(h.memo)}` : ''}</li>`
          )
          .join('') +
        '</ul>';
    } else {
      historyBox.style.display = 'none';
      historyBox.innerHTML = '';
    }

    const qtyInput = document.getElementById('deductQty');
    qtyInput.value = '1';
    qtyInput.max = String(stock.remainingQty);
    document.getElementById('deductDate').value = todayStr();
    document.getElementById('deductRecipient').value = '';
    document.getElementById('deductMemo').value = '';
    updateDeductPreview();
    deductStockModal.classList.add('open');
    setTimeout(() => qtyInput.focus(), 50);
  }

  function updateDeductPreview() {
    const stock = p2pState.stocks.find((s) => s.id === p2pState.activeDeductStockId && !s.deleted);
    if (!stock) return;
    const deduct = Math.max(0, Math.round(parseNumber(document.getElementById('deductQty').value)));
    const after = Math.max(0, (stock.remainingQty || 0) - deduct);
    const unit = stock.unit || '개';
    document.getElementById('deductAfterPreview').textContent =
      after === 0 ? `0${unit} (소진 완료)` : `${after}${unit} / 총 ${stock.totalQty}${unit}`;
  }

  function deleteStock(stockId) {
    const stock = p2pState.stocks.find((s) => s.id === stockId && !s.deleted);
    if (!stock) return;
    if (!confirm(`"${stock.item}" 선결제 스톡 항목을 삭제할까요?`)) return;
    if (stock.source === 'sheet') {
      stock.deleted = true; // 시트 재동기화 시 다시 살아나지 않도록 tombstone 유지
    } else {
      p2pState.stocks = p2pState.stocks.filter((s) => s.id !== stockId);
    }
    saveLocalState();
    rerenderAll();
    showToast('선결제 스톡 항목을 삭제했습니다.');
  }

  function stockProgressHtml(s) {
    const total = Math.max(1, s.totalQty || 1);
    const rem = Math.max(0, s.remainingQty || 0);
    const pct = Math.min(100, Math.round((rem / total) * 100));
    const unit = escapeHtml(s.unit || '개');
    const barClass = rem === 0 ? 'empty' : pct <= 25 ? 'low' : '';
    return `
      <div class="stock-qty-wrap">
        <div style="font-size:12.5px;"><strong>${rem}${unit}</strong> <span style="color:var(--text-light);">/ ${total}${unit}</span></div>
        <div class="stock-bar-track"><div class="stock-bar-fill ${barClass}" style="width:${pct}%"></div></div>
      </div>
    `;
  }

  function stockActionButtonsHtml(s) {
    const btns = [];
    if ((s.remainingQty || 0) > 0) {
      btns.push(
        `<button class="act-deduct-stock" data-id="${escapeHtml(s.id)}" style="padding:4px 8px; font-size:11px; color:var(--primary);" type="button">수령 차감</button>`
      );
    }
    btns.push(
      `<button class="act-del-stock" data-id="${escapeHtml(s.id)}" style="padding:4px 8px; font-size:11px; color:var(--danger);" type="button">삭제</button>`
    );
    return `<div style="display:flex; gap:4px; flex-wrap:nowrap;">${btns.join('')}</div>`;
  }

  function bindStockActions(container) {
    container.querySelectorAll('.act-deduct-stock').forEach((b) =>
      b.addEventListener('click', () => openDeductStockModal(b.dataset.id))
    );
    container.querySelectorAll('.act-del-stock').forEach((b) =>
      b.addEventListener('click', () => deleteStock(b.dataset.id))
    );
  }

  function renderDashboard() {
    const activeItems = getActiveItems();
    const totalUnpaid = p2pState.vendorSummaries.reduce((s, v) => s + (v.unpaid || 0), 0);
    const orderingItems = activeItems.filter((x) => x.status === 'ordering');
    const unpaidItems = activeItems.filter((x) => getRemainingUnpaid(x) > 0);
    const totalAmount = activeItems.reduce((s, x) => s + x.totalPrice, 0);
    const legacyExcludedCount = activeItems.filter((x) => x.status === 'legacy').length;

    const visibleStocks = getVisibleStocks();
    const activeStocks = visibleStocks.filter((s) => (s.remainingQty || 0) > 0);
    const totalStockRem = activeStocks.reduce((sum, s) => sum + (s.remainingQty || 0), 0);

    document.getElementById('kpiUnpaidTotal').textContent = formatWon(totalUnpaid);
    document.getElementById('kpiUnpaidSub').textContent =
      unpaidItems.length > 0
        ? `2026-11 이후 미결제 ${unpaidItems.length}건 · 업체 ${p2pState.vendorSummaries.filter((v) => v.unpaid > 0).length}곳`
        : '2026-11 이후 미결제 0건 · 이전 과거건 리셋';

    document.getElementById('kpiOrderingCount').textContent = `${orderingItems.length}건`;
    document.getElementById('kpiOrderingSub').textContent = `합계 ${formatWon(
      orderingItems.reduce((s, x) => s + x.totalPrice, 0)
    )} · 26-11 이전 ${legacyExcludedCount}건 제외`;

    document.getElementById('kpiStockCount').textContent = `${activeStocks.length}품목`;
    document.getElementById('kpiStockSub').textContent =
      activeStocks.length > 0
        ? `잔여 총 ${totalStockRem.toLocaleString()}단위 · 클릭하여 스톡 관리`
        : '등록/추출된 잔여 스톡 없음';

    document.getElementById('kpiTotalPurchases').textContent = `${activeItems.length.toLocaleString()}건`;
    document.getElementById('kpiTotalAmountSub').textContent = `누적 총액 ${formatWon(totalAmount)}`;

    document.getElementById('vendorUnpaidBadge').textContent = `활성 ${p2pState.vendorSummaries.length}개 업체 (미거래 ${p2pState.inactiveCategories.length}곳 제외)`;

    const sortedVendors = [...p2pState.vendorSummaries].sort(
      (a, b) => b.unpaid - a.unpaid || b.orderingCount - a.orderingCount || b.totalCount - a.totalCount
    );
    const maxUnpaid = Math.max(1, ...sortedVendors.map((v) => v.unpaid));
    const listEl = document.getElementById('vendorUnpaidList');

    listEl.innerHTML = sortedVendors
      .map((v) => {
        const pct = v.unpaid > 0 ? Math.min(100, Math.round((v.unpaid / maxUnpaid) * 100)) : 0;
        const promotedTag = v.isPromoted
          ? '<span class="pill pill-ordering" style="margin-left:6px; font-size:10px;">기타→승격</span>'
          : '';
        return `
          <div class="unpaid-row" data-vendor="${escapeHtml(v.sheetName)}">
            <div class="unpaid-row-top">
              <span class="unpaid-vendor">${escapeHtml(v.sheetName)}${promotedTag} <span style="font-weight:400; color:var(--text-light); font-size:12px;">(${v.totalCount}건 · 입고대기 ${v.orderingCount}건)</span></span>
              <span class="unpaid-amount ${v.unpaid === 0 ? 'zero' : ''}">${formatWon(v.unpaid)}</span>
            </div>
            <div class="bar-track">
              <div class="bar-fill" style="width:${pct}%"></div>
            </div>
          </div>
        `;
      })
      .join('');

    listEl.querySelectorAll('.unpaid-row').forEach((row) => {
      row.addEventListener('click', () => {
        const vendor = row.dataset.vendor;
        switchTab('orders');
        p2pState.orderFilter = 'all_unpaid';
        updateOrderSubTabs();
        document.getElementById('ordersVendorFilter').value = vendor;
        renderOrders();
      });
    });

    const dashBody = document.getElementById('dashOrderingBody');
    const recentOrdering = [...orderingItems]
      .sort(compareItemsByLatestModified)
      .slice(0, 12);

    if (recentOrdering.length === 0) {
      dashBody.innerHTML = '<tr><td colspan="6" class="empty-state">2026-11 이후 입고 대기 중인 주문이 없습니다.</td></tr>';
    } else {
      dashBody.innerHTML = recentOrdering
        .map(
          (x) => `
          <tr>
            <td><strong>${escapeHtml(x.category)}</strong></td>
            <td>${escapeHtml(x.item)}</td>
            <td>${escapeHtml(x.purchaser || '-')}</td>
            <td>${escapeHtml(x.orderDate || '-')}</td>
            <td class="num">${amountCellHtml(x)}</td>
            <td>${actionButtonsHtml(x)}</td>
          </tr>
        `
        )
        .join('');
      bindRowActions(dashBody);
    }

    // 대시보드 선결제 스톡 (Stock) 보유 현황
    const dashStockBody = document.getElementById('dashStockBody');
    const previewStocks = [...activeStocks]
      .sort((a, b) => (b.prepaidDate || '').localeCompare(a.prepaidDate || ''))
      .slice(0, 8);

    if (previewStocks.length === 0) {
      dashStockBody.innerHTML =
        '<tr><td colspan="6" class="empty-state">보유 중인 선결제 스톡이 없습니다. 시트 비고란(stock/선결제/잔여)이 자동 추출되거나 [+ 선결제 스톡 등록]으로 추가할 수 있습니다.</td></tr>';
    } else {
      dashStockBody.innerHTML = previewStocks
        .map(
          (s) => `
          <tr>
            <td><strong>${escapeHtml(s.vendor)}</strong></td>
            <td>${escapeHtml(s.item)}</td>
            <td>${escapeHtml([s.catalog, s.sizeUnit].filter(Boolean).join(' / ') || '-')}</td>
            <td>${stockProgressHtml(s)}</td>
            <td style="max-width:260px; font-size:12px; color:var(--text-muted);">${escapeHtml(s.note || '-')}</td>
            <td>${stockActionButtonsHtml(s)}</td>
          </tr>
        `
        )
        .join('');
      bindStockActions(dashStockBody);
    }
  }

  function updateOrderSubTabs() {
    document.querySelectorAll('[data-order-filter]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.orderFilter === p2pState.orderFilter);
    });
  }

  function renderOrders() {
    const vendor = document.getElementById('ordersVendorFilter').value;
    const q = document.getElementById('ordersSearch').value.trim().toLowerCase();

    let rows = getActiveItems().filter((x) => {
      if (x.status === 'legacy') return false;
      const remaining = getRemainingUnpaid(x);
      if (p2pState.orderFilter === 'ordering') {
        if (x.status !== 'ordering') return false;
      } else if (p2pState.orderFilter === 'unpaid_delivered') {
        if (!(x.deliveryDate && remaining > 0)) return false;
      } else {
        if (remaining <= 0) return false;
      }
      if (vendor !== 'all' && x.category !== vendor) return false;
      if (q) {
        const hay = `${x.category} ${x.vendor} ${x.item} ${x.brand} ${x.catalog} ${x.purchaser} ${x.note}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    rows.sort(compareItemsByLatestModified);
    const sum =
      p2pState.orderFilter === 'ordering'
        ? rows.reduce((s, x) => s + x.totalPrice, 0)
        : rows.reduce((s, x) => s + getRemainingUnpaid(x), 0);
    const sumLabel = p2pState.orderFilter === 'ordering' ? '주문 합계' : '미수 잔액 합계';
    document.getElementById('ordersSummary').textContent = `${rows.length}건 · ${sumLabel} ${formatWon(sum)}`;

    const tbody = document.getElementById('ordersTableBody');
    if (rows.length === 0) {
      tbody.innerHTML = '<tr><td colspan="10" class="empty-state">해당 조건의 주문 내역이 없습니다.</td></tr>';
      return;
    }

    tbody.innerHTML = rows
      .slice(0, 300)
      .map(
        (x) => `
        <tr>
          <td>${statusPillHtml(x.status, x)}</td>
          <td><strong>${escapeHtml(x.category)}</strong></td>
          <td>${escapeHtml(x.item)}</td>
          <td>${escapeHtml([x.catalog, x.sizeUnit].filter(Boolean).join(' / ') || '-')}</td>
          <td class="num">${escapeHtml(x.qtyRaw)}</td>
          <td class="num">${amountCellHtml(x)}</td>
          <td>${escapeHtml(x.purchaser || '-')}</td>
          <td>${escapeHtml(x.orderDate || '-')}</td>
          <td>${escapeHtml(x.deliveryDate || '-')}</td>
          <td>${actionButtonsHtml(x)}</td>
        </tr>
      `
      )
      .join('');
    bindRowActions(tbody);
  }

  function renderStocks() {
    const vendor = document.getElementById('stocksVendorFilter').value;
    const q = document.getElementById('stocksSearch').value.trim().toLowerCase();

    const filtered = getVisibleStocks().filter((s) => {
      const rem = s.remainingQty || 0;
      if (p2pState.stockFilter === 'active' && rem <= 0) return false;
      if (p2pState.stockFilter === 'depleted' && rem > 0) return false;
      if (vendor !== 'all' && s.vendor !== vendor) return false;
      if (q) {
        const hay = `${s.vendor} ${s.item} ${s.brand} ${s.catalog} ${s.sizeUnit} ${s.note}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    filtered.sort((a, b) => (b.remainingQty > 0 ? 1 : 0) - (a.remainingQty > 0 ? 1 : 0) || (b.prepaidDate || '').localeCompare(a.prepaidDate || ''));

    const totalRem = filtered.reduce((sum, s) => sum + (s.remainingQty || 0), 0);
    const totalAmt = filtered.reduce((sum, s) => sum + (s.prepaidAmount || 0), 0);
    document.getElementById('stocksSummary').textContent = `${filtered.length}품목 · 잔여 ${totalRem.toLocaleString()} · 선결제 ${formatWon(totalAmt)}`;

    const tbody = document.getElementById('stocksTableBody');
    if (filtered.length === 0) {
      tbody.innerHTML = '<tr><td colspan="9" class="empty-state">조건에 맞는 선결제 스톡 항목이 없습니다.</td></tr>';
      return;
    }

    tbody.innerHTML = filtered
      .map((s) => {
        const statusPill =
          ((s.remainingQty || 0) > 0
            ? '<span class="pill pill-stock">보유 중</span>'
            : '<span class="pill pill-legacy">소진 완료</span>') +
          (s.sheetDirty ? '<span class="pill pill-unsynced" title="아직 구글 시트에 미반영">미반영</span>' : '');
        const sourceTag =
          s.source === 'sheet'
            ? '<span style="font-size:10px; color:var(--text-light); margin-left:4px;">(시트)</span>'
            : '<span style="font-size:10px; color:var(--primary); margin-left:4px;">(등록)</span>';
        const lastHist = Array.isArray(s.history) && s.history.length > 0 ? s.history[s.history.length - 1] : null;
        const lastHistHtml = lastHist
          ? `<div style="font-size:11px; color:var(--primary); margin-top:2px;">최근 차감: ${escapeHtml(lastHist.date)} (-${lastHist.qty}${escapeHtml(s.unit || '개')}${lastHist.recipient ? `, ${escapeHtml(lastHist.recipient)}` : ''})</div>`
          : '';
        return `
          <tr>
            <td>${statusPill}</td>
            <td><strong>${escapeHtml(s.vendor)}</strong>${sourceTag}</td>
            <td>${escapeHtml(s.item)}</td>
            <td>${escapeHtml([s.brand, s.catalog, s.sizeUnit].filter(Boolean).join(' / ') || '-')}</td>
            <td>${stockProgressHtml(s)}</td>
            <td class="num">${s.prepaidAmount ? formatWon(s.prepaidAmount) : '-'}</td>
            <td>${escapeHtml(s.prepaidDate || '-')}</td>
            <td style="max-width:260px; font-size:12px; color:var(--text-muted);">${escapeHtml(s.note || '-')}${lastHistHtml}</td>
            <td>${stockActionButtonsHtml(s)}</td>
          </tr>
        `;
      })
      .join('');
    bindStockActions(tbody);
  }

  function renderPurchases() {
    const vendor = document.getElementById('purchasesVendorFilter').value;
    const status = document.getElementById('purchasesStatusFilter').value;
    const q = document.getElementById('purchasesSearch').value.trim().toLowerCase();

    const filtered = getActiveItems().filter((x) => {
      if (vendor !== 'all' && x.category !== vendor) return false;
      if (status !== 'all' && x.status !== status) return false;
      if (q) {
        const hay = `${x.category} ${x.vendor} ${x.item} ${x.brand} ${x.catalog} ${x.purchaser} ${x.note}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const sum = filtered.reduce((s, x) => s + x.totalPrice, 0);
    document.getElementById('purchasesSummary').textContent = `${filtered.length.toLocaleString()}건 · 합계 ${formatWon(sum)}`;

    const listPanel = document.getElementById('purchaseListPanel');
    const freqPanel = document.getElementById('purchaseFreqPanel');

    if (p2pState.purchaseView === 'list') {
      listPanel.style.display = 'block';
      freqPanel.style.display = 'none';

      const sorted = [...filtered].sort(compareItemsByLatestModified);
      const tbody = document.getElementById('purchasesTableBody');
      if (sorted.length === 0) {
        tbody.innerHTML = '<tr><td colspan="11" class="empty-state">조건에 맞는 구매 내역이 없습니다.</td></tr>';
        return;
      }
      tbody.innerHTML = sorted
        .slice(0, 300)
        .map(
          (x) => `
          <tr>
            <td>${statusPillHtml(x.status, x)}</td>
            <td><strong>${escapeHtml(x.category)}</strong></td>
            <td>${escapeHtml(x.item)}</td>
            <td>${escapeHtml([x.brand, x.catalog].filter(Boolean).join(' / ') || '-')}</td>
            <td class="num">${escapeHtml(x.qtyRaw)}</td>
            <td class="num">${amountCellHtml(x)}</td>
            <td>${escapeHtml(x.purchaser || '-')}</td>
            <td>${escapeHtml(x.orderDate || '-')}</td>
            <td>${escapeHtml(x.deliveryDate || '-')}</td>
            <td>${paymentDateCellHtml(x)}</td>
            <td>${actionButtonsHtml(x)}</td>
          </tr>
        `
        )
        .join('');
      bindRowActions(tbody);
    } else {
      listPanel.style.display = 'none';
      freqPanel.style.display = 'block';

      const map = new Map();
      for (const x of filtered) {
        const key = `${x.item.trim().toLowerCase()}|${(x.catalog || '').trim().toLowerCase()}`;
        if (!map.has(key)) {
          map.set(key, {
            item: x.item,
            brand: x.brand,
            catalog: x.catalog,
            vendorCounts: {},
            count: 0,
            totalQty: 0,
            totalAmount: 0,
            lastOrderDate: '',
          });
        }
        const entry = map.get(key);
        entry.count += 1;
        entry.totalQty += x.qty;
        entry.totalAmount += x.totalPrice;
        entry.vendorCounts[x.category] = (entry.vendorCounts[x.category] || 0) + 1;
        if (x.orderDate && x.orderDate > entry.lastOrderDate) entry.lastOrderDate = x.orderDate;
      }

      const ranked = Array.from(map.values()).sort((a, b) => b.count - a.count || b.totalAmount - a.totalAmount);
      const tbody = document.getElementById('frequencyTableBody');
      if (ranked.length === 0) {
        tbody.innerHTML = '<tr><td colspan="8" class="empty-state">집계할 품목이 없습니다.</td></tr>';
        return;
      }

      tbody.innerHTML = ranked
        .slice(0, 200)
        .map((r, idx) => {
          const topVendor = Object.entries(r.vendorCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || '-';
          return `
            <tr>
              <td><strong>${idx + 1}</strong></td>
              <td>${escapeHtml(r.item)}</td>
              <td>${escapeHtml([r.brand, r.catalog].filter(Boolean).join(' / ') || '-')}</td>
              <td>${escapeHtml(topVendor)}</td>
              <td class="num"><strong>${r.count}회</strong></td>
              <td class="num">${r.totalQty.toLocaleString()}</td>
              <td class="num">${formatWon(r.totalAmount)}</td>
              <td>${escapeHtml(r.lastOrderDate || '-')}</td>
            </tr>
          `;
        })
        .join('');
    }
  }

  function renderContacts() {
    const q = document.getElementById('contactsSearch').value.trim().toLowerCase();
    const filtered = p2pState.contacts.filter((c) => {
      if (!q) return true;
      const hay = `${c.vendor} ${c.rep} ${c.phone} ${c.email} ${c.method} ${c.mainItems}`.toLowerCase();
      return hay.includes(q);
    });

    document.getElementById('contactsCount').textContent = `총 ${filtered.length}개 업체`;
    const grid = document.getElementById('contactsGrid');

    if (filtered.length === 0) {
      grid.innerHTML = '<div class="empty-state">검색 결과가 없습니다.</div>';
      return;
    }

    grid.innerHTML = filtered
      .map((c) => {
        const matched = p2pState.vendorSummaries.find(
          (v) =>
            v.sheetName.replace(/\s+/g, '').includes(c.vendor.replace(/\(주\)|\s+/g, '')) ||
            c.vendor.replace(/\(주\)|\s+/g, '').includes(v.sheetName.replace(/\s+/g, ''))
        );
        const unpaidBadge = matched
          ? `<span class="pill ${matched.unpaid > 0 ? 'pill-unpaid' : 'pill-paid'}">미수금 ${formatWon(matched.unpaid)}</span>`
          : '';
        return `
          <div class="contact-card">
            <div class="contact-top">
              <div class="contact-name">${escapeHtml(c.vendor)}</div>
              ${unpaidBadge}
            </div>
            <div class="contact-meta">
              <div><strong>담당자:</strong> ${escapeHtml(c.rep || '-')}</div>
              <div><strong>전화:</strong> ${c.phone ? `<a href="tel:${escapeHtml(c.phone)}">${escapeHtml(c.phone)}</a>` : '-'}</div>
              <div><strong>이메일:</strong> ${c.email ? `<a href="mailto:${escapeHtml(c.email)}">${escapeHtml(c.email)}</a>` : '-'}</div>
              <div><strong>주문 방법:</strong> ${escapeHtml(c.method || '-')}</div>
              <div><strong>주 주문내역:</strong> ${escapeHtml(c.mainItems || '-')}</div>
            </div>
            <div class="contact-footer">
              <span>${matched ? `누적 ${matched.totalCount}건 · 입고대기 ${matched.orderingCount}건` : '연락처 보관 업체'}</span>
              <button class="btn-del-contact" data-id="${escapeHtml(c.id)}" style="padding:3px 8px; font-size:11px; color:var(--danger);" type="button">삭제</button>
            </div>
          </div>
        `;
      })
      .join('');

    grid.querySelectorAll('.btn-del-contact').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = p2pState.contacts.find((c) => c.id === btn.dataset.id);
        if (!target) return;
        if (!confirm(`"${target.vendor}" 연락처를 삭제할까요?`)) return;
        p2pState.contacts = p2pState.contacts.filter((c) => c.id !== btn.dataset.id);
        saveLocalState();
        renderContacts();
        showToast('업체 연락처를 삭제했습니다.');
      });
    });
  }

  /**
   * 반복 주문 자동완성용 히스토리 카탈로그 생성 (구매 빈도 + 최근 주문일 기준 정렬)
   */
  function buildAutocompleteCatalog() {
    const productMap = new Map();
    const brandCounts = new Map();
    const sizeCounts = new Map();
    const vendorCounts = new Map();
    const purchaserCounts = new Map();

    // 기본 주문자 후보에 송규예 포함
    purchaserCounts.set('송규예', 0);

    for (const x of p2pState.items) {
      const item = (x.item || '').trim();
      const brand = (x.brand || '').trim();
      const catalog = (x.catalog || '').trim();
      const sizeUnit = (x.sizeUnit || '').trim();
      const vendor = (x.category || x.vendor || '').trim();
      const purchaser = (x.purchaser || '').trim();
      const recipient = (x.recipient || '').trim();
      const orderDate = x.orderDate || '';

      if (vendor) vendorCounts.set(vendor, (vendorCounts.get(vendor) || 0) + 1);
      if (brand) brandCounts.set(brand, (brandCounts.get(brand) || 0) + 1);
      if (sizeUnit) sizeCounts.set(sizeUnit, (sizeCounts.get(sizeUnit) || 0) + 1);
      if (purchaser) purchaserCounts.set(purchaser, (purchaserCounts.get(purchaser) || 0) + 1);
      if (recipient) purchaserCounts.set(recipient, (purchaserCounts.get(recipient) || 0) + 0.5);

      if (!item) continue;

      const pKey = `${item.toLowerCase()}|${brand.toLowerCase()}|${catalog.toLowerCase()}|${vendor.toLowerCase()}`;
      if (!productMap.has(pKey)) {
        productMap.set(pKey, {
          item,
          brand,
          catalog,
          sizeUnit,
          vendor,
          priceNoVat: x.priceNoVat || 0,
          totalPrice: x.totalPrice || 0,
          count: 0,
          lastOrderDate: '',
        });
      }
      const p = productMap.get(pKey);
      p.count += 1;
      if (!p.sizeUnit && sizeUnit) p.sizeUnit = sizeUnit;
      if (orderDate >= p.lastOrderDate) {
        p.lastOrderDate = orderDate;
        if (x.priceNoVat > 0) p.priceNoVat = x.priceNoVat;
        else if (x.totalPrice > 0 && x.qty > 0 && !p.priceNoVat) {
          p.priceNoVat = Math.round(x.totalPrice / 1.1 / x.qty);
        }
        if (sizeUnit) p.sizeUnit = sizeUnit;
      }
    }

    const products = Array.from(productMap.values())
      .map((p) => ({
        ...p,
        searchRaw: `${p.item} ${p.brand} ${p.catalog} ${p.sizeUnit} ${p.vendor}`.toLowerCase(),
        searchCompact: `${p.item}${p.brand}${p.catalog}${p.sizeUnit}${p.vendor}`.toLowerCase().replace(/\s+/g, ''),
      }))
      .sort((a, b) => b.count - a.count || (b.lastOrderDate || '').localeCompare(a.lastOrderDate || ''));

    const catalogs = products.filter((p) => p.catalog);

    const brands = Array.from(brandCounts.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ko'));

    const sizes = Array.from(sizeCounts.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ko'));

    const vendors = Array.from(
      new Set([...p2pState.activeCategories, ...Array.from(vendorCounts.keys())])
    )
      .map((name) => ({ name, count: vendorCounts.get(name) || 0 }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ko'));

    const purchasers = Array.from(purchaserCounts.entries())
      .map(([name, score]) => ({ name, count: Math.round(score) }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ko'));

    p2pState.catalog = { products, catalogs, brands, sizes, vendors, purchasers };
  }

  let refreshGlobalLookupIfOpen = () => {};

  function rerenderAll() {
    rebuildCategoriesAndSummaries();
    buildAutocompleteCatalog();
    populateVendorSelects();
    renderDashboard();
    renderOrders();
    renderStocks();
    renderPurchases();
    renderContacts();
    refreshGlobalLookupIfOpen();
    updatePushButtonUI();
  }

  // Excel (.xlsx) Export via SheetJS
  function exportToExcel() {
    if (typeof XLSX === 'undefined') {
      showToast('엑셀 라이브러리를 불러오는 중입니다. 잠시 후 다시 시도하세요.');
      return;
    }

    const wb = XLSX.utils.book_new();

    // 1. 미수금 요약 시트
    const summaryRows = [...p2pState.vendorSummaries]
      .sort((a, b) => b.unpaid - a.unpaid)
      .map((v) => ({
        업체카테고리: v.sheetName,
        구분: v.isPromoted ? '기타업체 승격' : '주거래 업체',
        미수금: v.unpaid,
        입고대기건수: v.orderingCount,
        누적구매건수: v.totalCount,
        누적구매액: v.totalAmount,
      }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summaryRows), '미수금요약');

    // 2. 선결제스톡 시트
    const stockRows = getVisibleStocks().map((s, idx) => ({
      No: idx + 1,
      구분: s.source === 'sheet' ? '시트 자동추출' : '직접 등록',
      상태: (s.remainingQty || 0) > 0 ? '보유 중' : '소진 완료',
      업체: s.vendor,
      품목: s.item,
      브랜드: s.brand,
      'Cat#': s.catalog,
      규격: s.sizeUnit,
      총수량: s.totalQty,
      잔여수량: s.remainingQty,
      단위: s.unit || '개',
      선결제금액: s.prepaidAmount || 0,
      결제등록일: s.prepaidDate,
      비고: s.note,
      수령이력: (s.history || [])
        .map((h) => `${h.date} -${h.qty}${s.unit || '개'}${h.recipient ? `(${h.recipient})` : ''}`)
        .join('; '),
    }));
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.json_to_sheet(
        stockRows.length > 0
          ? stockRows
          : [{ No: '', 구분: '', 상태: '', 업체: '', 품목: '등록된 선결제 스톡 없음', 총수량: '', 잔여수량: '' }]
      ),
      '선결제스톡'
    );

    // 3. 활성 카테고리별 시트
    for (const cat of p2pState.activeCategories) {
      const catItems = p2pState.items
        .filter((x) => x.category === cat)
        .map((x, idx) => ({
          No: idx + 1,
          Status: x.status,
          Item: x.item,
          Brand: x.brand,
          'catalogue#': x.catalog,
          'Size & Unit': x.sizeUnit,
          'order Quantity': x.qtyRaw,
          'Price (won) -VAT': x.priceNoVat || '',
          'Total price': x.totalPrice,
          'Paid amount': getPaidAmount(x),
          'Remaining unpaid': getRemainingUnpaid(x),
          Purchaser: x.purchaser,
          'Order date': x.orderDate,
          Vendor: x.vendor,
          Recipient: x.recipient,
          'Delivery date': x.deliveryDate,
          'Payment date': isLegacyUnpaidReset(x) ? x.paymentDate || '리셋(0원)' : x.paymentDate,
          Note: x.note,
        }));
      const safeName = cat.replace(/[\\/?*[\]:]/g, '_').slice(0, 31) || 'Sheet';
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(catItems), safeName);
    }

    // 4. 업체 전화번호 시트
    const contactRows = p2pState.contacts.map((c) => ({
      업체명: c.vendor,
      전화번호: c.phone,
      메일: c.email,
      이름: c.rep,
      컨택방법: c.method,
      '주 주문내역': c.mainItems,
    }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(contactRows), '업체 전화번호');

    const filename = `LDM_LAB_P2P_${todayStr().replace(/-/g, '')}.xlsx`;
    XLSX.writeFile(wb, filename);
    showToast(`${filename} 파일을 내보냈습니다.`);
  }

  function orderMatchFingerprint(x) {
    return `${String(x.originSheet || x.category || '').trim().toLowerCase()}|${String(x.item || '').trim().toLowerCase()}|${toValidIsoDate(x.orderDate)}|${Math.round(x.totalPrice || 0)}`;
  }

  async function syncFromGoogleSheets(forceOverwrite = false, silent = false) {
    const statusEl = document.getElementById('sheetSyncStatus');
    const syncBtn = document.getElementById('btnSyncSheets');
    statusEl.textContent = 'Google 스프레드시트 불러오는 중...';
    syncBtn.disabled = true;

    try {
      const [contactsTable, ...vendorTables] = await Promise.all([
        fetchGvizSheet(CONTACTS_SHEET).catch(() => null),
        ...VENDOR_SHEETS.map((name) =>
          fetchGvizSheet(name)
            .then((table) => ({ name, table }))
            .catch(() => ({ name, table: null }))
        ),
      ]);

      const fetchedItems = [];
      const fetchedStockEvents = [];
      for (const { name, table } of vendorTables) {
        if (!table) continue;
        const parsed = parseVendorSheet(name, table);
        fetchedItems.push(...parsed.items);
        fetchedStockEvents.push(...parsed.stockEvents);
      }
      const fetchedContacts = contactsTable ? parseContactsSheet(contactsTable) : [];

      if (forceOverwrite || p2pState.items.length === 0) {
        const localOrders = forceOverwrite ? [] : p2pState.items.filter(isLocalItem);
        p2pState.items = [...localOrders, ...fetchedItems];
        p2pState.contacts = fetchedContacts;
      } else {
        const existingMap = new Map(p2pState.items.map((x) => [x.id, x]));
        // 웹에서 이미 시트로 전송한 로컬 주문과 새로 읽어온 시트 행이 중복되지 않도록 지문 매칭
        const syncedLocalByFp = new Map();
        for (const x of p2pState.items) {
          if (isLocalItem(x) && x.sheetSynced) {
            syncedLocalByFp.set(orderMatchFingerprint(x), x);
          }
        }

        for (const item of fetchedItems) {
          const existing = existingMap.get(item.id);
          if (existing) {
            if (!existing.localEdited && !isLocalItem(existing)) {
              existing.sheetRowIndex = item.sheetRowIndex;
              existing.deliveryDate = item.deliveryDate;
              existing.paymentDate = item.paymentDate;
              existing.note = item.note;
              existing.isLegacyUnpaidReset = item.isLegacyUnpaidReset;
              existing.paidAmount = item.paidAmount;
              existing.status = computeStatus(existing);
            }
          } else {
            const matchedLocal = syncedLocalByFp.get(orderMatchFingerprint(item));
            if (matchedLocal) {
              // 이미 시트에 반영된 로컬 주문을 시트 행과 연결(중복 생성 방지)
              matchedLocal.sheetRowIndex = item.sheetRowIndex;
              syncedLocalByFp.delete(orderMatchFingerprint(item));
            } else {
              p2pState.items.push(item);
            }
          }
        }
        const existingCnt = new Set(p2pState.contacts.map((c) => c.vendor));
        for (const c of fetchedContacts) {
          if (!existingCnt.has(c.vendor)) p2pState.contacts.push(c);
        }
      }

      if (fetchedStockEvents.length > 0) {
        mergeSheetStocks(buildConsolidatedSheetStocks(fetchedStockEvents));
      } else {
        syncStocksFromItems(p2pState.items);
      }

      saveLocalState();
      rerenderAll();
      const modeLabel = getSyncWebhookUrl() ? '양방향 연동됨' : '읽기 동기화';
      statusEl.textContent = `Google 시트 연결됨 (${modeLabel}) · ${new Date().toLocaleTimeString('ko-KR')}`;
      if (!silent) showToast('스프레드시트 데이터를 불러왔습니다.');
    } catch (err) {
      console.error(err);
      statusEl.textContent = '시트 불러오기 실패 (로컬 데이터 표시 중)';
    } finally {
      syncBtn.disabled = false;
    }
  }

  function switchTab(tabName) {
    if (tabName === 'gmail') return; // Gmail 검토 탭 홀딩(숨김)
    document.querySelectorAll('.nav-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    document.querySelectorAll('.tab-view').forEach((sec) => {
      sec.classList.toggle('active', sec.id === `tab-${tabName}`);
    });
  }

  // ==================== Smart Autocomplete Engine ====================
  function highlightText(text, query) {
    const raw = String(text || '');
    const tokens = String(query || '')
      .trim()
      .split(/\s+/)
      .filter((t) => t.length >= 1);
    if (tokens.length === 0) return escapeHtml(raw);
    const escapedTokens = tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const re = new RegExp(`(${escapedTokens.join('|')})`, 'gi');
    return escapeHtml(raw).replace(re, '<span class="ac-mark">$1</span>');
  }

  function matchesTokens(query, rawText, compactText) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return true;
    const tokens = q.split(/\s+/).filter(Boolean);
    const raw = String(rawText || '').toLowerCase();
    const compact = String(compactText || raw.replace(/\s+/g, ''));
    return tokens.every((t) => raw.includes(t) || compact.includes(t));
  }

  function attachAutocomplete({ inputId, dropdownId, headerText, getSuggestions, renderItem, onSelect }) {
    const input = document.getElementById(inputId);
    const dropdown = document.getElementById(dropdownId);
    if (!input || !dropdown) return;

    let currentList = [];
    let activeIdx = -1;

    function close() {
      dropdown.classList.remove('open');
      dropdown.innerHTML = '';
      currentList = [];
      activeIdx = -1;
    }

    function highlightActive() {
      dropdown.querySelectorAll('.ac-item').forEach((el, idx) => {
        el.classList.toggle('active', idx === activeIdx);
      });
    }

    function open() {
      const q = input.value;
      currentList = getSuggestions(q) || [];
      activeIdx = -1;
      if (currentList.length === 0) {
        close();
        return;
      }

      const header = headerText
        ? `<div class="ac-header">${escapeHtml(typeof headerText === 'function' ? headerText(q, currentList.length) : headerText)}</div>`
        : '';
      dropdown.innerHTML =
        header +
        currentList
          .map((item, idx) => `<div class="ac-item" data-ac-idx="${idx}">${renderItem(item, q)}</div>`)
          .join('');
      dropdown.classList.add('open');

      dropdown.querySelectorAll('.ac-item').forEach((el) => {
        el.addEventListener('mousedown', (e) => {
          e.preventDefault();
          const idx = Number(el.dataset.acIdx);
          if (currentList[idx]) {
            onSelect(currentList[idx]);
            close();
          }
        });
      });
    }

    input.addEventListener('focus', open);
    input.addEventListener('input', open);
    input.addEventListener('blur', () => setTimeout(close, 120));
    input.addEventListener('keydown', (e) => {
      if (!dropdown.classList.contains('open')) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        activeIdx = (activeIdx + 1) % currentList.length;
        highlightActive();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        activeIdx = activeIdx <= 0 ? currentList.length - 1 : activeIdx - 1;
        highlightActive();
      } else if (e.key === 'Enter' && activeIdx >= 0 && currentList[activeIdx]) {
        e.preventDefault();
        onSelect(currentList[activeIdx]);
        close();
      } else if (e.key === 'Escape') {
        close();
      }
    });
  }

  function applyProductToOrderForm(p) {
    if (p.vendor) document.getElementById('ordVendor').value = p.vendor;
    if (p.item) document.getElementById('ordItem').value = p.item;
    if (p.brand) document.getElementById('ordBrand').value = p.brand;
    if (p.catalog) document.getElementById('ordCatalog').value = p.catalog;
    if (p.sizeUnit) document.getElementById('ordSize').value = p.sizeUnit;
    if (p.priceNoVat > 0) document.getElementById('ordPrice').value = String(p.priceNoVat);
    updateOrderTotalPreview();
    renderQuickOrderChips();
    showToast(`"${p.item}" 과거 주문 정보로 자동 입력되었습니다.`);
  }

  function applyProductToStockForm(p) {
    if (p.vendor) document.getElementById('stkVendor').value = p.vendor;
    if (p.item) document.getElementById('stkItem').value = p.item;
    if (p.brand) document.getElementById('stkBrand').value = p.brand;
    if (p.catalog) document.getElementById('stkCatalog').value = p.catalog;
    if (p.sizeUnit) document.getElementById('stkSize').value = p.sizeUnit;
    showToast(`"${p.item}" 과거 주문 정보로 자동 입력되었습니다.`);
  }

  function queryProducts(query, vendorHint, brandHint, onlyWithCatalog = false) {
    const base = onlyWithCatalog ? p2pState.catalog.catalogs : p2pState.catalog.products;
    const vHint = String(vendorHint || '').trim().toLowerCase();
    const bHint = String(brandHint || '').trim().toLowerCase();

    const matched = base.filter((p) => {
      if (onlyWithCatalog) {
        return matchesTokens(query, `${p.catalog} ${p.item} ${p.brand}`, `${p.catalog}${p.item}${p.brand}`.replace(/\s+/g, ''));
      }
      return matchesTokens(query, p.searchRaw, p.searchCompact);
    });

    matched.sort((a, b) => {
      const aVendorBoost = vHint && a.vendor.toLowerCase().includes(vHint) ? 1 : 0;
      const bVendorBoost = vHint && b.vendor.toLowerCase().includes(vHint) ? 1 : 0;
      if (aVendorBoost !== bVendorBoost) return bVendorBoost - aVendorBoost;
      const aBrandBoost = bHint && a.brand.toLowerCase().includes(bHint) ? 1 : 0;
      const bBrandBoost = bHint && b.brand.toLowerCase().includes(bHint) ? 1 : 0;
      if (aBrandBoost !== bBrandBoost) return bBrandBoost - aBrandBoost;
      return b.count - a.count || (b.lastOrderDate || '').localeCompare(a.lastOrderDate || '');
    });

    return matched.slice(0, 12);
  }

  function renderProductSuggestionHtml(p, q, leadCatalog = false) {
    const mainTitle = leadCatalog
      ? `${highlightText(p.catalog, q)} <span style="font-weight:500; color:var(--text-muted);">· ${highlightText(p.item, q)}</span>`
      : highlightText(p.item, q);
    const metaParts = [
      p.vendor ? `<strong>${escapeHtml(p.vendor)}</strong>` : '',
      p.brand ? `브랜드: ${highlightText(p.brand, q)}` : '',
      !leadCatalog && p.catalog ? `Cat#: ${highlightText(p.catalog, q)}` : '',
      p.sizeUnit ? `규격: ${escapeHtml(p.sizeUnit)}` : '',
      p.priceNoVat > 0 ? `단가 ${formatWon(p.priceNoVat)}` : '',
    ].filter(Boolean);

    return `
      <div class="ac-item-main">
        <span>${mainTitle}</span>
        <span class="ac-badge">${p.count}회 주문</span>
      </div>
      <div class="ac-item-sub">${metaParts.join(' · ')}</div>
    `;
  }

  function renderQuickOrderChips() {
    const wrap = document.getElementById('ordQuickChipsWrap');
    const container = document.getElementById('ordQuickChips');
    if (!wrap || !container) return;

    const vendorVal = (document.getElementById('ordVendor').value || '').trim().toLowerCase();
    const top = queryProducts('', vendorVal, '', false).slice(0, 6);
    if (top.length === 0) {
      wrap.style.display = 'none';
      return;
    }

    wrap.style.display = 'block';
    container.innerHTML = top
      .map(
        (p, idx) =>
          `<button class="quick-chip" data-chip-idx="${idx}" type="button" title="${escapeHtml(
            `${p.vendor} / ${p.brand || '-'} / ${p.catalog || '-'}`
          )}">${escapeHtml(p.item.length > 22 ? p.item.slice(0, 22) + '…' : p.item)} (${p.count})</button>`
      )
      .join('');

    container.querySelectorAll('.quick-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        const picked = top[Number(btn.dataset.chipIdx)];
        if (picked) applyProductToOrderForm(picked);
      });
    });
  }

  function initAllAutocompletes() {
    // 1. 신규 주문 등록 모달
    attachAutocomplete({
      inputId: 'ordVendor',
      dropdownId: 'ac-ordVendor',
      headerText: '거래 업체 추천 (클릭 선택)',
      getSuggestions: (q) =>
        p2pState.catalog.vendors
          .filter((v) => matchesTokens(q, v.name))
          .slice(0, 10),
      renderItem: (v, q) => `
        <div class="ac-item-main">
          <span>${highlightText(v.name, q)}</span>
          ${v.count > 0 ? `<span class="ac-badge">${v.count}건</span>` : ''}
        </div>`,
      onSelect: (v) => {
        document.getElementById('ordVendor').value = v.name;
        renderQuickOrderChips();
      },
    });

    attachAutocomplete({
      inputId: 'ordItem',
      dropdownId: 'ac-ordItem',
      headerText: (q) => (q.trim() ? '일치하는 과거 주문 품목 (선택 시 전체 자동 완성)' : '자주 주문한 품목 추천 (선택 시 전체 자동 완성)'),
      getSuggestions: (q) =>
        queryProducts(q, document.getElementById('ordVendor').value, document.getElementById('ordBrand').value, false),
      renderItem: (p, q) => renderProductSuggestionHtml(p, q, false),
      onSelect: applyProductToOrderForm,
    });

    attachAutocomplete({
      inputId: 'ordBrand',
      dropdownId: 'ac-ordBrand',
      headerText: '과거 주문 브랜드 추천',
      getSuggestions: (q) =>
        p2pState.catalog.brands
          .filter((b) => matchesTokens(q, b.name))
          .slice(0, 10),
      renderItem: (b, q) => `
        <div class="ac-item-main">
          <span>${highlightText(b.name, q)}</span>
          <span class="ac-badge">${b.count}회</span>
        </div>`,
      onSelect: (b) => {
        document.getElementById('ordBrand').value = b.name;
      },
    });

    attachAutocomplete({
      inputId: 'ordCatalog',
      dropdownId: 'ac-ordCatalog',
      headerText: 'Cat# (Catalogue No.) 추천 — 선택 시 품목·브랜드·단가 자동 완성',
      getSuggestions: (q) =>
        queryProducts(q, document.getElementById('ordVendor').value, document.getElementById('ordBrand').value, true),
      renderItem: (p, q) => renderProductSuggestionHtml(p, q, true),
      onSelect: applyProductToOrderForm,
    });

    attachAutocomplete({
      inputId: 'ordSize',
      dropdownId: 'ac-ordSize',
      headerText: '규격 추천',
      getSuggestions: (q) =>
        p2pState.catalog.sizes
          .filter((s) => matchesTokens(q, s.name))
          .slice(0, 10),
      renderItem: (s, q) => `
        <div class="ac-item-main">
          <span>${highlightText(s.name, q)}</span>
          <span class="ac-badge">${s.count}회</span>
        </div>`,
      onSelect: (s) => {
        document.getElementById('ordSize').value = s.name;
      },
    });

    attachAutocomplete({
      inputId: 'ordPurchaser',
      dropdownId: 'ac-ordPurchaser',
      headerText: '주문자 추천',
      getSuggestions: (q) =>
        p2pState.catalog.purchasers
          .filter((u) => matchesTokens(q, u.name))
          .slice(0, 10),
      renderItem: (u, q) => `
        <div class="ac-item-main">
          <span>${highlightText(u.name, q)}</span>
          ${u.count > 0 ? `<span class="ac-badge">${u.count}건</span>` : ''}
        </div>`,
      onSelect: (u) => {
        document.getElementById('ordPurchaser').value = u.name;
      },
    });

    // 2. 선결제 스톡 등록 모달
    attachAutocomplete({
      inputId: 'stkVendor',
      dropdownId: 'ac-stkVendor',
      headerText: '거래 업체 추천',
      getSuggestions: (q) =>
        p2pState.catalog.vendors
          .filter((v) => matchesTokens(q, v.name))
          .slice(0, 10),
      renderItem: (v, q) => `
        <div class="ac-item-main">
          <span>${highlightText(v.name, q)}</span>
          ${v.count > 0 ? `<span class="ac-badge">${v.count}건</span>` : ''}
        </div>`,
      onSelect: (v) => {
        document.getElementById('stkVendor').value = v.name;
      },
    });

    attachAutocomplete({
      inputId: 'stkItem',
      dropdownId: 'ac-stkItem',
      headerText: '과거 주문 품목 추천 (선택 시 브랜드·Cat#·규격 자동 완성)',
      getSuggestions: (q) =>
        queryProducts(q, document.getElementById('stkVendor').value, document.getElementById('stkBrand').value, false),
      renderItem: (p, q) => renderProductSuggestionHtml(p, q, false),
      onSelect: applyProductToStockForm,
    });

    attachAutocomplete({
      inputId: 'stkBrand',
      dropdownId: 'ac-stkBrand',
      headerText: '과거 주문 브랜드 추천',
      getSuggestions: (q) =>
        p2pState.catalog.brands
          .filter((b) => matchesTokens(q, b.name))
          .slice(0, 10),
      renderItem: (b, q) => `
        <div class="ac-item-main">
          <span>${highlightText(b.name, q)}</span>
          <span class="ac-badge">${b.count}회</span>
        </div>`,
      onSelect: (b) => {
        document.getElementById('stkBrand').value = b.name;
      },
    });

    attachAutocomplete({
      inputId: 'stkCatalog',
      dropdownId: 'ac-stkCatalog',
      headerText: 'Cat# 추천 (선택 시 품목·브랜드·규격 자동 완성)',
      getSuggestions: (q) =>
        queryProducts(q, document.getElementById('stkVendor').value, document.getElementById('stkBrand').value, true),
      renderItem: (p, q) => renderProductSuggestionHtml(p, q, true),
      onSelect: applyProductToStockForm,
    });

    attachAutocomplete({
      inputId: 'stkSize',
      dropdownId: 'ac-stkSize',
      headerText: '규격 추천',
      getSuggestions: (q) =>
        p2pState.catalog.sizes
          .filter((s) => matchesTokens(q, s.name))
          .slice(0, 10),
      renderItem: (s, q) => `
        <div class="ac-item-main">
          <span>${highlightText(s.name, q)}</span>
          <span class="ac-badge">${s.count}회</span>
        </div>`,
      onSelect: (s) => {
        document.getElementById('stkSize').value = s.name;
      },
    });

    // 3. 스톡 수령인 추천
    attachAutocomplete({
      inputId: 'deductRecipient',
      dropdownId: 'ac-deductRecipient',
      headerText: '수령인 추천',
      getSuggestions: (q) =>
        p2pState.catalog.purchasers
          .filter((u) => matchesTokens(q, u.name))
          .slice(0, 10),
      renderItem: (u, q) => `
        <div class="ac-item-main">
          <span>${highlightText(u.name, q)}</span>
        </div>`,
      onSelect: (u) => {
        document.getElementById('deductRecipient').value = u.name;
      },
    });

    document.getElementById('ordVendor').addEventListener('input', renderQuickOrderChips);
    initGlobalItemLookup();
  }

  function findVendorContact(vendorName) {
    const clean = String(vendorName || '').replace(/\(주\)|\s+/g, '').toLowerCase();
    if (!clean) return null;
    return (
      p2pState.contacts.find((c) => {
        const cn = String(c.vendor || '').replace(/\(주\)|\s+/g, '').toLowerCase();
        return cn && (cn.includes(clean) || clean.includes(cn));
      }) || null
    );
  }

  function openOrderModalWithProduct(p, fallbackItemText = '') {
    document.getElementById('ordDate').value = todayStr();
    document.getElementById('ordVendor').value = (p && p.vendor) || '';
    document.getElementById('ordItem').value = (p && p.item) || fallbackItemText || '';
    document.getElementById('ordBrand').value = (p && p.brand) || '';
    document.getElementById('ordCatalog').value = (p && p.catalog) || '';
    document.getElementById('ordSize').value = (p && p.sizeUnit) || '';
    document.getElementById('ordQty').value = '1';
    document.getElementById('ordPrice').value = p && p.priceNoVat > 0 ? String(p.priceNoVat) : '0';
    document.getElementById('ordNote').value = '';
    updateOrderTotalPreview();
    renderQuickOrderChips();
    orderModal.classList.add('open');
  }

  function initGlobalItemLookup() {
    const wrap = document.getElementById('globalLookupWrap');
    const input = document.getElementById('globalItemSearch');
    const searchBtn = document.getElementById('btnGlobalSearch');
    const clearBtn = document.getElementById('globalSearchClear');
    const dropdown = document.getElementById('globalLookupDropdown');
    if (!wrap || !input || !dropdown) return;

    let currentMatches = [];
    let activeIdx = -1;
    let selectedVendorFilter = '';

    function closeDropdown() {
      dropdown.classList.remove('open');
      activeIdx = -1;
      selectedVendorFilter = '';
    }

    function updateClearBtn() {
      if (clearBtn) clearBtn.classList.toggle('visible', input.value.trim().length > 0);
    }

    function highlightActive() {
      dropdown.querySelectorAll('.lookup-row').forEach((row, idx) => {
        row.classList.toggle('active', idx === activeIdx);
      });
    }

    function pickOrder(picked) {
      if (!picked) return;
      closeDropdown();
      openOrderModalWithProduct(picked);
      showToast(`"${picked.vendor}" · "${picked.item}" 정보가 주문 창에 자동 입력되었습니다.`);
    }

    function pickHistory(picked) {
      if (!picked) return;
      closeDropdown();
      switchTab('purchases');
      p2pState.purchaseView = 'list';
      document.querySelectorAll('[data-purchase-view]').forEach((b) => {
        b.classList.toggle('active', b.dataset.purchaseView === 'list');
      });
      const vSel = document.getElementById('purchasesVendorFilter');
      vSel.value = [...vSel.options].some((o) => o.value === picked.vendor) ? picked.vendor : 'all';
      document.getElementById('purchasesStatusFilter').value = 'all';
      document.getElementById('purchasesSearch').value = picked.catalog || picked.item;
      renderPurchases();
    }

    function renderLookup() {
      const q = input.value.trim();
      updateClearBtn();

      const allProducts = p2pState.catalog.products || [];
      if (allProducts.length === 0) {
        dropdown.innerHTML = '<div class="empty-state" style="padding:20px;">시트 데이터를 불러오는 중입니다... 잠시만 기다려 주세요.</div>';
        dropdown.classList.add('open');
        return;
      }

      const matchedAll = q
        ? allProducts.filter((p) => matchesTokens(q, p.searchRaw, p.searchCompact))
        : allProducts;

      // 업체별 구매 건수 요약 (필터 적용 전 전체 일치 품목 기준)
      const vendorTotals = new Map();
      for (const p of matchedAll) {
        if (!p.vendor) continue;
        vendorTotals.set(p.vendor, (vendorTotals.get(p.vendor) || 0) + p.count);
      }
      if (selectedVendorFilter && !vendorTotals.has(selectedVendorFilter)) {
        selectedVendorFilter = '';
      }

      const filteredByVendor = selectedVendorFilter
        ? matchedAll.filter((p) => p.vendor === selectedVendorFilter)
        : matchedAll;

      currentMatches = filteredByVendor.slice(0, 20);
      activeIdx = -1;

      if (matchedAll.length === 0) {
        dropdown.innerHTML = `
          <div style="padding: 18px 16px; text-align: center;">
            <div style="font-size: 13px; color: var(--text-muted); margin-bottom: 10px;">
              "<strong>${escapeHtml(q)}</strong>"와 일치하는 과거 구매 이력이 없습니다.
            </div>
            <button id="btnLookupCreateNew" class="btn-primary" type="button" style="font-size: 12px;">
              "${escapeHtml(q)}" 신규 주문으로 바로 등록
            </button>
          </div>
        `;
        dropdown.classList.add('open');
        const createBtn = document.getElementById('btnLookupCreateNew');
        if (createBtn) {
          createBtn.addEventListener('click', () => {
            closeDropdown();
            openOrderModalWithProduct(null, q);
          });
        }
        return;
      }

      const topVendors = Array.from(vendorTotals.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8);

      const summaryTitle = q
        ? `"${escapeHtml(q)}" 과거 구매 업체 추천 (${filteredByVendor.length}종${selectedVendorFilter ? ` · ${escapeHtml(selectedVendorFilter)} 필터` : ''})`
        : '자주 구매한 품목 · 주요 거래 업체 추천 (검색어 입력 또는 업체 클릭)';

      const vendorChipsHtml = topVendors
        .map(
          ([vName, cnt]) =>
            `<button class="lookup-vendor-chip ${selectedVendorFilter === vName ? 'active' : ''}" data-vendor-chip="${escapeHtml(vName)}" type="button">${escapeHtml(vName)} <span style="opacity:0.85;">${cnt}회</span></button>`
        )
        .join('');

      const rowsHtml = currentMatches
        .map((p, idx) => {
          const contact = findVendorContact(p.vendor);
          const metaParts = [
            p.brand ? `브랜드: <strong>${highlightText(p.brand, q)}</strong>` : '',
            p.catalog ? `Cat#: <strong>${highlightText(p.catalog, q)}</strong>` : '',
            p.sizeUnit ? `규격: ${escapeHtml(p.sizeUnit)}` : '',
            p.priceNoVat > 0 ? `최근 단가: ${formatWon(p.priceNoVat)} (-VAT)` : '',
            p.lastOrderDate ? `최근 주문: ${escapeHtml(p.lastOrderDate)}` : '',
            contact && contact.phone ? `📞 ${escapeHtml(contact.phone)}` : '',
          ].filter(Boolean);

          return `
            <div class="lookup-row" data-lookup-idx="${idx}" role="option">
              <div class="lookup-row-info">
                <div class="lookup-row-top">
                  <span class="lookup-vendor-badge">${highlightText(p.vendor || '기타업체', q)}</span>
                  <span class="lookup-item-name">${highlightText(p.item, q)}</span>
                  <span class="ac-badge">${p.count}회 구매</span>
                </div>
                <div class="lookup-row-meta">${metaParts.join(' · ')}</div>
              </div>
              <div class="lookup-row-actions">
                <button class="btn-lookup-history" data-lookup-idx="${idx}" type="button" style="padding: 5px 9px; font-size: 11.5px;">이력 보기</button>
                <button class="btn-primary btn-lookup-order" data-lookup-idx="${idx}" type="button" style="padding: 5px 10px; font-size: 11.5px;">바로 주문</button>
              </div>
            </div>
          `;
        })
        .join('');

      dropdown.innerHTML = `
        <div class="lookup-summary">
          <div style="font-size: 12px; font-weight: 700; color: var(--text-muted);">${summaryTitle}</div>
          <div class="lookup-vendor-chips">${vendorChipsHtml}</div>
        </div>
        ${rowsHtml}
      `;
      dropdown.classList.add('open');

      dropdown.querySelectorAll('.lookup-vendor-chip').forEach((chip) => {
        chip.addEventListener('click', (e) => {
          e.stopPropagation();
          const v = chip.dataset.vendorChip;
          selectedVendorFilter = selectedVendorFilter === v ? '' : v;
          renderLookup();
        });
      });

      dropdown.querySelectorAll('.lookup-row').forEach((row) => {
        row.addEventListener('click', () => {
          pickOrder(currentMatches[Number(row.dataset.lookupIdx)]);
        });
      });

      dropdown.querySelectorAll('.btn-lookup-order').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          pickOrder(currentMatches[Number(btn.dataset.lookupIdx)]);
        });
      });

      dropdown.querySelectorAll('.btn-lookup-history').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          pickHistory(currentMatches[Number(btn.dataset.lookupIdx)]);
        });
      });
    }

    refreshGlobalLookupIfOpen = () => {
      if (dropdown.classList.contains('open') || document.activeElement === input) {
        renderLookup();
      }
    };

    input.addEventListener('focus', renderLookup);
    input.addEventListener('input', () => {
      selectedVendorFilter = '';
      renderLookup();
    });
    input.addEventListener('compositionend', () => {
      selectedVendorFilter = '';
      renderLookup();
    });
    input.addEventListener('search', () => {
      selectedVendorFilter = '';
      renderLookup();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        if (!dropdown.classList.contains('open')) renderLookup();
        e.preventDefault();
        if (currentMatches.length > 0) {
          activeIdx = (activeIdx + 1) % currentMatches.length;
          highlightActive();
        }
      } else if (e.key === 'ArrowUp') {
        if (!dropdown.classList.contains('open')) return;
        e.preventDefault();
        if (currentMatches.length > 0) {
          activeIdx = activeIdx <= 0 ? currentMatches.length - 1 : activeIdx - 1;
          highlightActive();
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (dropdown.classList.contains('open') && activeIdx >= 0 && currentMatches[activeIdx]) {
          pickOrder(currentMatches[activeIdx]);
        } else {
          renderLookup();
        }
      } else if (e.key === 'Escape') {
        closeDropdown();
        input.blur();
      }
    });

    if (searchBtn) {
      searchBtn.addEventListener('click', () => {
        renderLookup();
        input.focus();
      });
    }

    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        input.value = '';
        selectedVendorFilter = '';
        updateClearBtn();
        renderLookup();
        input.focus();
      });
    }

    document.addEventListener('click', (e) => {
      if (!wrap.contains(e.target)) closeDropdown();
    });
  }

  // Modals: New Order, Partial Payment, Prepaid Stock, Stock Deduction, Add Contact
  const orderModal = document.getElementById('orderModal');
  const partialPayModal = document.getElementById('partialPayModal');
  const stockModal = document.getElementById('stockModal');
  const deductStockModal = document.getElementById('deductStockModal');
  const contactModal = document.getElementById('contactModal');

  function updateOrderTotalPreview() {
    const qty = parseNumber(document.getElementById('ordQty').value) || 1;
    const price = parseNumber(document.getElementById('ordPrice').value) || 0;
    document.getElementById('ordTotalPreview').textContent = formatWon(Math.round(price * 1.1 * qty));
  }

  document.getElementById('ordQty').addEventListener('input', updateOrderTotalPreview);
  document.getElementById('ordPrice').addEventListener('input', updateOrderTotalPreview);

  document.getElementById('btnNewOrder').addEventListener('click', () => {
    openOrderModalWithProduct(null);
  });

  document.getElementById('btnCloseOrderModal').addEventListener('click', () => orderModal.classList.remove('open'));
  orderModal.addEventListener('click', (e) => {
    if (e.target === orderModal) orderModal.classList.remove('open');
  });

  document.getElementById('btnSaveOrder').addEventListener('click', () => {
    const vendor = document.getElementById('ordVendor').value.trim() || '기타업체';
    const item = document.getElementById('ordItem').value.trim();
    if (!item) {
      showToast('품목명(Item)을 입력해 주세요.');
      return;
    }
    const qty = parseNumber(document.getElementById('ordQty').value) || 1;
    const priceNoVat = parseNumber(document.getElementById('ordPrice').value) || 0;
    const totalPrice = Math.round(priceNoVat * 1.1 * qty);
    const orderDate = document.getElementById('ordDate').value || todayStr();

    const newOrder = normalizeItem({
      id: `local-${Date.now()}`,
      source: 'local',
      isLegacyUnpaidReset: false,
      originSheet: vendor,
      category: vendor,
      vendor,
      item,
      brand: document.getElementById('ordBrand').value.trim(),
      catalog: document.getElementById('ordCatalog').value.trim(),
      sizeUnit: document.getElementById('ordSize').value.trim(),
      qty,
      qtyRaw: String(qty),
      priceNoVat,
      totalPrice,
      paidAmount: 0,
      paymentHistory: [],
      purchaser: document.getElementById('ordPurchaser').value.trim(),
      orderDate,
      recipient: '',
      deliveryDate: '',
      paymentDate: '',
      note: document.getElementById('ordNote').value.trim(),
      updatedAt: new Date().toISOString(),
      sheetDirty: true,
      sheetSynced: false,
      status: 'ordering',
    });

    p2pState.items.unshift(newOrder);
    saveLocalState();
    rerenderAll();
    orderModal.classList.remove('open');
    showToast(`"${item}" 신규 주문이 등록되었습니다.`);
    pushSingleRecordToSheet('order', newOrder);
  });

  // Partial Payment Modal events
  document.getElementById('partialPayAmount').addEventListener('input', updatePartialPayPreview);
  document.getElementById('btnClosePartialPayModal').addEventListener('click', () => {
    partialPayModal.classList.remove('open');
  });
  partialPayModal.addEventListener('click', (e) => {
    if (e.target === partialPayModal) partialPayModal.classList.remove('open');
  });

  document.getElementById('btnSavePartialPay').addEventListener('click', () => {
    const item = p2pState.items.find((x) => x.id === p2pState.activePartialPayId);
    if (!item) return;

    const remaining = getRemainingUnpaid(item);
    const payNow = Math.round(parseNumber(document.getElementById('partialPayAmount').value));
    if (payNow <= 0) {
      showToast('결제 금액을 1원 이상 입력해 주세요.');
      return;
    }

    const applied = Math.min(remaining, payNow);
    const date = document.getElementById('partialPayDate').value || todayStr();
    const memo = document.getElementById('partialPayMemo').value.trim();

    item.paymentHistory = Array.isArray(item.paymentHistory) ? item.paymentHistory : [];
    item.paymentHistory.push({ date, amount: applied, memo });
    item.paidAmount = Math.min(item.totalPrice, getPaidAmount(item) + applied);
    item.localEdited = true;
    item.sheetDirty = true;
    item.updatedAt = new Date().toISOString();

    const newRemaining = getRemainingUnpaid(item);
    if (newRemaining <= 0) {
      item.paymentDate = date;
      if (!item.deliveryDate) item.deliveryDate = date;
    }
    item.status = computeStatus(item);

    saveLocalState();
    rerenderAll();
    partialPayModal.classList.remove('open');
    showToast(
      newRemaining <= 0
        ? `"${item.item}" 잔액 완납으로 결제 완료 처리되었습니다.`
        : `"${item.item}" ${formatWon(applied)} 부분결제 처리 (잔액 ${formatWon(newRemaining)})`
    );
    pushSingleRecordToSheet('order', item);
  });

  // Prepaid Stock Add Modal events
  function openStockModal() {
    document.getElementById('stkVendor').value = '';
    document.getElementById('stkItem').value = '';
    document.getElementById('stkBrand').value = '';
    document.getElementById('stkCatalog').value = '';
    document.getElementById('stkSize').value = '';
    document.getElementById('stkTotalQty').value = '10';
    document.getElementById('stkRemainingQty').value = '10';
    document.getElementById('stkUnit').value = '개';
    document.getElementById('stkAmount').value = '0';
    document.getElementById('stkDate').value = todayStr();
    document.getElementById('stkNote').value = '';
    stockModal.classList.add('open');
  }

  document.getElementById('stkTotalQty').addEventListener('input', (e) => {
    const remEl = document.getElementById('stkRemainingQty');
    if (!remEl.dataset.touched) {
      remEl.value = e.target.value;
    }
  });
  document.getElementById('stkRemainingQty').addEventListener('input', (e) => {
    e.target.dataset.touched = '1';
  });

  document.getElementById('btnAddStock').addEventListener('click', () => {
    delete document.getElementById('stkRemainingQty').dataset.touched;
    openStockModal();
  });
  document.getElementById('btnDashAddStock').addEventListener('click', () => {
    delete document.getElementById('stkRemainingQty').dataset.touched;
    openStockModal();
  });
  document.getElementById('btnCloseStockModal').addEventListener('click', () => stockModal.classList.remove('open'));
  stockModal.addEventListener('click', (e) => {
    if (e.target === stockModal) stockModal.classList.remove('open');
  });

  document.getElementById('btnSaveStock').addEventListener('click', () => {
    const vendor = document.getElementById('stkVendor').value.trim() || '기타업체';
    const item = document.getElementById('stkItem').value.trim();
    if (!item) {
      showToast('품목명(Item)을 입력해 주세요.');
      return;
    }

    const totalQty = Math.max(1, Math.round(parseNumber(document.getElementById('stkTotalQty').value) || 1));
    const remainingQty = Math.min(
      totalQty,
      Math.max(0, Math.round(parseNumber(document.getElementById('stkRemainingQty').value)))
    );

    const newStock = {
      id: `stock-local-${Date.now()}`,
      source: 'local',
      vendor,
      item,
      brand: document.getElementById('stkBrand').value.trim(),
      catalog: document.getElementById('stkCatalog').value.trim(),
      sizeUnit: document.getElementById('stkSize').value.trim(),
      totalQty,
      remainingQty,
      unit: document.getElementById('stkUnit').value.trim() || '개',
      prepaidAmount: Math.max(0, Math.round(parseNumber(document.getElementById('stkAmount').value))),
      prepaidDate: document.getElementById('stkDate').value || todayStr(),
      purchaser: '',
      note: document.getElementById('stkNote').value.trim() || `선결제 stock ${totalQty}`,
      history: [],
      deleted: false,
      localEdited: true,
      sheetDirty: true,
      sheetSynced: false,
    };

    p2pState.stocks.unshift(newStock);
    saveLocalState();
    rerenderAll();
    stockModal.classList.remove('open');
    showToast(`"${item}" 선결제 스톡이 등록되었습니다.`);
    pushSingleRecordToSheet('stock', newStock);
  });

  // Deduct Stock Modal events
  document.getElementById('deductQty').addEventListener('input', updateDeductPreview);
  document.getElementById('btnCloseDeductModal').addEventListener('click', () => {
    deductStockModal.classList.remove('open');
  });
  deductStockModal.addEventListener('click', (e) => {
    if (e.target === deductStockModal) deductStockModal.classList.remove('open');
  });

  document.getElementById('btnSaveDeduct').addEventListener('click', () => {
    const stock = p2pState.stocks.find((s) => s.id === p2pState.activeDeductStockId && !s.deleted);
    if (!stock) return;

    const qty = Math.round(parseNumber(document.getElementById('deductQty').value));
    if (qty <= 0) {
      showToast('차감할 수량을 1 이상 입력해 주세요.');
      return;
    }
    if (qty > (stock.remainingQty || 0)) {
      showToast(`현재 잔여 수량(${stock.remainingQty})보다 많이 차감할 수 없습니다.`);
      return;
    }

    const date = document.getElementById('deductDate').value || todayStr();
    const recipient = document.getElementById('deductRecipient').value.trim();
    const memo = document.getElementById('deductMemo').value.trim();

    stock.remainingQty = Math.max(0, stock.remainingQty - qty);
    stock.history = Array.isArray(stock.history) ? stock.history : [];
    stock.history.push({ date, qty, recipient, memo });
    stock.localEdited = true;
    stock.sheetDirty = true;

    saveLocalState();
    rerenderAll();
    deductStockModal.classList.remove('open');
    const unit = stock.unit || '개';
    showToast(`"${stock.item}" ${qty}${unit} 수령 차감 완료 (잔여 ${stock.remainingQty}${unit})`);
    pushSingleRecordToSheet('stock', stock);
  });

  // Contact Modal events
  document.getElementById('btnAddContact').addEventListener('click', () => {
    ['cntVendor', 'cntRep', 'cntPhone', 'cntEmail', 'cntMethod', 'cntMainItems'].forEach((id) => {
      document.getElementById(id).value = '';
    });
    contactModal.classList.add('open');
  });

  document.getElementById('btnCloseContactModal').addEventListener('click', () => contactModal.classList.remove('open'));
  contactModal.addEventListener('click', (e) => {
    if (e.target === contactModal) contactModal.classList.remove('open');
  });

  document.getElementById('btnSaveContact').addEventListener('click', () => {
    const vendor = document.getElementById('cntVendor').value.trim();
    if (!vendor) {
      showToast('업체명을 입력해 주세요.');
      return;
    }
    const newContact = {
      id: `cnt-local-${Date.now()}`,
      vendor,
      rep: document.getElementById('cntRep').value.trim(),
      phone: document.getElementById('cntPhone').value.trim(),
      email: document.getElementById('cntEmail').value.trim(),
      method: document.getElementById('cntMethod').value.trim(),
      mainItems: document.getElementById('cntMainItems').value.trim(),
      sheetDirty: true,
      sheetSynced: false,
    };
    p2pState.contacts.unshift(newContact);
    saveLocalState();
    renderContacts();
    updatePushButtonUI();
    contactModal.classList.remove('open');
    showToast(`"${vendor}" 연락처를 추가했습니다.`);
    pushSingleRecordToSheet('contact', newContact);
  });

  // Sheet Sync Settings Modal events
  const sheetSyncModal = document.getElementById('sheetSyncModal');
  if (sheetSyncModal) {
    document.getElementById('btnSyncSettings').addEventListener('click', openSheetSyncModal);
    document.getElementById('btnCloseSyncModal').addEventListener('click', () => {
      sheetSyncModal.classList.remove('open');
    });
    sheetSyncModal.addEventListener('click', (e) => {
      if (e.target === sheetSyncModal) sheetSyncModal.classList.remove('open');
    });

    document.getElementById('btnCopyAppsScript').addEventListener('click', async () => {
      try {
        const res = await fetch('./apps-script/p2p-sync.gs?v=20261217_6');
        if (!res.ok) throw new Error('스크립트 파일을 불러오지 못했습니다.');
        const code = await res.text();
        await navigator.clipboard.writeText(code);
        showToast('Apps Script 코드가 클립보드에 복사되었습니다! 시트의 Apps Script에 붙여넣으세요.');
      } catch (err) {
        console.error(err);
        showToast('자동 복사 실패 — 저장소의 apps-script/p2p-sync.gs 파일을 복사해 주세요.');
      }
    });

    document.getElementById('btnTestSyncUrl').addEventListener('click', async () => {
      const url = document.getElementById('syncWebhookUrlInput').value.trim();
      const box = document.getElementById('syncTestResult');
      const btn = document.getElementById('btnTestSyncUrl');
      if (!url) {
        showToast('Apps Script 웹 앱 URL을 입력해 주세요.');
        return;
      }
      btn.disabled = true;
      btn.textContent = '테스트 중...';
      box.style.display = 'block';
      box.style.background = 'var(--surface-subtle)';
      box.style.color = 'var(--text-muted)';
      box.textContent = 'Google Apps Script 연결 확인 중...';

      try {
        const data = await postToSheetSync({ action: 'ping' }, url);
        box.style.background = 'var(--success-soft)';
        box.style.color = 'var(--success)';
        box.textContent = `연결 성공! "${data.spreadsheetName || 'LDM LAB 시트'}" (${data.sheetCount || 0}개 시트 쓰기 가능)`;
      } catch (err) {
        box.style.background = 'var(--danger-soft)';
        box.style.color = 'var(--danger)';
        box.textContent = `연결 실패: ${err.message}`;
      } finally {
        btn.disabled = false;
        btn.textContent = '연결 테스트';
      }
    });

    document.getElementById('btnSaveSyncSettings').addEventListener('click', () => {
      const url = document.getElementById('syncWebhookUrlInput').value.trim();
      const autoPush = document.getElementById('chkAutoPushSheet').checked;
      if (url && !/^https:\/\/script\.google\.com\/macros\/s\//.test(url)) {
        showToast('올바른 Apps Script 웹 앱 URL(https://script.google.com/macros/s/.../exec)을 입력해 주세요.');
        return;
      }
      saveSyncSettings({ webhookUrl: url, autoPush });
      updatePushButtonUI();
      sheetSyncModal.classList.remove('open');

      const pending = getPendingSyncRecords();
      if (url && pending.total > 0) {
        showToast(`시트 연동 저장됨! 미반영 ${pending.total}건을 [시트에 저장] 버튼으로 바로 보낼 수 있습니다.`);
      } else if (url) {
        showToast(autoPush ? 'Google 시트 실시간 자동 연동이 활성화되었습니다.' : 'Google 시트 수동 버튼 전송 모드로 저장되었습니다.');
      } else {
        showToast('시트 쓰기 연동 URL을 해제했습니다 (로컬 저장 모드).');
      }
    });
  }

  // Navigation & Filters
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
  document.getElementById('btnPushSheets').addEventListener('click', pushPendingChangesToSheets);
  document.getElementById('btnExportExcel').addEventListener('click', exportToExcel);
  document.getElementById('btnSyncSheets').addEventListener('click', () => syncFromGoogleSheets(false));
  document.getElementById('btnGoOrders').addEventListener('click', () => switchTab('orders'));
  document.getElementById('btnGoStocks').addEventListener('click', () => switchTab('stocks'));
  document.getElementById('kpiStockCard').addEventListener('click', () => switchTab('stocks'));

  document.querySelectorAll('[data-order-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      p2pState.orderFilter = btn.dataset.orderFilter;
      updateOrderSubTabs();
      renderOrders();
    });
  });
  document.getElementById('ordersVendorFilter').addEventListener('change', renderOrders);
  document.getElementById('ordersSearch').addEventListener('input', renderOrders);

  document.querySelectorAll('[data-stock-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      p2pState.stockFilter = btn.dataset.stockFilter;
      document.querySelectorAll('[data-stock-filter]').forEach((b) => {
        b.classList.toggle('active', b.dataset.stockFilter === p2pState.stockFilter);
      });
      renderStocks();
    });
  });
  document.getElementById('stocksVendorFilter').addEventListener('change', renderStocks);
  document.getElementById('stocksSearch').addEventListener('input', renderStocks);

  document.querySelectorAll('[data-purchase-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      p2pState.purchaseView = btn.dataset.purchaseView;
      document.querySelectorAll('[data-purchase-view]').forEach((b) => {
        b.classList.toggle('active', b.dataset.purchaseView === p2pState.purchaseView);
      });
      renderPurchases();
    });
  });
  document.getElementById('purchasesVendorFilter').addEventListener('change', renderPurchases);
  document.getElementById('purchasesStatusFilter').addEventListener('change', renderPurchases);
  document.getElementById('purchasesSearch').addEventListener('input', renderPurchases);
  document.getElementById('contactsSearch').addEventListener('input', renderContacts);

  initAllAutocompletes();
  updatePushButtonUI();

  // Boot: load v4 local state first; migrate from v3/v2/v1 with 2026-11+ unpaid tracking & latest-date sort
  const savedV4 = loadLocalState(STORAGE_KEY);
  if (savedV4 && Array.isArray(savedV4.items) && savedV4.items.length > 0) {
    p2pState.items = savedV4.items.map(normalizeItem);
    p2pState.contacts = savedV4.contacts || [];
    p2pState.stocks = Array.isArray(savedV4.stocks) ? savedV4.stocks : [];
    rerenderAll();
    const modeLabel = getSyncWebhookUrl() ? '양방향 연동됨' : '26-11 이후 미수금 집계';
    document.getElementById('sheetSyncStatus').textContent = `Google 시트 연결됨 (${modeLabel}) · 마지막 저장 ${new Date(
      savedV4.savedAt
    ).toLocaleTimeString('ko-KR')}`;
  } else {
    const prev =
      loadLocalState(V3_STORAGE_KEY) || loadLocalState(V2_STORAGE_KEY) || loadLocalState(LEGACY_STORAGE_KEY);
    if (prev && Array.isArray(prev.items) && prev.items.length > 0) {
      p2pState.items = prev.items.map(normalizeItem);
      p2pState.contacts = prev.contacts || [];
      p2pState.stocks = Array.isArray(prev.stocks)
        ? prev.stocks.filter((s) => s.source === 'local' || s.lastSheetEventSig)
        : [];
      saveLocalState();
      rerenderAll();
      // v4 업그레이드 시 시트 행 순서(sheetRowIndex)와 최신 결제·스톡 상태를 백그라운드 동기화
      syncFromGoogleSheets(false, true);
    } else {
      syncFromGoogleSheets(true);
    }
  }
})();
