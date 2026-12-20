/**
 * ============================================================================
 * Code.gs — web app entry point, authorization, client API and triggers.
 * ============================================================================
 *
 * Every function here without a trailing "_" is reachable from the browser via
 * google.script.run, so EVERY one of them starts with requireViewer_() or
 * requireAdmin_(). Hiding a button in the UI is never treated as security.
 *
 * Roles
 *   Viewer  anyone allowed by the deployment AND (if set) ALLOWED_VIEWER_DOMAIN
 *           / VIEWER_EMAILS in Script Properties.
 *   Admin   the script owner, plus ADMIN_EMAILS in Script Properties.
 *
 * Identity comes from Session.getActiveUser(). Google only reveals that email
 * when the viewer is in the same Google Workspace domain as the deployer (or
 * the app executes as the user). See README → Security for details.
 */

// ===================================================================== WEB APP

function doGet(e) {
  var access = getAccess_();
  if (!access.viewer) {
    return HtmlService.createHtmlOutput(
      '<div style="font-family:sans-serif;background:#070a12;color:#e2e8f0;min-height:100vh;display:flex;align-items:center;justify-content:center">' +
      '<div style="text-align:center"><h2>ไม่มีสิทธิ์เข้าถึง</h2><p>บัญชีของคุณไม่ได้รับอนุญาตให้ใช้งาน ACE LIVE Monitoring Portal</p></div></div>')
      .setTitle('ACE LIVE | Access denied');
  }
  return HtmlService.createTemplateFromFile('Index').evaluate()
    .setTitle('ACE LIVE | System Monitoring')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT);
}

// ===================================================================== AUTH

function getAccess_() {
  var email = '';
  try { email = String(Session.getActiveUser().getEmail() || '').toLowerCase(); } catch (e) { email = ''; }
  var owner = '';
  try { owner = String(Session.getEffectiveUser().getEmail() || '').toLowerCase(); } catch (e2) { owner = ''; }
  var props = PropertiesService.getScriptProperties();
  var list = function (key) {
    return String(props.getProperty(key) || '').split(',').map(function (s) { return s.trim().toLowerCase(); }).filter(String);
  };
  var admins = list(PROPERTY_KEYS.ADMIN_EMAILS);
  var viewers = list(PROPERTY_KEYS.VIEWER_EMAILS);
  var domain = String(props.getProperty(PROPERTY_KEYS.ALLOWED_VIEWER_DOMAIN) || '').trim().toLowerCase();

  var isAdmin = !!email && (email === owner || admins.indexOf(email) !== -1);
  var viewer;
  if (isAdmin) viewer = true;
  else if (domain || viewers.length) {
    viewer = !!email && (viewers.indexOf(email) !== -1 || (domain && email.slice(-(domain.length + 1)) === '@' + domain));
  } else {
    // No viewer restriction configured: rely on the deployment's access setting.
    viewer = true;
  }
  return { email: email, viewer: viewer, admin: isAdmin };
}

function requireViewer_() {
  var a = getAccess_();
  if (!a.viewer) throw userError_('ไม่มีสิทธิ์เข้าถึง (Access denied)');
  return a;
}

function requireAdmin_() {
  var a = getAccess_();
  if (!a.admin) throw userError_('ต้องเป็นผู้ดูแลระบบ (Admin permission required)');
  return a;
}

/** Simple per-key rate limit using CacheService. Throws if hit. */
function rateLimit_(key, seconds, message) {
  var cache = CacheService.getScriptCache();
  if (cache.get('RL_' + key)) throw userError_(message);
  cache.put('RL_' + key, '1', seconds);
}

/** Converts server errors into safe messages for the browser. */
function safeError_(e) {
  var msg = String(e && e.message ? e.message : e);
  console.error(msg + (e && e.stack ? '\n' + e.stack : ''));
  if (e && e.userFacing) return new Error(msg);
  if (/Header mismatch|Cannot open monitoring database/.test(msg)) {
    return new Error('ฐานข้อมูลมีปัญหา: ' + msg);
  }
  return new Error('เกิดข้อผิดพลาดที่เซิร์ฟเวอร์ (รายละเอียดอยู่ใน Execution log)');
}

/**
 * Makes sure the database exists. Runs the full initialisation once (first
 * open after deployment) so the portal works even if setupPortal() was never
 * run. Cheap afterwards: a single Script Properties read.
 */
function ensureInitialized_() {
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('DB_READY') === APP.VERSION) return false;
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    if (props.getProperty('DB_READY') === APP.VERSION) return false;
    DatabaseService.initialize();
    props.setProperty('DB_READY', APP.VERSION);
    return true;
  } finally {
    lock.releaseLock();
  }
}

