/**
 * Sổ Tay Hán Ngữ — Google Apps Script Backend (PWA + Google Sheets)
 *
 * Bảo mật:
 * - Không lưu bất kỳ API key hay token nào trong file code này.
 * - Cấu hình toàn bộ bí mật trong: Project Settings -> Script Properties:
 *   + APP_TOKEN         (bắt buộc): Mã bảo mật tự đặt để khóa đọc/ghi Sheet và proxy AI
 *   + GEMINI_API_KEY    (tùy chọn): API Key Google Gemini cho tính năng ✨ AI
 *   + GEMINI_MODEL      (tùy chọn): Mặc định 'gemini-2.0-flash'
 *   + DEEPSEEK_API_KEY  (tùy chọn): API Key DeepSeek cho tính năng ✨ AI
 *   + DEEPSEEK_MODEL    (tùy chọn): Mặc định 'deepseek-chat'
 *
 * Deploy Web App:
 * - Execute as: Me
 * - Who has access: Anyone (bắt buộc để PWA trên trình duyệt gọi được; mọi request dữ liệu/AI đều bị chặn bởi APP_TOKEN)
 */

const SHEET_SCHEMA = {
  words: ['id', 'hanzi', 'pinyin', 'meaning', 'mnemonic', 'example', 'level', 'interval', 'nextReview', 'createdAt', 'updatedAt'],
  checkins: ['date'],
  journals: ['id', 'hanzi', 'pinyin', 'note', 'date', 'updatedAt'],
  writeSrs: ['wordId', 'level', 'interval', 'nextReview', 'mistakes', 'updatedAt'],
  _meta: ['key', 'value', 'updatedAt']
};

const SHEET_ORDER = ['words', 'checkins', 'journals', 'writeSrs', '_meta'];
const VALID_LEVELS = { new: true, learning: true, mastered: true };
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TOMBSTONE_TTL_MS = 90 * 86400000;
const LOCK_TIMEOUT_MS = 15000;
const MAX_AI_PROMPT_LEN = 12000;

// ============================================================
// 1. HTTP ENTRYPOINTS
// ============================================================

/**
 * doGet chỉ trả thông tin trạng thái tối thiểu, TUYỆT ĐỐI KHÔNG trả dữ liệu người dùng.
 */
function doGet() {
  return jsonResponse_({
    ok: true,
    service: 'so-tay-han-ngu-gas',
    version: 3
  });
}

/**
 * doPost nhận body JSON gửi với Content-Type: text/plain;charset=utf-8 để tránh CORS preflight.
 * Mọi action đều bắt buộc vượt qua xác thực APP_TOKEN (so sánh constant-time).
 */
function doPost(e) {
  let lock = null;
  let lockAcquired = false;

  try {
    const rawBody = e && e.postData && typeof e.postData.contents === 'string'
      ? e.postData.contents
      : '';
    if (!rawBody) {
      return errorResponse_('BAD_REQUEST', 'Thiếu nội dung yêu cầu.');
    }

    let body;
    try {
      body = JSON.parse(rawBody);
    } catch (parseErr) {
      return errorResponse_('BAD_REQUEST', 'Dữ liệu JSON không hợp lệ.');
    }

    const action = String(body.action || '').trim();
    const token = String(body.token || '');
    const payload = (body.payload && typeof body.payload === 'object') ? body.payload : {};

    // Xác thực mã bảo mật APP_TOKEN trước mọi thao tác
    verifyAppToken_(token);
    const props = getConfig_();
    const aiProviders = {
      gemini: Boolean(props.geminiApiKey),
      deepseek: Boolean(props.deepseekApiKey)
    };

    if (action === 'ping') {
      return jsonResponse_({
        ok: true,
        aiProviders: aiProviders,
        serverTime: Date.now()
      });
    }

    if (action === 'ai') {
      const aiResult = handleAiProxy_(payload, props);
      return jsonResponse_({
        ok: true,
        text: aiResult.text,
        providerUsed: aiResult.providerUsed,
        aiProviders: aiProviders
      });
    }

    if (action === 'pull' || action === 'sync') {
      lock = LockService.getScriptLock();
      lockAcquired = lock.tryLock(LOCK_TIMEOUT_MS);
      if (!lockAcquired) {
        return errorResponse_('LOCK_TIMEOUT', 'Hệ thống đang bận đồng bộ, vui lòng thử lại sau vài giây.');
      }

      const ss = SpreadsheetApp.getActiveSpreadsheet();
      ensureSheetStructure_(ss);
      const now = Date.now();
      const loaded = readServerState_(ss, now);

      if (action === 'pull') {
        if (loaded.sheetNormalized) {
          writeServerState_(ss, loaded.data, loaded.meta, now);
        }
        return jsonResponse_({
          ok: true,
          data: loaded.data,
          meta: publicMeta_(loaded.meta),
          sheetNormalized: loaded.sheetNormalized,
          aiProviders: aiProviders
        });
      }

      // action === 'sync'
      const clientData = normalizeClientData_(payload.data || {}, now);
      const merged = mergeStates_(loaded.data, clientData, loaded.meta, now);
      writeServerState_(ss, merged.data, merged.meta, now);

      return jsonResponse_({
        ok: true,
        data: merged.data,
        meta: publicMeta_(merged.meta),
        aiProviders: aiProviders
      });
    }

    if (action === 'delta') {
      lock = LockService.getScriptLock();
      lockAcquired = lock.tryLock(LOCK_TIMEOUT_MS);
      if (!lockAcquired) {
        return errorResponse_('LOCK_TIMEOUT', 'Hệ thống đang bận đồng bộ, vui lòng thử lại sau vài giây.');
      }

      const ss = SpreadsheetApp.getActiveSpreadsheet();
      ensureSheetStructure_(ss);
      const now = Date.now();
      const result = applyDeltaToSheet_(ss, payload || {}, now);

      return jsonResponse_({
        ok: true,
        applied: result.applied,
        meta: result.meta,
        aiProviders: aiProviders
      });
    }

    return errorResponse_('UNKNOWN_ACTION', 'Hành động không được hỗ trợ.');
  } catch (err) {
    const code = (err && err.appCode) ? String(err.appCode) : 'INTERNAL_ERROR';
    const message = (err && err.publicMessage) ? String(err.publicMessage) : 'Đã xảy ra lỗi phía máy chủ.';
    return errorResponse_(code, message);
  } finally {
    if (lock && lockAcquired) {
      try {
        lock.releaseLock();
      } catch (releaseErr) {
        // Ignore release errors
      }
    }
  }
}

