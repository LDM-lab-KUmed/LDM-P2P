/**
 * LDM LAB P2P (구매·결제 관리) Google 스프레드시트 양방향 연동 웹 앱
 *
 * [설치 방법 — 1회만 설정하면 랩 전체가 로그인 없이 사용 가능]
 * 1. LDM LAB 구매·결제 Google 스프레드시트에서 상단 메뉴 [확장 프로그램] -> [Apps Script] 클릭
 * 2. 기존 코드를 지우고 이 파일(apps-script/p2p-sync.gs) 전체 내용을 붙여넣은 뒤 저장 (Ctrl+S)
 * 3. 우측 상단 [배포] -> [새 배포] 클릭
 *    - 유형 선택: [웹 앱]
 *    - 다음 사용자 권한으로 실행: [나]
 *    - 액세스 권한이 있는 사용자: [모든 사용자]
 * 4. [배포] 클릭 후 권한 승인 -> 생성된 웹 앱 URL (https://script.google.com/macros/s/.../exec) 복사
 * 5. 웹사이트 상단 [시트 연동 설정] 버튼에 URL을 붙여넣고 [연결 테스트] -> [저장] 클릭
 *    (또는 저장소의 config.js -> SYNC_WEBHOOK_URL 에 넣으면 모든 랩원 브라우저에 자동 적용됩니다)
 */

const DEFAULT_SPREADSHEET_ID = '1JcnjUnHdWoy7ZzBRZmgku9boFxIco9WbSWKSQxy4GD8';
const FALLBACK_VENDOR_SHEET = '기타업체';
const CONTACTS_SHEET_NAME = '업체 전화번호';
const STOCKS_SHEET_NAME = '선결제스톡';

function getTargetSpreadsheet_() {
  try {
    const active = SpreadsheetApp.getActiveSpreadsheet();
    if (active) return active;
  } catch (e) {}
  return SpreadsheetApp.openById(DEFAULT_SPREADSHEET_ID);
}

function jsonOutput_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON
  );
}

