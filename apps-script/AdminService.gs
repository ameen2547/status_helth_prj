/**
 * ============================================================================
 * AdminService.gs — administration endpoints.
 * ============================================================================
 *
 * Every function here is callable from the browser and therefore begins with
 * requireAdmin_(). All input is validated server-side; all changes are written
 * to the Audit Log sheet. Secrets (webhook URL, LINE token) are NEVER read
 * back to the browser — only "configured: yes/no".
 */

function adminGetConfig() {
  try {
    requireAdmin_();
    var settingsMeta = {};
    Object.keys(DEFAULT_SETTINGS).forEach(function (k) {
      var d = DEFAULT_SETTINGS[k];
      settingsMeta[k] = { type: d.type, description: d.description, options: d.options || null, min: d.min, max: d.max };
    });
    return {
      systems: SystemRegistry.getAll().map(function (s) { var c = JSON.parse(JSON.stringify(s)); delete c._row; return c; }),
      settings: DatabaseService.getSettings(),
      settingsMeta: settingsMeta,
      categories: SystemRegistry.getCategories(),
      channels: AlertService.getChannelStatus(),
      engine: MonitoringService.getEngineStatus(),
      allowedTriggerMinutes: ALLOWED_TRIGGER_MINUTES,
      spreadsheetUrl: DatabaseService.getSpreadsheet().getUrl()
    };
  } catch (e) { throw safeError_(e); }
}

/** Create (no id) or update (with id) a system. */
function adminSaveSystem(input) {
  try {
    var access = requireAdmin_();
    input = input || {};
    var lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      var saved, action;
      if (input.id) {
        var before = SystemRegistry.getById(String(input.id));
        saved = SystemRegistry.update(String(input.id), input);
        action = 'UPDATE_SYSTEM';
        DatabaseService.audit(access.email, action, saved.id, { before: stripRow_(before), after: stripRow_(saved) });
      } else {
        saved = SystemRegistry.create(input);
        action = 'CREATE_SYSTEM';
        DatabaseService.audit(access.email, action, saved.id, stripRow_(saved));
      }
      return stripRow_(saved);
    } finally {
      lock.releaseLock();
    }
  } catch (e) { throw safeError_(e); }
}

function adminDeleteSystem(systemId) {
  try {
    var access = requireAdmin_();
    var lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      var removed = SystemRegistry.remove(String(systemId));
      DatabaseService.audit(access.email, 'DELETE_SYSTEM', removed.id, stripRow_(removed));
      return { deleted: removed.id };
    } finally {
      lock.releaseLock();
    }
  } catch (e) { throw safeError_(e); }
}

function adminSetSystemEnabled(systemId, enabled) {
  try {
    var access = requireAdmin_();
    var s = SystemRegistry.setEnabled(String(systemId), enabled === true);
    DatabaseService.audit(access.email, enabled === true ? 'ENABLE_SYSTEM' : 'DISABLE_SYSTEM', s.id, '');
    return stripRow_(s);
  } catch (e) { throw safeError_(e); }
}

/** Validates and saves settings; re-installs the trigger if its interval changed. */
function adminSaveSettings(values) {
  try {
    var access = requireAdmin_();
    values = values || {};
    var errors = [];
    var clean = {};
    Object.keys(values).forEach(function (key) {
      var def = DEFAULT_SETTINGS[key];
      if (!def) return; // ignore unknown keys
      var v = values[key];
      if (def.type === 'bool') {
        clean[key] = v === true || v === 'true';
      } else if (def.type === 'int') {
        var n = parseInt(v, 10);
        if (isNaN(n) || n < def.min || n > def.max) errors.push(key + ' ต้องอยู่ระหว่าง ' + def.min + ' ถึง ' + def.max);
        else clean[key] = n;
      } else if (def.type === 'enum') {
        var m = parseInt(v, 10);
        if (def.options.indexOf(m) === -1) errors.push(key + ' ต้องเป็นค่าใดค่าหนึ่งใน ' + def.options.join(', '));
        else clean[key] = m;
      } else if (def.type === 'emails') {
        var list = String(v || '').split(/[,;\s]+/).map(function (s) { return s.trim(); }).filter(String);
        var bad = list.filter(function (s) { return !/^[^@\s<>"]+@[^@\s<>"]+\.[a-z]{2,}$/i.test(s); });
        if (bad.length) errors.push('อีเมลไม่ถูกต้อง: ' + bad.join(', '));
        else if (list.length > 50) errors.push('ผู้รับการแจ้งเตือนได้สูงสุด 50 อีเมล');
        else clean[key] = list.join(',');
      } else if (def.type === 'hosts') {
        var hosts = String(v || '').split(/[,\s]+/).map(function (s) { return s.trim().toLowerCase(); }).filter(String);
        var badHosts = hosts.filter(function (h) {
          return !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(h) || /^\d+(\.\d+)*$/.test(h);
        });
        if (!hosts.length) errors.push('ต้องมีโดเมนที่อนุญาตอย่างน้อย 1 รายการ');
        else if (badHosts.length) errors.push('ชื่อโดเมนไม่ถูกต้อง: ' + badHosts.join(', '));
        else clean[key] = hosts.join(',');
      } else {
        clean[key] = String(v || '').substring(0, 500);
      }
    });
    if (errors.length) throw userError_(errors.join(' '));
    var before = DatabaseService.getSettings();
    var after = DatabaseService.saveSettings(clean);
    var trig = null;
    if (clean.monitoringIntervalMinutes !== undefined && clean.monitoringIntervalMinutes !== before.monitoringIntervalMinutes &&
        MonitoringService.getEngineStatus().autoMonitoring) {
      trig = installTrigger_();
    }
    var diff = {};
    Object.keys(clean).forEach(function (k) { if (String(before[k]) !== String(after[k])) diff[k] = { from: before[k], to: after[k] }; });
    DatabaseService.audit(access.email, 'UPDATE_SETTINGS', '', diff);
    return { settings: after, triggerReinstalled: trig };
  } catch (e) { throw safeError_(e); }
}