// ===================================================================== CLIENT API (viewer)

/** Everything the dashboard needs in one round trip (reads cached state only — no fetching). */
function getDashboardData() {
  try {
    var access = requireViewer_();
    ensureInitialized_();
    var settings = DatabaseService.getSettings();
    var systems = MonitoringService.getSystemsWithState();
    if (!access.admin) systems = systems.filter(function (s) { return s.enabled; });
    return {
      user: { email: access.email, isAdmin: access.admin },
      app: { name: APP.NAME, subtitle: APP.SUBTITLE, version: APP.VERSION, timezone: APP.TIMEZONE },
      serverTime: new Date().toISOString(),
      engine: MonitoringService.getEngineStatus(),
      summary: buildSummary_(systems),
      systems: systems,
      categories: SystemRegistry.getCategories(),
      refreshSeconds: settings.dashboardAutoRefreshSeconds
    };
  } catch (e) { throw safeError_(e); }
}

/** Summary cards computed from the latest real results. */
function buildSummary_(systems) {
  var enabled = systems.filter(function (s) { return s.enabled; });
  var count = function (st) { return enabled.filter(function (s) { return s.status === st; }).length; };
  var rts = enabled.filter(function (s) { return REACHABLE_STATUSES.indexOf(s.status) !== -1 && s.responseTime !== null; })
    .map(function (s) { return s.responseTime; });
  var overview = { availability: null, healthy: null, avgResponseMs: null, checks: 0 };
  try { overview = AnalyticsService.get24hOverview(); } catch (e) { console.warn('24h overview failed: ' + e); }
  var checked = enabled.filter(function (s) { return s.lastChecked; }).length;
  return {
    total: enabled.length,
    disabled: systems.length - enabled.length,
    online: count(STATUS.ONLINE),
    offline: count(STATUS.OFFLINE),
    error: count(STATUS.ERROR),
    restricted: count(STATUS.ACCESS_RESTRICTED),
    unknown: count(STATUS.UNKNOWN),
    checked: checked,
    avgResponseMs: rts.length ? Math.round(rts.reduce(function (a, b) { return a + b; }, 0) / rts.length) : null,
    availability24h: overview.availability,
    healthy24h: overview.healthy,
    checks24h: overview.checks
  };
}

/** Re-checks one system now (rate-limited per system). */
function checkSystemNow(systemId) {
  try {
    var access = requireViewer_();
    var sys = SystemRegistry.getById(String(systemId));
    if (!sys) throw userError_('ไม่พบระบบนี้');
    if (!sys.enabled && !access.admin) throw userError_('ไม่พบระบบนี้');
    rateLimit_('SYS_' + sys.id, ENGINE.MANUAL_SYSTEM_COOLDOWN_SEC, 'ตรวจถี่เกินไป กรุณารอ ' + ENGINE.MANUAL_SYSTEM_COOLDOWN_SEC + ' วินาที');
    var res = MonitoringService.runCycle({ manual: true, systemIds: [sys.id] });
    if (res.skipped) throw userError_(res.reason);
    return res.results[0];
  } catch (e) { throw safeError_(e); }
}

/** Re-checks all enabled systems (global rate limit protects UrlFetch quota). */
function refreshAllSystems() {
  try {
    var access = requireViewer_();
    if (!access.admin) {
      rateLimit_('ALL', ENGINE.MANUAL_ALL_COOLDOWN_SEC, 'เพิ่งตรวจทั้งหมดไปเมื่อไม่ถึง ' + ENGINE.MANUAL_ALL_COOLDOWN_SEC + ' วินาทีที่แล้ว กำลังแสดงผลล่าสุด');
    }
    var res = MonitoringService.runCycle({ manual: true });
    if (res.skipped) throw userError_(res.reason);
    return res.summary;
  } catch (e) { throw safeError_(e); }
}

function getMonitoringSummary() {
  try {
    requireViewer_();
    var systems = MonitoringService.getSystemsWithState().filter(function (s) { return s.enabled; });
    return { summary: buildSummary_(systems), engine: MonitoringService.getEngineStatus(), at: new Date().toISOString() };
  } catch (e) { throw safeError_(e); }
}

function getMonitoringHistory(params) {
  try {
    requireViewer_();
    return AnalyticsService.getHistory(params || {});
  } catch (e) { throw safeError_(e); }
}

