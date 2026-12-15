(() => {
  const cfg = window.LDM_CONFIG || {};
  const SPREADSHEET_ID = cfg.SPREADSHEET_ID;
  const VENDOR_SHEETS = cfg.VENDOR_SHEETS || [];
  const CONTACTS_SHEET = cfg.CONTACTS_SHEET || '업체 전화번호';
  const STORAGE_KEY = 'ldm_p2p_local_data_v2';
  const LEGACY_STORAGE_KEY = 'ldm_p2p_local_data_v1';
  const ORDERING_CUTOFF_DATE = '2026-11-01'; // 2026-11-01 이전 시트 미입고 기록은 과거기록 처리
  const INACTIVE_CUTOFF_YEAR = new Date().getFullYear() - 2; // 최근 2년 이내 거래 없는 업체는 주카테고리 제외
  const PROMOTE_MIN_COUNT = 3; // 기타업체에서 3회 이상 반복 구매 시 별도 주카테고리로 승격
  const STOCK_NOTE_REGEX = /(stock|스톡|선결제|잔여)/i;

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

  function isLegacyUnpaidReset(item) {
    if (typeof item.isLegacyUnpaidReset === 'boolean') return item.isLegacyUnpaidReset;
    return !isLocalItem(item);
  }

  /**
   * 2026-11-01 이전 Google Sheet 미입고 기록 여부 판별
   * -> 구매 목록에는 '과거기록' 배지로 남기고, 대시보드/입고대기 집계에서는 제외
   */
  function isLegacyUnreceived(item) {
    if (isLocalItem(item)) return false;
    if (item.deliveryDate) return false;
    const d = normalizeIsoDate(item.orderDate);
    if (!d || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return true;
    return d < ORDERING_CUTOFF_DATE;
  }

  /**
   * 항목별 잔여 미수금 계산:
   * - 기존 구글 스프레드시트 과거 데이터는 미수금 전부 리셋 (0원)
   * - [+ 신규 주문 등록]으로 입력한 주문부터 미수금 누적 (부분결제 반영)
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
    const item = {
      ...raw,
      source: local ? 'local' : 'sheet',
      isLegacyUnpaidReset: !local,
      orderDate: normalizeIsoDate(raw.orderDate),
      deliveryDate: normalizeIsoDate(raw.deliveryDate),
      paymentDate: normalizeIsoDate(raw.paymentDate),
      totalPrice,
      paymentHistory: Array.isArray(raw.paymentHistory) ? raw.paymentHistory : [],
    };
    item.paidAmount = local
      ? typeof raw.paidAmount === 'number' && Number.isFinite(raw.paidAmount)
        ? Math.min(totalPrice, Math.max(0, Math.round(raw.paidAmount)))
        : item.paymentDate
        ? totalPrice
        : 0
      : totalPrice;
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

  function parseVendorSheet(sheetName, table) {
    const rows = (table && table.rows) || [];
    const items = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const item = cellText(r, 1);
      if (!item || isSummaryOrMemoRow(item)) continue;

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

      if (!orderDate && !totalPrice && !purchaser) continue;

      const obj = normalizeItem({
        id: `${sheetName}-${i}-${orderDate}-${item.slice(0, 12)}`,
        source: 'sheet',
        isLegacyUnpaidReset: true,
        originSheet: sheetName,
        category: sheetName,
        vendor,
        item,
        brand,
        catalog,
        sizeUnit,
        qty,
        qtyRaw: qtyRaw || String(qty),
        priceNoVat,
        totalPrice,
        paidAmount: totalPrice,
        paymentHistory: [],
        purchaser,
        orderDate,
        recipient,
        deliveryDate,
        paymentDate,
        note,
      });
      items.push(obj);
    }
    return items;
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

  /**
   * 시트 비고란(note)에서 stock / 선결제 / 잔여 항목 자동 추출 및 수량 파싱
   */
  function parseStockQuantities(item) {
    const note = String(item.note || '');
    const baseQty = Math.max(1, Math.round(parseNumber(item.qty) || 1));
    let totalQty = baseQty;
    let remainingQty = baseQty;
    let unit = '개';

    const unitMatch = note.match(/\d+\s*(박스|box|pack|팩|ea|병|통|kit|set|개|건|vial|tube)/i);
    if (unitMatch) unit = unitMatch[1];

    // 1. "10박스 중 4박스 잔여" / "10개 중 6개 수령"
    const ofMatch = note.match(
      /(\d+)\s*(?:개|박스|box|pack|팩|ea|병|통|kit|set|건)?\s*중\s*(\d+)\s*(?:개|박스|box|pack|팩|ea|병|통|kit|set|건)?\s*(잔여|남음|남은|수령|사용|입고)/i
    );
    if (ofMatch) {
      totalQty = Math.max(1, parseInt(ofMatch[1], 10));
      const second = parseInt(ofMatch[2], 10);
      if (/수령|사용|입고/.test(ofMatch[3])) {
        remainingQty = Math.max(0, totalQty - second);
      } else {
        remainingQty = Math.max(0, second);
      }
    } else {
      // 2. "잔여 4" / "남은 3" / "4개 잔여" / "4박스 남음"
      const remAfter = note.match(/(?:잔여|남음|남은|remain(?:ing)?)\s*[:=]?\s*(\d+)/i);
      const remBefore = note.match(/(\d+)\s*(?:개|박스|box|pack|팩|ea|병|통|kit|set|건)?\s*(?:잔여|남음|남은)/i);
      const fracMatch = note.match(/(\d+)\s*\/\s*(\d+)/);
      const takenMatch = note.match(/(\d+)\s*(?:개|박스|box|pack|팩|ea|병|통|kit|set|건)?\s*(?:수령|사용|출고)/i);
      const stockNumMatch = note.match(/(?:stock|스톡|선결제)\s*[:=]?\s*(\d+)/i);

      if (stockNumMatch) {
        totalQty = Math.max(1, parseInt(stockNumMatch[1], 10));
        remainingQty = totalQty;
      }

      if (remAfter) {
        remainingQty = parseInt(remAfter[1], 10);
      } else if (remBefore) {
        remainingQty = parseInt(remBefore[1], 10);
      } else if (fracMatch) {
        const a = parseInt(fracMatch[1], 10);
        const b = parseInt(fracMatch[2], 10);
        if (b >= a && b > 0) {
          totalQty = b;
          remainingQty = /수령|사용|출고/.test(note) ? Math.max(0, b - a) : a;
        }
      } else if (takenMatch) {
        const taken = parseInt(takenMatch[1], 10);
        if (taken <= totalQty) remainingQty = Math.max(0, totalQty - taken);
      }
    }

    if (/(소진|전량\s*수령|모두\s*수령|수령\s*완료|잔여\s*0|0\s*(?:개|박스)?\s*남음)/i.test(note)) {
      remainingQty = 0;
    }

    if (remainingQty > totalQty) totalQty = remainingQty;
    return { totalQty, remainingQty, unit };
  }

  function syncStocksFromItems(items) {
    const existingById = new Map(p2pState.stocks.map((s) => [s.id, s]));
    for (const x of items) {
      if (isLocalItem(x)) continue;
      if (!STOCK_NOTE_REGEX.test(x.note || '')) continue;

      const stockId = `stock-sheet-${x.id}`;
      if (existingById.has(stockId)) continue; // 사용자가 차감/삭제한 로컬 상태 보존

      const parsed = parseStockQuantities(x);
      const stockEntry = {
        id: stockId,
        source: 'sheet',
        sourceItemId: x.id,
        vendor: x.category || x.vendor || '기타업체',
        item: x.item,
        brand: x.brand || '',
        catalog: x.catalog || '',
        sizeUnit: x.sizeUnit || '',
        totalQty: parsed.totalQty,
        remainingQty: parsed.remainingQty,
        unit: parsed.unit,
        prepaidAmount: x.totalPrice || 0,
        prepaidDate: x.paymentDate || x.orderDate || '',
        purchaser: x.purchaser || '',
        note: x.note || '',
        history: [],
        deleted: false,
      };
      p2pState.stocks.push(stockEntry);
      existingById.set(stockId, stockEntry);
    }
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

  function statusPillHtml(status) {
    if (status === 'ordering') return '<span class="pill pill-ordering">입고 대기</span>';
    if (status === 'partial') return '<span class="pill pill-partial">부분 결제</span>';
    if (status === 'unpaid') return '<span class="pill pill-unpaid">미결제</span>';
    if (status === 'legacy') return '<span class="pill pill-legacy">과거기록</span>';
    return '<span class="pill pill-paid">결제 완료</span>';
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
    item.status = computeStatus(item);
    saveLocalState();
    rerenderAll();
    showToast(`"${item.item}" 입고 완료 처리되었습니다.`);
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
    item.status = computeStatus(item);
    saveLocalState();
    rerenderAll();
    showToast(`"${item.item}" 결제 완료 처리되었습니다.`);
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
        ? `신규 미결제 ${unpaidItems.length}건 · 업체 ${p2pState.vendorSummaries.filter((v) => v.unpaid > 0).length}곳 (과거 리셋 완료)`
        : '과거 미수금 리셋(0원) · 신규 주문부터 누적';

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
      .sort((a, b) => (b.orderDate || '').localeCompare(a.orderDate || ''))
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

    rows.sort((a, b) => (b.orderDate || '').localeCompare(a.orderDate || ''));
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
          <td>${statusPillHtml(x.status)}</td>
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
          (s.remainingQty || 0) > 0
            ? '<span class="pill pill-stock">보유 중</span>'
            : '<span class="pill pill-legacy">소진 완료</span>';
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

      const sorted = [...filtered].sort((a, b) => (b.orderDate || '').localeCompare(a.orderDate || ''));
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
            <td>${statusPillHtml(x.status)}</td>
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

  function rerenderAll() {
    rebuildCategoriesAndSummaries();
    populateVendorSelects();
    renderDashboard();
    renderOrders();
    renderStocks();
    renderPurchases();
    renderContacts();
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

  async function syncFromGoogleSheets(forceOverwrite = false) {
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
      for (const { name, table } of vendorTables) {
        if (!table) continue;
        fetchedItems.push(...parseVendorSheet(name, table));
      }
      const fetchedContacts = contactsTable ? parseContactsSheet(contactsTable) : [];

      if (forceOverwrite || p2pState.items.length === 0) {
        p2pState.items = fetchedItems;
        p2pState.contacts = fetchedContacts;
      } else {
        const existingMap = new Map(p2pState.items.map((x) => [x.id, x]));
        for (const item of fetchedItems) {
          const existing = existingMap.get(item.id);
          if (!existing) {
            p2pState.items.push(item);
          } else if (!existing.localEdited && !isLocalItem(existing)) {
            existing.deliveryDate = item.deliveryDate;
            existing.paymentDate = item.paymentDate;
            existing.note = item.note;
            existing.status = computeStatus(existing);
          }
        }
        const existingCnt = new Set(p2pState.contacts.map((c) => c.vendor));
        for (const c of fetchedContacts) {
          if (!existingCnt.has(c.vendor)) p2pState.contacts.push(c);
        }
      }

      syncStocksFromItems(p2pState.items);
      saveLocalState();
      rerenderAll();
      statusEl.textContent = `로컬 자동저장 활성화 · 과거 미수금 리셋 · 마지막 동기화 ${new Date().toLocaleTimeString('ko-KR')}`;
      showToast('스프레드시트 데이터를 불러왔습니다.');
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
    document.getElementById('ordDate').value = todayStr();
    document.getElementById('ordItem').value = '';
    document.getElementById('ordBrand').value = '';
    document.getElementById('ordCatalog').value = '';
    document.getElementById('ordSize').value = '';
    document.getElementById('ordQty').value = '1';
    document.getElementById('ordPrice').value = '0';
    document.getElementById('ordNote').value = '';
    updateOrderTotalPreview();
    orderModal.classList.add('open');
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
      status: 'ordering',
    });

    p2pState.items.unshift(newOrder);
    saveLocalState();
    rerenderAll();
    orderModal.classList.remove('open');
    showToast(`"${item}" 신규 주문이 등록되었습니다.`);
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

    p2pState.stocks.unshift({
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
    });

    saveLocalState();
    rerenderAll();
    stockModal.classList.remove('open');
    showToast(`"${item}" 선결제 스톡이 등록되었습니다.`);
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

    saveLocalState();
    rerenderAll();
    deductStockModal.classList.remove('open');
    const unit = stock.unit || '개';
    showToast(`"${stock.item}" ${qty}${unit} 수령 차감 완료 (잔여 ${stock.remainingQty}${unit})`);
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
    p2pState.contacts.unshift({
      id: `cnt-local-${Date.now()}`,
      vendor,
      rep: document.getElementById('cntRep').value.trim(),
      phone: document.getElementById('cntPhone').value.trim(),
      email: document.getElementById('cntEmail').value.trim(),
      method: document.getElementById('cntMethod').value.trim(),
      mainItems: document.getElementById('cntMainItems').value.trim(),
    });
    saveLocalState();
    renderContacts();
    contactModal.classList.remove('open');
    showToast(`"${vendor}" 연락처를 추가했습니다.`);
  });

  // Navigation & Filters
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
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

  // Boot: load v2 local state first; migrate v1 (resetting legacy unpaid) if present; else seed from Google Sheets
  const savedV2 = loadLocalState(STORAGE_KEY);
  if (savedV2 && Array.isArray(savedV2.items) && savedV2.items.length > 0) {
    p2pState.items = savedV2.items.map(normalizeItem);
    p2pState.contacts = savedV2.contacts || [];
    p2pState.stocks = Array.isArray(savedV2.stocks) ? savedV2.stocks : [];
    syncStocksFromItems(p2pState.items);
    rerenderAll();
    document.getElementById('sheetSyncStatus').textContent = `로컬 자동저장 활성화 · 과거 미수금 리셋 · 마지막 저장 ${new Date(
      savedV2.savedAt
    ).toLocaleTimeString('ko-KR')}`;
  } else {
    const savedV1 = loadLocalState(LEGACY_STORAGE_KEY);
    if (savedV1 && Array.isArray(savedV1.items) && savedV1.items.length > 0) {
      p2pState.items = savedV1.items.map(normalizeItem);
      p2pState.contacts = savedV1.contacts || [];
      p2pState.stocks = [];
      syncStocksFromItems(p2pState.items);
      saveLocalState();
      rerenderAll();
      document.getElementById('sheetSyncStatus').textContent =
        '로컬 자동저장 활성화 · 기존 시트 미수금 리셋(0원) 적용 완료';
    } else {
      syncFromGoogleSheets(true);
    }
  }
})();
