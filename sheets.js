(() => {
  const cfg = window.LDM_CONFIG || {};
  const SPREADSHEET_ID = cfg.SPREADSHEET_ID;
  const VENDOR_SHEETS = cfg.VENDOR_SHEETS || [];
  const CONTACTS_SHEET = cfg.CONTACTS_SHEET || '업체 전화번호';
  const STORAGE_KEY = 'ldm_p2p_local_data_v1';
  const INACTIVE_CUTOFF_YEAR = new Date().getFullYear() - 2; // 최근 2년 이내 거래 없는 업체는 주카테고리 제외
  const PROMOTE_MIN_COUNT = 3; // 기타업체에서 3회 이상 반복 구매 시 별도 주카테고리로 승격

  const p2pState = {
    items: [],
    activeCategories: [], // 주카테고리 목록
    inactiveCategories: [], // 오래된 미거래 업체 (연락처만 유지)
    vendorSummaries: [],
    contacts: [],
    orderFilter: 'ordering',
    purchaseView: 'list',
  };

  let cbCounter = 0;

  function showToast(msg) {
    const t = document.getElementById('toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => t.classList.remove('show'), 2500);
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
          contacts: p2pState.contacts,
          savedAt: new Date().toISOString(),
        })
      );
    } catch (err) {
      console.error('localStorage 저장 실패:', err);
    }
  }

  function loadLocalState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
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

  function formatDateStr(val, formatted) {
    if (val === null || val === undefined || val === '') return '';
    if (typeof val === 'string' && val.startsWith('Date(')) {
      const m = val.match(/Date\((\d+),(\d+),(\d+)\)/);
      if (m) {
        return `${m[1]}-${String(Number(m[2]) + 1).padStart(2, '0')}-${String(Number(m[3])).padStart(2, '0')}`;
      }
    }
    const raw = String(formatted || val).trim();
    if (/^\d{8}$/.test(raw)) return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
    if (/^\d{6}$/.test(raw)) return `20${raw.slice(0, 2)}-${raw.slice(2, 4)}-${raw.slice(4, 6)}`;
    return raw;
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

  function computeStatus(item) {
    if (item.orderDate && !item.deliveryDate) return 'ordering';
    if (!item.paymentDate && item.totalPrice > 0) return 'unpaid';
    if (!item.paymentDate) return 'unpaid';
    return 'paid';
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

      const obj = {
        id: `${sheetName}-${i}-${orderDate}-${item.slice(0, 12)}`,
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
        purchaser,
        orderDate,
        recipient,
        deliveryDate,
        paymentDate,
        note,
      };
      obj.status = computeStatus(obj);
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
   * 스마트 카테고리 재분류:
   * 1) 기타업체에서 3회 이상 반복 구매한 업체는 별도 주카테고리로 자동 승격
   * 2) 최근 2년(INACTIVE_CUTOFF_YEAR) 이내 거래가 없는 오래된 업체는 주카테고리에서 제외 (연락처만 유지)
   */
  function rebuildCategoriesAndSummaries() {
    // 1. 기타업체 내 반복 구매 업체 카운트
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

    // 각 아이템의 최종 category 지정
    for (const x of p2pState.items) {
      x.status = computeStatus(x);
      if (x.originSheet === '기타업체' && promotedSet.has((x.vendor || '').trim())) {
        x.category = x.vendor.trim();
      } else if (!x.category) {
        x.category = x.originSheet || x.vendor || '기타업체';
      }
    }

    // 2. 카테고리별 통계 및 최근 거래 연도 계산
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
      if (!x.paymentDate && x.totalPrice > 0) s.unpaid += x.totalPrice;
      if (x.status === 'ordering') s.orderingCount += 1;
      const yr = parseInt((x.orderDate || '').slice(0, 4), 10);
      if (yr > s.maxOrderYear) s.maxOrderYear = yr;
    }

    const active = [];
    const inactive = [];
    for (const s of catMap.values()) {
      // 최근 2년 이내 거래가 있거나 미수금/입고대기가 남아있거나 기타업체이면 활성 카테고리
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
    if (status === 'unpaid') return '<span class="pill pill-unpaid">미결제</span>';
    return '<span class="pill pill-paid">결제 완료</span>';
  }

  function populateVendorSelects() {
    const options =
      '<option value="all">전체 활성 업체</option>' +
      p2pState.activeCategories.map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join('');
    document.getElementById('ordersVendorFilter').innerHTML = options;
    document.getElementById('purchasesVendorFilter').innerHTML = options;
    document.getElementById('vendorDatalist').innerHTML = p2pState.activeCategories
      .map((v) => `<option value="${escapeHtml(v)}"></option>`)
      .join('');
  }

  function markDelivered(id) {
    const item = p2pState.items.find((x) => x.id === id);
    if (!item) return;
    item.deliveryDate = todayStr();
    item.status = computeStatus(item);
    saveLocalState();
    rerenderAll();
    showToast(`"${item.item}" 입고 완료 처리되었습니다.`);
  }

  function markPaid(id) {
    const item = p2pState.items.find((x) => x.id === id);
    if (!item) return;
    if (!item.deliveryDate) item.deliveryDate = todayStr();
    item.paymentDate = todayStr();
    item.status = computeStatus(item);
    saveLocalState();
    rerenderAll();
    showToast(`"${item.item}" 결제 완료 처리되었습니다.`);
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
    if (!x.deliveryDate) {
      btns.push(`<button class="act-deliver" data-id="${escapeHtml(x.id)}" style="padding:4px 8px; font-size:11px;" type="button">입고완료</button>`);
    }
    if (!x.paymentDate) {
      btns.push(`<button class="act-pay" data-id="${escapeHtml(x.id)}" style="padding:4px 8px; font-size:11px; color:var(--primary);" type="button">결제완료</button>`);
    }
    btns.push(`<button class="act-del" data-id="${escapeHtml(x.id)}" style="padding:4px 8px; font-size:11px; color:var(--danger);" type="button">삭제</button>`);
    return `<div style="display:flex; gap:4px; flex-wrap:nowrap;">${btns.join('')}</div>`;
  }

  function bindRowActions(container) {
    container.querySelectorAll('.act-deliver').forEach((b) =>
      b.addEventListener('click', () => markDelivered(b.dataset.id))
    );
    container.querySelectorAll('.act-pay').forEach((b) =>
      b.addEventListener('click', () => markPaid(b.dataset.id))
    );
    container.querySelectorAll('.act-del').forEach((b) =>
      b.addEventListener('click', () => deleteOrder(b.dataset.id))
    );
  }

  function renderDashboard() {
    const activeItems = getActiveItems();
    const totalUnpaid = p2pState.vendorSummaries.reduce((s, v) => s + (v.unpaid || 0), 0);
    const orderingItems = activeItems.filter((x) => x.status === 'ordering');
    const unpaidItems = activeItems.filter((x) => !x.paymentDate && x.totalPrice > 0);
    const totalAmount = activeItems.reduce((s, x) => s + x.totalPrice, 0);

    document.getElementById('kpiUnpaidTotal').textContent = formatWon(totalUnpaid);
    document.getElementById('kpiUnpaidSub').textContent = `미수금 보유 업체 ${
      p2pState.vendorSummaries.filter((v) => v.unpaid > 0).length
    }곳`;

    document.getElementById('kpiOrderingCount').textContent = `${orderingItems.length}건`;
    document.getElementById('kpiOrderingSub').textContent = `주문 중 합계 ${formatWon(
      orderingItems.reduce((s, x) => s + x.totalPrice, 0)
    )}`;

    document.getElementById('kpiUnpaidCount').textContent = `${unpaidItems.length}건`;
    document.getElementById('kpiTotalPurchases').textContent = `${activeItems.length.toLocaleString()}건`;
    document.getElementById('kpiTotalAmountSub').textContent = `누적 총액 ${formatWon(totalAmount)}`;

    document.getElementById('vendorUnpaidBadge').textContent = `활성 ${p2pState.vendorSummaries.length}개 업체 (미거래 ${p2pState.inactiveCategories.length}곳 제외)`;

    const sortedVendors = [...p2pState.vendorSummaries].sort((a, b) => b.unpaid - a.unpaid || b.totalCount - a.totalCount);
    const maxUnpaid = Math.max(1, ...sortedVendors.map((v) => v.unpaid));
    const listEl = document.getElementById('vendorUnpaidList');

    listEl.innerHTML = sortedVendors
      .map((v) => {
        const pct = Math.min(100, Math.round((v.unpaid / maxUnpaid) * 100));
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
      dashBody.innerHTML = '<tr><td colspan="6" class="empty-state">현재 입고 대기 중인 주문이 없습니다.</td></tr>';
    } else {
      dashBody.innerHTML = recentOrdering
        .map(
          (x) => `
          <tr>
            <td><strong>${escapeHtml(x.category)}</strong></td>
            <td>${escapeHtml(x.item)}</td>
            <td>${escapeHtml(x.purchaser || '-')}</td>
            <td>${escapeHtml(x.orderDate || '-')}</td>
            <td class="num">${formatWon(x.totalPrice)}</td>
            <td><button class="act-deliver" data-id="${escapeHtml(x.id)}" style="padding:4px 8px; font-size:11px;" type="button">입고완료</button></td>
          </tr>
        `
        )
        .join('');
      bindRowActions(dashBody);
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
      if (p2pState.orderFilter === 'ordering') {
        if (x.status !== 'ordering') return false;
      } else if (p2pState.orderFilter === 'unpaid_delivered') {
        if (!(x.deliveryDate && !x.paymentDate)) return false;
      } else {
        if (x.paymentDate) return false;
      }
      if (vendor !== 'all' && x.category !== vendor) return false;
      if (q) {
        const hay = `${x.category} ${x.vendor} ${x.item} ${x.brand} ${x.catalog} ${x.purchaser} ${x.note}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    rows.sort((a, b) => (b.orderDate || '').localeCompare(a.orderDate || ''));
    const sum = rows.reduce((s, x) => s + x.totalPrice, 0);
    document.getElementById('ordersSummary').textContent = `${rows.length}건 · 합계 ${formatWon(sum)}`;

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
          <td class="num"><strong>${formatWon(x.totalPrice)}</strong></td>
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
            <td class="num">${formatWon(x.totalPrice)}</td>
            <td>${escapeHtml(x.purchaser || '-')}</td>
            <td>${escapeHtml(x.orderDate || '-')}</td>
            <td>${escapeHtml(x.deliveryDate || '-')}</td>
            <td>${escapeHtml(x.paymentDate || '-')}</td>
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

    // 1. 요약 시트
    const summaryRows = p2pState.vendorSummaries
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

    // 2. 활성 카테고리별 시트
    for (const cat of p2pState.activeCategories) {
      const catItems = p2pState.items
        .filter((x) => x.category === cat)
        .map((x, idx) => ({
          No: idx + 1,
          Item: x.item,
          Brand: x.brand,
          'catalogue#': x.catalog,
          'Size & Unit': x.sizeUnit,
          'order Quantity': x.qtyRaw,
          'Price (won) -VAT': x.priceNoVat || '',
          'Total price': x.totalPrice,
          Purchaser: x.purchaser,
          'Order date': x.orderDate,
          Vendor: x.vendor,
          Recipient: x.recipient,
          'Delivery date': x.deliveryDate,
          'Payment date': x.paymentDate,
          Note: x.note,
        }));
      const safeName = cat.replace(/[\\/?*[\]:]/g, '_').slice(0, 31) || 'Sheet';
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(catItems), safeName);
    }

    // 3. 업체 전화번호 시트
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
        // 기존 로컬 추가/수정 건 유지하면서 새 시트 행만 병합
        const existingIds = new Set(p2pState.items.map((x) => x.id));
        for (const item of fetchedItems) {
          if (!existingIds.has(item.id)) p2pState.items.push(item);
        }
        const existingCnt = new Set(p2pState.contacts.map((c) => c.vendor));
        for (const c of fetchedContacts) {
          if (!existingCnt.has(c.vendor)) p2pState.contacts.push(c);
        }
      }

      saveLocalState();
      rerenderAll();
      statusEl.textContent = `로컬 자동저장 활성화 · 마지막 동기화 ${new Date().toLocaleTimeString('ko-KR')}`;
      showToast('스프레드시트 데이터를 불러왔습니다.');
    } catch (err) {
      console.error(err);
      statusEl.textContent = '시트 불러오기 실패 (로컬 데이터 표시 중)';
    } finally {
      syncBtn.disabled = false;
    }
  }

  function switchTab(tabName) {
    document.querySelectorAll('.nav-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    document.querySelectorAll('.tab-view').forEach((sec) => {
      sec.classList.toggle('active', sec.id === `tab-${tabName}`);
    });
  }

  // Modals: New Order & Add Contact
  const orderModal = document.getElementById('orderModal');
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

    const newOrder = {
      id: `local-${Date.now()}`,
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
      purchaser: document.getElementById('ordPurchaser').value.trim(),
      orderDate,
      recipient: '',
      deliveryDate: '',
      paymentDate: '',
      note: document.getElementById('ordNote').value.trim(),
      status: 'ordering',
    };

    p2pState.items.unshift(newOrder);
    saveLocalState();
    rerenderAll();
    orderModal.classList.remove('open');
    showToast(`"${item}" 신규 주문이 등록되었습니다.`);
  });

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

  document.querySelectorAll('[data-order-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      p2pState.orderFilter = btn.dataset.orderFilter;
      updateOrderSubTabs();
      renderOrders();
    });
  });
  document.getElementById('ordersVendorFilter').addEventListener('change', renderOrders);
  document.getElementById('ordersSearch').addEventListener('input', renderOrders);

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

  // Boot: load local state first, if empty seed from Google Sheets
  const saved = loadLocalState();
  if (saved && Array.isArray(saved.items) && saved.items.length > 0) {
    p2pState.items = saved.items;
    p2pState.contacts = saved.contacts || [];
    rerenderAll();
    document.getElementById('sheetSyncStatus').textContent = `로컬 자동저장 활성화 · 마지막 저장 ${new Date(
      saved.savedAt
    ).toLocaleTimeString('ko-KR')}`;
  } else {
    syncFromGoogleSheets(true);
  }
})();
