/**
 * ============================================================================
 * MonitoringService.gs — the monitoring engine.
 * ============================================================================
 *
 * HOW A CHECK WORKS
 *  1. The system URL is fetched with followRedirects:false. Redirects are
 *     followed MANUALLY (max 5 hops) so every Location header can be
 *     inspected. This is what lets us tell a healthy Apps Script web app
 *     (302 → script.googleusercontent.com → 200) apart from one that needs a
 *     Google sign-in (302 → accounts.google.com). Plain "followRedirects:true"
 *     hides that difference and would report login pages as ONLINE.
 *  2. Response time is measured end-to-end across all hops, per system.
 *     Checks run sequentially on purpose: UrlFetchApp.fetchAll() cannot time
 *     individual requests, so it would produce meaningless response times.
 *     Per-system check intervals and the run-time guard keep runs short.
 *  3. Transient failures (OFFLINE / UNKNOWN from a network exception) are
 *     retried once after a short pause before being recorded.
 *  4. If the system has a Health Check URL, it is fetched too. A health
 *     endpoint is the only reliable way to verify the application itself
 *     works — HTTP 200 on the main URL proves reachability only.
 *
 * STATUS CLASSIFICATION (see classifyHttp_ / classifyException_)
 *  ONLINE             final 2xx without a sign-in page / known error page
 *  OFFLINE            DNS / connection / timeout failure, or slower than the
 *                     system's configured timeout
 *  ERROR              404/410, 5xx, other unexpected HTTP codes, Apps Script
 *                     error pages, failing health check
 *  ACCESS_RESTRICTED  401/403, redirect to accounts.google.com, permission
 *                     pages
 *  UNKNOWN            429 rate limiting, too many redirects, redirect to a
 *                     non-allowed host, quota errors, anything ambiguous
 */
