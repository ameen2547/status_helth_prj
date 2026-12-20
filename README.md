# ACE LIVE System Monitoring Portal

A central monitoring dashboard for ACE LIVE's Google Apps Script web apps. It runs entirely on Google Apps Script and uses Google Sheets as its database.

> **สรุปภาษาไทย:** สร้างโปรเจกต์ Apps Script ใหม่ แล้ววางไฟล์ทั้งหมดในโฟลเดอร์ `apps-script/` จากนั้นรันฟังก์ชัน `setupPortal()` หนึ่งครั้งเพื่ออนุมัติสิทธิ์ ระบบจะสร้างฐานข้อมูล Google Sheets, ลงทะเบียน 9 ระบบ, ติดตั้ง Trigger ตรวจทุก 5 นาที และตรวจสอบรอบแรกให้ สุดท้ายกด Deploy เป็น Web app (ขั้นตอนละเอียดอยู่ด้านล่าง)

---

## 1. Features

| Area | What you get |
|---|---|
| Dashboard | 8 summary cards, one card per system (status, HTTP code, response time, last checked, last successful, latest error), Open / Check / Details buttons, search, category and status filters, sorting, auto refresh, skeleton/empty/error states |
| Monitoring engine | Manual redirect following that tells a working app apart from a Google sign-in page, per-system timing, a per-system interval and timeout, one retry for transient failures, optional health-check URLs, LockService so runs never overlap, and a guard that keeps each run under the execution-time limit |
| History | 5 sheets: `Systems`, `Monitoring Logs`, `System Events`, `Settings`, `Audit Log`. Writes are batched, headers are validated, and old rows are removed daily according to the retention setting |
| Analytics | 24h / 7d / 30d / custom ranges with filtering by system. Shows availability, verified health, downtime, response-time trends, status distribution, availability per system, daily/weekly/monthly tables, per-system status history, incidents and recent errors |
| Alerts | Email, Google Chat webhook and LINE Messaging API. Covers down, recovered, repeated failure, slow response and access restricted. Alerts fire only when a condition starts, with a cooldown, and each run's alerts are combined into one message |
| Admin | Add, edit, delete, enable and disable systems. Configure intervals and timeouts, health URLs, alert rules and recipients, trigger on/off, log viewer, CSV export, test alert. Every change is written to the Audit Log |
| Security | Authorization checked on the server for every call, admin allow-list, optional viewer domain restriction, a URL allow-list (SSRF protection), protection against formula injection in Sheets and CSV, escaped HTML output, rate limits on manual checks, secrets kept only in Script Properties |

## 2. File structure

```
apps-script/
  appsscript.json          manifest (time zone, V8, OAuth scopes, web app settings)
  Config.gs                constants, sheet schemas, default settings, the 9 seed systems
  DatabaseService.gs       Google Sheets layer (init, header validation, batch I/O, settings, retention, audit)
  SystemRegistry.gs        CRUD for monitored systems + URL safety validation
  MonitoringService.gs     the monitoring engine and status classification
  AlertService.gs          alert rules, cooldown/dedup, Email / Google Chat / LINE delivery
  AnalyticsService.gs      availability maths, trends, incidents, CSV export
  AdminService.gs          admin endpoints (all require admin)
  Code.gs                  doGet, authorization, client API, trigger setup + handler
  Index.html               the complete front-end (Tailwind, Chart.js, SweetAlert2, Lucide)
  HealthEndpointSnippet.gs.txt  optional code for the MONITORED apps (not part of the portal)
```

In the Apps Script editor, each `.gs` file becomes a **Script** file with the same name (for example `Config`). `Index.html` becomes an **HTML** file named exactly `Index`. `appsscript.json` is the manifest. Apps Script loads files in any order, and none of them runs code at load time that depends on another file, so the order doesn't matter.

## 3. Installation

### Option A: copy and paste (no tools needed)
1. Go to <https://script.google.com>, click **New project**, and name it `ACE LIVE Monitoring Portal`.
2. Open **Project Settings** (gear icon), tick **Show "appsscript.json" manifest file in editor**, and set the time zone to `(GMT+07:00) Bangkok`.
3. In the editor, replace the contents of `appsscript.json` with the file from this repo.
4. Rename the default `Code.gs` file's contents to match this repo's `Code.gs`. Then add Script files `Config`, `DatabaseService`, `SystemRegistry`, `MonitoringService`, `AlertService`, `AnalyticsService` and `AdminService`, and paste each one in.
5. Add an HTML file named `Index` and paste `Index.html` into it.
6. Save (Ctrl+S).