function doGet(e) {
  const ss = getTargetSpreadsheet_();
  return jsonOutput_({
    ok: true,
    service: 'LDM LAB P2P Sheet Sync',
    spreadsheetName: ss.getName(),
    sheetCount: ss.getSheets().length,
    sheets: ss.getSheets().map(function (s) {
      return s.getName();
    }),
  });
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
    const raw = (e && e.postData && e.postData.contents) || '{}';
    const payload = JSON.parse(raw);
    const action = payload.action || 'ping';
    const ss = getTargetSpreadsheet_();

    if (action === 'ping') {
      return jsonOutput_({
        ok: true,
        spreadsheetName: ss.getName(),
        sheetCount: ss.getSheets().length,
      });
    }

    if (action === 'upsert_order') {
      const res = upsertOrderRow_(ss, payload.order || {});
      return jsonOutput_({ ok: true, result: res });
    }

    if (action === 'upsert_stock') {
      const res = upsertStockRow_(ss, payload.stock || {});
      return jsonOutput_({ ok: true, result: res });
    }

    if (action === 'append_contact') {
      const res = appendContactRow_(ss, payload.contact || {});
      return jsonOutput_({ ok: true, result: res });
    }

    if (action === 'sync_batch') {
      const orders = Array.isArray(payload.orders) ? payload.orders : [];
      const stocks = Array.isArray(payload.stocks) ? payload.stocks : [];
      const contacts = Array.isArray(payload.contacts) ? payload.contacts : [];

      const orderResults = orders.map(function (o) {
        return upsertOrderRow_(ss, o);
      });
      const stockResults = stocks.map(function (s) {
        return upsertStockRow_(ss, s);
      });
      const contactResults = contacts.map(function (c) {
        return appendContactRow_(ss, c);
      });

      return jsonOutput_({
        ok: true,
        orderResults: orderResults,
        stockResults: stockResults,
        contactResults: contactResults,
      });
    }

    return jsonOutput_({ ok: false, error: '알 수 없는 action: ' + action });
  } catch (err) {
    return jsonOutput_({
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
  } finally {
    try {
      lock.releaseLock();
    } catch (e) {}
  }
}

function normalizeCompactDate_(dateStr) {
  const s = String(dateStr || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s.replace(/-/g, '');
  if (/^\d{8}$/.test(s)) return s;
  return s;
}

function resolveVendorSheet_(ss, vendorName, originSheet) {
  const candidates = [originSheet, vendorName].filter(Boolean);
  const allSheets = ss.getSheets();

  // 1. 정확히 일치하는 시트명 찾기
  for (var i = 0; i < candidates.length; i++) {
    var exact = ss.getSheetByName(String(candidates[i]).trim());
    if (exact) return exact;
  }

  // 2. 공백/(주) 제거 후 유사 시트명 찾기
  for (var j = 0; j < candidates.length; j++) {
    var cleanTarget = String(candidates[j]).replace(/\(주\)|\s+/g, '').toLowerCase();
    if (!cleanTarget) continue;
    for (var k = 0; k < allSheets.length; k++) {
      var name = allSheets[k].getName();
      if (name === CONTACTS_SHEET_NAME || name === STOCKS_SHEET_NAME) continue;
      var cleanSheet = name.replace(/\(주\)|\s+/g, '').toLowerCase();
      if (cleanSheet === cleanTarget) return allSheets[k];
    }
  }

  // 3. 전용 탭이 없는 업체는 기타업체 시트에 기록
  return ss.getSheetByName(FALLBACK_VENDOR_SHEET) || allSheets[0];
}

function lookupVendorPhone_(ss, vendorName) {
  const sheet = ss.getSheetByName(CONTACTS_SHEET_NAME);
  if (!sheet || !vendorName) return '';
  const cleanTarget = String(vendorName).replace(/\(주\)|\s+/g, '').toLowerCase();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return '';
  const values = sheet.getRange(1, 1, lastRow, 2).getDisplayValues();
  for (var i = 0; i < values.length; i++) {
    var name = String(values[i][0] || '').replace(/\(주\)|\s+/g, '').toLowerCase();
    if (name && (name.indexOf(cleanTarget) !== -1 || cleanTarget.indexOf(name) !== -1)) {
      return String(values[i][1] || '').trim();
    }
  }
  return '';
}

function findLastDataRow_(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return 1;
  // B(Item), J(Order date), P(Note) 기준으로 실제 데이터가 있는 마지막 행 탐색
  const values = sheet.getRange(1, 1, lastRow, 16).getDisplayValues();
  for (var r = values.length - 1; r >= 0; r--) {
    var item = String(values[r][1] || '').trim();
    var ordDate = String(values[r][9] || '').trim();
    var note = String(values[r][15] || '').trim();
    if (item || ordDate || note) {
      return r + 1; // 1-based row number
    }
  }
  return 1;
}

function findMatchingOrderRow_(sheet, order) {
  const lastRow = findLastDataRow_(sheet);
  if (lastRow < 2) return -1;

  // 1. 이전에 웹에서 저장해 둔 정확한 행 번호(sheetRowNumber) 검증
  const targetItem = String(order.item || '').trim().toLowerCase();
  if (order.sheetRowNumber && order.sheetRowNumber >= 2 && order.sheetRowNumber <= lastRow) {
    const checkVal = String(sheet.getRange(order.sheetRowNumber, 2).getDisplayValue() || '')
      .trim()
      .toLowerCase();
    if (checkVal === targetItem) {
      return order.sheetRowNumber;
    }
  }

  // 2. 기존 시트에서 불러온 항목의 경우 (Item + OrderDate + TotalPrice) 일치 행 탐색
  const targetOrd = normalizeCompactDate_(order.orderDate);
  const targetTotal = Math.round(Number(order.totalPrice) || 0);
  const values = sheet.getRange(2, 1, lastRow - 1, 16).getValues();
  const display = sheet.getRange(2, 1, lastRow - 1, 16).getDisplayValues();

  for (var i = values.length - 1; i >= 0; i--) {
    var rowItem = String(display[i][1] || '').trim().toLowerCase();
    if (rowItem !== targetItem) continue;

    var rowOrdRaw = display[i][9];
    var rowOrd = normalizeCompactDate_(rowOrdRaw).replace(/[^0-9]/g, '');
    var rowTotalNum = Math.round(
      Number(String(values[i][7] || display[i][7] || '0').replace(/[^0-9.-]/g, '')) || 0
    );

    var dateMatches = !targetOrd || !rowOrd || rowOrd === targetOrd;
    var totalMatches = !targetTotal || !rowTotalNum || Math.abs(rowTotalNum - targetTotal) <= 10;
    if (dateMatches && totalMatches) {
      return i + 2; // 1-based row number
    }
  }
  return -1;
}

function buildOrderNote_(order) {
  var baseNote = String(order.note || '').trim();
  var total = Math.round(Number(order.totalPrice) || 0);
  var paid = Math.round(Number(order.paidAmount) || 0);
  if (paid > 0 && paid < total) {
    var rem = Math.max(0, total - paid);
    var tag = '부분결제 ' + paid.toLocaleString('ko-KR') + '원 (잔액 ' + rem.toLocaleString('ko-KR') + '원)';
    // 기존 자동 부분결제 태그가 있으면 교체
    baseNote = baseNote.replace(/\s*\|\s*부분결제\s*[\d,]+원\s*\(잔액\s*[\d,]+원\)/g, '').trim();
    baseNote = baseNote.replace(/^부분결제\s*[\d,]+원\s*\(잔액\s*[\d,]+원\)\s*/g, '').trim();
    return baseNote ? baseNote + ' | ' + tag : tag;
  }
  return baseNote;
}

function upsertOrderRow_(ss, order) {
  const sheet = resolveVendorSheet_(ss, order.vendor || order.category, order.originSheet);
  const sheetName = sheet.getName();
  const existingRow = findMatchingOrderRow_(sheet, order);

  const deliveryDateStr = normalizeCompactDate_(order.deliveryDate);
  const paymentDateStr = normalizeCompactDate_(order.paymentDate);
  const finalNote = buildOrderNote_(order);

  if (existingRow > 0) {
    // 기존 행의 입고일(N), 결제일(O), 비고(P), 수령인(M)만 안전하게 업데이트
    if (order.recipient) sheet.getRange(existingRow, 13).setValue(order.recipient);
    if (deliveryDateStr) sheet.getRange(existingRow, 14).setValue(deliveryDateStr);
    if (paymentDateStr) sheet.getRange(existingRow, 15).setValue(paymentDateStr);
    if (finalNote) sheet.getRange(existingRow, 16).setValue(finalNote);

    return {
      id: order.id,
      action: 'updated',
      sheetName: sheetName,
      rowNumber: existingRow,
    };
  }

  // 신규 주문 행 추가 (A~P 16개 열 구조 정확히 맞춤)
  const targetRow = findLastDataRow_(sheet) + 1;
  const phone = lookupVendorPhone_(ss, order.vendor || sheetName);
  const qty = Number(order.qty) || 1;
  const priceNoVat = Number(order.priceNoVat) || 0;
  const totalPrice = Number(order.totalPrice) || Math.round(priceNoVat * 1.1 * qty);

  const rowValues = [
    '', // A: No
    String(order.item || ''), // B: Item
    String(order.brand || ''), // C: Brand
    String(order.catalog || ''), // D: catalogue#
    String(order.sizeUnit || ''), // E: Size & Unit
    qty, // F: order Quantity
    priceNoVat, // G: Price (won) -VAT
    totalPrice, // H: Total price
    String(order.purchaser || ''), // I: Purchaser
    normalizeCompactDate_(order.orderDate), // J: Order date (YYYYMMDD)
    String(order.vendor || sheetName), // K: Vendor
    phone, // L: Vendor telephone
    String(order.recipient || ''), // M: Recipient
    deliveryDateStr, // N: Delivery date
    paymentDateStr, // O: Payment date
    finalNote, // P: Note
  ];

  sheet.getRange(targetRow, 1, 1, 16).setValues([rowValues]);
  return {
    id: order.id,
    action: 'appended',
    sheetName: sheetName,
    rowNumber: targetRow,
  };
}

function upsertStockRow_(ss, stock) {
  var sheet = ss.getSheetByName(STOCKS_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(STOCKS_SHEET_NAME);
    sheet.getRange(1, 1, 1, 13).setValues([
      [
        'ID',
        '상태',
        '업체',
        '품목',
        '브랜드',
        'Cat#',
        '규격',
        '총수량',
        '잔여수량',
        '단위',
        '선결제금액',
        '선결제일',
        '비고/최근이력',
      ],
    ]);
    sheet.setFrozenRows(1);
  }

  const stockId = String(stock.id || '');
  const statusLabel = Number(stock.remainingQty) > 0 ? '보유 중' : '소진 완료';
  const histStr = Array.isArray(stock.history)
    ? stock.history
        .slice(-5)
        .map(function (h) {
          return h.date + ' -' + h.qty + (stock.unit || '개') + (h.recipient ? '(' + h.recipient + ')' : '');
        })
        .join('; ')
    : '';
  const noteWithHist = [stock.note || '', histStr ? '[수령이력] ' + histStr : '']
    .filter(Boolean)
    .join(' | ');

  const rowValues = [
    stockId,
    statusLabel,
    String(stock.vendor || ''),
    String(stock.item || ''),
    String(stock.brand || ''),
    String(stock.catalog || ''),
    String(stock.sizeUnit || ''),
    Number(stock.totalQty) || 1,
    Number(stock.remainingQty) || 0,
    String(stock.unit || '개'),
    Number(stock.prepaidAmount) || 0,
    String(stock.prepaidDate || ''),
    noteWithHist,
  ];

  const lastRow = sheet.getLastRow();
  if (lastRow >= 2 && stockId) {
    const ids = sheet.getRange(2, 1, lastRow - 1, 1).getDisplayValues();
    for (var i = 0; i < ids.length; i++) {
      if (String(ids[i][0] || '').trim() === stockId) {
        sheet.getRange(i + 2, 1, 1, 13).setValues([rowValues]);
        return { id: stockId, action: 'updated', sheetName: STOCKS_SHEET_NAME, rowNumber: i + 2 };
      }
    }
  }

  const nextRow = Math.max(2, lastRow + 1);
  sheet.getRange(nextRow, 1, 1, 13).setValues([rowValues]);
  return { id: stockId, action: 'appended', sheetName: STOCKS_SHEET_NAME, rowNumber: nextRow };
}

function appendContactRow_(ss, contact) {
  const sheet = ss.getSheetByName(CONTACTS_SHEET_NAME);
  if (!sheet) return { id: contact.id, action: 'skipped', reason: '시트 없음' };

  const targetVendor = String(contact.vendor || '').trim();
  if (!targetVendor) return { id: contact.id, action: 'skipped' };

  const lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    const existing = sheet.getRange(2, 1, lastRow - 1, 1).getDisplayValues();
    for (var i = 0; i < existing.length; i++) {
      if (String(existing[i][0] || '').trim().toLowerCase() === targetVendor.toLowerCase()) {
        return { id: contact.id, action: 'exists', sheetName: CONTACTS_SHEET_NAME, rowNumber: i + 2 };
      }
    }
  }

  const nextRow = Math.max(2, lastRow + 1);
  sheet.getRange(nextRow, 1, 1, 6).setValues([
    [
      targetVendor,
      String(contact.phone || ''),
      String(contact.email || ''),
      String(contact.rep || ''),
      String(contact.method || ''),
      String(contact.mainItems || ''),
    ],
  ]);
  return { id: contact.id, action: 'appended', sheetName: CONTACTS_SHEET_NAME, rowNumber: nextRow };
}