/**
 * Hàm tiện ích để bạn bấm "Run" trong Apps Script Editor kiểm tra cấu hình.
 * Chỉ log trạng thái Có/Không, tuyệt đối không log giá trị bí mật.
 */
function testSetupCheck() {
  const sp = PropertiesService.getScriptProperties();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  ensureSheetStructure_(ss);

  const report = {
    spreadsheetName: ss.getName(),
    tabsReady: SHEET_ORDER.every(function (name) { return Boolean(ss.getSheetByName(name)); }),
    hasAppToken: Boolean((sp.getProperty('APP_TOKEN') || '').trim()),
    hasGeminiKey: Boolean((sp.getProperty('GEMINI_API_KEY') || '').trim()),
    hasDeepseekKey: Boolean((sp.getProperty('DEEPSEEK_API_KEY') || '').trim())
  };
  Logger.log(JSON.stringify(report, null, 2));
  return report;
}

// ============================================================
// 2. CONFIGURATION & APP_TOKEN VERIFICATION
// ============================================================

function getConfig_() {
  const sp = PropertiesService.getScriptProperties();
  return {
    appToken: String(sp.getProperty('APP_TOKEN') || '').trim(),
    geminiApiKey: String(sp.getProperty('GEMINI_API_KEY') || '').trim(),
    geminiModel: String(sp.getProperty('GEMINI_MODEL') || 'gemini-2.0-flash').trim(),
    deepseekApiKey: String(sp.getProperty('DEEPSEEK_API_KEY') || '').trim(),
    deepseekModel: String(sp.getProperty('DEEPSEEK_MODEL') || 'deepseek-chat').trim()
  };
}

function makeAppError_(code, publicMessage) {
  const err = new Error(publicMessage);
  err.appCode = code;
  err.publicMessage = publicMessage;
  return err;
}