var MonitoringService = {

  // ------------------------------------------------------------- public API

  /**
   * Runs a monitoring cycle under a script lock (no overlapping jobs).
   * @param {Object} opts { manual:boolean, systemIds:string[]|null, scheduled:boolean }
   */
  runCycle: function (opts) {
    opts = opts || {};
    var lock = LockService.getScriptLock();
    if (!lock.tryLock(ENGINE.LOCK_WAIT_MS)) {
      return { skipped: true, reason: 'Another monitoring run is already in progress. Try again in a moment.' };
    }
    var started = Date.now();
    var props = PropertiesService.getScriptProperties();
    try {
      var settings = DatabaseService.getSettings();
      var systems;
      if (opts.systemIds && opts.systemIds.length) {
        systems = SystemRegistry.getAll().filter(function (s) { return opts.systemIds.indexOf(s.id) !== -1; });
      } else {
        systems = SystemRegistry.getEnabled();
      }
      var states = this.loadStates();
      var now = Date.now();
      if (opts.scheduled) {
        // Respect each system's own interval (30 s slack for trigger jitter).
        systems = systems.filter(function (s) {
          var st = states[s.id];
          if (!st || !st.lastChecked) return true;
          return now - new Date(st.lastChecked).getTime() >= s.checkIntervalMinutes * 60000 - 30000;
        });
      }

      var logs = [];
      var events = [];
      var pendingAlerts = [];
      var results = [];
      var skippedForTime = [];
      var self = this;

      systems.forEach(function (sys) {
        if (Date.now() - started > ENGINE.MAX_RUN_MS) { skippedForTime.push(sys.id); return; }
        var r = self.checkSystem(sys, !!opts.manual);
        var prev = states[sys.id] || null;
        var next = self.nextState_(prev, r, settings);
        states[sys.id] = next;
        results.push(self.publicResult_(sys, next));

        logs.push([new Date(r.checkedAt), sys.id, sys.name, r.status,
          r.httpCode === null ? '' : r.httpCode, r.responseTime === null ? '' : r.responseTime,
          r.status === STATUS.ONLINE ? '' : r.detail, r.checkMethod]);

        if (prev && prev.status && prev.status !== r.status) {
          events.push([new Date(r.checkedAt), sys.id, EVENT_TYPE.STATUS_CHANGE, prev.status, r.status,
            sys.name + ': ' + prev.status + ' → ' + r.status + (r.status === STATUS.ONLINE ? '' : ' (' + r.detail + ')')]);
        }
        var alerts = AlertService.evaluate(sys, prev, next, settings);
        alerts.forEach(function (a) {
          events.push([new Date(r.checkedAt), sys.id, a.type, prev ? prev.status : '', next.status, a.message]);
          pendingAlerts.push(a);
        });
        // Alert state (e.g. "down alert sent") is updated by evaluate() on next.
      });

      DatabaseService.appendRows(SHEETS.LOGS, logs);
      DatabaseService.appendEvents(events);
      this.saveStates(states, results.map(function (r) { return r.id; }));
      var delivery = AlertService.dispatch(pendingAlerts, settings);

      var summary = {
        at: new Date().toISOString(),
        durationMs: Date.now() - started,
        checked: results.length,
        skippedForTime: skippedForTime,
        manual: !!opts.manual,
        scheduled: !!opts.scheduled,
        alerts: delivery
      };
      props.setProperty(PROPERTY_KEYS.ENGINE_LAST_RUN, JSON.stringify(summary));
      props.deleteProperty(PROPERTY_KEYS.ENGINE_LAST_ERROR);
      CacheService.getScriptCache().remove('ANALYTICS_24H');
      return { skipped: false, summary: summary, results: results };
    } catch (e) {
      var msg = String(e && e.message ? e.message : e);
      props.setProperty(PROPERTY_KEYS.ENGINE_LAST_ERROR, JSON.stringify({ at: new Date().toISOString(), message: msg }));
      try {
        DatabaseService.appendEvents([[new Date(), '', EVENT_TYPE.ENGINE_ERROR, '', '', 'Monitoring run failed: ' + msg]]);
      } catch (ignore) { /* database may be the failure */ }
      console.error('Monitoring run failed: ' + (e && e.stack ? e.stack : msg));
      throw e;
    } finally {
      lock.releaseLock();
    }
  },

  /** Checks one system (main URL + optional health endpoint). Never throws. */
  checkSystem: function (sys, manual) {
    var settings = DatabaseService.getSettings();
    var main = this.probeWithRetry_(sys.url, sys.timeoutMs, settings);
    var result = {
      status: main.status,
      httpCode: main.httpCode,
      responseTime: main.responseTime,
      detail: main.detail,
      healthVerified: false,
      checkMethod: manual ? CHECK_METHOD.HTTP_MANUAL : CHECK_METHOD.HTTP_SCHEDULED,
      checkedAt: new Date().toISOString()
    };
    if (sys.healthCheckUrl) {
      var health = this.probeHealth_(sys.healthCheckUrl, sys.timeoutMs, settings);
      result.checkMethod = manual ? CHECK_METHOD.HEALTH_MANUAL : CHECK_METHOD.HEALTH_SCHEDULED;
      if (health.healthy) {
        result.status = STATUS.ONLINE;
        result.healthVerified = true;
        result.detail = 'Health check passed' + (health.detail ? ' (' + health.detail + ')' : '') +
          (main.status !== STATUS.ONLINE ? '. Main URL: ' + main.status + ' — ' + main.detail : '');
        if (result.responseTime === null) result.responseTime = health.responseTime;
      } else if (health.status === STATUS.ACCESS_RESTRICTED) {
        // Health endpoint itself is behind sign-in: fall back to main result.
        result.detail = main.detail + ' | Health endpoint requires sign-in — deploy it with access "Anyone".';
      } else if (health.status === STATUS.OFFLINE && DOWN_STATUSES.concat([STATUS.UNKNOWN]).indexOf(main.status) !== -1) {
        result.status = STATUS.OFFLINE;
        result.detail = 'Main URL: ' + main.detail + ' | Health: ' + health.detail;
      } else {
        result.status = STATUS.ERROR;
        result.detail = 'Health check failed: ' + health.detail;
        if (result.httpCode === null) result.httpCode = health.httpCode;
      }
    }
    return result;
  },

  /** Loads all per-system states (one Script Properties read). */
  loadStates: function () {
    var all = PropertiesService.getScriptProperties().getProperties();
    var out = {};
    Object.keys(all).forEach(function (k) {
      if (k.indexOf(PROPERTY_KEYS.STATE_PREFIX) !== 0) return;
      try { out[k.substring(PROPERTY_KEYS.STATE_PREFIX.length)] = JSON.parse(all[k]); } catch (ignore) { /* skip */ }
    });
    return out;
  },

  /** Saves the states of the given system ids in one batch write. */
  saveStates: function (states, ids) {
    var batch = {};
    ids.forEach(function (id) {
      if (states[id]) batch[PROPERTY_KEYS.STATE_PREFIX + id] = JSON.stringify(states[id]);
    });
    if (Object.keys(batch).length) PropertiesService.getScriptProperties().setProperties(batch, false);
  },

  /** Registry + latest state merged, for the dashboard. */
  getSystemsWithState: function () {
    var states = this.loadStates();
    var self = this;
    return SystemRegistry.getAll().map(function (s) { return self.publicResult_(s, states[s.id] || null); });
  },

  /** Engine status block for the dashboard header. */
  getEngineStatus: function () {
    var props = PropertiesService.getScriptProperties();
    var parse = function (k) { try { return JSON.parse(props.getProperty(k) || 'null'); } catch (e) { return null; } };
    var triggers = ScriptApp.getProjectTriggers().filter(function (t) { return t.getHandlerFunction() === TRIGGER_HANDLER; });
    var settings = DatabaseService.getSettings();
    return {
      autoMonitoring: triggers.length > 0,
      triggerCount: triggers.length,
      intervalMinutes: settings.monitoringIntervalMinutes,
      lastRun: parse(PROPERTY_KEYS.ENGINE_LAST_RUN),
      lastError: parse(PROPERTY_KEYS.ENGINE_LAST_ERROR)
    };
  },

  // ------------------------------------------------------------- internals

  publicResult_: function (sys, st) {
    st = st || {};
    return {
      id: sys.id, name: sys.name, url: sys.url, description: sys.description, category: sys.category,
      enabled: sys.enabled, checkIntervalMinutes: sys.checkIntervalMinutes, timeoutMs: sys.timeoutMs,
      hasHealthCheck: !!sys.healthCheckUrl,
      status: st.status || STATUS.UNKNOWN,
      httpCode: st.httpCode === undefined ? null : st.httpCode,
      responseTime: st.responseTime === undefined ? null : st.responseTime,
      detail: st.detail || (st.status ? '' : 'Not checked yet'),
      healthVerified: !!st.healthVerified,
      lastChecked: st.lastChecked || null,
      lastSuccess: st.lastSuccess || null,
      lastError: st.lastError || '',
      lastErrorAt: st.lastErrorAt || null,
      statusSince: st.since || null,
      consecutiveFailures: st.consecutiveFailures || 0,
      checkMethod: st.checkMethod || ''
    };
  },

  /** Computes the next persisted state from the previous state and a result. */
  nextState_: function (prev, r, settings) {
    prev = prev || {};
    var reachable = REACHABLE_STATUSES.indexOf(r.status) !== -1;
    var failing = DOWN_STATUSES.indexOf(r.status) !== -1;
    return {
      status: r.status,
      httpCode: r.httpCode,
      responseTime: r.responseTime,
      detail: r.detail,
      healthVerified: r.healthVerified,
      checkMethod: r.checkMethod,
      lastChecked: r.checkedAt,
      lastSuccess: reachable ? r.checkedAt : (prev.lastSuccess || null),
      lastError: r.status === STATUS.ONLINE ? (prev.lastError || '') : String(r.detail || '').substring(0, 300),
      lastErrorAt: r.status === STATUS.ONLINE ? (prev.lastErrorAt || null) : r.checkedAt,
      since: prev.status === r.status && prev.since ? prev.since : r.checkedAt,
      consecutiveFailures: failing ? (prev.consecutiveFailures || 0) + 1 : 0,
      slow: r.status === STATUS.ONLINE && r.responseTime !== null && r.responseTime > settings.responseTimeThresholdMs,
      downAlertSent: !!prev.downAlertSent,
      restrictedAlertSent: !!prev.restrictedAlertSent
    };
  },

  probeWithRetry_: function (url, timeoutMs, settings) {
    var first = this.probeUrl_(url, timeoutMs, settings);
    if (first.retryable) {
      Utilities.sleep(ENGINE.RETRY_DELAY_MS);
      var second = this.probeUrl_(url, timeoutMs, settings);
      second.detail = second.detail + (second.status === first.status ? ' (confirmed on retry)' : ' (first attempt: ' + first.detail + ')');
      return second;
    }
    return first;
  },

  /**
   * Fetches a URL following redirects manually, timing the whole chain.
   * @return {{status,httpCode,responseTime,detail,retryable,body}}
   */
  probeUrl_: function (url, timeoutMs, settings) {
    var current = url;
    var t0 = Date.now();
    var hops = 0;
    try {
      while (true) {
        var resp = UrlFetchApp.fetch(current, {
          method: 'get',
          followRedirects: false,
          muteHttpExceptions: true,
          validateHttpsCertificates: true,
          headers: { 'Cache-Control': 'no-cache' }
        });
        var code = resp.getResponseCode();
        if (code >= 300 && code < 400) {
          var headers = resp.getHeaders();
          var location = headers.Location || headers.location || '';
          if (!location) {
            return this.finish_(STATUS.ERROR, code, t0, timeoutMs, 'HTTP ' + code + ' redirect without Location header');
          }
          var next = this.resolveUrl_(current, location);
          if (this.isGoogleLogin_(next)) {
            return this.finish_(STATUS.ACCESS_RESTRICTED, code, t0, timeoutMs,
              'Redirects to Google sign-in — the app requires login or is limited to a Workspace domain. Reachability confirmed, app health not verified.');
          }
          var safe = SystemRegistry.checkUrlSafety(next, settings);
          if (!safe.ok) {
            return this.finish_(STATUS.UNKNOWN, code, t0, timeoutMs, 'Redirect to a host that is not allowed for monitoring (' + this.hostOf_(next) + ')');
          }
          hops++;
          if (hops > ENGINE.MAX_REDIRECTS) {
            return this.finish_(STATUS.UNKNOWN, code, t0, timeoutMs, 'Too many redirects');
          }
          current = next;
          continue;
        }
        var body = '';
        try { body = resp.getContentText().substring(0, ENGINE.MAX_BODY_SNIFF_CHARS); } catch (ignore) { body = ''; }
        var cls = this.classifyHttp_(code, body);
        var out = this.finish_(cls.status, code, t0, timeoutMs, cls.detail);
        out.body = body;
        return out;
      }
    } catch (e) {
      var ex = this.classifyException_(e);
      return {
        status: ex.status, httpCode: null, responseTime: Date.now() - t0,
        detail: ex.detail, retryable: ex.retryable, body: ''
      };
    }
  },

  /** Applies the per-system timeout and builds a result object. */
  finish_: function (status, code, t0, timeoutMs, detail) {
    var elapsed = Date.now() - t0;
    if (elapsed > timeoutMs && (status === STATUS.ONLINE || status === STATUS.ACCESS_RESTRICTED)) {
      return { status: STATUS.OFFLINE, httpCode: code, responseTime: elapsed, retryable: false,
        detail: 'Responded in ' + elapsed + ' ms, exceeding the configured timeout of ' + timeoutMs + ' ms' };
    }
    return { status: status, httpCode: code, responseTime: elapsed, detail: detail, retryable: false };
  },

  /** Classification of a final (non-redirect) HTTP response. */
  classifyHttp_: function (code, body) {
    var b = String(body || '');
    if (code >= 200 && code < 300) {
      if (/accounts\.google\.com\/(ServiceLogin|v3\/signin|signin|AccountChooser)/i.test(b) && /<form|identifier|signin/i.test(b)) {
        return { status: STATUS.ACCESS_RESTRICTED, detail: 'Page is a Google sign-in screen. Reachability confirmed, app health not verified.' };
      }
      if (/You need access|You need permission|do not have permission|ไม่มีสิทธิ์|ต้องได้รับสิทธิ์/i.test(b)) {
        return { status: STATUS.ACCESS_RESTRICTED, detail: 'Page reports missing permission for the monitoring account.' };
      }
      if (/Script function not found|Sorry, unable to open the file at this time|ขออภัย ไม่สามารถเปิดไฟล์ได้ในขณะนี้/i.test(b)) {
        return { status: STATUS.ERROR, detail: 'Apps Script returned an error page (deployment missing, disabled or doGet not found).' };
      }
      return { status: STATUS.ONLINE, detail: 'Reachable (HTTP ' + code + '). Internal features not verified — add a Health Check URL for full health.' };
    }
    if (code === 401 || code === 403) {
      return { status: STATUS.ACCESS_RESTRICTED, detail: 'HTTP ' + code + ' — authentication or permission required.' };
    }
    if (code === 404 || code === 410) {
      return { status: STATUS.ERROR, detail: 'HTTP ' + code + ' — deployment not found (removed or URL changed?).' };
    }
    if (code === 429) {
      return { status: STATUS.UNKNOWN, detail: 'HTTP 429 — rate limited, result not reliable.' };
    }
    if (code >= 500) {
      return { status: STATUS.ERROR, detail: 'HTTP ' + code + ' — server error.' };
    }
    return { status: STATUS.ERROR, detail: 'Unexpected HTTP ' + code + '.' };
  },

  /** Classification of a UrlFetchApp exception. */
  classifyException_: function (e) {
    var msg = String(e && e.message ? e.message : e);
    var short = msg.replace(/https?:\/\/\S+/g, '[url]').substring(0, 200);
    if (/Service invoked too many times|Bandwidth quota|quota/i.test(msg)) {
      return { status: STATUS.UNKNOWN, retryable: false, detail: 'Apps Script UrlFetch quota reached — check skipped: ' + short };
    }
    if (/timed? ?out|timeout|DNS|Address unavailable|unreachable|refused|reset|SSL|certificate|handshake|Network|Unexpected error/i.test(msg)) {
      return { status: STATUS.OFFLINE, retryable: true, detail: 'Connection failed: ' + short };
    }
    return { status: STATUS.UNKNOWN, retryable: true, detail: 'Monitoring request failed: ' + short };
  },

  /**
   * Health endpoint contract (see README):
   *  HTTP 200 and either plain text "OK" or JSON {"status":"ok"|"healthy"|"up"|"pass"}.
   *  JSON {"status":"degraded"|"fail"|"error", "message":"..."} is reported as ERROR.
   */
  probeHealth_: function (url, timeoutMs, settings) {
    var r = this.probeWithRetry_(url, timeoutMs, settings);
    if (r.status !== STATUS.ONLINE) {
      return { healthy: false, status: r.status, httpCode: r.httpCode, responseTime: r.responseTime, detail: r.detail };
    }
    var body = String(r.body || '').trim();
    var ok = /^(ok|healthy|up|pass)$/i.test(body);
    var detail = '';
    if (!ok) {
      try {
        var json = JSON.parse(body);
        var st = String(json.status || json.state || '').toLowerCase();
        ok = ['ok', 'healthy', 'up', 'pass'].indexOf(st) !== -1;
        detail = json.message ? String(json.message).substring(0, 200) : (st ? 'status=' + st : '');
      } catch (parseErr) {
        detail = 'Unexpected health response (expected "OK" or JSON {"status":"ok"})';
      }
    }
    return { healthy: ok, status: ok ? STATUS.ONLINE : STATUS.ERROR, httpCode: r.httpCode, responseTime: r.responseTime,
      detail: ok ? detail : (detail || 'Health endpoint reported a failure') };
  },

  isGoogleLogin_: function (url) {
    var host = this.hostOf_(url);
    return host === 'accounts.google.com' || /\/ServiceLogin|\/accounts\/|\/v3\/signin/i.test(url) && host.indexOf('google.com') !== -1;
  },

  hostOf_: function (url) {
    var m = /^[a-z]+:\/\/([^\/?#:]+)/i.exec(url);
    return m ? m[1].toLowerCase() : '';
  },

  resolveUrl_: function (base, location) {
    if (/^https?:\/\//i.test(location)) return location;
    var origin = /^(https?:\/\/[^\/?#]+)/i.exec(base)[1];
    if (location.indexOf('//') === 0) return 'https:' + location;
    if (location.charAt(0) === '/') return origin + location;
    var path = base.replace(/[?#].*$/, '');
    return path.substring(0, path.lastIndexOf('/') + 1) + location;
  }
};
