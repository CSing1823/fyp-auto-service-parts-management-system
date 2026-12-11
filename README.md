# Auto Service & Parts Management System

A web-based management system for the daily customer, vehicle service, enquiry, and parts-usage workflows of an automotive service and parts business. The project is See Chan Sing's Final Year Project (FYP) at Universiti Malaya.

**Production deployment:** [chai-huah-auto-service.vercel.app](https://chai-huah-auto-service.vercel.app)<br>
**GitHub repository:** [CSing1823/fyp-auto-service-parts-management-system](https://github.com/CSing1823/fyp-auto-service-parts-management-system)

## 1. Project Overview

The system provides staff with a browser-based workspace for customer records, vehicles and service history, service reminders, customer enquiries, and inventory usage. It combines a static HTML/CSS/JavaScript frontend with an Express API and MongoDB Atlas.

The frontend and API use the same origin in the deployed application. In local development, VS Code Live Server serves the frontend while Express runs separately.

## 2. Project Objectives

- Keep customer and vehicle information available alongside service history.
- Track oil-service dates and identify upcoming or overdue reminder windows.
- Support staff workflows for enquiries and daily parts usage.
- Present operational summaries through a dashboard.
- Protect staff pages and API operations with server-validated authentication.

## 3. Key Features & Modules

| Module | Current functionality |
|---|---|
| Dashboard | Summarizes customer and service counts, parts used today, upcoming reminders, recent service activity, enquiry follow-ups, and charts. |
| Customer Management | Create, view, search, edit, and delete customer records. |
| Vehicle Management | Track vehicles and their service records, including customer and vehicle details, mileage, service package, and service dates. |
| Service Tracking | Calculates next service due dates and reminder dates from the service date and selected oil-service package. |
| SMS Reminders | Processes eligible reminders, records delivery outcomes and attempt history, and provides staff with failed-reminder retry controls. |
| Customer Enquiry Management | Record, search, update, and delete enquiries, including follow-up dates and enquiry status. |
| Inventory Usage Monitoring | Record and maintain parts-usage entries with date, part details, quantity, and status. |
| Staff Access | Staff login, session validation, logout, and email OTP password reset. |

## 4. Technology Stack

| Layer | Technology |
|---|---|
| Frontend | HTML, CSS, Bootstrap 5.3.3, and JavaScript |
| Backend | Node.js 22 and Express 5 |
| Database access | Mongoose 9 connected to MongoDB Atlas |
| SMS provider | Mocean |
| Password reset email | SMTP over TLS |
| Hosting | Vercel |
| Local frontend development | VS Code Live Server on port `5501` |
| Local backend development | Express on port `3000`, started with `npm start` |

## 5. System Architecture

```mermaid
flowchart LR
  Staff[Staff browser]
  Static[Frontend pages in public/]
  API[Express API]
  DB[(MongoDB Atlas)]
  SMS[Mocean SMS API]
  Mail[SMTP server]

  Staff --> Static
  Staff -->|Same-origin API requests| API
  API -->|Mongoose connection and collection operations| DB
  API --> SMS
  API --> Mail
```

In the deployed project, Vercel hosts the frontend assets and Express API. The current workspace has no `vercel.json`; deployment configuration and environment variables are managed through the Vercel project. Locally, Live Server serves `public/` at the site root and the frontend sends API requests to `http://127.0.0.1:3000`.

## 6. Database Design

Mongoose manages the MongoDB connection, while the current backend performs operations directly on MongoDB collections. The source does not define Mongoose schemas or models.

| Collection | Purpose |
|---|---|
| `Customers` | Customer contact and vehicle information. |
| `Vehicles&Services` | Vehicle service records, service dates, calculated reminder dates, SMS status, and attempt history. |
| `customerEnquiries` | Customer enquiry details, status, and follow-up date. |
| `InventoryUsage` | Parts-usage records and their status. |
| `staffUsers` | Staff accounts and password hashes. |
| `staffSessions` | Hashed session identifiers and server-side expiry timestamps. A TTL index supports expired-session cleanup. |
| `passwordResetOtps` | Password-reset OTP and verification state. |

The backend also contains an explicit maintenance migration command for legacy collection/data transitions. Normal `npm start` does not run those migrations.

## 7. Authentication & Security

- Staff passwords are hashed with Node.js `scrypt` before storage.
- Successful login creates a random server-side session record in MongoDB. The browser receives an HttpOnly cookie; the session identifier itself is stored as a hash in the database.
- The cookie is a browser-session cookie. The server validates session expiry independently and expires sessions after eight hours.
- Logout revokes the MongoDB session and clears the cookie.
- Protected frontend pages validate the session with the backend before revealing page content. Protected API routes also validate the session server-side.
- Production cookies use `Secure` over HTTPS and `SameSite=Lax`. API write/authentication requests are checked against approved origins.
- Password reset uses an emailed OTP and server-side verification state. Configure SMTP credentials only in server-side environment settings.

## 8. SMS Reminder System

Local development starts reminder processing after MongoDB is ready, then checks hourly by default. The interval can be changed locally with `SMS_REMINDER_CHECK_INTERVAL_MS`. When Mocean is not configured for non-production local use, the application uses its mock SMS behavior.

On Vercel, Home checks for due SMS reminders after confirming the staff session, including when an existing session is still valid. The authenticated request runs once per Home Page instance and independently of login and page loading. Each check considers up to 20 due candidates and reconciles up to five stale claims of each kind, current and legacy. The server stops claiming new reminders when there is too little time left for delivery and settlement. Unclaimed candidates can be picked up by later staff activity. The Reminders Page and oil-service creation continue using the same processor and their existing limits. The existing reminder eligibility window still applies after non-working days.

Before enabling Home sends on Vercel, verify the deployed Function's effective maximum duration in the project settings. Set the optional server-side `FYP_HOME_SMS_EXECUTION_BUDGET_MS` only with a verified duration. Leave margin for startup, authentication, and response handling. An unset or invalid value uses the conservative hosted budget and defers Home sends. The application's admission budget does not interrupt an active send. Mocean's existing eight-second request timeout and outcome handling still apply.

The server-to-server compatibility endpoint `POST /api/cron/sms-reminders` accepts `Authorization: Bearer <CRON_SECRET>` and processes up to 25 reminders per request. The staff-activity workflow requires no external scheduler or Vercel Cron configuration.

Reminder records use `Pending`, `Processing`, `Sent`, `Failed`, `Unknown`, and `Superseded` outcomes. Atomic claims and attempt history help prevent concurrent processing. `Sent` means Mocean accepted the request; it does not confirm handset delivery. Ambiguous outcomes become `Unknown` and are not automatically retried. Staff can retry eligible `Failed` reminders. A newer service record supersedes an older reminder.

## 9. Screenshots

| Screen | Screenshot |
|---|---|
| Login Page | ![Login Page](screenshots/login.png) |
| Home | ![Home](screenshots/home.png) |
| Dashboard | ![Dashboard](screenshots/dashboard.png) |
| Customer Management | ![Customer Management](screenshots/customer-management.png) |
| Vehicles & Services | ![Vehicles & Services](screenshots/vehicles-services.png) |
| Service Reminders | ![Service Reminders](screenshots/service-reminders.png) |
| Customer Enquiries | ![Customer Enquiries](screenshots/customer-enquiries.png) |
| Inventory Usage | ![Inventory Usage](screenshots/inventory-usage.png) |

## 10. Installation & Local Development Setup

### Requirements

- Node.js 22 and npm.
- A MongoDB connection string and a database user with access to the application database.
- VS Code with Live Server for the frontend.
- Mocean credentials for real SMS delivery. Without Mocean credentials, non-production local runs use mock SMS behavior.
- SMTP settings if password-reset email is to be used.

### Setup

1. Clone the repository and install dependencies:

   ```bash
   git clone https://github.com/CSing1823/fyp-auto-service-parts-management-system.git
   cd fyp-auto-service-parts-management-system
   npm install
   ```

2. Create a `.env` file in the project root. Use the following as a template and replace placeholders locally. Do not commit `.env` or share its values.

   ```dotenv
   # Database
   MONGODB_URI=mongodb+srv://<database-user>:<url-encoded-password>@<cluster-host>/<database>?retryWrites=true&w=majority

   # Local frontend origins
   FRONTEND_ORIGINS=<approved-origin-1>,<approved-origin-2>

   # Local runtime and session cookie settings
   NODE_ENV=<development-or-production>
   COOKIE_SECURE=<true-or-false>

   # Email OTP for password reset
   SMTP_HOST=<smtp-host>
   SMTP_PORT=<smtp-port>
   SMTP_USER=<smtp-user>
   SMTP_PASS=<smtp-password>
   SMTP_FROM=<sender-address>
   PASSWORD_RESET_EMAIL=<password-reset-recipient>

   # SMS; optional for mock SMS in non-production local development
   MOCEAN_API_TOKEN=<mocean-api-token>
   MOCEAN_FROM=<approved-sender-id>
   SMS_REMINDER_CHECK_INTERVAL_MS=<interval-in-milliseconds>

   # Optional secret for the server-to-server compatibility endpoint
   CRON_SECRET=<long-random-secret>
   ```

   `VERCEL` and `VERCEL_ENV` are provided by Vercel and are not local `.env` settings. The built-in origin allowlist already includes `http://127.0.0.1:5501` and `http://localhost:5501`; set `FRONTEND_ORIGINS` only for additional explicitly approved origins. Replace all template placeholders before using this file.

3. Start the local development services in one terminal:

   ```bash
   npm start
   ```

   The development supervisor starts the Main Backend on port `3000` and the Local Backup Agent on `127.0.0.1:4318`. Both use Nodemon with separate `[backend]` and `[agent]` log prefixes. It sets `NODE_ENV=development`, the explicit local backup development flag, and the exact Live Server origin only in the child process environments. It uses `D:\Tools\NodeJS\node-v22.23.5-win-x64\node.exe` when present; otherwise the current runtime must be Node.js 22. Duplicate `npm start` instances are rejected using an atomic workspace lock, and occupied ports produce an error without stopping the existing process. Press Ctrl+C to request graceful shutdown of both owned watchers. The Agent drains any active backup/restore child before exiting, so a source change watched by Nodemon does not interrupt that operation. Agent watchers are restricted to its code and shared backup library; runtime files under `backups/` are excluded.

   In production or Vercel-hosted environments the development supervisor does not enable the local HTTP exception or start the Agent. It runs only `server.js` with production environment settings. Vercel deployment configuration is managed in the Vercel project settings; this repository has no `vercel.json`.

4. In VS Code, open `public/index.html` with **Open with Live Server**. The workspace configuration serves the `public/` directory on port `5501`.

5. Create or update a staff account when needed. The command accepts the email and password as arguments; use a strong local password and avoid sharing shell history or terminal output:

   ```bash
   npm run seed-staff -- staff@example.com "REPLACE_WITH_A_STRONG_PASSWORD" "Staff Name" "Admin"
   ```

The explicit migration command is separate from normal startup and requires confirmation. Review the migration code and take a verified backup before using it against any database:

```bash
npm run migrate -- --confirm
```

## 11. Production Deployment

The production site is hosted at [chai-huah-auto-service.vercel.app](https://chai-huah-auto-service.vercel.app). Configure production values in Vercel Project Settings > Environment Variables; do not put credentials in frontend code or Git.

| Variable | Purpose |
|---|---|
| `MONGODB_URI` | Connects the backend to the production MongoDB Atlas database. |
| `MOCEAN_API_TOKEN` | Authenticates real Mocean SMS requests. |
| `MOCEAN_FROM` | Configures the Mocean sender ID. |
| `CRON_SECRET` | Optional server-side secret for the compatible cron endpoint. Home uses staff session authentication. |
| `COOKIE_SECURE` | Set to `true` for HTTPS-only session cookies. |
| `NODE_ENV` | Set to `production` for production behavior. |
| `FRONTEND_ORIGINS` | Optional comma-separated additional origins to add to the built-in allowlist. The canonical Production origin and the two local Live Server origins are already included; wildcards are not supported. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | Configure the SMTP service used for password-reset email. |
| `PASSWORD_RESET_EMAIL` | Sets the recipient used by the password-reset flow. |

After configuring the environment, deploy through Vercel and verify login, protected API access, logout, CRUD workflows, and password-reset email as applicable. Verify the Home reminder workflow with fresh and existing staff sessions and an approved test delivery setup.

## 12. Local Database Backup & Recovery

The repository includes local operator scripts for a compressed logical backup of **`fyp_db` only** using the official MongoDB Database Tools. They do not add public backup or restore API routes, use Atlas paid backup services, dump system databases, or use `--oplog` / user-and-role dump options. Atlas cluster snapshots and point-in-time recovery are not configured by these scripts.

### Requirements and Local Configuration

- Install the official MongoDB Database Tools for Windows, version **100.3.0 or newer**, and ensure `mongodump.exe` and `mongorestore.exe` are on `PATH`. The scripts use the Tools `--config` option, introduced in 100.3.0. Confirm with `mongodump --version` and `mongorestore --version`.
- Set `MONGODB_URI` in the process environment or ignored local `.env` file. It must connect to the Atlas source and the database user must be allowed to read `fyp_db`. Never paste the URI into command arguments, source files, or support logs.
- Set `MONGODB_RESTORE_URI` to the dedicated local validation instance URI, for example `mongodb://127.0.0.1:27019/?directConnection=true`. The scripts reject `localhost`, SRV URIs, non-loopback hosts, any port other than `27019`, missing/duplicate `directConnection=true`, and URI database paths. The local instance must be running and bound only to `127.0.0.1:27019`; do not use V1's `D:\MongoDB\validation.cfg` or `D:\MongoDB\data-validation`, or Production's `D:\MongoDB\bin\mongod.cfg` and `D:\MongoDB\data`. Keep validation files separate: database files in `D:\MongoDB\data-validation-v2`, logs in `D:\FYP\backups\validation`. The local restore URI must not equal or share a hostname with `MONGODB_URI`.
- The validator restores only `fyp_db.*` into a generated `fyp_validation_*` database. It remaps those namespaces to the generated database and does not use `--drop`. Cleanup independently validates the local URI and generated database name, verifies Mongoose selected the exact generated database, then drops only that database. `fyp_db`, `admin`, `config`, and `local` are never accepted as cleanup targets. Local MongoDB runs without Atlas authentication; bind it to loopback only and protect the Windows account and D: data directory. The scripts create short-lived MongoDB Tools YAML config directories under `D:\FYP\backups\`; on Windows they remove inherited ACLs and grant access to the current Windows identity only before writing the source URI. If that ACL step fails, the operation stops and removes the temporary directory. Config directories are removed when the process exits normally; a later run removes abandoned config directories older than 24 hours.
- Backup archives and manifests are written under `D:\FYP\backups\`, which is excluded from Git. Keep the directory on an encrypted, access-controlled disk and arrange a separate off-device copy if protection against disk loss is required.

### Create a Backup

Run from the project directory:

```powershell
npm.cmd run backup
```

The script writes `fyp_db_backup_YYYY-MM-DD_HHmmss.archive.gz` using Malaysia time (`Asia/Kuala_Lumpur`, UTC+08:00). It first writes an `.inprogress` archive and uses Node's gzip decoder to check decompression, CRC, and the gzip footer. This **gzip integrity check** only proves the compressed stream is intact; it does not prove that MongoDB Database Tools can read the archive format or restore its contents. `mongorestore --dryRun` is not used as the verification gate: it does not perform an import and cannot establish that a full restore will succeed.

After gzip integrity passes, the script finalizes the archive and first records an `unverified` manifest. It then runs `mongorestore` with `--gzip --archive`, `--stopOnError`, and namespace filters/remapping from `fyp_db.*` to a unique `fyp_validation_*` database on **only** the local `MONGODB_RESTORE_URI`. It does not use `--drop`. After restore success or a partial restore failure, it attempts cleanup on that same URI. Cleanup verifies the selected database name before dropping it. The manifest becomes `completed` only after both the full restore and cleanup succeed. The manifest records the restore tool version, temporary database name, validation method, and cleanup status; it contains no URI or credential. Gzip integrity and full MongoDB archive validation are separate checks, and both must pass before this backup becomes retention eligible.

### Local MongoDB Validation Architecture

The source is Atlas; archive validation is performed by a separate local MongoDB Server 8.2.5 instance managed by the Windows service `FYPMongoValidationV2` on `127.0.0.1:27019`. V2 uses dbPath `D:\MongoDB\data-validation-v2` and log file `D:\FYP\backups\validation\mongod-validation-v2.log`. Keep V2 bound to loopback and separate from V1 and Production configuration/data files. Before creating a source archive, the backup script checks that SCM reports `FYPMongoValidationV2` as running and performs a bounded read-only MongoDB ping through the configured local URI. If either check fails, the backup stops before invoking MongoDB Database Tools; the script never starts or restarts `mongod.exe`. The configured URI must use `mongodb://`, exactly `127.0.0.1` (`localhost` is rejected), explicit port `27019`, and exactly one `directConnection=true` option. The guard rejects Atlas and other remote hosts, SRV URIs, other ports, and a URI-selected database. It continues to reject identical source/restore URIs and overlapping source/restore hostnames.

This local full-restore check verifies that MongoDB Database Tools can read and restore the archive against local MongoDB 8.2.5, including documents and indexes. It does **not** test an Atlas restore: Atlas-specific authentication and permissions, Atlas networking/TLS, M0 limits, Atlas deployment behavior, or Atlas snapshot/point-in-time recovery are outside this validation path. The local validation instance is a disposable verification target, not a replacement for Atlas recovery planning.

If `mongorestore` is missing, the local validation URI is absent/unsafe/unavailable, the local server is stopped, archive restore fails, or cleanup fails, the archive remains `unverified`, the command reports a sanitized failure, and retention is skipped. Existing backups are preserved. Cleanup failure reports the generated temporary database name so an operator can remove it from the local validation instance. A process crash or forced termination can interrupt cleanup and leave a `fyp_validation_*` database behind; the backup manifest remains unverified, and the operator must inspect and remove only that generated database. The scripts do not automatically sweep temporary databases. Old gzip-only manifests remain unverified and are preserved rather than treated as fully verified. Partial `.inprogress` archives and `.json.tmp` manifest diagnostics are retained indefinitely for manual review; they are never considered valid or retention-eligible backup sets.

### Backup Failure Handling

When a backup fails, any `.inprogress` archive and temporary `.json.tmp` manifest are preserved for diagnosis. The failure report includes the known processing stage, a UTC failure timestamp, a sanitized error, and the absolute path and size of any partial/final archive that exists. Credentials and MongoDB URIs are redacted. A failed or partial archive is never renamed to a completed backup or marked `completed`/Verified, and retention does not run. Existing archives and manifests are left in place. Before removing a partial archive or manifest diagnostic, an operator must review it manually and decide whether it is safe to remove. A later backup also refuses to overwrite an existing archive, `.inprogress` file, manifest, or `.json.tmp` file with the same timestamp.

If validation or cleanup fails, the finalized archive is recorded as `unverified` and the command reports a clear, non-secret error. Retention is skipped entirely, so existing backup sets are preserved. A gzip-valid but invalid MongoDB archive therefore cannot qualify for pruning. Retention runs only after the new archive has passed both checks and cleanup; it keeps the latest seven sets with successful full-restore manifests. Prior gzip-only manifest files remain unverified and are preserved rather than pruned automatically.

### Daily Windows Task Scheduler

The helper registers a daily task for **02:00 local time**. Confirm that Windows is set to Malaysia time (UTC+08:00); the helper refuses registration when the current Windows timezone offset is not UTC+08:00. Open PowerShell in the repository directory:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\backup-task.ps1 -Register
powershell -ExecutionPolicy Bypass -File .\scripts\backup-task.ps1 -Status
powershell -ExecutionPolicy Bypass -File .\scripts\backup-task.ps1 -Remove
```

The task runs `scripts\run-daily-backup.cmd`, which puts the pinned Node.js (`D:\Tools\NodeJS\node-v22.23.5-win-x64`) and `D:\Tools\MongoDB\DatabaseTools` on PATH, because Task Scheduler does not get the terminal's PATH. Edit those two paths in the launcher if the tools move. The task runs as the current user with an interactive logon token, so it does not store a Windows password. It waits for network availability, retries up to three times at 15-minute intervals, and is configured to run a missed task when possible. Because it uses an interactive token, Windows may require that user to be logged in; verify task status and the backup folder after scheduled runs. Atlas access and the running `FYPMongoValidationV2` service with a ready local endpoint on port 27019 must both be available for a backup to become verified; otherwise it fails safely and retention is skipped.

### Local Backup Agent and Dashboard Pairing (Stage 2)

`scripts/local-backup-agent.js` provides a small operator-laptop API on `127.0.0.1:4318`:

- `GET /health` reports the agent version and online status.
- `POST /api/local-backup/pairing-ticket` issues a single-use, two-minute ticket only to a signed-in Admin through the Dashboard's same-origin API. The ticket is stored as a hash in MongoDB and returned once.
- `POST /pairing/request` sends that ticket to the Local Agent from an allowed HTTPS Dashboard origin. The Agent consumes it over HTTPS against the Vercel API before opening a local pairing request; it returns a request ID and challenge, but no session token.
- `GET /pairing/request/:requestId` polls the request. After local approval, one poll returns a bearer token exactly once.
- `GET /backup/status` and `GET /backup/history?limit=20` require the paired bearer token and exact configured Dashboard Origin. History returns up to 50 sanitized summaries and omits diagnostics, credentials, raw tool output, and full archive paths. A run is marked verified only when its successful execution record, archive, and full-restore manifest all validate.
- `POST /backup/run` starts one run of the existing `scripts/backup-database.js` backend. Send an empty JSON object (`{}`). The endpoint requires the paired bearer token; it rejects concurrent requests and any existing or uncertain backend lock and never retries a run.
- `POST /pairing/revoke` revokes the current session and clears pending pairing requests.
- `GET /pairing/operator` opens the loopback-only operator approval page.

The agent binds only to IPv4 loopback and validates the remote address, Host, and Origin. For this deployment the exact origin is `https://chai-huah-auto-service.vercel.app` (origin only: no path, trailing slash, or wildcard). The agent reads the configurable `FYP_LOCAL_BACKUP_ALLOWED_ORIGINS` process environment variable as a comma-separated list of exact HTTPS origins. `scripts/start-local-backup-agent.cmd` sets this variable for the agent process using `setlocal`; it does not change the Windows user or system environment. Pairing and Dashboard API access fail closed when the setting is absent or the origin does not match exactly. The origin is an allowlist value, not an authentication credential; never put pairing tickets or bearer tokens in frontend code, source control, or logs.

Pairing requires the operator to open `http://127.0.0.1:4318/pairing/operator` on the laptop and explicitly approve the displayed exact Dashboard origin and challenge. The Dashboard cannot approve itself. Pairing requests expire after five minutes; a session token is returned once and must be redeemed within two minutes after local approval. The in-memory bearer session expires after eight hours and can be revoked from the Dashboard. Restarting the agent also revokes it. The Dashboard should keep the token in memory only and clear it on logout, expiry, or revocation. `/health` is unauthenticated and exposes only online status and agent version; backup status, history, and execution require a bearer token.

The agent starts the existing backup script directly with the portable Node.js 22 executable and project directory as its working directory. It does not invoke npm or Codex and does not run a second backup engine. The configured portable Node path is `D:\Tools\NodeJS\node-v22.23.5-win-x64\node.exe`; the MongoDB Database Tools directory is added to the child process PATH only. No Windows global PATH change is needed.

For background startup, create a Windows Task Scheduler task under the same Windows user that can read the ignored `.env` and write `D:\FYP\backups`. Use **At log on** as the trigger and configure:

- Program: `%SystemRoot%\System32\cmd.exe`
- Arguments: `/d /c ""D:\FYP\scripts\start-local-backup-agent.cmd""`
- Start in: `D:\FYP`
- If the task is already running: **Do not start a new instance**

The launcher allows exactly two origins, `http://127.0.0.1:5501` (local `npm start`) and `https://chai-huah-auto-service.vercel.app`, so one Agent serves both. It sets development mode for the local origin, then starts the existing Node.js 22 Agent. `npm start` checks `http://127.0.0.1:4318/health` first. If an Agent is already running, it prints `[dev] Using the already running Local Backup Agent` and starts only the backend. Register the logon task with `powershell -ExecutionPolicy Bypass -File .\scripts\register-local-backup-agent-task.ps1 -Register`.

The task starts only the local API; it does not perform a backup until `/backup/run` is requested. The Task Scheduler task has not been registered. To stop safely, first wait until execution is idle, then end the scheduled task. When run in a console, Ctrl+C initiates graceful shutdown. The process's `close()` path and SIGINT/SIGTERM handlers stop accepting requests and wait for an active backup child to finish; do not forcibly terminate the process during a backup.

For cross-origin Dashboard fetches, the agent responds to preflight only for an exact configured origin and allows only required methods/headers. It returns the legacy `Access-Control-Allow-Private-Network: true` header only when a preflight requests it; current Chrome Local Network Access (LNA) uses permission and target address-space checks instead of requiring that legacy Private Network Access (PNA) header. Dashboard fetches should declare `targetAddressSpace: 'loopback'` where supported and handle browser permission denial or unsupported browsers as Agent unavailable. Browser permissions, mixed-content rules, enterprise policy, and browser versions can still prevent HTTPS-to-localhost requests. See [Chrome Local Network Access](https://developer.chrome.com/blog/local-network-access), [Chrome's LNA guidance](https://developer.chrome.com/docs/modern-web-guidance/guides/security/local-network-access/), and [MDN local network access](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Local_network_access).

Origin checks and CORS are not authentication. Pairing and bearer authorization protect routine requests, and explicit local approval is required before a session is issued. The agent cannot strongly distinguish a malicious process running as the same Windows user: that process can access loopback and may inspect the local operator page. Keep the laptop account and process environment protected. Dashboard staff authorization must still be enforced by the application's server routes and UI; never put Atlas credentials or a permanent pairing secret in browser code.

### Restore to a Disposable Database

Restoration is an explicit local operator action and is never automatic. The default target is `fyp_restore_test`; the target must be clearly named as a test, restore, disposable, staging, or development database. Production (`fyp_db`) and MongoDB system databases are rejected. The archive and matching successful manifest are checked, then gzip integrity is validated offline before a database write is attempted.

```powershell
node .\scripts\restore-database.js `
  --archive .\backups\fyp_db_backup_YYYY-MM-DD_HHmmss.archive.gz `
  --target fyp_restore_test `
  --confirm-target fyp_restore_test `
  --confirm-restore "RESTORE fyp_restore_test"
```

The command requires both confirmations to match the target exactly and requires `MONGODB_RESTORE_URI` to be `mongodb://127.0.0.1:27019/?directConnection=true`; it refuses identical URIs or any host overlap with `MONGODB_URI`. Preflight verifies gzip integrity and the matching manifest offline. The real restore remaps only `fyp_db.*` namespaces to the disposable database and uses `--drop`; this replaces target collections that appear in the archive. Inspect and preserve any target data first. The tool does not automatically drop unrelated target collections. Never supply `fyp_db` or a production database as the target, and never use production data restoration as a test. After a successful restore into a disposable environment, verify collection counts, representative records, indexes, and application behavior before relying on the result.

### Restore from Backup (Atlas)

Use `scripts/restore-atlas.js` to recover `fyp_db` in Atlas from a **Verified** local backup in `D:\FYP\backups\`. Give only the archive filename. The script refuses an archive unless its manifest is completed, it passes the gzip check and it has a successful entry in `backup-execution.jsonl`.

Before you start, the `FYPMongoValidationV2` Windows service must be running. The automatic pre-restore backup validates through it.

1. **Drill (safe, run first).** This restores the archive into the separate Atlas database `fyp_db_restore_drill`. It then compares each collection and document count with the archive.

   ```powershell
   npm.cmd run restore-atlas -- fyp_db_backup_YYYY-MM-DD_HHmmss.archive.gz --drill
   ```

2. **Production restore.** First, the script takes a fresh pre-restore backup of `fyp_db` and stops if that backup does not verify. It then asks you to type the confirmation phrase exactly:

   ```powershell
   npm.cmd run restore-atlas -- fyp_db_backup_YYYY-MM-DD_HHmmss.archive.gz
   ```

   ```text
   RESTORE fyp_db fyp_db_backup_YYYY-MM-DD_HHmmss.archive.gz
   ```

   The archive's business data and account collections (`staffUsers`, `privilegedStaffAccounts`) are dropped and replaced in `fyp_db`. A production restore **skips** these transient sign-in and session collections, so it does not log out every user, including the privileged session running the restore:

   `staffSessions`, `privilegedAccessSessions`, `privilegedAccessOperationTickets`, `passwordResetOtps`, `privilegedAccessChallenges`, `privilegedPasswordResetChallenges`, `localBackupPairingTickets`

   The list is the `PRODUCTION_SKIPPED_COLLECTIONS` constant in `scripts/restore-atlas.js`. Before the restore, the script prints which collections it will replace and which it will skip. Collections outside the archive are not touched, and neither are other databases, including `fyp_recovery_control`. Counts for the replaced collections are verified after the restore. mongorestore gets the connection URI without its `/fyp_db` path, because a database in the URI makes it ignore the per-collection filter. If it reports more documents than planned, the run fails. If something goes wrong, restore the pre-restore backup the same way. Its filename is printed during the run.

   A drill restores every collection, sessions included, because it writes to a separate database.

You can also run all three destinations from the **Restore Operations** section of the Backup & Recovery page: Local Test Database, Atlas Drill and Production. The Local Backup Agent must be paired. The page asks for the same confirmation phrases. For Production, its confirmation dialog lists the collections it will replace and skip. While a restore runs, the page shows its stage, and the result dialog shows the count table with PASSED or FAILED.

Every run is logged to `backups/atlas-restore-history.jsonl`. The log never contains URIs or passwords. Credentials reach the MongoDB Database Tools only through a temporary config file. You can delete `fyp_db_restore_drill` after a drill.

### Tests and Limitations

Run the automated tests with `npm.cmd test` from PowerShell (or `npm test` from Command Prompt). They cover Malaysia timestamp/filename generation, manifest checks, retention selection, restore target safeguards, gzip-valid invalid MongoDB archive rejection, missing/failing validator behavior, cleanup success/failure, retention gating, separate restore URI and temporary database safeguards, and preservation of existing backups on simulated failures. These tests use temporary local files and mocked command runners/cleanup helpers; they do **not** connect to Atlas or prove end-to-end backup/restore behavior. MongoDB Database Tools must be installed before using the operational scripts. The workspace's Atlas M0 support, credentials/permissions, scheduled execution, and an isolated restore have not been verified by these tests. Full isolated restore validation is an operational test, unlike a dry-run parse check. The archive is not encrypted by this tool; protect it with Windows disk encryption and access controls, and consider encrypted off-device storage for disaster recovery.

## 13. Shared Maintenance Mode

Shared Maintenance Mode is disabled by default. With `FYP_MAINTENANCE_ENABLED=true`, repository-managed production writes use the gate on the same MongoDB replica set as `fyp_db`. The gate and application writes participate in the same transaction. Production-source backups, email and SMS submissions, and schema changes hold durable permits while their work is active. Existing Local Restore continues to use the separate loopback database.

### Provisioning and activation

- In an isolated deployment first, pre-create `fyp_recovery_control.maintenanceGate`, `maintenancePermits`, and `maintenanceAudit`. Insert the result of `createInitialGate()` from `scripts/maintenance-control.js` into the empty gate collection once using a provisioning identity. Startup never initializes, overwrites, or reopens the gate. Do not recreate a missing gate during an incident.
- Scope runtime credential access to application data operations, gate read/update, and permit read/insert/update. Provisioner and schema credentials need the relevant collection, index, and migration permissions. Give the operator credential gate and permit read/update, audit insert, and no application data write access. Pre-create and check required application indexes before enabling the gate. On enabled startup the server checks the gate and leaves index DDL to the explicit migration command. Disabled startup continues running the existing index readiness flow.
- Keep `FYP_MAINTENANCE_ENABLED` consistent across Vercel, every production-connected preview or local backend, scheduled backup jobs, the Agent backup child, and maintenance scripts. Fence old deployments and other clients with direct write credentials before the first drain. MongoDB collection permissions restrict where a principal can write. Only trusted gate-aware code may use the runtime writer credentials.
- Verify cross-database transactions, missing/control-unavailable behavior, MongoDB command permissions, and performance on the intended Atlas tier before enabling production. The shared gate document serializes write admission and can increase tail latency under contention. Permit and audit history also need capacity monitoring. Never toggle the gate feature off to resolve an outage or an interrupted operation.

### Operator actions

Use `node scripts/maintenance-admin.js <action> [approval.json] [verification-report.json]` from the operator environment. Set `FYP_MAINTENANCE_ENABLED=true`, `FYP_MAINTENANCE_ADMIN_URI`, `FYP_MAINTENANCE_DEPLOYMENT_ID` (a unique trusted identifier for this deployment), and `FYP_MAINTENANCE_SIGNERS_FILE`. Keep the administrator URI and protected signer allowlist out of application deployments. The allowlist is a JSON array with an `id`, an Ed25519 PEM `publicKey`, and an `actions` array for each operator. Keep private keys with their respective operators.

- Run `status` and `permits` to inspect the current state. Use `drain` and `enter` to close the gate and enter maintenance after admitted work has stopped. When a permit remains active, confirm that the worker and any child process have stopped, investigate the outcome, then use signed `reconcile-permit` with the evidence reference. Timeouts and dead processes do not clear permits.
- Use `fail` with the failed stage to fence the old operation epoch. Use separately signed `recover` after uncertain work is resolved. These actions leave ordinary traffic blocked. Check the current state after an uncertain command acknowledgement before submitting another command.
- A separate verifier must inspect control state, completed drain, fencing of all production writers, and reconciliation of interrupted work. Save a report with `result: "pass"`, `deployment`, `operationId`, `epoch`, `writeRevision`, and an `evidence` object containing specific references for `controlState`, `drain`, `writerFencing`, and `operationsReconciled`. Submit it with `verify`. The CLI checks its exact SHA-256 digest and scope. It does not independently inspect deployment topology or external providers. A different authorized signer must issue `release` for that same report and revision.
- An approval file is a JSON object with `payload` (the exact UTF-8 JSON string signed by the operator) and `signature` (base64 Ed25519 signature). The payload contains `actor`, `action`, `deployment`, `epoch`, and integer `issuedAt` and `expiresAt` values in Unix milliseconds, no more than five minutes apart. Use the open predecessor epoch for `drain`. All other actions also include `operationId` and its current epoch. Add `reportDigest` and `writeRevision` for `verify` and `release`, `stage` for `fail`, or `permitId`, `permitEpoch`, `permitKind`, and `reason` for `reconcile-permit`. Omit unused fields.

To exercise the MongoDB integration tests, set `FYP_TEST_MONGOD` to a local `mongod.exe` executable before running `node --test` under Node.js 22. The test starts a fresh loopback replica set with temporary storage. It does not use the application URI or credentials.

## 14. Production Restore

Production Restore is disabled by default. The operator Agent command is `node scripts/production-restore.js`. It is independent of Local Restore. The Backup & Recovery dashboard provides a production monitor and reviewed handoff to the local Agent. Production recovery selectively replaces documents in `Customers`, `Vehicles&Services`, `customerEnquiries`, and `InventoryUsage`. Whole databases, collection definitions, indexes, and historical authentication collections are outside the apply scope.

### Configuration and activation

- Set `FYP_PRODUCTION_RESTORE_ENABLED=true` and `FYP_MAINTENANCE_ENABLED=true` in the protected operator environment only after the activation checks pass. Set `FYP_PRODUCTION_ATLAS_HOST` to the exact approved Atlas SRV hostname and `FYP_MAINTENANCE_DEPLOYMENT_ID` to the existing operator deployment identifier. The command enforces the hostname, SRV scheme, safe URI options, and explicit `fyp_db` path. Provision the normal application maintenance configuration independently.
- Provide separate `FYP_PRODUCTION_EXECUTE_URI`, `FYP_PRODUCTION_VERIFY_URI`, and `FYP_PRODUCTION_BACKUP_URI` credentials for that endpoint. The executor needs allowlisted document writes, temporary artifact invalidation, and scoped recovery-control writes through the gate. The verifier needs application metadata and data reads, recovery evidence reads, and insert access to verification proofs only. The backup account needs source read and dump metadata access. The existing maintenance operator needs to read verification proofs. Give the normal backend read access to the recovery SMS hold collection. Treat the executor and verification credentials as separate operator identities and protect each accordingly. Verify permissions on a representative isolated deployment.
- Pre-create `productionRestoreJobs`, `productionRestoreVerifications`, `productionRecoveryChallenges`, `productionRecoveryGrants`, `productionSmsEvidence`, and `productionSmsHolds` in `fyp_recovery_control`. Provision TTL indexes on `expiresAt` in the recovery challenge and grant collections and unique indexes on the challenge ID and grant session hash. Keep recovery evidence and holds under a separately reviewed retention policy. Ordinary archive retention has no access to operation pin folders.
- Provision a production-only Ed25519 Agent key pair. Configure the protected file paths with `FYP_PRODUCTION_AGENT_PUBLIC_KEY` and `FYP_PRODUCTION_AGENT_PRIVATE_KEY`. Protect the public-key configuration from substitution. The private key belongs only to the approved Agent. Configure `FYP_PRIVILEGED_STAFF_EMAIL`, a separate `FYP_PRODUCTION_OTP_HMAC_KEY`, and TLS SMTP settings in the executor environment. The operator enters the current Privileged Staff password and fresh email OTP at the local terminal. Each one-use grant binds the device proof, destination, maintenance operation and epoch, archive SHA-256, plan digest, and action.

### Execution and recovery

1. Use signed Shared Maintenance Mode commands to drain application writers and enter maintenance. Run `node scripts/production-restore.js plan <archive-filename>` to inspect a Verified archive. The Agent checks the execution log, manifest, GZIP integrity and SHA-256, and stages a protected copy on the fixed local V2 endpoint. Present empty business collections are eligible for clearing. Absent collections are preserved. Known legacy namespaces are excluded only when the canonical counterpart contains recovery-ready data. Unsupported definitions, schema differences, and unknown namespaces block recovery.
2. Run `node scripts/production-restore.js publish-plan <archive-filename>`, review the published preview, and use the dashboard handoff command `node scripts/production-restore.js execute-plan <archive-filename> <plan-digest>`. In the local Agent terminal, review the displayed plan, type the exact destructive confirmation, and reauthenticate. The Agent creates and verifies a fresh pre-restore backup under `backups/production-recovery/<operation-id>/` before destructive batches. Keep this directory protected and retain it through incident closure. The copy is checkpointed in fenced transactions with limits on document count and bytes. The executor stops on uncertain outcomes.
3. Current and archived SMS evidence for affected service data is preserved outside `fyp_db`. All restored reminder records receive a conservative review hold, including records with historical provider acceptance. Automatic processing and manual retry enforce durable holds by record and service identity. Clearing holds requires separate reviewed operational work. Staff and Privileged Staff credentials are preserved, and ordinary temporary authorization records are invalidated.
4. Run `node scripts/production-restore.js verify <new-report-path>` with the scoped verifier identity. It checks the pin, BSON digests and counts, schema/index inventory, service and enquiry consistency, protected accounts, unchanged business collections, temporary authorization invalidation, and SMS evidence and holds. Submit the exact report through the existing signed `maintenance-admin.js verify` and `release` commands. Both the independent production proof and the normal signed approvals are required. The verification signature must also reflect the operator's independent confirmation of deployment-wide writer fencing.
5. If execution stops or verification is incomplete, leave maintenance active. Inspect the durable job, failed stage, committed batches, and storage evidence. After separately signed maintenance failure and recovery transitions, run `node scripts/production-restore.js publish-recovery`, review the preview, and use the dashboard handoff command `node scripts/production-restore.js recover-plan <plan-digest>`. Recovery requires the original incident's protected pre-restore archive and fresh local confirmation, Agent proof and Privileged Staff reauthentication. Recovery applies only the originally affected business collections and repeats SMS reconciliation and verification. An incident that stops before a usable pin exists remains closed for separately authorized investigation.

Before enabling production, rehearse the real MongoDB Database Tools, GZIP/manifest checks, Windows pin storage and ACLs, the exact Atlas role and transaction configuration, signed approvals, OTP delivery, and an interrupted recovery on disposable infrastructure. The repository integration test uses synthetic source and destination data and mocks the tool invocation and OTP transport.

### Dashboard monitor and reviewed handoff

- Enable `FYP_PRODUCTION_DASHBOARD_ENABLED=true` in the operator and web environments only after isolated testing. The web API also requires the restore and maintenance flags. Configure a separate read-only `FYP_PRODUCTION_DASHBOARD_URI` for the approved endpoint. That identity needs read access to the maintenance gate and audit, job records, published previews, and independent proofs in `fyp_recovery_control`. Configure the same deployment ID and a separately generated 32-byte base64url secret in `FYP_PRODUCTION_DASHBOARD_VIEW_KEY` on the server and trusted operator terminal. The key never goes into a browser.
- Pre-create `fyp_recovery_control.productionRestorePreviews`. Configure the local `FYP_PRODUCTION_DASHBOARD_PUBLISH_URI` identity for read-only application inventory, recovery state and jobs reads, gated preview writes, and the shared gate transaction. Keep that identity separate from the web monitor and destructive executor identities.
- Run `node scripts/production-restore.js monitor` after starting maintenance. Enter the returned operation ID and four-hour read-only token in the Production monitor. The token is scoped to that operation lineage, including its release or a later recovery epoch. Protect the terminal output. Never put the token in a URL. The dashboard can resume monitoring in the same browser tab after a refresh.
- Run `node scripts/production-restore.js publish-plan <archive-filename>` to publish a sanitized preview after the maintenance drain. Use `publish-recovery` to publish a preview for the original pin after an explicitly opened recovery epoch. The browser displays the preview and provides the exact local handoff command after typed acknowledgement. Run `execute-plan <archive-filename> <plan-digest>` or `recover-plan <plan-digest>` in the local Agent terminal. The Agent restages the archive, checks the published digest again inside the durable job claim, and still requires its own typed confirmation, pinned device proof, and fresh password and email OTP. Browser acknowledgement grants no execution or release authority.
- The monitor reads availability and scoped status over GET. Execution, independent verification, signed maintenance approval, and release stay in the operator workflow described above. Disabling the monitor does not release maintenance or change a running job.

## 15. Author

**See Chan Sing**<br>
Bachelor of Computer Science (Information Systems)<br>
Universiti Malaya (UM)

This project was developed as part of my Final Year Project (FYP).