function constantTimeEqual_(a, b) {
  const strA = String(a || '');
  const strB = String(b || '');
  if (strA.length !== strB.length) return false;
  let diff = 0;
  for (let i = 0; i < strA.length; i++) {
    diff |= strA.charCodeAt(i) ^ strB.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Xác thực mã bảo mật APP_TOKEN lưu trong Script Properties (so sánh constant-time).
 */
function verifyAppToken_(token) {
  const config = getConfig_();
  if (!config.appToken) {
    throw makeAppError_(
      'SERVER_NOT_CONFIGURED',
      'Apps Script chưa cấu hình APP_TOKEN trong Script Properties.'
    );
  }

  const provided = String(token || '').trim();
  if (!provided || !constantTimeEqual_(provided, config.appToken)) {
    throw makeAppError_('UNAUTHORIZED', 'Mã bảo mật APP_TOKEN không đúng.');
  }

  return { ok: true };
}

// ============================================================
// 3. GOOGLE SHEETS STRUCTURE, READ, NORMALIZE & WRITE
// ============================================================

function ensureSheetStructure_(ss) {
  for (let i = 0; i < SHEET_ORDER.length; i++) {
    const name = SHEET_ORDER[i];
    const headers = SHEET_SCHEMA[name];
    let sheet = ss.getSheetByName(name);
    if (!sheet) {
      sheet = ss.insertSheet(name);
    }
    const lastCol = Math.max(sheet.getLastColumn(), headers.length);
    const existing = sheet.getLastRow() >= 1
      ? sheet.getRange(1, 1, 1, lastCol).getValues()[0].slice(0, headers.length)
      : [];
    const headerMismatch = headers.some(function (h, idx) {
      return String(existing[idx] || '').trim() !== h;
    });
    if (headerMismatch) {
      sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
      if (typeof sheet.setFrozenRows === 'function') {
        sheet.setFrozenRows(1);
      }
    }
  }
}

function formatDateCell_(val, tz) {
  if (val === null || val === undefined || val === '') return '';
  if (val instanceof Date && !isNaN(val.getTime())) {
    return Utilities.formatDate(val, tz, 'yyyy-MM-dd');
  }
  const s = String(val).trim();
  if (DATE_RE.test(s)) return s;
  return '';
}

function parseTimestamp_(val, fallback) {
  if (val instanceof Date && !isNaN(val.getTime())) return val.getTime();
  const n = Number(val);
  if (isFinite(n) && n > 0) return Math.round(n);
  return fallback;
}

function sanitizeLevel_(lvl) {
  const s = String(lvl || '').trim().toLowerCase();
  if (VALID_LEVELS[s]) return s;
  if (s === 'đã thuộc' || s === 'da thuoc') return 'mastered';
  if (s === 'đang nhớ' || s === 'dang nho') return 'learning';
  return 'new';
}

function safeSheetText_(val) {
  const s = String(val === null || val === undefined ? '' : val);
  if (!s) return '';
  // Tiền tố dấu nháy đơn để Google Sheets không hiểu nhầm ngày tháng thành Date object hoặc chuỗi thành công thức
  if (DATE_RE.test(s) || /^[=+\-@]/.test(s)) {
    return "'" + s;
  }
  return s;
}

function simpleHash_(str) {
  const input = String(str || '');
  let h = 5381;
  for (let i = 0; i < input.length; i++) {
    h = ((h << 5) + h) ^ input.charCodeAt(i);
    h = h >>> 0;
  }
  return h.toString(16);
}

function wordContentHash_(w) {
  return simpleHash_([
    w.hanzi || '',
    w.pinyin || '',
    w.meaning || '',
    w.mnemonic || '',
    w.example || '',
    w.level || ''
  ].join('|'));
}

function journalContentHash_(j) {
  return simpleHash_([
    j.hanzi || '',
    j.pinyin || '',
    j.note || '',
    j.date || ''
  ].join('|'));
}

function emptyTombstones_() {
  return { words: {}, journals: {} };
}

function emptyRowHashes_() {
  return { words: {}, journals: {} };
}

function safeJsonParse_(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch (e) {
    return fallback;
  }
}

function readTableRows_(ss, sheetName) {
  const sheet = ss.getSheetByName(sheetName);
  const headers = SHEET_SCHEMA[sheetName];
  if (!sheet) return [];
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return [];
  const values = sheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
  return values.map(function (row) {
    const obj = {};
    for (let i = 0; i < headers.length; i++) {
      obj[headers[i]] = row[i];
    }
    return obj;
  });
}

function readServerState_(ss, now) {
  const tz = ss.getSpreadsheetTimeZone() || 'Asia/Ho_Chi_Minh';
  let sheetNormalized = false;

  // 1. Đọc _meta trước để lấy rowHashes & tombstones cũ
  const metaRows = readTableRows_(ss, '_meta');
  const metaMap = {};
  for (let i = 0; i < metaRows.length; i++) {
    const key = String(metaRows[i].key || '').trim();
    if (key) {
      metaMap[key] = metaRows[i].value;
    }
  }

  const prevRowHashes = safeJsonParse_(String(metaMap.rowHashes || ''), emptyRowHashes_());
  const prevWordHashes = (prevRowHashes.words && typeof prevRowHashes.words === 'object') ? prevRowHashes.words : {};
  const prevJournalHashes = (prevRowHashes.journals && typeof prevRowHashes.journals === 'object') ? prevRowHashes.journals : {};

  const rawTombstones = safeJsonParse_(String(metaMap.tombstones || ''), emptyTombstones_());
  const tombstones = {
    words: (rawTombstones.words && typeof rawTombstones.words === 'object') ? rawTombstones.words : {},
    journals: (rawTombstones.journals && typeof rawTombstones.journals === 'object') ? rawTombstones.journals : {}
  };

  // 2. Đọc & chuẩn hóa words
  const wordRows = readTableRows_(ss, 'words');
  const words = [];
  for (let i = 0; i < wordRows.length; i++) {
    const r = wordRows[i];
    const hanzi = String(r.hanzi || '').trim();
    let id = String(r.id || '').trim();
    if (!hanzi && !id) continue;
    if (!hanzi) continue;

    let isManualNew = false;
    if (!id) {
      id = 'w_sheet_' + Utilities.getUuid().slice(0, 8);
      isManualNew = true;
      sheetNormalized = true;
    }

    const word = {
      id: id,
      hanzi: hanzi,
      pinyin: String(r.pinyin || '').trim(),
      meaning: String(r.meaning || '').trim(),
      mnemonic: String(r.mnemonic || '').trim(),
      example: String(r.example || '').trim(),
      level: sanitizeLevel_(r.level),
      interval: Math.max(0, Number(r.interval) || 0),
      nextReview: parseTimestamp_(r.nextReview, now),
      createdAt: parseTimestamp_(r.createdAt, now),
      updatedAt: parseTimestamp_(r.updatedAt, 0)
    };

    if (isManualNew || !word.updatedAt) {
      word.updatedAt = now;
      sheetNormalized = true;
    } else if (prevWordHashes[id] && prevWordHashes[id] !== wordContentHash_(word)) {
      // Phát hiện người dùng sửa trực tiếp nội dung dòng này trên Google Sheet
      word.updatedAt = now;
      sheetNormalized = true;
    }

    words.push(word);
  }

  // 3. Đọc & chuẩn hóa checkins
  const checkinRows = readTableRows_(ss, 'checkins');
  const checkinSet = {};
  for (let i = 0; i < checkinRows.length; i++) {
    const d = formatDateCell_(checkinRows[i].date, tz);
    if (d) {
      checkinSet[d] = true;
    } else if (String(checkinRows[i].date || '').trim() !== '') {
      sheetNormalized = true;
    }
  }
  const checkins = Object.keys(checkinSet).sort();

  // 4. Đọc & chuẩn hóa journals
  const journalRows = readTableRows_(ss, 'journals');
  const journals = [];
  for (let i = 0; i < journalRows.length; i++) {
    const r = journalRows[i];
    const hanzi = String(r.hanzi || '').trim();
    let id = String(r.id || '').trim();
    if (!hanzi && !id) continue;
    if (!hanzi) continue;

    let isManualNew = false;
    if (!id) {
      id = 'j_sheet_' + Utilities.getUuid().slice(0, 8);
      isManualNew = true;
      sheetNormalized = true;
    }

    const formattedDate = formatDateCell_(r.date, tz) || Utilities.formatDate(new Date(now), tz, 'yyyy-MM-dd');
    const journal = {
      id: id,
      hanzi: hanzi,
      pinyin: String(r.pinyin || '').trim(),
      note: String(r.note || '').trim(),
      date: formattedDate,
      updatedAt: parseTimestamp_(r.updatedAt, 0)
    };

    if (isManualNew || !journal.updatedAt) {
      journal.updatedAt = now;
      sheetNormalized = true;
    } else if (prevJournalHashes[id] && prevJournalHashes[id] !== journalContentHash_(journal)) {
      journal.updatedAt = now;
      sheetNormalized = true;
    }

    journals.push(journal);
  }

  // 5. Đọc & chuẩn hóa writeSrs
  const writeSrsRows = readTableRows_(ss, 'writeSrs');
  const writeSrs = {};
  for (let i = 0; i < writeSrsRows.length; i++) {
    const r = writeSrsRows[i];
    const wordId = String(r.wordId || '').trim();
    if (!wordId) continue;
    writeSrs[wordId] = {
      level: sanitizeLevel_(r.level),
      interval: Math.max(0, Number(r.interval) || 0),
      nextReview: parseTimestamp_(r.nextReview, 0),
      mistakes: Math.max(0, Math.round(Number(r.mistakes) || 0)),
      updatedAt: parseTimestamp_(r.updatedAt, now)
    };
  }

  const meta = {
    revision: Math.max(0, Number(metaMap.revision) || 0),
    lastSyncedAt: parseTimestamp_(metaMap.lastSyncedAt, 0),
    tombstones: tombstones,
    rowHashes: computeRowHashes_(words, journals)
  };

  return {
    data: {
      words: words,
      checkins: checkins,
      journals: journals,
      writeSrs: writeSrs,
      tombstones: tombstones
    },
    meta: meta,
    sheetNormalized: sheetNormalized
  };
}

function computeRowHashes_(words, journals) {
  const hashes = emptyRowHashes_();
  for (let i = 0; i < words.length; i++) {
    hashes.words[words[i].id] = wordContentHash_(words[i]);
  }
  for (let i = 0; i < journals.length; i++) {
    hashes.journals[journals[i].id] = journalContentHash_(journals[i]);
  }
  return hashes;
}

function writeTable_(ss, sheetName, rows) {
  const sheet = ss.getSheetByName(sheetName);
  const headers = SHEET_SCHEMA[sheetName];
  const lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    sheet.getRange(2, 1, lastRow - 1, headers.length).clearContent();
  }
  if (rows.length > 0) {
    sheet.getRange(2, 1, rows.length, headers.length).setValues(rows);
  }
}

function writeServerState_(ss, data, meta, now) {
  const wordRows = data.words.map(function (w) {
    return [
      safeSheetText_(w.id),
      safeSheetText_(w.hanzi),
      safeSheetText_(w.pinyin),
      safeSheetText_(w.meaning),
      safeSheetText_(w.mnemonic),
      safeSheetText_(w.example),
      sanitizeLevel_(w.level),
      Math.max(0, Number(w.interval) || 0),
      Math.round(Number(w.nextReview) || 0),
      Math.round(Number(w.createdAt) || 0),
      Math.round(Number(w.updatedAt) || now)
    ];
  });

  const checkinRows = data.checkins.map(function (d) {
    return [safeSheetText_(d)];
  });

  const journalRows = data.journals.map(function (j) {
    return [
      safeSheetText_(j.id),
      safeSheetText_(j.hanzi),
      safeSheetText_(j.pinyin),
      safeSheetText_(j.note),
      safeSheetText_(j.date),
      Math.round(Number(j.updatedAt) || now)
    ];
  });

  const writeSrsIds = Object.keys(data.writeSrs).sort();
  const writeSrsRows = writeSrsIds.map(function (wordId) {
    const rec = data.writeSrs[wordId];
    return [
      safeSheetText_(wordId),
      sanitizeLevel_(rec.level),
      Math.max(0, Number(rec.interval) || 0),
      Math.round(Number(rec.nextReview) || 0),
      Math.max(0, Math.round(Number(rec.mistakes) || 0)),
      Math.round(Number(rec.updatedAt) || now)
    ];
  });

  const nextRevision = Math.max(0, Number(meta.revision) || 0) + 1;
  const nextRowHashes = computeRowHashes_(data.words, data.journals);
  const metaRows = [
    ['revision', nextRevision, now],
    ['lastSyncedAt', now, now],
    ['tombstones', JSON.stringify(data.tombstones || emptyTombstones_()), now],
    ['rowHashes', JSON.stringify(nextRowHashes), now]
  ];

  writeTable_(ss, 'words', wordRows);
  writeTable_(ss, 'checkins', checkinRows);
  writeTable_(ss, 'journals', journalRows);
  writeTable_(ss, 'writeSrs', writeSrsRows);
  writeTable_(ss, '_meta', metaRows);

  meta.revision = nextRevision;
  meta.lastSyncedAt = now;
  meta.rowHashes = nextRowHashes;
}

function publicMeta_(meta) {
  return {
    revision: meta.revision || 0,
    lastSyncedAt: meta.lastSyncedAt || 0
  };
}

// ============================================================
// 4. CLIENT NORMALIZATION & SMART MERGE (updatedAt + Tombstones)
// ============================================================

function normalizeClientData_(raw, now) {
  const input = (raw && typeof raw === 'object') ? raw : {};

  const words = Array.isArray(input.words) ? input.words
    .filter(function (w) { return w && typeof w === 'object' && String(w.id || '').trim() && String(w.hanzi || '').trim(); })
    .map(function (w) {
      const createdAt = parseTimestamp_(w.createdAt, now);
      return {
        id: String(w.id).trim(),
        hanzi: String(w.hanzi).trim(),
        pinyin: String(w.pinyin || '').trim(),
        meaning: String(w.meaning || '').trim(),
        mnemonic: String(w.mnemonic || '').trim(),
        example: String(w.example || '').trim(),
        level: sanitizeLevel_(w.level),
        interval: Math.max(0, Number(w.interval) || 0),
        nextReview: parseTimestamp_(w.nextReview, now),
        createdAt: createdAt,
        updatedAt: parseTimestamp_(w.updatedAt, createdAt)
      };
    }) : [];

  const checkins = Array.isArray(input.checkins) ? input.checkins
    .map(function (d) { return String(d || '').trim(); })
    .filter(function (d) { return DATE_RE.test(d); }) : [];

  const journals = Array.isArray(input.journals) ? input.journals
    .filter(function (j) { return j && typeof j === 'object' && String(j.id || '').trim() && String(j.hanzi || '').trim(); })
    .map(function (j) {
      const dateStr = DATE_RE.test(String(j.date || '').trim()) ? String(j.date).trim() : '';
      return {
        id: String(j.id).trim(),
        hanzi: String(j.hanzi).trim(),
        pinyin: String(j.pinyin || '').trim(),
        note: String(j.note || '').trim(),
        date: dateStr,
        updatedAt: parseTimestamp_(j.updatedAt, now)
      };
    }) : [];

  const writeSrs = {};
  if (input.writeSrs && typeof input.writeSrs === 'object') {
    const keys = Object.keys(input.writeSrs);
    for (let i = 0; i < keys.length; i++) {
      const wordId = String(keys[i] || '').trim();
      const rec = input.writeSrs[wordId];
      if (!wordId || !rec || typeof rec !== 'object') continue;
      writeSrs[wordId] = {
        level: sanitizeLevel_(rec.level),
        interval: Math.max(0, Number(rec.interval) || 0),
        nextReview: parseTimestamp_(rec.nextReview, 0),
        mistakes: Math.max(0, Math.round(Number(rec.mistakes) || 0)),
        updatedAt: parseTimestamp_(rec.updatedAt, now)
      };
    }
  }

  const rawTomb = (input.tombstones && typeof input.tombstones === 'object') ? input.tombstones : {};
  const tombstones = {
    words: (rawTomb.words && typeof rawTomb.words === 'object') ? rawTomb.words : {},
    journals: (rawTomb.journals && typeof rawTomb.journals === 'object') ? rawTomb.journals : {}
  };

  return {
    words: words,
    checkins: checkins,
    journals: journals,
    writeSrs: writeSrs,
    tombstones: tombstones
  };
}

function mergeTombstoneMap_(serverMap, clientMap, now) {
  const merged = {};
  const cutoff = now - TOMBSTONE_TTL_MS;
  const sources = [serverMap || {}, clientMap || {}];
  for (let s = 0; s < sources.length; s++) {
    const map = sources[s];
    const keys = Object.keys(map);
    for (let i = 0; i < keys.length; i++) {
      const id = String(keys[i] || '').trim();
      const ts = Number(map[id]) || 0;
      if (!id || ts <= cutoff) continue;
      if (!merged[id] || ts > merged[id]) {
        merged[id] = Math.round(ts);
      }
    }
  }
  return merged;
}

function mergeRecordList_(serverList, clientList, tombstoneMap) {
  const byId = {};
  for (let i = 0; i < serverList.length; i++) {
    const item = serverList[i];
    byId[item.id] = item;
  }
  for (let i = 0; i < clientList.length; i++) {
    const cItem = clientList[i];
    const sItem = byId[cItem.id];
    if (!sItem || cItem.updatedAt >= sItem.updatedAt) {
      byId[cItem.id] = cItem;
    }
  }

  const result = [];
  const ids = Object.keys(byId);
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const item = byId[id];
    const tombTs = Number(tombstoneMap[id]) || 0;
    if (tombTs > 0 && tombTs >= (Number(item.updatedAt) || 0)) {
      continue; // Đã bị xóa gần đây hơn lần cập nhật cuối
    }
    result.push(item);
  }
  return result;
}

