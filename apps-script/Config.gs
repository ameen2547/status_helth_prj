/**
 * ============================================================================
 * ACE LIVE SYSTEM MONITORING PORTAL
 * Config.gs — static configuration, constants, schemas and seed data.
 * ============================================================================
 *
 * ARCHITECTURE NOTE
 * -----------------
 * Google Apps Script loads every .gs file into ONE global scope, and any
 * top-level function whose name does NOT end with "_" can be invoked from the
 * browser through google.script.run. For that reason:
 *   - Service modules are plain objects (MonitoringService, AlertService, ...).
 *     Objects are never callable from the client.
 *   - Private helpers end with "_".
 *   - The only client-callable functions live in Code.gs and AdminService.gs,
 *     and every one of them performs a server-side authorization check.
 *
 * Nothing in this file is secret. Secrets (webhooks, tokens, admin list)
 * live in Script Properties — see PROPERTY_KEYS below and README.md.
 */

var APP = {
  NAME: 'ACE LIVE SYSTEM MONITORING',
  SUBTITLE: 'System Monitoring Portal',
  VERSION: '1.2.0',
  TIMEZONE: 'Asia/Bangkok'
};

/** Status values used everywhere (backend, sheets, frontend). */
var STATUS = {
  ONLINE: 'ONLINE',
  OFFLINE: 'OFFLINE',
  ERROR: 'ERROR',
  ACCESS_RESTRICTED: 'ACCESS_RESTRICTED',
  UNKNOWN: 'UNKNOWN'
};

/** Statuses that count as "the endpoint answered" for availability maths. */
var REACHABLE_STATUSES = [STATUS.ONLINE, STATUS.ACCESS_RESTRICTED];
/** Statuses that count as downtime. */
var DOWN_STATUSES = [STATUS.OFFLINE, STATUS.ERROR];

/** How a check was performed (stored in Monitoring Logs → Check Method). */
var CHECK_METHOD = {
  HTTP_SCHEDULED: 'HTTP/SCHEDULED',
  HTTP_MANUAL: 'HTTP/MANUAL',
  HEALTH_SCHEDULED: 'HEALTH/SCHEDULED',
  HEALTH_MANUAL: 'HEALTH/MANUAL'
};

/** Sheet names. */
var SHEETS = {
  SYSTEMS: 'Systems',
  LOGS: 'Monitoring Logs',
  EVENTS: 'System Events',
  SETTINGS: 'Settings',
  AUDIT: 'Audit Log'
};

/**
 * Sheet schemas. Header order is the column order. DatabaseService validates
 * headers on every initialisation and refuses to write into a sheet whose
 * headers were changed by hand (to avoid silently corrupting data).
 */
var SCHEMAS = {};
SCHEMAS[SHEETS.SYSTEMS] = [
  'System ID', 'Name', 'URL', 'Description', 'Category', 'Enabled',
  'Check Interval', 'Timeout', 'Health Check URL', 'Created At', 'Updated At', 'Open Mode'
];
SCHEMAS[SHEETS.LOGS] = [
  'Timestamp', 'System ID', 'System Name', 'Status', 'HTTP Code',
  'Response Time', 'Error Message', 'Check Method'
];
SCHEMAS[SHEETS.EVENTS] = [
  'Event Timestamp', 'System ID', 'Event Type', 'Previous Status',
  'New Status', 'Description'
];
SCHEMAS[SHEETS.SETTINGS] = ['Key', 'Value', 'Description', 'Updated At'];
SCHEMAS[SHEETS.AUDIT] = ['Timestamp', 'User', 'Action', 'Target', 'Details'];

/** How an app opens from the Apps page: inside the portal (iframe) or in a new tab. */
var OPEN_MODES = ['embed', 'newtab'];

/** Event types written to System Events. */
var EVENT_TYPE = {
  STATUS_CHANGE: 'STATUS_CHANGE',
  DOWN: 'DOWN',
  RECOVERED: 'RECOVERED',
  REPEATED_FAILURE: 'REPEATED_FAILURE',
  SLOW_RESPONSE: 'SLOW_RESPONSE',
  ACCESS_RESTRICTED: 'ACCESS_RESTRICTED',
  ENGINE_ERROR: 'ENGINE_ERROR'
};