/** Turns automatic monitoring (the time-driven trigger) on or off. */
function adminSetAutoMonitoring(enabled) {
  try {
    var access = requireAdmin_();
    var r = enabled === true ? installTrigger_() : { removed: removeTriggers_() };
    DatabaseService.audit(access.email, enabled === true ? 'AUTO_MONITORING_ON' : 'AUTO_MONITORING_OFF', '', r);
    return MonitoringService.getEngineStatus();
  } catch (e) { throw safeError_(e); }
}

/** Recent rows from Monitoring Logs, System Events or Audit Log. */
function adminGetLogs(kind, limit) {
  try {
    requireAdmin_();
    var name = kind === 'events' ? SHEETS.EVENTS : kind === 'audit' ? SHEETS.AUDIT : SHEETS.LOGS;
    var n = Math.min(Math.max(parseInt(limit, 10) || 200, 1), 1000);
    var rows = DatabaseService.tail(name, n).map(function (r) {
      var o = {};
      Object.keys(r).forEach(function (k) { o[k] = r[k] instanceof Date ? r[k].toISOString() : r[k]; });
      return o;
    });
    return { kind: kind || 'logs', headers: SCHEMAS[name], rows: rows };
  } catch (e) { throw safeError_(e); }
}

function adminExportCsv(params) {
  try {
    var access = requireAdmin_();
    var out = AnalyticsService.toCsv(params || {});
    DatabaseService.audit(access.email, 'EXPORT_CSV', '', { rows: out.rows, params: params || {} });
    return out;
  } catch (e) { throw safeError_(e); }
}

/** Sends a test message through every enabled channel. */
function adminSendTestAlert() {
  try {
    var access = requireAdmin_();
    rateLimit_('TEST_ALERT', 30, 'กรุณารอ 30 วินาทีก่อนส่งการแจ้งเตือนทดสอบอีกครั้ง');
    var settings = DatabaseService.getSettings();
    var res = AlertService.send([{ systemId: 'test', systemName: 'Test', url: '', type: 'TEST',
      message: '✅ ทดสอบการแจ้งเตือนจาก ACE LIVE Monitoring โดย ' + (access.email || 'admin') + '.' }], settings);
    DatabaseService.audit(access.email, 'TEST_ALERT', '', res);
    return res;
  } catch (e) { throw safeError_(e); }
}

/** Validates a URL against the safety rules without saving it. */
function adminValidateUrl(url) {
  try {
    requireAdmin_();
    return SystemRegistry.checkUrlSafety(String(url || '').trim(), DatabaseService.getSettings());
  } catch (e) { throw safeError_(e); }
}

/** Re-initialises / validates the database sheets. */
function adminInitializeDatabase() {
  try {
    var access = requireAdmin_();
    var r = DatabaseService.initialize();
    DatabaseService.audit(access.email, 'INIT_DATABASE', '', { sheets: r.sheets, seeded: r.systemsSeeded });
    return r;
  } catch (e) { throw safeError_(e); }
}

function stripRow_(s) {
  if (!s) return s;
  var c = JSON.parse(JSON.stringify(s));
  delete c._row;
  return c;
}