function mergeStates_(serverData, clientData, serverMeta, now) {
  const tombstones = {
    words: mergeTombstoneMap_(serverData.tombstones && serverData.tombstones.words, clientData.tombstones && clientData.tombstones.words, now),
    journals: mergeTombstoneMap_(serverData.tombstones && serverData.tombstones.journals, clientData.tombstones && clientData.tombstones.journals, now)
  };

  const words = mergeRecordList_(serverData.words, clientData.words, tombstones.words)
    .sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });

  const journals = mergeRecordList_(serverData.journals, clientData.journals, tombstones.journals)
    .sort(function (a, b) {
      if (a.date !== b.date) return a.date < b.date ? 1 : -1;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });

  // Merge checkins (union unique sorted)
  const checkinSet = {};
  serverData.checkins.concat(clientData.checkins).forEach(function (d) {
    if (DATE_RE.test(d)) checkinSet[d] = true;
  });
  const checkins = Object.keys(checkinSet).sort();

  // Merge writeSrs (loại bỏ wordId đã bị xóa bằng tombstone)
  const writeSrs = {};
  const allWordIds = {};
  Object.keys(serverData.writeSrs).forEach(function (k) { allWordIds[k] = true; });
  Object.keys(clientData.writeSrs).forEach(function (k) { allWordIds[k] = true; });

  Object.keys(allWordIds).forEach(function (wordId) {
    const sRec = serverData.writeSrs[wordId];
    const cRec = clientData.writeSrs[wordId];
    let chosen = null;
    if (sRec && cRec) {
      chosen = cRec.updatedAt >= sRec.updatedAt ? cRec : sRec;
    } else {
      chosen = cRec || sRec;
    }
    if (!chosen) return;
    const tombTs = Number(tombstones.words[wordId]) || 0;
    if (tombTs > 0 && tombTs >= (Number(chosen.updatedAt) || 0)) {
      return;
    }
    writeSrs[wordId] = chosen;
  });

  return {
    data: {
      words: words,
      checkins: checkins,
      journals: journals,
      writeSrs: writeSrs,
      tombstones: tombstones
    },
    meta: {
      revision: serverMeta.revision || 0,
      lastSyncedAt: serverMeta.lastSyncedAt || 0,
      tombstones: tombstones,
      rowHashes: serverMeta.rowHashes || emptyRowHashes_()
    }
  };
}