function getSystemDetails(systemId) {
  try {
    var access = requireViewer_();
    var id = String(systemId);
    var sys = MonitoringService.getSystemsWithState().filter(function (s) { return s.id === id; })[0];
    if (!sys || (!sys.enabled && !access.admin)) throw userError_('ไม่พบระบบนี้');
    var analytics = AnalyticsService.getAnalytics({ range: '7d', systemId: id });
    var history = AnalyticsService.getHistory({ range: '7d', systemId: id, limit: 50 });
    return { system: sys, stats: analytics.overall, series: analytics.series, incidents: analytics.incidents, history: history.rows };
  } catch (e) { throw safeError_(e); }
}

function getAnalytics(params) {
  try {
    requireViewer_();
    return AnalyticsService.getAnalytics(params || {});
  } catch (e) { throw safeError_(e); }
}

// ===================================================================== ADMIN (editor + UI)

/**
 * ONE-TIME SETUP — run from the Apps Script editor.
 * Creates the database, seeds the 9 systems, installs the trigger and runs a first check.
 */
function setupPortal() {
  var access = requireAdmin_();
  var init = DatabaseService.initialize();
  PropertiesService.getScriptProperties().setProperty('DB_READY', APP.VERSION);
  var trig = installTrigger_();
  var first = MonitoringService.runCycle({ manual: true });
  DatabaseService.audit(access.email, 'SETUP_PORTAL', '', { spreadsheet: init.spreadsheetId, trigger: trig });
  var report = { database: init, trigger: trig, firstRun: first.summary || first };
  console.log(JSON.stringify(report, null, 2));
  return report;
}

function setupMonitoringTrigger() {
  try {
    var access = requireAdmin_();
    var r = installTrigger_();
    DatabaseService.audit(access.email, 'SETUP_TRIGGER', '', r);
    return r;
  } catch (e) { throw safeError_(e); }
}

function removeMonitoringTriggers() {
  try {
    var access = requireAdmin_();
    var n = removeTriggers_();
    DatabaseService.audit(access.email, 'REMOVE_TRIGGERS', '', { removed: n });
    return { removed: n };
  } catch (e) { throw safeError_(e); }
}

function runMonitoringNow() {
  try {
    var access = requireAdmin_();
    var r = MonitoringService.runCycle({ manual: true });
    DatabaseService.audit(access.email, 'RUN_MONITORING_NOW', '', r.summary || r);
    return r.summary || r;
  } catch (e) { throw safeError_(e); }
}

/** Removes existing monitoring triggers, then installs exactly one. */
function installTrigger_() {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var minutes = DatabaseService.getSettings().monitoringIntervalMinutes;
    if (ALLOWED_TRIGGER_MINUTES.indexOf(minutes) === -1) minutes = 5;
    removeTriggers_();
    ScriptApp.newTrigger(TRIGGER_HANDLER).timeBased().everyMinutes(minutes).create();
    return { installed: true, everyMinutes: minutes };
  } finally {
    lock.releaseLock();
  }
}

function removeTriggers_() {
  var n = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === TRIGGER_HANDLER) { ScriptApp.deleteTrigger(t); n++; }
  });
  return n;
}

// ===================================================================== TRIGGER HANDLER

/**
 * Time-driven trigger entry point. It is technically callable from the
 * browser too, so it verifies that the event's triggerUid belongs to a real
 * trigger of this project before doing anything.
 */
function monitoringTriggerHandler(e) {
  var uid = e && e.triggerUid ? String(e.triggerUid) : '';
  var genuine = !!uid && ScriptApp.getProjectTriggers().some(function (t) { return t.getUniqueId() === uid; });
  if (!genuine) throw new Error('monitoringTriggerHandler ใช้ได้เฉพาะจาก Trigger ตามเวลาเท่านั้น');
  ensureInitialized_();
  MonitoringService.runCycle({ scheduled: true });
  dailyMaintenance_();
}

/** Log retention, at most once per 24 h. */
function dailyMaintenance_() {
  var props = PropertiesService.getScriptProperties();
  var last = Number(props.getProperty('LAST_PURGE') || 0);
  if (Date.now() - last < 86400000) return;
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(ENGINE.LOCK_WAIT_MS)) return;
  try {
    var days = DatabaseService.getSettings().logRetentionDays;
    var cutoff = new Date(Date.now() - days * 86400000);
    var logs = DatabaseService.purgeOlderThan(SHEETS.LOGS, cutoff);
    var events = DatabaseService.purgeOlderThan(SHEETS.EVENTS, cutoff);
    var audit = DatabaseService.purgeOlderThan(SHEETS.AUDIT, new Date(Date.now() - Math.max(days, 365) * 86400000));
    props.setProperty('LAST_PURGE', String(Date.now()));
    if (logs || events || audit) DatabaseService.audit('system', 'RETENTION_PURGE', '', { logs: logs, events: events, audit: audit, days: days });
  } finally {
    lock.releaseLock();
  }
}
