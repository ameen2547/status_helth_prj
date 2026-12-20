/**
 * ============================================================================
 * SystemRegistry.gs — the managed website registry.
 * ============================================================================
 *
 * The Systems sheet is the single source of truth for what gets monitored.
 * Administrators add / edit / disable / remove systems through the Admin page
 * (AdminService), which calls into this module. The monitoring engine only
 * ever reads from here, so new systems never require code changes.
 *
 * URL safety (SSRF protection)
 *  UrlFetchApp runs on Google's servers and will fetch whatever it is given.
 *  To stop the portal being abused as a generic fetch proxy, every registered
 *  URL must:
 *    - use https://
 *    - have no credentials (user:pass@), no custom port, no IP-literal host
 *    - have a host on the allowedUrlHosts list in Settings
 *      (default: script.google.com, script.googleusercontent.com)
 */
var SystemRegistry = {

  CACHE_KEY: 'SYSTEMS_V1',

  /** Writes SEED_SYSTEMS when the Systems sheet has no data rows. */
  seedIfEmpty: function () {
    var existing = DatabaseService.readObjects(SHEETS.SYSTEMS);
    if (existing.length > 0) return 0;
    var settings = DatabaseService.getSettings();
    var now = new Date();
    var rows = SEED_SYSTEMS.map(function (s) {
      return [s.id, s.name, s.url, s.description, s.category, true,
        settings.defaultCheckIntervalMinutes, settings.defaultTimeoutMs, '', now, now, 'embed'];
    });
    DatabaseService.appendRows(SHEETS.SYSTEMS, rows);
    this.clearCache();
    return rows.length;
  },

  clearCache: function () {
    CacheService.getScriptCache().remove(this.CACHE_KEY);
  },

  /** All systems (enabled and disabled), normalised. */
  getAll: function () {
    var cache = CacheService.getScriptCache();
    var hit = cache.get(this.CACHE_KEY);
    if (hit) {
      try { return JSON.parse(hit); } catch (ignore) { /* re-read */ }
    }
    var rows = DatabaseService.readObjects(SHEETS.SYSTEMS);
    var list = rows.map(function (r) { return SystemRegistry.fromRow_(r); })
      .filter(function (s) { return s.id; });
    try { cache.put(this.CACHE_KEY, JSON.stringify(list), ENGINE.CACHE_TTL_SEC); } catch (ignore) { /* >100KB */ }
    return list;
  },

  getEnabled: function () {
    return this.getAll().filter(function (s) { return s.enabled; });
  },

  getById: function (id) {
    var list = this.getAll();
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  },

  fromRow_: function (r) {
    var toIso = function (d) { return d instanceof Date ? d.toISOString() : (d ? String(d) : ''); };
    var enabledRaw = r['Enabled'];
    return {
      id: String(r['System ID'] || '').trim(),
      name: String(r['Name'] || ''),
      url: String(r['URL'] || '').trim(),
      description: String(r['Description'] || ''),
      category: String(r['Category'] || 'Other'),
      enabled: enabledRaw === true || String(enabledRaw).toLowerCase() === 'true',
      checkIntervalMinutes: Number(r['Check Interval']) || 5,
      timeoutMs: Number(r['Timeout']) || 30000,
      healthCheckUrl: String(r['Health Check URL'] || '').trim(),
      openMode: OPEN_MODES.indexOf(String(r['Open Mode'] || '').trim()) !== -1 ? String(r['Open Mode']).trim() : 'embed',
      createdAt: toIso(r['Created At']),
      updatedAt: toIso(r['Updated At']),
      _row: r._row
    };
  },

  /**
   * Validates and normalises admin input. Throws Error listing every problem.
   * @param {Object} input raw form values
   * @param {Object|null} existing current record when editing
   */
  validate: function (input, existing) {
    var settings = DatabaseService.getSettings();
    var errors = [];
    input = input || {};
    var str = function (v, max) {
      var s = (v === null || v === undefined) ? '' : String(v).trim();
      return s.replace(/[\u0000-\u001F\u007F]/g, '').substring(0, max);
    };
    var out = {
      name: str(input.name, 120),
      url: str(input.url, 2048),
      description: str(input.description, 500),
      category: str(input.category, 60) || 'Other',
      enabled: input.enabled === undefined ? (existing ? existing.enabled : true) : (input.enabled === true || input.enabled === 'true'),
      checkIntervalMinutes: parseInt(input.checkIntervalMinutes, 10),
      timeoutMs: parseInt(input.timeoutMs, 10),
      healthCheckUrl: str(input.healthCheckUrl, 2048),
      openMode: OPEN_MODES.indexOf(String(input.openMode)) !== -1 ? String(input.openMode) : (existing ? existing.openMode : 'embed')
    };
    if (!out.name) errors.push('กรุณาระบุชื่อระบบ');
    var urlCheck = this.checkUrlSafety(out.url, settings);
    if (!urlCheck.ok) errors.push('URL: ' + urlCheck.reason);
    if (out.healthCheckUrl) {
      var hc = this.checkUrlSafety(out.healthCheckUrl, settings);
      if (!hc.ok) errors.push('Health Check URL: ' + hc.reason);
    }
    if (isNaN(out.checkIntervalMinutes)) out.checkIntervalMinutes = settings.defaultCheckIntervalMinutes;
    if (out.checkIntervalMinutes < 1 || out.checkIntervalMinutes > 1440) errors.push('รอบการตรวจต้องอยู่ระหว่าง 1–1440 นาที');
    if (isNaN(out.timeoutMs)) out.timeoutMs = settings.defaultTimeoutMs;
    if (out.timeoutMs < 1000 || out.timeoutMs > 60000) errors.push('Timeout ต้องอยู่ระหว่าง 1000–60000 ms');
    // Duplicate URL protection.
    this.getAll().forEach(function (s) {
      if (existing && s.id === existing.id) return;
      if (s.url === out.url) errors.push('URL นี้ลงทะเบียนแล้วในชื่อ "' + s.name + '"');
    });
    if (errors.length) throw userError_(errors.join(' '));
    return out;
  },

  /**
   * SSRF / abuse protection for any URL the engine will fetch.
   * GAS has no URL class, so the URL is parsed with a strict regex.
   */
  checkUrlSafety: function (url, settings) {
    if (!url) return { ok: false, reason: 'จำเป็นต้องระบุ' };
    if (url.length > 2048) return { ok: false, reason: 'ยาวเกินไป' };
    if (/\s/.test(url)) return { ok: false, reason: 'ห้ามมีช่องว่าง' };
    var m = /^https:\/\/([^\/?#]+)(\/[^#]*)?$/i.exec(url);
    if (!m) return { ok: false, reason: 'ต้องเป็น URL แบบเต็มที่ขึ้นต้นด้วย https://' };
    var authority = m[1].toLowerCase();
    if (authority.indexOf('@') !== -1) return { ok: false, reason: 'ห้ามมีชื่อผู้ใช้/รหัสผ่านใน URL' };
    var host = authority;
    var portMatch = /^(.*):(\d+)$/.exec(authority);
    if (portMatch) {
      if (portMatch[2] !== '443') return { ok: false, reason: 'ไม่อนุญาตให้ระบุพอร์ต' };
      host = portMatch[1];
    }
    if (/^\[.*\]$/.test(host) || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || /^\d+$/.test(host) || /^0x/i.test(host)) {
      return { ok: false, reason: 'ไม่อนุญาตให้ใช้ IP address' };
    }
    if (host === 'localhost' || /\.(local|internal|localhost|lan|intranet)$/.test(host) || host.indexOf('.') === -1) {
      return { ok: false, reason: 'ไม่อนุญาตให้ใช้ชื่อโฮสต์ภายใน' };
    }
    var allowed = String((settings || DatabaseService.getSettings()).allowedUrlHosts || '')
      .split(',').map(function (h) { return h.trim().toLowerCase(); }).filter(String);
    var hostOk = allowed.some(function (a) { return host === a || host.slice(-(a.length + 1)) === '.' + a; });
    if (!hostOk) {
      return { ok: false, reason: 'โดเมน "' + host + '" ไม่อยู่ในรายการที่อนุญาต (' + allowed.join(', ') + ') ผู้ดูแลสามารถเพิ่มได้ในหน้าตั้งค่า' };
    }
    return { ok: true, host: host };
  },

  generateId_: function (name) {
    var base = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').substring(0, 40);
    if (!base) base = 'system';
    var ids = {};
    this.getAll().forEach(function (s) { ids[s.id] = true; });
    var id = base;
    var n = 2;
    while (ids[id]) { id = base + '-' + n; n++; }
    return id;
  },

  create: function (input) {
    var clean = this.validate(input, null);
    var id = this.generateId_(clean.name);
    var now = new Date();
    DatabaseService.appendRows(SHEETS.SYSTEMS, [[id, clean.name, clean.url, clean.description, clean.category,
      clean.enabled, clean.checkIntervalMinutes, clean.timeoutMs, clean.healthCheckUrl, now, now, clean.openMode]]);
    this.clearCache();
    return this.getById(id);
  },

  update: function (id, input) {
    var existing = this.getById(id);
    if (!existing) throw userError_('ไม่พบระบบ: ' + id);
    var clean = this.validate(input, existing);
    var row = this.findRow_(id);
    var created = existing.createdAt ? new Date(existing.createdAt) : new Date();
    DatabaseService.updateRow(SHEETS.SYSTEMS, row, [id, clean.name, clean.url, clean.description, clean.category,
      clean.enabled, clean.checkIntervalMinutes, clean.timeoutMs, clean.healthCheckUrl, created, new Date(), clean.openMode]);
    this.clearCache();
    return this.getById(id);
  },

  setEnabled: function (id, enabled) {
    var existing = this.getById(id);
    if (!existing) throw userError_('ไม่พบระบบ: ' + id);
    var row = this.findRow_(id);
    var sheet = DatabaseService.getSheet(SHEETS.SYSTEMS);
    sheet.getRange(row, 6).setValue(!!enabled);
    sheet.getRange(row, 11).setValue(new Date());
    this.clearCache();
    return this.getById(id);
  },

  remove: function (id) {
    var existing = this.getById(id);
    if (!existing) throw userError_('ไม่พบระบบ: ' + id);
    DatabaseService.deleteRow(SHEETS.SYSTEMS, this.findRow_(id));
    PropertiesService.getScriptProperties().deleteProperty(PROPERTY_KEYS.STATE_PREFIX + id);
    this.clearCache();
    return existing;
  },

  /** Always re-reads the sheet for the row number (rows shift after deletes). */
  findRow_: function (id) {
    var rows = DatabaseService.readObjects(SHEETS.SYSTEMS);
    for (var i = 0; i < rows.length; i++) {
      if (String(rows[i]['System ID']).trim() === id) return rows[i]._row;
    }
    throw new Error('System row not found: ' + id);
  },

  getCategories: function () {
    var set = {};
    DEFAULT_CATEGORIES.forEach(function (c) { set[c] = true; });
    this.getAll().forEach(function (s) { if (s.category) set[s.category] = true; });
    return Object.keys(set).sort();
  }
};