// ============================================================
// 4.5. SMART DELTA SYNC (CHỈ CẬP NHẬT / THÊM / XÓA ĐÚNG DÒNG)
// ============================================================

function buildIdRowMap_(sheet) {
  const map = {};
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return map;
  const col = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  for (let i = 0; i < col.length; i++) {
    const id = String(col[i][0] || '').trim();
    if (id) {
      map[id] = i + 2; // 1-indexed sheet row
    }
  }
  return map;
}

function buildIdRowsMultiMap_(sheet) {
  const map = {};
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return map;
  const col = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  for (let i = 0; i < col.length; i++) {
    const id = String(col[i][0] || '').trim();
    if (!id) continue;
    if (!map[id]) map[id] = [];
    map[id].push(i + 2);
  }
  return map;
}

function normalizeDeltaWord_(w, now) {
  if (!w || typeof w !== 'object') return null;
  const id = String(w.id || '').trim();
  const hanzi = String(w.hanzi || '').trim();
  if (!id || !hanzi) return null;
  const createdAt = parseTimestamp_(w.createdAt, now);
  return {
    id: id,
    hanzi: hanzi,
    pinyin: String(w.pinyin || '').trim(),
    meaning: String(w.meaning || '').trim(),
    mnemonic: String(w.mnemonic || '').trim(),
    example: String(w.example || '').trim(),
    level: sanitizeLevel_(w.level),
    interval: Math.max(0, Number(w.interval) || 0),
    nextReview: parseTimestamp_(w.nextReview, now),
    createdAt: createdAt,
    updatedAt: parseTimestamp_(w.updatedAt, now)
  };
}

