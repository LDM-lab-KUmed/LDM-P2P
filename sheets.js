(() => {
  const cfg = window.LDM_CONFIG || {};
  const SPREADSHEET_ID = cfg.SPREADSHEET_ID;
  const VENDOR_SHEETS = cfg.VENDOR_SHEETS || [];
  const CONTACTS_SHEET = cfg.CONTACTS_SHEET || '업체 전화번호';

  const p2pState = {
    items: [],
    vendorSummaries: [], // { sheetName, unpaidFromSheet, unpaidCalculated, totalAmount, totalCount, orderingCount }
    contacts: [],
    orderFilter: 'ordering', // 'ordering' | 'unpaid_delivered' | 'all_unpaid'
    purchaseView: 'list', // 'list' | 'frequency'
  };

  let cbCounter = 0;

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
    if (cell.v === null || cell.v === undefined) return '';
    return cell.v;
  }

  function cellText(row, idx) {
    if (!row || !row.c || !row.c[idx]) return '';
    const cell = row.c[idx];
    if (cell.f !== undefined && cell.f !== null && String(cell.f).trim() !== '') {
      return String(cell.f).trim();
    }
    if (cell.v === null || cell.v === undefined) return '';
    return String(cell.v).trim();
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
        const y = m[1];
        const mo = String(Number(m[2]) + 1).padStart(2, '0');
        const d = String(Number(m[3])).padStart(2, '0');
        return `${y}-${mo}-${d}`;
      }
    }
    const raw = String(formatted || val).trim();
    if (/^\d{8}$/.test(raw)) {
      return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
    }
    if (/^\d{6}$/.test(raw)) {
      return `20${raw.slice(0, 2)}-${raw.slice(2, 4)}-${raw.slice(4, 6)}`;
    }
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
    let unpaidFromSheet = null;
    const items = [];

    // Check first 3 rows for "미수금 현황 (실시간)" in col B (idx 1) and value in col C (idx 2)
    for (let i = 0; i < Math.min(4, rows.length); i++) {
      const bText = cellText(rows[i], 1);
      if (bText.includes('미수금 현황')) {
        unpaidFromSheet = parseNumber(cellVal(rows[i], 2));
      }
    }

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
      if (!totalPrice && priceNoVat > 0) {
        totalPrice = Math.round(priceNoVat * 1.1 * qty);
      }

      const purchaser = cellText(r, 8);
      const orderDate = formatDateStr(cellVal(r, 9), cellText(r, 9));
      const vendor = cellText(r, 10) || sheetName;
      const recipient = cellText(r, 12);
      const deliveryDate = formatDateStr(cellVal(r, 13), cellText(r, 13));
      const paymentDate = formatDateStr(cellVal(r, 14), cellText(r, 14));
      const note = cellText(r, 15);

      // Skip rows that have neither orderDate nor price nor purchaser (likely notes/dividers)
      if (!orderDate && !totalPrice && !purchaser) continue;

      let status = 'paid';
      if (orderDate && !deliveryDate) {
        status = 'ordering';
      } else if (!paymentDate && totalPrice > 0) {
        status = 'unpaid';
      } else if (!paymentDate) {
        status = 'unpaid';
      }

      items.push({
        sheetName,
        vendor,
        item,
        brand,
        catalog,
        sizeUnit,
        qty,
        qtyRaw: qtyRaw || String(qty),
        totalPrice,
        purchaser,
        orderDate,
        recipient,
        deliveryDate,
        paymentDate,
        note,
        status,
      });
    }

    const unpaidCalculated = items
      .filter((x) => !x.paymentDate && x.totalPrice > 0)
      .reduce((sum, x) => sum + x.totalPrice, 0);

    const totalAmount = items.reduce((sum, x) => sum + x.totalPrice, 0);
    const orderingCount = items.filter((x) => x.status === 'ordering').length;

    return {
      items,
      summary: {
        sheetName,
        unpaid: unpaidFromSheet !== null ? unpaidFromSheet : unpaidCalculated,
        unpaidCalculated,
        totalAmount,
        totalCount: items.length,
        orderingCount,
      },
    };
  }

  function parseContactsSheet(table) {
    const rows = (table && table.rows) || [];
    const contacts = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const name = cellText(r, 0);
      if (!name || name === '업체명') continue;
      contacts.push({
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

  function statusPillHtml(status) {
    if (status === 'ordering') return '<span class="pill pill-ordering">입고 대기</span>';
    if (status === 'unpaid') return '<span class="pill pill-unpaid">미결제</span>';
    return '<span class="pill pill-paid">결제 완료</span>';
  }

  function populateVendorSelects() {
    const options =
      '<option value="all">전체 업체</option>' +
      VENDOR_SHEETS.map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join('');
    document.getElementById('ordersVendorFilter').innerHTML = options;
    document.getElementById('purchasesVendorFilter').innerHTML = options;
  }

  function renderDashboard() {
    const totalUnpaid = p2pState.vendorSummaries.reduce((s, v) => s + (v.unpaid || 0), 0);
    const orderingItems = p2pState.items.filter((x) => x.status === 'ordering');
    const unpaidItems = p2pState.items.filter((x) => !x.paymentDate && x.totalPrice > 0);
    const totalAmount = p2pState.items.reduce((s, x) => s + x.totalPrice, 0);

    document.getElementById('kpiUnpaidTotal').textContent = formatWon(totalUnpaid);
    document.getElementById('kpiUnpaidSub').textContent = `미수금 보유 업체 ${
      p2pState.vendorSummaries.filter((v) => v.unpaid > 0).length
    }곳`;

    document.getElementById('kpiOrderingCount').textContent = `${orderingItems.length}건`;
    document.getElementById('kpiOrderingSub').textContent = `주문 중 합계 ${formatWon(
      orderingItems.reduce((s, x) => s + x.totalPrice, 0)
    )}`;

    document.getElementById('kpiUnpaidCount').textContent = `${unpaidItems.length}건`;
    document.getElementById('kpiTotalPurchases').textContent = `${p2pState.items.length.toLocaleString()}건`;
    document.getElementById('kpiTotalAmountSub').textContent = `누적 총액 ${formatWon(totalAmount)}`;

    // Vendor unpaid list sorted descending
    const sortedVendors = [...p2pState.vendorSummaries].sort((a, b) => b.unpaid - a.unpaid);
    const maxUnpaid = Math.max(1, ...sortedVendors.map((v) => v.unpaid));
    const listEl = document.getElementById('vendorUnpaidList');

    listEl.innerHTML = sortedVendors
      .map((v) => {
        const pct = Math.min(100, Math.round((v.unpaid / maxUnpaid) * 100));
        return `
          <div class="unpaid-row" data-vendor="${escapeHtml(v.sheetName)}">
            <div class="unpaid-row-top">
              <span class="unpaid-vendor">${escapeHtml(v.sheetName)} <span style="font-weight:400; color:var(--text-light); font-size:12px;">(${v.totalCount}건 · 입고대기 ${v.orderingCount}건)</span></span>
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

    // Recent ordering items on dashboard
    const dashBody = document.getElementById('dashOrderingBody');
    const recentOrdering = [...orderingItems]
      .sort((a, b) => (b.orderDate || '').localeCompare(a.orderDate || ''))
      .slice(0, 12);

    if (recentOrdering.length === 0) {
      dashBody.innerHTML = '<tr><td colspan="5" class="empty-state">현재 입고 대기 중인 주문이 없습니다.</td></tr>';
    } else {
      dashBody.innerHTML = recentOrdering
        .map(
          (x) => `
          <tr>
            <td><strong>${escapeHtml(x.sheetName)}</strong></td>
            <td>${escapeHtml(x.item)}</td>
            <td>${escapeHtml(x.purchaser || '-')}</td>
            <td>${escapeHtml(x.orderDate || '-')}</td>
            <td class="num">${formatWon(x.totalPrice)}</td>
          </tr>
        `
        )
        .join('');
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

    let rows = p2pState.items.filter((x) => {
      if (p2pState.orderFilter === 'ordering') {
        if (x.status !== 'ordering') return false;
      } else if (p2pState.orderFilter === 'unpaid_delivered') {
        if (!(x.deliveryDate && !x.paymentDate)) return false;
      } else {
        if (x.paymentDate) return false;
      }
      if (vendor !== 'all' && x.sheetName !== vendor) return false;
      if (q) {
        const hay = `${x.sheetName} ${x.item} ${x.brand} ${x.catalog} ${x.purchaser} ${x.note}`.toLowerCase();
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
          <td><strong>${escapeHtml(x.sheetName)}</strong></td>
          <td>${escapeHtml(x.item)}</td>
          <td>${escapeHtml([x.catalog, x.sizeUnit].filter(Boolean).join(' / ') || '-')}</td>
          <td class="num">${escapeHtml(x.qtyRaw)}</td>
          <td class="num"><strong>${formatWon(x.totalPrice)}</strong></td>
          <td>${escapeHtml(x.purchaser || '-')}</td>
          <td>${escapeHtml(x.orderDate || '-')}</td>
          <td>${escapeHtml(x.deliveryDate || '-')}</td>
          <td>${escapeHtml(x.note || '')}</td>
        </tr>
      `
      )
      .join('');
  }

  function renderPurchases() {
    const vendor = document.getElementById('purchasesVendorFilter').value;
    const status = document.getElementById('purchasesStatusFilter').value;
    const q = document.getElementById('purchasesSearch').value.trim().toLowerCase();

    const filtered = p2pState.items.filter((x) => {
      if (vendor !== 'all' && x.sheetName !== vendor) return false;
      if (status !== 'all' && x.status !== status) return false;
      if (q) {
        const hay = `${x.sheetName} ${x.item} ${x.brand} ${x.catalog} ${x.purchaser} ${x.note}`.toLowerCase();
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
        tbody.innerHTML = '<tr><td colspan="10" class="empty-state">조건에 맞는 구매 내역이 없습니다.</td></tr>';
        return;
      }
      tbody.innerHTML = sorted
        .slice(0, 300)
        .map(
          (x) => `
          <tr>
            <td>${statusPillHtml(x.status)}</td>
            <td><strong>${escapeHtml(x.sheetName)}</strong></td>
            <td>${escapeHtml(x.item)}</td>
            <td>${escapeHtml([x.brand, x.catalog].filter(Boolean).join(' / ') || '-')}</td>
            <td class="num">${escapeHtml(x.qtyRaw)}</td>
            <td class="num">${formatWon(x.totalPrice)}</td>
            <td>${escapeHtml(x.purchaser || '-')}</td>
            <td>${escapeHtml(x.orderDate || '-')}</td>
            <td>${escapeHtml(x.deliveryDate || '-')}</td>
            <td>${escapeHtml(x.paymentDate || '-')}</td>
          </tr>
        `
        )
        .join('');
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
        entry.vendorCounts[x.sheetName] = (entry.vendorCounts[x.sheetName] || 0) + 1;
        if (x.orderDate && x.orderDate > entry.lastOrderDate) {
          entry.lastOrderDate = x.orderDate;
        }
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
              <div><strong>전화:</strong> ${
                c.phone ? `<a href="tel:${escapeHtml(c.phone)}">${escapeHtml(c.phone)}</a>` : '-'
              }</div>
              <div><strong>이메일:</strong> ${
                c.email ? `<a href="mailto:${escapeHtml(c.email)}">${escapeHtml(c.email)}</a>` : '-'
              }</div>
              <div><strong>주문 방법:</strong> ${escapeHtml(c.method || '-')}</div>
              <div><strong>주 주문내역:</strong> ${escapeHtml(c.mainItems || '-')}</div>
            </div>
            ${
              matched
                ? `<div class="contact-footer">
                    <span>누적 ${matched.totalCount}건</span>
                    <span>입고대기 ${matched.orderingCount}건</span>
                  </div>`
                : ''
            }
          </div>
        `;
      })
      .join('');
  }

  async function loadAllSheets() {
    const statusEl = document.getElementById('sheetSyncStatus');
    const syncBtn = document.getElementById('btnSyncSheets');
    statusEl.textContent = 'Google 스프레드시트 동기화 중...';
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

      p2pState.items = [];
      p2pState.vendorSummaries = [];

      for (const { name, table } of vendorTables) {
        if (!table) continue;
        const parsed = parseVendorSheet(name, table);
        p2pState.items.push(...parsed.items);
        p2pState.vendorSummaries.push(parsed.summary);
      }

      p2pState.contacts = contactsTable ? parseContactsSheet(contactsTable) : [];

      populateVendorSelects();
      renderDashboard();
      renderOrders();
      renderPurchases();
      renderContacts();

      statusEl.textContent = `스프레드시트 실시간 연동됨 · 마지막 동기화 ${new Date().toLocaleTimeString('ko-KR')}`;
    } catch (err) {
      console.error(err);
      statusEl.textContent = '스프레드시트 동기화 실패 (새로고침을 눌러 다시 시도하세요)';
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

  // Event bindings
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.getElementById('btnSyncSheets').addEventListener('click', loadAllSheets);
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

  // Initial load
  loadAllSheets();
})();
