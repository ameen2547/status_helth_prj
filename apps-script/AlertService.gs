/**
 * ============================================================================
 * AlertService.gs — alert evaluation, deduplication and delivery.
 * ============================================================================
 *
 * Alert events
 *   DOWN               system becomes OFFLINE / ERROR (once per outage)
 *   RECOVERED          system returns to ONLINE / ACCESS_RESTRICTED after a DOWN alert
 *   REPEATED_FAILURE   consecutive failures reach repeatedFailureThreshold (once per outage)
 *   SLOW_RESPONSE      response time crosses responseTimeThresholdMs (on transition only)
 *   ACCESS_RESTRICTED  restriction first detected (once until the status changes)
 *
 * Anti-spam
 *   - Transition based: an alert fires when a condition STARTS, not on every run.
 *   - Cooldown per system + event type (alertCooldownMinutes).
 *   - All alerts of one run are combined into ONE message per channel.
 *
 * Channels (each optional; secrets are read from Script Properties only)
 *   Email        MailApp, recipients from Settings → alertRecipients
 *   Google Chat  Script Property GOOGLE_CHAT_WEBHOOK_URL (incoming webhook)
 *   LINE         Messaging API push: LINE_CHANNEL_ACCESS_TOKEN + LINE_TARGET_ID
 *                (LINE Notify was discontinued in 2025 and is NOT used.)
 */