function normalizeDeltaJournal_(j, now, tz) {
  if (!j || typeof j !== 'object') return null;
  const id = String(j.id || '').trim();
  const hanzi = String(j.hanzi || '').trim();
  if (!id || !hanzi) return null;
  const rawDate = String(j.date || '').trim();
  const dateStr = DATE_RE.test(rawDate) ? rawDate : Utilities.formatDate(new Date(now), tz, 'yyyy-MM-dd');
  return {
    id: id,
    hanzi: hanzi,
    pinyin: String(j.pinyin || '').trim(),
    note: String(j.note || '').trim(),
    date: dateStr,
    updatedAt: parseTimestamp_(j.updatedAt, now)
  };
}

function formatWordRow_(w, now) {
  return [
    safeSheetText_(w.id),
    safeSheetText_(w.hanzi),
    safeSheetText_(w.pinyin),
    safeSheetText_(w.meaning),
    safeSheetText_(w.mnemonic),
    safeSheetText_(w.example),
    w.level,
    w.interval,
    Math.round(w.nextReview),
    Math.round(w.createdAt),
    Math.round(w.updatedAt || now)
  ];
}

function formatJournalRow_(j, now) {
  return [
    safeSheetText_(j.id),
    safeSheetText_(j.hanzi),
    safeSheetText_(j.pinyin),
    safeSheetText_(j.note),
    safeSheetText_(j.date),
    Math.round(j.updatedAt || now)
  ];
}

function formatWriteSrsRow_(wordId, rec, now) {
  return [
    safeSheetText_(wordId),
    sanitizeLevel_(rec.level),
    Math.max(0, Number(rec.interval) || 0),
    Math.round(parseTimestamp_(rec.nextReview, 0)),
    Math.max(0, Math.round(Number(rec.mistakes) || 0)),
    Math.round(parseTimestamp_(rec.updatedAt, now))
  ];
}

function upsertRowsById_(sheet, headersLen, items, getId, formatRow, now) {
  if (!items || items.length === 0) return { updated: 0, inserted: 0 };

  // Khử trùng lặp theo id trong chính batch (giữ bản cuối)
  const dedupedOrder = [];
  const dedupedMap = {};
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const id = getId(item);
    if (!id) continue;
    if (!(id in dedupedMap)) dedupedOrder.push(id);
    dedupedMap[id] = item;
  }

  const idMap = buildIdRowMap_(sheet);
  const toAppend = [];
  let updated = 0;

  for (let i = 0; i < dedupedOrder.length; i++) {
    const id = dedupedOrder[i];
    const item = dedupedMap[id];
    const rowValues = formatRow(item, now);
    const existingRow = idMap[id];
    if (existingRow) {
      sheet.getRange(existingRow, 1, 1, headersLen).setValues([rowValues]);
      updated++;
    } else {
      toAppend.push(rowValues);
    }
  }

  if (toAppend.length > 0) {
    const startRow = sheet.getLastRow() + 1;
    sheet.getRange(startRow, 1, toAppend.length, headersLen).setValues(toAppend);
  }
  return { updated: updated, inserted: toAppend.length };
}