### Option B: clasp
```bash
npm i -g @google/clasp
clasp login
cd apps-script
clasp create --type standalone --title "ACE LIVE Monitoring Portal"   # or: clasp clone <scriptId>
clasp push
```

## 4. First run, authorization and creating the database

1. In the editor, select the function **`setupPortal`** and click **Run**.
2. Google asks for permission. Choose your account, then **Advanced → Go to ACE LIVE Monitoring Portal (unsafe) → Allow**. (The warning appears because the script is unverified, which is normal for internal scripts.) The scopes requested are:
   - Spreadsheets, to store the monitoring database
   - External requests, for UrlFetchApp to check the websites and send Chat/LINE alerts
   - Script triggers, for scheduled monitoring
   - Send email, for email alerts
   - Your email address, to identify admins and viewers
3. `setupPortal()` then:
   - creates a spreadsheet named **ACE LIVE Monitoring Database** in your Drive (or uses the parent spreadsheet if the script is container-bound), and saves its ID in the Script Property `SPREADSHEET_ID`,
   - creates and validates the 5 sheets and writes the default settings,
   - registers the 9 ACE LIVE systems with their URLs exactly as given,
   - installs one monitoring trigger that runs every 5 minutes,
   - runs the first check.
   The execution log shows a report with the spreadsheet URL.

To use a spreadsheet you already have, set the Script Property `SPREADSHEET_ID` to its ID **before** running `setupPortal()`.

## 5. Deploy as a web app

