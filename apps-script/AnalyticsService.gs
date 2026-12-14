/**
 * ============================================================================
 * AnalyticsService.gs — availability and performance analytics.
 * ============================================================================
 *
 * All numbers come from rows actually recorded in Monitoring Logs and
 * System Events. Nothing is estimated or synthesised.
 *
 * DEFINITIONS (sampling based — see README "Limitations")
 *   determinate checks = all checks except UNKNOWN
 *   Availability %     = (ONLINE + ACCESS_RESTRICTED) / determinate checks
 *                        "the endpoint answered"
 *   Verified healthy % = ONLINE / determinate checks
 *   Downtime %         = (OFFLINE + ERROR) / determinate checks
 *   Avg response time  = mean of responseTime over reachable checks
 *
 * Because checks are samples taken every N minutes, an outage shorter than
 * the interval can be missed entirely, and an outage's measured duration is
 * accurate only to ± one interval.
 */
var AnalyticsService = {

  /** Resolves the requested range to {start, end, bucket}. */
  resolveRange: function (params) {
    params = params || {};
    var end = new Date();
    var start;
    var range = params.range || '24h';
    if (range === '7d') start = new Date(end.getTime() - 7 * 86400000);
    else if (range === '30d') start = new Date(end.getTime() - 30 * 86400000);
    else if (range === 'custom') {
      start = new Date(params.start);
      end = new Date(params.end);
      if (isNaN(start.getTime()) || isNaN(end.getTime())) throw new Error('Invalid custom date range.');
      if (end < start) throw new Error('End date must be after start date.');
      // Include the full end day when only a date was supplied.
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(params.end))) end = new Date(end.getTime() + 86400000 - 1);
      if (end.getTime() - start.getTime() > 400 * 86400000) throw new Error('Custom range is limited to 400 days.');
    } else { range = '24h'; start = new Date(end.getTime() - 86400000); }
    var spanH = (end.getTime() - start.getTime()) / 3600000;
    return { range: range, start: start, end: end, bucket: spanH <= 48 ? 'hour' : 'day' };
  },

  getAnalytics: function (params) {
    var r = this.resolveRange(params);
    var systemId = params && params.systemId ? String(params.systemId) : null;
    var logs = DatabaseService.readLogsInRange(r.start, r.end, systemId);
    var events = DatabaseService.readEventsInRange(new Date(r.start.getTime() - 30 * 86400000), r.end, systemId);
    var systems = SystemRegistry.getAll();
    var names = {};
    systems.forEach(function (s) { names[s.id] = s.name; });

    var overall = this.aggregate_(logs);
    var perSystem = {};
    logs.forEach(function (l) { (perSystem[l.systemId] = perSystem[l.systemId] || []).push(l); });
    var systemStats = Object.keys(perSystem).map(function (id) {
      var a = AnalyticsService.aggregate_(perSystem[id]);
      a.systemId = id;
      a.name = names[id] || perSystem[id][0].systemName;
      return a;
    }).sort(function (a, b) { return (a.availability === null ? 101 : a.availability) - (b.availability === null ? 101 : b.availability); });

    var self = this;
    var fmt = function (d, pattern) { return Utilities.formatDate(d, APP.TIMEZONE, pattern); };
    var series = this.bucketize_(logs, function (d) { return r.bucket === 'hour' ? fmt(d, 'yyyy-MM-dd HH:00') : fmt(d, 'yyyy-MM-dd'); });
    var daily = this.bucketize_(logs, function (d) { return fmt(d, 'yyyy-MM-dd'); });
    var weekly = this.bucketize_(logs, function (d) { return fmt(d, "YYYY-'W'ww"); });
    var monthly = this.bucketize_(logs, function (d) { return fmt(d, 'yyyy-MM'); });

    var incidents = this.buildIncidents_(events, r.start, r.end, names);
    var recentErrors = logs.filter(function (l) { return DOWN_STATUSES.indexOf(l.status) !== -1; })
      .slice(-25).reverse().map(function (l) { return self.logToClient_(l); });

    var statusHistory = {};
    Object.keys(perSystem).forEach(function (id) {
      statusHistory[id] = perSystem[id].slice(-120).map(function (l) {
        return { t: l.timestamp.toISOString(), s: l.status, ms: l.responseTime };
      });
    });

    return {
      range: r.range, bucket: r.bucket, start: r.start.toISOString(), end: r.end.toISOString(),
      totalChecks: logs.length,
      overall: overall,
      systems: systemStats,
      series: series,
      daily: daily,
      weekly: weekly,
      monthly: monthly,
      incidents: incidents,
      recentErrors: recentErrors,
      statusHistory: statusHistory,
      methodology: 'Availability = (ONLINE + ACCESS_RESTRICTED) ÷ determinate checks (UNKNOWN excluded). ' +
        'Verified healthy = ONLINE ÷ determinate checks. Values are based on periodic samples, so outages ' +
        'shorter than the check interval may not appear and durations are accurate to ± one interval.'
    };
  },

  /** Cached 24h overview used by the dashboard summary cards. */
  get24hOverview: function () {
    var cache = CacheService.getScriptCache();
    var hit = cache.get('ANALYTICS_24H');
    if (hit) { try { return JSON.parse(hit); } catch (ignore) { /* recompute */ } }
    var end = new Date();
    var logs = DatabaseService.readLogsInRange(new Date(end.getTime() - 86400000), end, null);
    var agg = this.aggregate_(logs);
    var out = { availability: agg.availability, healthy: agg.healthy, avgResponseMs: agg.avgResponseMs, checks: agg.checks };
    cache.put('ANALYTICS_24H', JSON.stringify(out), ENGINE.CACHE_TTL_SEC);
    return out;
  },

  aggregate_: function (logs) {
    var c = { ONLINE: 0, OFFLINE: 0, ERROR: 0, ACCESS_RESTRICTED: 0, UNKNOWN: 0 };
    var rtSum = 0, rtN = 0, rtMax = null, rtMin = null;
    logs.forEach(function (l) {
      if (c[l.status] === undefined) c.UNKNOWN++; else c[l.status]++;
      if (REACHABLE_STATUSES.indexOf(l.status) !== -1 && l.responseTime !== null && !isNaN(l.responseTime)) {
        rtSum += l.responseTime; rtN++;
        rtMax = rtMax === null ? l.responseTime : Math.max(rtMax, l.responseTime);
        rtMin = rtMin === null ? l.responseTime : Math.min(rtMin, l.responseTime);
      }
    });
    var det = logs.length - c.UNKNOWN;
    var pct = function (n) { return det > 0 ? Math.round(n / det * 10000) / 100 : null; };
    return {
      checks: logs.length,
      counts: c,
      availability: pct(c.ONLINE + c.ACCESS_RESTRICTED),
      healthy: pct(c.ONLINE),
      downtime: pct(c.OFFLINE + c.ERROR),
      avgResponseMs: rtN ? Math.round(rtSum / rtN) : null,
      minResponseMs: rtMin,
      maxResponseMs: rtMax
    };
  },

  bucketize_: function (logs, keyFn) {
    var map = {};
    var order = [];
    logs.forEach(function (l) {
      var k = keyFn(l.timestamp);
      if (!map[k]) { map[k] = []; order.push(k); }
      map[k].push(l);
    });
    order.sort();
    var self = this;
    return order.map(function (k) {
      var a = self.aggregate_(map[k]);
      return { label: k, checks: a.checks, availability: a.availability, healthy: a.healthy,
        downtime: a.downtime, avgResponseMs: a.avgResponseMs, counts: a.counts };
    });
  },

  /** Pairs DOWN-type transitions with the following recovery to form incidents. */
  buildIncidents_: function (events, start, end, names) {
    var open = {};
    var list = [];
    // An incident opens on a change INTO a down status (or a DOWN alert event,
    // which also covers a system that was already down on its first check) and
    // closes on a change OUT of a down status (or a RECOVERED event).
    events.filter(function (e) { return [EVENT_TYPE.STATUS_CHANGE, EVENT_TYPE.DOWN, EVENT_TYPE.RECOVERED].indexOf(e.eventType) !== -1; })
      .sort(function (a, b) { return a.timestamp - b.timestamp; })
      .forEach(function (e) {
        var toDown = e.eventType === EVENT_TYPE.DOWN || (e.eventType === EVENT_TYPE.STATUS_CHANGE && DOWN_STATUSES.indexOf(e.newStatus) !== -1);
        var fromDown = e.eventType === EVENT_TYPE.RECOVERED || (e.eventType === EVENT_TYPE.STATUS_CHANGE && DOWN_STATUSES.indexOf(e.previousStatus) !== -1 && DOWN_STATUSES.indexOf(e.newStatus) === -1);
        if (toDown && !open[e.systemId]) {
          open[e.systemId] = { systemId: e.systemId, name: names[e.systemId] || e.systemId, status: e.newStatus,
            start: e.timestamp, end: null, description: e.description };
        } else if (fromDown && !toDown && open[e.systemId]) {
          open[e.systemId].end = e.timestamp;
          list.push(open[e.systemId]);
          delete open[e.systemId];
        }
      });
    Object.keys(open).forEach(function (k) { list.push(open[k]); });
    return list.filter(function (i) { return (i.end || end) >= start; })
      .sort(function (a, b) { return b.start - a.start; })
      .slice(0, 100)
      .map(function (i) {
        return { systemId: i.systemId, name: i.name, status: i.status, start: i.start.toISOString(),
          end: i.end ? i.end.toISOString() : null, ongoing: !i.end,
          durationMinutes: Math.round(((i.end || new Date()).getTime() - i.start.getTime()) / 60000),
          description: i.description };
      });
  },

  logToClient_: function (l) {
    return { timestamp: l.timestamp.toISOString(), systemId: l.systemId, systemName: l.systemName, status: l.status,
      httpCode: l.httpCode, responseTime: l.responseTime, errorMessage: l.errorMessage, checkMethod: l.checkMethod };
  },

  /** History rows for one system or all, newest first (used by API + details). */
  getHistory: function (params) {
    var r = this.resolveRange(params);
    var logs = DatabaseService.readLogsInRange(r.start, r.end, params && params.systemId ? String(params.systemId) : null);
    var limit = Math.min(Number(params && params.limit) || 500, 5000);
    var self = this;
    return { start: r.start.toISOString(), end: r.end.toISOString(), total: logs.length,
      rows: logs.slice(-limit).reverse().map(function (l) { return self.logToClient_(l); }) };
  },

  /** CSV text of monitoring history (formula-injection safe). */
  toCsv: function (params) {
    var r = this.resolveRange(params);
    var logs = DatabaseService.readLogsInRange(r.start, r.end, params && params.systemId ? String(params.systemId) : null);
    var cell = function (v) {
      var s = v === null || v === undefined ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    var lines = [SCHEMAS[SHEETS.LOGS].map(cell).join(',')];
    logs.forEach(function (l) {
      lines.push([Utilities.formatDate(l.timestamp, APP.TIMEZONE, 'yyyy-MM-dd HH:mm:ss'), l.systemId, l.systemName,
        l.status, l.httpCode, l.responseTime, l.errorMessage, l.checkMethod].map(cell).join(','));
    });
    return { filename: 'ace-live-monitoring_' + Utilities.formatDate(r.start, APP.TIMEZONE, 'yyyyMMdd') + '-' +
      Utilities.formatDate(r.end, APP.TIMEZONE, 'yyyyMMdd') + '.csv', rows: logs.length, csv: '﻿' + lines.join('\r\n') };
  }
};