function deleteRowsByIds_(sheet, ids) {
  if (!ids || ids.length === 0) return 0;
  const multiMap = buildIdRowsMultiMap_(sheet);
  const rowsToDelete = [];
  const seenRow = {};

  for (let i = 0; i < ids.length; i++) {
    const id = String(ids[i] || '').trim();
    const matchedRows = id ? multiMap[id] : null;
    if (!matchedRows) continue;
    for (let j = 0; j < matchedRows.length; j++) {
      const r = matchedRows[j];
      if (!seenRow[r]) {
        seenRow[r] = true;
        rowsToDelete.push(r);
      }
    }
  }

  // Xóa từ dưới lên để không bị lệch chỉ số dòng
  rowsToDelete.sort(function (a, b) { return b - a; });
  for (let i = 0; i < rowsToDelete.length; i++) {
    sheet.deleteRow(rowsToDelete[i]);
  }
  return rowsToDelete.length;
}

function appendUniqueCheckins_(sheet, dates, tz) {
  if (!dates || dates.length === 0) return 0;
  const existing = {};
  const lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    const vals = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (let i = 0; i < vals.length; i++) {
      const d = formatDateCell_(vals[i][0], tz);
      if (d) existing[d] = true;
    }
  }
  const toAppend = [];
  for (let i = 0; i < dates.length; i++) {
    const d = String(dates[i] || '').trim();
    if (DATE_RE.test(d) && !existing[d]) {
      existing[d] = true;
      toAppend.push([safeSheetText_(d)]);
    }
  }
  if (toAppend.length > 0) {
    sheet.getRange(sheet.getLastRow() + 1, 1, toAppend.length, 1).setValues(toAppend);
  }
  return toAppend.length;
}

function applyDeltaToSheet_(ss, payload, now) {
  const tz = ss.getSpreadsheetTimeZone() || 'Asia/Ho_Chi_Minh';
  const wordsUpsert = (Array.isArray(payload.wordsUpsert) ? payload.wordsUpsert : [])
    .map(function (w) { return normalizeDeltaWord_(w, now); })
    .filter(Boolean);
  const wordsDelete = Array.isArray(payload.wordsDelete) ? payload.wordsDelete : [];
  const journalsUpsert = (Array.isArray(payload.journalsUpsert) ? payload.journalsUpsert : [])
    .map(function (j) { return normalizeDeltaJournal_(j, now, tz); })
    .filter(Boolean);
  const journalsDelete = Array.isArray(payload.journalsDelete) ? payload.journalsDelete : [];
  const checkinsAdd = Array.isArray(payload.checkinsAdd) ? payload.checkinsAdd : [];
  const writeSrsMap = (payload.writeSrsUpsert && typeof payload.writeSrsUpsert === 'object') ? payload.writeSrsUpsert : {};
  const writeSrsItems = Object.keys(writeSrsMap).map(function (wordId) {
    return { wordId: String(wordId || '').trim(), rec: writeSrsMap[wordId] };
  });

  // 1. Đọc & cập nhật riêng _meta (revision, lastSyncedAt, tombstones, rowHashes)
  const metaSheet = ss.getSheetByName('_meta');
  const metaRows = readTableRows_(ss, '_meta');
  const metaMap = {};
  for (let i = 0; i < metaRows.length; i++) {
    const key = String(metaRows[i].key || '').trim();
    if (key) metaMap[key] = metaRows[i].value;
  }
  const tombstones = safeJsonParse_(String(metaMap.tombstones || ''), emptyTombstones_());
  if (!tombstones.words || typeof tombstones.words !== 'object') tombstones.words = {};
  if (!tombstones.journals || typeof tombstones.journals !== 'object') tombstones.journals = {};
  const rowHashes = safeJsonParse_(String(metaMap.rowHashes || ''), emptyRowHashes_());
  if (!rowHashes.words || typeof rowHashes.words !== 'object') rowHashes.words = {};
  if (!rowHashes.journals || typeof rowHashes.journals !== 'object') rowHashes.journals = {};

  // 2. Áp dụng thao tác đúng dòng cho từng tab
  const wordsSheet = ss.getSheetByName('words');
  const wRes = upsertRowsById_(
    wordsSheet,
    SHEET_SCHEMA.words.length,
    wordsUpsert,
    function (w) { return w.id; },
    formatWordRow_,
    now
  );
  wordsUpsert.forEach(function (w) {
    rowHashes.words[w.id] = wordContentHash_(w);
    delete tombstones.words[w.id];
  });
  const wDel = deleteRowsByIds_(wordsSheet, wordsDelete);
  wordsDelete.forEach(function (id) {
    const cleanId = String(id || '').trim();
    if (cleanId) {
      tombstones.words[cleanId] = now;
      delete rowHashes.words[cleanId];
    }
  });

  const journalsSheet = ss.getSheetByName('journals');
  const jRes = upsertRowsById_(
    journalsSheet,
    SHEET_SCHEMA.journals.length,
    journalsUpsert,
    function (j) { return j.id; },
    formatJournalRow_,
    now
  );
  journalsUpsert.forEach(function (j) {
    rowHashes.journals[j.id] = journalContentHash_(j);
    delete tombstones.journals[j.id];
  });
  const jDel = deleteRowsByIds_(journalsSheet, journalsDelete);
  journalsDelete.forEach(function (id) {
    const cleanId = String(id || '').trim();
    if (cleanId) {
      tombstones.journals[cleanId] = now;
      delete rowHashes.journals[cleanId];
    }
  });

  const writeSrsSheet = ss.getSheetByName('writeSrs');
  const wsRes = upsertRowsById_(
    writeSrsSheet,
    SHEET_SCHEMA.writeSrs.length,
    writeSrsItems,
    function (item) { return item && item.wordId && item.rec ? item.wordId : ''; },
    function (item, ts) { return formatWriteSrsRow_(item.wordId, item.rec, ts); },
    now
  );
  const wsDel = deleteRowsByIds_(writeSrsSheet, wordsDelete);

  const checkinsSheet = ss.getSheetByName('checkins');
  const cAdd = appendUniqueCheckins_(checkinsSheet, checkinsAdd, tz);

  // 3. Dọn tombstones quá 90 ngày và ghi _meta (chỉ 4 dòng)
  const cutoff = now - TOMBSTONE_TTL_MS;
  Object.keys(tombstones.words).forEach(function (id) {
    if ((Number(tombstones.words[id]) || 0) <= cutoff) delete tombstones.words[id];
  });
  Object.keys(tombstones.journals).forEach(function (id) {
    if ((Number(tombstones.journals[id]) || 0) <= cutoff) delete tombstones.journals[id];
  });

  const nextRevision = Math.max(0, Number(metaMap.revision) || 0) + 1;
  const metaOut = [
    ['revision', nextRevision, now],
    ['lastSyncedAt', now, now],
    ['tombstones', JSON.stringify(tombstones), now],
    ['rowHashes', JSON.stringify(rowHashes), now]
  ];
  metaSheet.getRange(2, 1, metaOut.length, 3).setValues(metaOut);
  if (metaSheet.getLastRow() > metaOut.length + 1) {
    metaSheet.getRange(metaOut.length + 2, 1, metaSheet.getLastRow() - metaOut.length - 1, 3).clearContent();
  }

  return {
    applied: {
      wordsUpdated: wRes.updated,
      wordsInserted: wRes.inserted,
      wordsDeleted: wDel,
      journalsUpdated: jRes.updated,
      journalsInserted: jRes.inserted,
      journalsDeleted: jDel,
      writeSrsUpdated: wsRes.updated,
      writeSrsInserted: wsRes.inserted,
      writeSrsDeleted: wsDel,
      checkinsAdded: cAdd
    },
    meta: {
      revision: nextRevision,
      lastSyncedAt: now
    }
  };
}