var AlertService = {

  /** Returns alerts triggered by this result; updates alert flags on next. */
  evaluate: function (sys, prev, next, settings) {
    var alerts = [];
    var prevStatus = prev ? prev.status : null;
    var isDown = DOWN_STATUSES.indexOf(next.status) !== -1;
    var isUp = REACHABLE_STATUSES.indexOf(next.status) !== -1;

    if (isDown && !next.downAlertSent && settings.alertOnDown) {
      alerts.push(this.make_(sys, EVENT_TYPE.DOWN, '🔴 ' + sys.name + ' is ' + next.status + ': ' + next.detail));
      next.downAlertSent = true;
    }
    if (isDown && next.consecutiveFailures === settings.repeatedFailureThreshold) {
      alerts.push(this.make_(sys, EVENT_TYPE.REPEATED_FAILURE,
        '⚠️ ' + sys.name + ' failed ' + next.consecutiveFailures + ' checks in a row (' + next.status + ').'));
    }
    if (isUp && next.downAlertSent) {
      if (settings.alertOnRecovery) {
        alerts.push(this.make_(sys, EVENT_TYPE.RECOVERED, '🟢 ' + sys.name + ' recovered (' + next.status +
          (next.responseTime !== null ? ', ' + next.responseTime + ' ms' : '') + ').'));
      }
      next.downAlertSent = false;
    }
    if (next.status === STATUS.ACCESS_RESTRICTED) {
      if (!next.restrictedAlertSent && prevStatus !== STATUS.ACCESS_RESTRICTED && settings.alertOnRestricted) {
        alerts.push(this.make_(sys, EVENT_TYPE.ACCESS_RESTRICTED, '🟡 ' + sys.name + ' requires sign-in / is restricted: ' + next.detail));
      }
      next.restrictedAlertSent = true;
    } else {
      next.restrictedAlertSent = false;
    }
    if (next.slow && !(prev && prev.slow) && settings.alertOnSlow) {
      alerts.push(this.make_(sys, EVENT_TYPE.SLOW_RESPONSE, '🐢 ' + sys.name + ' responded in ' + next.responseTime +
        ' ms (threshold ' + settings.responseTimeThresholdMs + ' ms).'));
    }
    return alerts;
  },

  make_: function (sys, type, message) {
    return { systemId: sys.id, systemName: sys.name, url: sys.url, type: type, message: message, at: new Date().toISOString() };
  },

  /** Applies cooldown, then sends one combined message per enabled channel. */
  dispatch: function (alerts, settings) {
    var result = { triggered: alerts.length, sent: 0, suppressed: 0, channels: {} };
    if (!alerts.length || !settings.alertsEnabled) return result;
    var props = PropertiesService.getScriptProperties();
    var now = Date.now();
    var cooldown = settings.alertCooldownMinutes * 60000;
    var toSend = [];
    var stamps = {};
    alerts.forEach(function (a) {
      var key = PROPERTY_KEYS.ALERT_PREFIX + a.systemId + '_' + a.type;
      var last = Number(props.getProperty(key) || 0);
      // Recovery messages always go out so an earlier DOWN is never left open.
      if (a.type !== EVENT_TYPE.RECOVERED && now - last < cooldown) { result.suppressed++; return; }
      toSend.push(a);
      stamps[key] = String(now);
    });
    if (!toSend.length) return result;
    result.channels = this.send(toSend, settings);
    var anyOk = Object.keys(result.channels).some(function (c) { return result.channels[c] === 'sent'; });
    if (anyOk) {
      props.setProperties(stamps, false);
      result.sent = toSend.length;
    }
    return result;
  },

  /** Sends to every enabled channel. Returns { channel: 'sent' | 'skipped: ...' | 'failed: ...' }. */
  send: function (alerts, settings) {
    var title = '[ACE LIVE Monitoring] ' + alerts.length + ' alert' + (alerts.length > 1 ? 's' : '');
    var lines = alerts.map(function (a) { return '• ' + a.message; });
    var text = title + '\n' + lines.join('\n') + '\n\n' +
      Utilities.formatDate(new Date(), APP.TIMEZONE, 'yyyy-MM-dd HH:mm:ss') + ' (' + APP.TIMEZONE + ')';
    var out = {};
    out.email = settings.alertEmailEnabled ? this.sendEmail_(title, alerts, text, settings) : 'skipped: disabled';
    out.googleChat = settings.alertChatEnabled ? this.sendChat_(text) : 'skipped: disabled';
    out.line = settings.alertLineEnabled ? this.sendLine_(text) : 'skipped: disabled';
    return out;
  },

  sendEmail_: function (subject, alerts, text, settings) {
    var to = String(settings.alertRecipients || '').split(',').map(function (s) { return s.trim(); }).filter(String);
    if (!to.length) return 'skipped: no recipients configured';
    try {
      if (MailApp.getRemainingDailyQuota() < 1) return 'failed: daily email quota exhausted';
      var esc = function (s) { return String(s).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); };
      var html = '<div style="font-family:Arial,sans-serif"><h3 style="color:#4338ca">' + esc(subject) + '</h3><ul>' +
        alerts.map(function (a) { return '<li><b>' + esc(a.type) + '</b> — ' + esc(a.message) + '</li>'; }).join('') +
        '</ul><p style="color:#64748b;font-size:12px">Sent by ACE LIVE System Monitoring Portal</p></div>';
      MailApp.sendEmail({ to: to.join(','), subject: subject, body: text, htmlBody: html, name: 'ACE LIVE Monitoring' });
      return 'sent';
    } catch (e) {
      console.error('Email alert failed: ' + e);
      return 'failed: ' + String(e.message || e).substring(0, 120);
    }
  },

  sendChat_: function (text) {
    var url = PropertiesService.getScriptProperties().getProperty(PROPERTY_KEYS.GOOGLE_CHAT_WEBHOOK_URL);
    if (!url) return 'skipped: GOOGLE_CHAT_WEBHOOK_URL not set';
    if (!/^https:\/\/chat\.googleapis\.com\//.test(url)) return 'failed: webhook URL must start with https://chat.googleapis.com/';
    try {
      var r = UrlFetchApp.fetch(url, { method: 'post', contentType: 'application/json; charset=UTF-8',
        payload: JSON.stringify({ text: text }), muteHttpExceptions: true });
      return r.getResponseCode() === 200 ? 'sent' : 'failed: HTTP ' + r.getResponseCode();
    } catch (e) {
      return 'failed: ' + String(e.message || e).substring(0, 120);
    }
  },

  sendLine_: function (text) {
    var props = PropertiesService.getScriptProperties();
    var token = props.getProperty(PROPERTY_KEYS.LINE_CHANNEL_ACCESS_TOKEN);
    var target = props.getProperty(PROPERTY_KEYS.LINE_TARGET_ID);
    if (!token || !target) return 'skipped: LINE_CHANNEL_ACCESS_TOKEN / LINE_TARGET_ID not set';
    try {
      var r = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', {
        method: 'post', contentType: 'application/json',
        headers: { Authorization: 'Bearer ' + token },
        payload: JSON.stringify({ to: target, messages: [{ type: 'text', text: text.substring(0, 4900) }] }),
        muteHttpExceptions: true
      });
      return r.getResponseCode() === 200 ? 'sent' : 'failed: HTTP ' + r.getResponseCode();
    } catch (e) {
      return 'failed: ' + String(e.message || e).substring(0, 120);
    }
  },

  /** Which channels are configured (booleans only — secrets never leave the server). */
  getChannelStatus: function () {
    var p = PropertiesService.getScriptProperties();
    return {
      googleChatConfigured: !!p.getProperty(PROPERTY_KEYS.GOOGLE_CHAT_WEBHOOK_URL),
      lineConfigured: !!(p.getProperty(PROPERTY_KEYS.LINE_CHANNEL_ACCESS_TOKEN) && p.getProperty(PROPERTY_KEYS.LINE_TARGET_ID)),
      emailQuotaRemaining: (function () { try { return MailApp.getRemainingDailyQuota(); } catch (e) { return null; } })()
    };
  }
};