/** Script Properties keys. Values are set by an admin; never sent to the browser. */
var PROPERTY_KEYS = {
  SPREADSHEET_ID: 'SPREADSHEET_ID',
  ADMIN_EMAILS: 'ADMIN_EMAILS',                   // comma separated
  ALLOWED_VIEWER_DOMAIN: 'ALLOWED_VIEWER_DOMAIN', // e.g. g.isma.ac.th (optional)
  VIEWER_EMAILS: 'VIEWER_EMAILS',                 // optional extra allow-list
  GOOGLE_CHAT_WEBHOOK_URL: 'GOOGLE_CHAT_WEBHOOK_URL',
  LINE_CHANNEL_ACCESS_TOKEN: 'LINE_CHANNEL_ACCESS_TOKEN',
  LINE_TARGET_ID: 'LINE_TARGET_ID',               // user / group / room id
  STATE_PREFIX: 'STATE_',                         // STATE_<systemId> = JSON
  ENGINE_LAST_RUN: 'ENGINE_LAST_RUN',
  ENGINE_LAST_ERROR: 'ENGINE_LAST_ERROR',
  ALERT_PREFIX: 'ALERT_'                          // ALERT_<systemId>_<type> = epoch ms
};

/** Time-based trigger frequencies that Apps Script supports for everyMinutes(). */
var ALLOWED_TRIGGER_MINUTES = [1, 5, 10, 15, 30];
var TRIGGER_HANDLER = 'monitoringTriggerHandler';

/** Engine limits — keep each run well under the 6 min Apps Script cap. */
var ENGINE = {
  MAX_RUN_MS: 4.5 * 60 * 1000,
  LOCK_WAIT_MS: 5000,
  RETRY_DELAY_MS: 1500,
  MAX_REDIRECTS: 5,
  MAX_BODY_SNIFF_CHARS: 20000,
  MANUAL_SYSTEM_COOLDOWN_SEC: 20,
  MANUAL_ALL_COOLDOWN_SEC: 60,
  CACHE_TTL_SEC: 120
};

/**
 * Settings stored in the Settings sheet. type drives validation in
 * AdminService. These are NOT secrets — secrets live in Script Properties.
 */
var DEFAULT_SETTINGS = {
  monitoringIntervalMinutes: { value: 5, type: 'enum', options: ALLOWED_TRIGGER_MINUTES, description: 'Trigger frequency in minutes (Apps Script allows 1, 5, 10, 15, 30)' },
  defaultCheckIntervalMinutes: { value: 5, type: 'int', min: 1, max: 1440, description: 'Default per-system check interval for new systems' },
  defaultTimeoutMs: { value: 30000, type: 'int', min: 1000, max: 60000, description: 'Default response time limit for new systems (ms)' },
  dashboardAutoRefreshSeconds: { value: 60, type: 'int', min: 15, max: 3600, description: 'How often the dashboard re-reads results when auto refresh is on' },
  logRetentionDays: { value: 90, type: 'int', min: 7, max: 730, description: 'Monitoring Logs / Events older than this are purged daily' },
  alertsEnabled: { value: true, type: 'bool', description: 'Master switch for alerts' },
  alertEmailEnabled: { value: true, type: 'bool', description: 'Send alerts by email (MailApp)' },
  alertChatEnabled: { value: false, type: 'bool', description: 'Send alerts to Google Chat (needs GOOGLE_CHAT_WEBHOOK_URL)' },
  alertLineEnabled: { value: false, type: 'bool', description: 'Send alerts to LINE Messaging API (needs LINE_CHANNEL_ACCESS_TOKEN + LINE_TARGET_ID)' },
  alertRecipients: { value: '', type: 'emails', description: 'Comma separated alert e-mail recipients' },
  alertOnDown: { value: true, type: 'bool', description: 'Alert when a system becomes OFFLINE / ERROR' },
  alertOnRecovery: { value: true, type: 'bool', description: 'Alert when a system recovers' },
  alertOnRestricted: { value: true, type: 'bool', description: 'Alert when access restriction is first detected' },
  alertOnSlow: { value: true, type: 'bool', description: 'Alert when response time exceeds the threshold' },
  responseTimeThresholdMs: { value: 8000, type: 'int', min: 500, max: 60000, description: 'Slow response alert threshold (ms)' },
  repeatedFailureThreshold: { value: 3, type: 'int', min: 2, max: 50, description: 'Consecutive failures before a repeated-failure alert' },
  alertCooldownMinutes: { value: 30, type: 'int', min: 1, max: 1440, description: 'Minimum minutes between identical alerts for one system' },
  allowedUrlHosts: { value: 'script.google.com,script.googleusercontent.com', type: 'hosts', description: 'Hosts that may be registered for monitoring (SSRF protection)' }
};