1. Click **Deploy → New deployment → Select type → Web app**.
2. Set **Execute as** to **Me** (the portal's own account checks the sites and writes to the sheet).
3. Set **Who has access** to **Anyone within g.isma.ac.th** (recommended), or specific users if your edition allows it. Avoid "Anyone", because the dashboard lists internal URLs.
4. Click **Deploy** and open the web app URL.
5. After you change the code, use **Deploy → Manage deployments → Edit → Version: New version** so the URL stays the same.

## 6. Script Properties (Project Settings → Script Properties)

| Property | Required | Purpose |
|---|---|---|
| `SPREADSHEET_ID` | set automatically | Database spreadsheet |
| `ADMIN_EMAILS` | recommended | Comma-separated admin emails. The deploying account is always an admin. |
| `ALLOWED_VIEWER_DOMAIN` | optional | e.g. `g.isma.ac.th`. If set, only that domain (plus `VIEWER_EMAILS`) can view. |
| `VIEWER_EMAILS` | optional | Extra individual viewers |
| `GOOGLE_CHAT_WEBHOOK_URL` | for Chat alerts | Incoming webhook URL |
| `LINE_CHANNEL_ACCESS_TOKEN` | for LINE alerts | Long-lived channel access token of a LINE Messaging API channel |
| `LINE_TARGET_ID` | for LINE alerts | User ID, group ID or room ID that should receive the push message |

`STATE_*`, `ALERT_*`, `ENGINE_*` and `LAST_PURGE` are internal and maintained by the engine. Don't edit them.

## 7. Configuring alerts

All alert rules are set in **Admin → Alerts** inside the portal. Turn on the channel there, then:

**Email:** enter recipients in `alertRecipients`, separated by commas. It uses MailApp, so no extra setup is needed. The daily quota is 100 recipients/day for consumer accounts and 1,500 for Workspace.

**Google Chat**
1. In a Chat space, go to **Apps & integrations → Webhooks → Add webhook**, give it a name, and copy the URL.
2. Save the URL as the Script Property `GOOGLE_CHAT_WEBHOOK_URL`.
3. Turn on `alertChatEnabled` and press **Send test alert**.

**LINE** (uses the Messaging API, because LINE Notify was shut down on 31 March 2025)
1. In the LINE Developers Console, create a provider and a **Messaging API** channel. This creates an official account.
2. On the channel's **Messaging API** tab, issue a **Channel access token (long-lived)** and save it as `LINE_CHANNEL_ACCESS_TOKEN`.
3. Get the target ID:
   - For yourself: the **Your user ID** value on the channel's Basic settings tab.
   - For a group: add the bot to the group and read the `groupId` from a webhook event.
   Save it as `LINE_TARGET_ID`.
4. Turn on `alertLineEnabled` and press **Send test alert**. Push messages count toward your LINE plan's monthly message quota.

**Anti-spam rules.** Each alert fires once when its condition starts: going down, reaching N consecutive failures, crossing the slow threshold, or restriction first detected. A cooldown (`alertCooldownMinutes`) applies per system and per alert type. Recovery messages are always sent after a down alert. All alerts from one run go out as one message per channel.

## 8. How status is decided

| Status | Rule |
|---|---|
| **ONLINE** | Final response is 2xx and isn't a sign-in page or Apps Script error page. With a health-check URL, the health endpoint must also report `ok`. The card then shows **✓ VERIFIED**. |
| **OFFLINE** | DNS, connection, SSL or timeout exception (after one retry), or the response took longer than the system's timeout |
| **ERROR** | 404/410 (deployment removed), 5xx, other unexpected codes, the "Sorry, unable to open the file" or "Script function not found" pages, or a failing health check |
| **ACCESS RESTRICTED** | 401/403, a redirect to `accounts.google.com`, or a permission page. The server answered, but the monitor can't see inside without signing in. |
| **UNKNOWN** | 429, too many redirects, a redirect to a host that isn't allowed, Apps Script quota errors, or never checked |

**Why redirects are followed manually.** A public Apps Script web app answers `302 → script.googleusercontent.com → 200`. A domain-restricted one answers `302 → accounts.google.com`. With `followRedirects:true` both would look like HTTP 200. The engine inspects every `Location` header, so a login page is never reported as ONLINE.

**About the 9 ACE LIVE URLs.** UrlFetchApp sends no user cookies. Any app deployed as *"Anyone within g.isma.ac.th"* or *"Only myself"* will therefore show **ACCESS RESTRICTED**. This includes, at least, the four `/a/macros/g.isma.ac.th/` URLs. That still proves Google is serving the deployment, but not that the app works. To get true health for those apps, add the health endpoint below.

### Health-check endpoints (recommended)
See `apps-script/HealthEndpointSnippet.gs.txt`. Add `?health=1` handling to each monitored app's `doGet`, and deploy a version that is reachable without sign-in. Then enter that URL in **Admin → Systems → Edit → Health check URL**. The contract is: HTTP 200 with the body `OK`, or JSON `{"status":"ok"}`. `{"status":"fail","message":"..."}` is reported as ERROR. The health response must not contain secrets.

## 9. Automatic monitoring

- `setupMonitoringTrigger()` removes any existing monitoring triggers and installs exactly one, so duplicates can't build up. The portal's **Auto Monitoring** toggle calls the same logic.
- `removeMonitoringTriggers()` stops scheduled monitoring.
- `runMonitoringNow()` runs a full check immediately (admin only).
- `getMonitoringSummary()`, `getMonitoringHistory(params)` and `getSystemDetails(id)` are read APIs used by the UI.
- Trigger frequency must be **1, 5, 10, 15 or 30 minutes** (Apps Script `everyMinutes` limits). Each system's own *Check Interval* is applied on top of that. For example, a 15-minute system on a 5-minute trigger is checked every third run.
- **This is scheduled sampling, not real-time monitoring.** Google may also run triggers a little late.

### Quota planning
With 9 systems every 5 minutes you get about 2,600 checks/day. Each check makes 1–3 UrlFetch calls (redirect hops plus the optional health URL), so roughly 8,000 fetches/day. That is under the 20,000/day consumer limit and far under the 100,000/day Workspace limit. Total trigger runtime is about 288 runs × a few seconds, well within the 90 min/day (consumer) or 6 h/day (Workspace) limit. If you add many more systems, raise their check intervals or the trigger interval.

## 10. Security notes and platform limits

- **Server-side authorization:** every function callable through `google.script.run` checks the caller's role. Hidden buttons are only a convenience. `monitoringTriggerHandler` also confirms its `triggerUid` belongs to a real trigger in this project.
- **Identity:** `Session.getActiveUser()` returns the viewer's email only when the viewer is in the same Workspace domain as the deploying account. Users outside the domain show up as empty and are never admins. Deployment access (step 5) is the main access control. The Script Properties lists add a second layer.
- **SSRF protection:** only `https://` URLs on hosts in `allowedUrlHosts` can be registered or followed by redirect. Credentials in URLs, custom ports, IP addresses and internal hostnames are rejected. UrlFetchApp runs on Google's servers and can't reach your LAN anyway.
- **Secrets** live only in Script Properties and are never sent to the browser. Only "configured: yes/no" is shown. Anyone with edit access to the Apps Script project can read Script Properties, so give edit access only to administrators.
- **Spreadsheet access:** anyone you share the database spreadsheet with can see the logs and edit the `Systems` sheet directly, which bypasses the portal's validation. Share it with admins only.
- **Abuse limits:** manual checks are rate-limited (20 s per system, and 60 s for a full refresh by non-admins). Error messages shown to users are sanitised. Full details go to the execution log.
- **Front-end libraries** load from pinned CDN versions (`cdn.tailwindcss.com/3.4.16`, jsDelivr for Chart.js 4.4.1, SweetAlert2 11.14.5 and Lucide 0.468.0). If your network blocks these CDNs the page loads without styling or charts. The Tailwind Play CDN logs a "not for production" console warning. That is expected for Apps Script, which has no build step.

## 11. Testing procedure

1. **Setup:** run `setupPortal()`. In the database you should see 5 sheets, 9 rows in `Systems`, and 9 rows in `Monitoring Logs`.
2. **Dashboard:** open the web app. The summary cards should add up to 9, and each card should show an HTTP code, a response time and "Last checked".
3. **Manual check:** press **Check** on one card. A toast appears, and a new row with method `HTTP/MANUAL` is added to the logs.
4. **Classification:** in Admin, add a test system with a deliberately broken deployment URL, for example change one character of the ID: `https://script.google.com/macros/s/AKfycbXXXX/exec`. It should become **ERROR** (404). Delete it afterwards.
5. **Triggers:** check **Triggers** (clock icon) in the editor. There should be exactly one `monitoringTriggerHandler`. Press "Install / repair trigger" twice and confirm there is still exactly one.
6. **Alerts:** set your email in `alertRecipients` and press **Send test alert**. Then repeat step 4 and wait for one scheduled run. You should get a DOWN email. Delete the test system.
7. **Security:** open the portal with a non-admin account in the domain. The Admin tab is hidden. In the browser console, `google.script.run.adminGetConfig()` fails with "Admin permission required." Registering `https://example.com` in Admin is rejected.
8. **Analytics:** after a few runs, open Analytics. The 24h numbers should match the `Monitoring Logs` rows.
9. **Export:** use Admin → Logs & Export → Download CSV and open the file in Excel or Sheets. Thai text should display correctly (the file is UTF-8 with a BOM).

## 12. Troubleshooting

| Symptom | Fix |
|---|---|
| `Header mismatch in sheet ...` | Someone edited a header row. Restore the headers listed in `Config.gs → SCHEMAS`, or rename the sheet so a new one gets created. |
| `Cannot open monitoring database` | `SPREADSHEET_ID` points to a missing file, or one the owner can't access. Fix or clear the property and run `setupPortal()`. |
| Every system shows ACCESS RESTRICTED | Expected for domain-restricted apps. See section 8 and add health endpoints. |
| All systems are OFFLINE or UNKNOWN with "quota" | UrlFetch daily quota is exhausted. Lower the frequency or raise the check intervals. |
| `Another monitoring run is already in progress` | A run is still executing. Wait a minute. |
| Engine shows "Manual only" | No trigger is installed. Use the Auto Monitoring toggle or run `setupMonitoringTrigger()`. |
| Page has no styling | The CDNs are blocked on that network. See section 10. |
| `Access denied` page | Your account isn't in `ALLOWED_VIEWER_DOMAIN` / `VIEWER_EMAILS`, or the deployment access excludes you. |
| Admin tab missing for an admin | Add the email to `ADMIN_EMAILS`. The account must be in the same Workspace domain so Google reveals its email. |
| Email alerts not arriving | Check `alertRecipients`, `alertEmailEnabled`, the remaining email quota (shown in Admin → Alerts), and the spam folder. |
| LINE returns HTTP 400 or 401 | The token is wrong or expired, or the bot isn't a friend of or a member in the target. |

## 13. Limits of sampling-based uptime
Availability is calculated from recorded checks only. An outage shorter than the check interval may never be seen. An outage's measured duration is accurate to about ± one interval. UNKNOWN results are left out of the calculation. The availability figure treats ACCESS RESTRICTED as "reachable", while **Verified healthy** counts only ONLINE results. When you report SLAs, use the verified figure for apps that have a health endpoint.

## 14. Apps page — every system in one portal (v1.2)
The **แอป / Apps** tab lists every enabled system (grouped by category, with its live status dot) and opens it **inside the portal**, so staff can move between all ACE LIVE apps from one place. Up to 4 apps stay loaded at once, so switching back keeps your place.

- An Apps Script web app can only be shown inside another page if **its own** `doGet` allows it. In each app that should open inside the portal, add `.setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)` to the `HtmlOutput` it returns, then deploy a new version of that app.
- Apps that can't be embedded (or that need a separate sign-in) can be set to **Open Mode = new tab** in Admin → Systems. The menu then opens them in a new browser tab.
- Each app still uses its own Google sign-in and permissions. The portal doesn't bypass them.
- On upgrade from v1.1, the `Systems` sheet gets an extra **Open Mode** column automatically (existing rows default to `embed`).
