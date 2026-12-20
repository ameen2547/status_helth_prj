/**
 * ============================================================================
 * DatabaseService.gs — Google Sheets persistence layer.
 * ============================================================================
 *
 * Responsibilities
 *  - Locate (or create) the monitoring spreadsheet.
 *  - Create sheets, write and validate headers, apply formatting/validation.
 *  - Batch reads and writes (one setValues() per batch — never cell by cell).
 *  - Settings storage with CacheService in front of it.
 *  - Log retention (bulk deleteRows on the oldest rows).
 *  - Audit logging of admin actions.
 *
 * Quota notes
 *  - Every public method does at most a handful of Spreadsheet calls.
 *  - Monitoring Logs are append-only and time-ordered, so range queries read
 *    the timestamp column once and then only the matching block of rows.
 */
var DatabaseService = {

  _ss: null,

  /** Returns the database spreadsheet, creating it on first use. */
  getSpreadsheet: function () {
    if (this._ss) return this._ss;
    var props = PropertiesService.getScriptProperties();
    var id = props.getProperty(PROPERTY_KEYS.SPREADSHEET_ID);
    if (id) {
      try {
        this._ss = SpreadsheetApp.openById(id);
        return this._ss;
      } catch (e) {
        throw new Error('Cannot open monitoring database (SPREADSHEET_ID=' + id + '). ' +
          'Check that the spreadsheet exists and the script owner can edit it.');
      }
    }
    // Container-bound script: use the parent spreadsheet.
    var active = null;
    try { active = SpreadsheetApp.getActiveSpreadsheet(); } catch (ignore) { active = null; }
    if (active) {
      props.setProperty(PROPERTY_KEYS.SPREADSHEET_ID, active.getId());
      this._ss = active;
      return this._ss;
    }
    // Standalone script with no database yet: create one.
    var created = SpreadsheetApp.create('ACE LIVE Monitoring Database');
    created.setSpreadsheetTimeZone(APP.TIMEZONE);
    props.setProperty(PROPERTY_KEYS.SPREADSHEET_ID, created.getId());
    this._ss = created;
    return this._ss;
  },

  /**
   * Creates every sheet, validates headers, seeds settings and the system
   * registry. Safe to run repeatedly (idempotent).
   */
  initialize: function () {
    var ss = this.getSpreadsheet();
    var report = [];
    var self = this;
    Object.keys(SCHEMAS).forEach(function (name) {
      report.push(self.ensureSheet(name));
    });
    // Remove the default empty "Sheet1" if we created the file.
    var sheet1 = ss.getSheetByName('Sheet1');
    if (sheet1 && ss.getSheets().length > 1 && sheet1.getLastRow() === 0) {
      ss.deleteSheet(sheet1);
    }
    this.seedSettings_();
    var seeded = SystemRegistry.seedIfEmpty();
    return {
      spreadsheetId: ss.getId(),
      spreadsheetUrl: ss.getUrl(),
      sheets: report,
      systemsSeeded: seeded
    };
  },

  /** Ensures one sheet exists with the exact expected headers. */
  ensureSheet: function (name) {
    var ss = this.getSpreadsheet();
    var headers = SCHEMAS[name];
    if (!headers) throw new Error('Unknown sheet schema: ' + name);
    var sheet = ss.getSheetByName(name);
    var created = false;
    if (!sheet) {
      sheet = ss.insertSheet(name);
      created = true;
    }
    if (sheet.getLastRow() === 0) {
      sheet.getRange(1, 1, 1, headers.length).setValues([headers])
        .setFontWeight('bold').setBackground('#1e1b4b').setFontColor('#e0e7ff');
      sheet.setFrozenRows(1);
      this.applyFormatting_(sheet, name);
      return { sheet: name, status: created ? 'created' : 'headers-written' };
    }
    var width = Math.max(sheet.getLastColumn(), headers.length);
    var actual = sheet.getRange(1, 1, 1, width).getValues()[0];
    // Schema migration: new columns are only ever appended at the end. If the
    // sheet has the older, shorter header row, add the missing headers.
    var migrated = false;
    for (var k = 0; k < headers.length; k++) {
      if (String(actual[k]).trim() === '' && actual.slice(k).join('') === '') {
        sheet.getRange(1, k + 1, 1, headers.length - k).setValues([headers.slice(k)])
          .setFontWeight('bold').setBackground('#1e1b4b').setFontColor('#e0e7ff');
        for (var m = k; m < headers.length; m++) actual[m] = headers[m];
        migrated = true;
        break;
      }
    }
    for (var i = 0; i < headers.length; i++) {
      if (String(actual[i]).trim() !== headers[i]) {
        throw new Error('Header mismatch in sheet "' + name + '" column ' + (i + 1) +
          ': expected "' + headers[i] + '" but found "' + actual[i] + '". ' +
          'Restore the header row (see README) before the portal can write to this sheet.');
      }
    }
    return { sheet: name, status: migrated ? 'migrated' : 'validated' };
  },

  /** Column formats and data validation (applied once on sheet creation). */
  applyFormatting_: function (sheet, name) {
    var maxRows = sheet.getMaxRows();
    if (name === SHEETS.SYSTEMS) {
      sheet.getRange(2, 1, maxRows - 1, 5).setNumberFormat('@');     // ID..Category as text
      sheet.getRange(2, 9, maxRows - 1, 1).setNumberFormat('@');     // Health URL
      sheet.getRange(2, 6, maxRows - 1, 1).setDataValidation(
        SpreadsheetApp.newDataValidation().requireCheckbox().build());
      sheet.getRange(2, 7, maxRows - 1, 2).setDataValidation(
        SpreadsheetApp.newDataValidation().requireNumberBetween(0, 86400000).setAllowInvalid(false).build());
      sheet.getRange(2, 10, maxRows - 1, 2).setNumberFormat('yyyy-mm-dd hh:mm:ss');
      sheet.setColumnWidth(3, 420);
    } else if (name === SHEETS.LOGS) {
      sheet.getRange(2, 1, maxRows - 1, 1).setNumberFormat('yyyy-mm-dd hh:mm:ss');
      sheet.getRange(2, 4, maxRows - 1, 1).setDataValidation(
        SpreadsheetApp.newDataValidation().requireValueInList(Object.keys(STATUS).map(function (k) { return STATUS[k]; }), true).build());
    } else if (name === SHEETS.EVENTS || name === SHEETS.AUDIT) {
      sheet.getRange(2, 1, maxRows - 1, 1).setNumberFormat('yyyy-mm-dd hh:mm:ss');
    } else if (name === SHEETS.SETTINGS) {
      sheet.getRange(2, 1, maxRows - 1, 2).setNumberFormat('@');
      sheet.getRange(2, 4, maxRows - 1, 1).setNumberFormat('yyyy-mm-dd hh:mm:ss');
      sheet.setColumnWidth(3, 480);
    }
  },

  /** Returns a sheet, creating/validating it lazily if missing. */
  getSheet: function (name) {
    var sheet = this.getSpreadsheet().getSheetByName(name);
    if (!sheet) {
      this.ensureSheet(name);
      sheet = this.getSpreadsheet().getSheetByName(name);
    }
    return sheet;
  },

  /** Reads a whole sheet as objects keyed by header, with _row (1-based). */
  readObjects: function (name) {
    var sheet = this.getSheet(name);
    var headers = SCHEMAS[name];
    var last = sheet.getLastRow();
    if (last < 2) return [];
    var values = sheet.getRange(2, 1, last - 1, headers.length).getValues();
    var out = [];
    for (var r = 0; r < values.length; r++) {
      var row = values[r];
      if (row.join('') === '') continue;
      var obj = { _row: r + 2 };
      for (var c = 0; c < headers.length; c++) obj[headers[c]] = row[c];
      out.push(obj);
    }
    return out;
  },

  /** Appends many rows in one write. rows = array of arrays in schema order. */
  appendRows: function (name, rows) {
    if (!rows || !rows.length) return 0;
    var sheet = this.getSheet(name);
    var width = SCHEMAS[name].length;
    var clean = rows.map(function (r) {
      var row = [];
      for (var i = 0; i < width; i++) row.push(DatabaseService.safeCell(r[i]));
      return row;
    });
    sheet.getRange(sheet.getLastRow() + 1, 1, clean.length, width).setValues(clean);
    return clean.length;
  },

  /** Overwrites one row (1-based row index). */
  updateRow: function (name, rowIndex, rowValues) {
    if (rowIndex < 2) throw new Error('Refusing to overwrite header row.');
    var width = SCHEMAS[name].length;
    var clean = [];
    for (var i = 0; i < width; i++) clean.push(this.safeCell(rowValues[i]));
    this.getSheet(name).getRange(rowIndex, 1, 1, width).setValues([clean]);
  },

  /** Deletes one row (1-based row index). */
  deleteRow: function (name, rowIndex) {
    if (rowIndex < 2) throw new Error('Refusing to delete header row.');
    this.getSheet(name).deleteRow(rowIndex);
  },

  /**
   * Neutralises spreadsheet formula injection: any string that starts with
   * = + - @ is stored as literal text. Dates, numbers and booleans pass through.
   */
  safeCell: function (v) {
    if (v === null || v === undefined) return '';
    if (typeof v === 'string') {
      var s = v.length > 5000 ? v.substring(0, 5000) : v;
      return /^[=+\-@]/.test(s) ? "'" + s : s;
    }
    return v;
  },

  /**
   * Reads Monitoring Logs between two Dates (inclusive). Logs are appended in
   * time order, so we read only the timestamp column to find the first match
   * and then read just that block.
   */
  readLogsInRange: function (start, end, systemId) {
    var sheet = this.getSheet(SHEETS.LOGS);
    var last = sheet.getLastRow();
    if (last < 2) return [];
    var stamps = sheet.getRange(2, 1, last - 1, 1).getValues();
    var startMs = start.getTime();
    var endMs = end.getTime();
    var first = -1;
    for (var i = 0; i < stamps.length; i++) {
      var t = stamps[i][0] instanceof Date ? stamps[i][0].getTime() : new Date(stamps[i][0]).getTime();
      if (t >= startMs) { first = i; break; }
    }
    if (first === -1) return [];
    var width = SCHEMAS[SHEETS.LOGS].length;
    var block = sheet.getRange(first + 2, 1, stamps.length - first, width).getValues();
    var out = [];
    for (var r = 0; r < block.length; r++) {
      var row = block[r];
      var ts = row[0] instanceof Date ? row[0] : new Date(row[0]);
      var ms = ts.getTime();
      if (isNaN(ms) || ms < startMs || ms > endMs) continue;
      if (systemId && String(row[1]) !== systemId) continue;
      out.push({
        timestamp: ts,
        systemId: String(row[1]),
        systemName: String(row[2]),
        status: String(row[3]),
        httpCode: row[4] === '' ? null : Number(row[4]),
        responseTime: row[5] === '' ? null : Number(row[5]),
        errorMessage: String(row[6] || ''),
        checkMethod: String(row[7] || '')
      });
    }
    return out;
  },

  /** Reads System Events between two Dates (inclusive). */
  readEventsInRange: function (start, end, systemId) {
    var rows = this.readObjects(SHEETS.EVENTS);
    var startMs = start.getTime();
    var endMs = end.getTime();
    var out = [];
    rows.forEach(function (r) {
      var ts = r['Event Timestamp'] instanceof Date ? r['Event Timestamp'] : new Date(r['Event Timestamp']);
      var ms = ts.getTime();
      if (isNaN(ms) || ms < startMs || ms > endMs) return;
      if (systemId && String(r['System ID']) !== systemId) return;
      out.push({
        timestamp: ts,
        systemId: String(r['System ID']),
        eventType: String(r['Event Type']),
        previousStatus: String(r['Previous Status'] || ''),
        newStatus: String(r['New Status'] || ''),
        description: String(r['Description'] || '')
      });
    });
    return out;
  },

  /**
   * Deletes rows whose first-column timestamp is older than cutoff. Because
   * the sheets are time ordered, the old rows form one leading block and are
   * removed with a single deleteRows() call.
   */
  purgeOlderThan: function (name, cutoff) {
    var sheet = this.getSheet(name);
    var last = sheet.getLastRow();
    if (last < 2) return 0;
    var stamps = sheet.getRange(2, 1, last - 1, 1).getValues();
    var cut = cutoff.getTime();
    var count = 0;
    for (var i = 0; i < stamps.length; i++) {
      var t = stamps[i][0] instanceof Date ? stamps[i][0].getTime() : new Date(stamps[i][0]).getTime();
      if (!isNaN(t) && t < cut) count++; else break;
    }
    if (count > 0) {
      // Keep at least one data row so formatting/validation is not lost.
      if (count >= sheet.getMaxRows() - 1) sheet.insertRowsAfter(sheet.getMaxRows(), 1);
      sheet.deleteRows(2, count);
    }
    return count;
  },

  // -------------------------------------------------------------- Settings

  /** Writes default settings for any key missing from the Settings sheet. */
  seedSettings_: function () {
    var existing = {};
    this.readObjects(SHEETS.SETTINGS).forEach(function (r) { existing[String(r.Key)] = true; });
    var now = new Date();
    var rows = [];
    Object.keys(DEFAULT_SETTINGS).forEach(function (key) {
      if (!existing[key]) {
        var d = DEFAULT_SETTINGS[key];
        rows.push([key, String(d.value), d.description, now]);
      }
    });
    this.appendRows(SHEETS.SETTINGS, rows);
    CacheService.getScriptCache().remove('SETTINGS');
    return rows.length;
  },

  /** Returns typed settings merged over defaults (cached for 5 minutes). */
  getSettings: function () {
    var cache = CacheService.getScriptCache();
    var cached = cache.get('SETTINGS');
    if (cached) {
      try { return JSON.parse(cached); } catch (ignore) { /* fall through */ }
    }
    var settings = {};
    Object.keys(DEFAULT_SETTINGS).forEach(function (k) { settings[k] = DEFAULT_SETTINGS[k].value; });
    var rows = [];
    try { rows = this.readObjects(SHEETS.SETTINGS); } catch (e) { rows = []; }
    rows.forEach(function (r) {
      var key = String(r.Key);
      var def = DEFAULT_SETTINGS[key];
      if (!def) return;
      settings[key] = DatabaseService.parseSetting_(def, r.Value);
    });
    cache.put('SETTINGS', JSON.stringify(settings), 300);
    return settings;
  },

  parseSetting_: function (def, raw) {
    if (def.type === 'bool') return raw === true || String(raw).toLowerCase() === 'true';
    if (def.type === 'int' || def.type === 'enum') {
      var n = parseInt(raw, 10);
      return isNaN(n) ? def.value : n;
    }
    return raw === null || raw === undefined ? '' : String(raw);
  },

  /** Persists already-validated settings (AdminService validates first). */
  saveSettings: function (values) {
    var sheet = this.getSheet(SHEETS.SETTINGS);
    var rows = this.readObjects(SHEETS.SETTINGS);
    var byKey = {};
    rows.forEach(function (r) { byKey[String(r.Key)] = r._row; });
    var now = new Date();
    var appended = [];
    var self = this;
    Object.keys(values).forEach(function (key) {
      var def = DEFAULT_SETTINGS[key];
      if (!def) return;
      var line = [key, String(values[key]), def.description, now];
      if (byKey[key]) self.updateRow(SHEETS.SETTINGS, byKey[key], line);
      else appended.push(line);
    });
    this.appendRows(SHEETS.SETTINGS, appended);
    CacheService.getScriptCache().remove('SETTINGS');
    return this.getSettings();
  },

  // -------------------------------------------------------------- Audit / events

  audit: function (user, action, target, details) {
    try {
      this.appendRows(SHEETS.AUDIT, [[new Date(), user || 'unknown', action, target || '',
        typeof details === 'string' ? details : JSON.stringify(details || {})]]);
    } catch (e) {
      console.error('Audit log write failed: ' + e);
    }
  },

  appendEvents: function (rows) {
    return this.appendRows(SHEETS.EVENTS, rows);
  },

  /** Last N rows of a sheet as objects (newest first). */
  tail: function (name, n) {
    var sheet = this.getSheet(name);
    var last = sheet.getLastRow();
    if (last < 2) return [];
    var count = Math.min(n, last - 1);
    var headers = SCHEMAS[name];
    var values = sheet.getRange(last - count + 1, 1, count, headers.length).getValues();
    var out = values.map(function (row) {
      var obj = {};
      for (var c = 0; c < headers.length; c++) obj[headers[c]] = row[c];
      return obj;
    });
    return out.reverse();
  }
};