/** Categories offered in the admin form (free text is also accepted). */
var DEFAULT_CATEGORIES = ['Tracking', 'People', 'Operations', 'Live', 'Reporting', 'Central', 'Other'];

/**
 * Seed registry — written to the Systems sheet the first time the database is
 * initialised. After that the Systems sheet (managed through the Admin page)
 * is the single source of truth. URLs are preserved exactly as supplied.
 */
var SEED_SYSTEMS = [
  { id: 'ace-live-tracking', name: 'ACE LIVE Tracking', description: 'ระบบจัดการและติดตามยอด VJ ประจำวัน', category: 'Tracking',
    url: 'https://script.google.com/macros/s/AKfycbyQDAZb0AulFSiP5ooRXBO2bTYDkfiJxF7wUKSQ4AGNeWmcP02vaqFdrH-vHzp4idCMBg/exec' },
  { id: 'attendance', name: 'Attendance', description: 'ระบบบันทึกและติดตามการเข้างาน', category: 'People',
    url: 'https://script.google.com/macros/s/AKfycbxZHguoGmCs0B1Ddxo1YZN_KIlRfSabaKkQ3CfrTwkjuh6Fmr-JHel9rQZlE9LxszpA7g/exec' },
  { id: 'portal', name: 'Portal', description: 'ACE LIVE Operations Portal', category: 'Operations',
    url: 'https://script.google.com/macros/s/AKfycbykXi_svLi7BmHsHn4p8gUjuMp6qF5ZPfv0kdpTzV_YpHpg9IxuwPrzEAf-B3fNqY1C/exec' },
  { id: 'op', name: 'OP', description: 'OP Management System', category: 'Operations',
    url: 'https://script.google.com/macros/s/AKfycby_S2ZxAYYaH7EqyE9ExD3SYBrCBwUgAMIfesOXZZg2vrfe8RxZILSc-kn4lxKSz7qt/exec' },
  { id: 'live', name: 'Live', description: 'ACE LIVE Management System', category: 'Live',
    url: 'https://script.google.com/a/macros/g.isma.ac.th/s/AKfycbxe5KomX3jLFFuY6FPM_1mJLXfXS9xD3bAnb9oxZVZ2aBmYE2B8tNOXgV7NbRQkC1M53g/exec' },
  { id: 'mc-vj-manage', name: 'MC / VJ Manage', description: 'MC and VJ Management System', category: 'People',
    url: 'https://script.google.com/a/macros/g.isma.ac.th/s/AKfycbxE4EOghBmBkWyb9AoDDxFNmCzyks84quT_JEOlwDbFO3Yg9JW-RVT-EgKa2F1QH4Ur/exec' },
  { id: 'tv', name: 'TV', description: 'TV Management System', category: 'Live',
    url: 'https://script.google.com/macros/s/AKfycbxY38MJ8x9uTdyCWNPAAS1tJ3Qz7zgjk6qWgHqcmigq87Uw0-WhAoOpPi30VbbfVVuGVA/exec' },
  { id: 'ace-live-tracking-export', name: 'ACE LIVE Tracking For Export', description: 'ACE LIVE Tracking Export System', category: 'Reporting',
    url: 'https://script.google.com/a/macros/g.isma.ac.th/s/AKfycbywz_IAnQ-k-i4ihQ7Mlt6VuKhL_LOKCs11FE8OPxqPZMITq41PB9ZqqdgcsF-NYJyf/exec' },
  { id: 'ace-live-central', name: 'ACE LIVE CENTRAL', description: 'ACE LIVE Central Management System', category: 'Central',
    url: 'https://script.google.com/a/macros/g.isma.ac.th/s/AKfycbzc3QvWlE2uA5SD5AvuBLbYW-WamCNpYBHOVp8oPawKNB2mkHGJfWSfrrSefEZV-Jvn/exec' }
];

/**
 * Creates an error whose message is safe to show to users (Thai text).
 * Code.gs → safeError_() passes these through; any other error is replaced
 * with a generic message so internal details never reach the browser.
 */
function userError_(message) {
  var e = new Error(message);
  e.userFacing = true;
  return e;
}