// ============================================================
// 5. AI PROXY (GEMINI / DEEPSEEK) — ẨN API KEY KHỎI TRÌNH DUYỆT
// ============================================================

function handleAiProxy_(payload, config) {
  const prompt = String(payload.prompt || '').trim();
  if (!prompt) {
    throw makeAppError_('BAD_REQUEST', 'Thiếu nội dung câu hỏi gửi tới AI.');
  }
  if (prompt.length > MAX_AI_PROMPT_LEN) {
    throw makeAppError_('BAD_REQUEST', 'Nội dung yêu cầu AI quá dài.');
  }

  const requested = String(payload.provider || 'auto').trim().toLowerCase();
  const tempRaw = Number(payload.temperature);
  const temperature = isFinite(tempRaw) ? Math.max(0, Math.min(1.5, tempRaw)) : 0.5;

  const providersToTry = [];
  if (requested === 'gemini') {
    if (config.geminiApiKey) providersToTry.push('gemini');
  } else if (requested === 'deepseek') {
    if (config.deepseekApiKey) providersToTry.push('deepseek');
  } else {
    // 'auto'
    if (config.geminiApiKey) providersToTry.push('gemini');
    if (config.deepseekApiKey) providersToTry.push('deepseek');
  }

  if (providersToTry.length === 0) {
    throw makeAppError_(
      'AI_NOT_CONFIGURED',
      'Chưa cấu hình API Key AI trong Apps Script (Script Properties: GEMINI_API_KEY hoặc DEEPSEEK_API_KEY).'
    );
  }

  let lastErr = null;
  for (let i = 0; i < providersToTry.length; i++) {
    const provider = providersToTry[i];
    try {
      const text = provider === 'deepseek'
        ? callDeepSeek_(prompt, temperature, config)
        : callGemini_(prompt, temperature, config);
      return { text: text, providerUsed: provider };
    } catch (err) {
      lastErr = err;
    }
  }

  throw lastErr || makeAppError_('AI_ERROR', 'Không thể kết nối dịch vụ AI.');
}

function callGemini_(prompt, temperature, config) {
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/'
    + encodeURIComponent(config.geminiModel)
    + ':generateContent?key='
    + encodeURIComponent(config.geminiApiKey);
  const res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    muteHttpExceptions: true,
    payload: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: temperature }
    })
  });
  const status = res.getResponseCode();
  if (status < 200 || status >= 300) {
    throw makeAppError_('AI_ERROR', 'Gemini API trả lỗi HTTP ' + status + '.');
  }
  const data = JSON.parse(res.getContentText() || '{}');
  const text = data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts && data.candidates[0].content.parts[0]
    ? String(data.candidates[0].content.parts[0].text || '')
    : '';
  return text;
}

function callDeepSeek_(prompt, temperature, config) {
  const res = UrlFetchApp.fetch('https://api.deepseek.com/chat/completions', {
    method: 'post',
    contentType: 'application/json',
    muteHttpExceptions: true,
    headers: {
      Authorization: 'Bearer ' + config.deepseekApiKey
    },
    payload: JSON.stringify({
      model: config.deepseekModel,
      messages: [{ role: 'user', content: prompt }],
      temperature: temperature
    })
  });
  const status = res.getResponseCode();
  if (status < 200 || status >= 300) {
    throw makeAppError_('AI_ERROR', 'DeepSeek API trả lỗi HTTP ' + status + '.');
  }
  const data = JSON.parse(res.getContentText() || '{}');
  const text = data.choices && data.choices[0] && data.choices[0].message
    ? String(data.choices[0].message.content || '')
    : '';
  return text;
}

// ============================================================
// 6. JSON RESPONSE HELPERS
// ============================================================

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function errorResponse_(code, message) {
  return jsonResponse_({
    ok: false,
    code: code,
    error: message
  });
}
