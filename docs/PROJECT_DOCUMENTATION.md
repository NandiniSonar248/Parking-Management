# Offline-First Smart Parking Management System — Complete Technical Documentation

## 1. Project Overview

The **Offline-First Smart Parking Management System** is a production-oriented web and server platform designed for multi-level basement parking facilities where internet connectivity is absent, intermittent, or unreliable.

Every core parking operation—vehicle registration, basement/zone/slot allocation, entry/exit processing, fee calculation, offline payment recording, QR code generation and scanning (including up to **12 months / 1 year** of offline vehicle history), document/media uploads and previews, and staff shift chat—works **without requiring internet connectivity**. Whenever connectivity is restored, pending local changes synchronize automatically and idempotently with the authoritative server and database.

---

## 2. System Architecture & Deployment Topology

The platform is organized as an **npm workspaces monorepo** (`packages/*` and `apps/*`) with three architectural layers:

### A. Current Cloud Deployment Topology (Vercel + Render + NeonDB)
1. **Frontend PWA (`apps/web`) — Hosted on Vercel**
   - Serves the compiled React + Vite + Tailwind CSS + Workbox Progressive Web App (`apps/web/dist`) over HTTPS via [vercel.json](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/vercel.json).
   - Once loaded in a browser, the Workbox Service Worker caches the entire application shell, routes, and bundled PDF worker so the browser continues working even when the user goes completely offline.
2. **Backend API & Real-Time Server (`apps/local-server`) — Hosted on Render**
   - Persistent Node.js + Express + Socket.IO server deployed via [render.yaml](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/render.yaml).
   - Handles authentication, RBAC enforcement, AES-256-GCM PII encryption, transactional parking workflows, file validation/streaming (`LocalObjectStorageProvider`), Socket.IO facility broadcasts, and batch sync ingestion.
3. **Authoritative Database — Hosted on NeonDB (PostgreSQL)**
   - Serverless PostgreSQL database connected via **Prisma 7** (`@prisma/adapter-pg` + `pg`) storing all 21 normalized models, partial unique indexes, append-only event logs, and audit trails.

### B. On-Premise Basement Edge Topology (Supported by the Same Codebase)
- In an air-gapped basement installation, `apps/local-server`, PostgreSQL, and the built `apps/web/dist` bundle run directly on a dedicated mini-server inside the basement Wi-Fi/LAN behind Caddy HTTPS reverse proxy ([Caddyfile](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/infra/caddy/Caddyfile)) using an offline internal Root CA ([provision-local-ca.ps1](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/infra/tls/provision-local-ca.ps1)), optionally syncing to `apps/cloud-server` when WAN internet returns.

---

## 3. Technology Stack — What, Why, and How

### Frontend (`apps/web`)
| Technology | Why It Is Used | How It Is Used in This Project |
| :--- | :--- | :--- |
| **React 18 + TypeScript** | Type-safe component architecture for complex operational dashboards and forms. | Implements all UI views (`Dashboard`, `Vehicles`, `Parking`, `QR`, `Payments`, `Files`, `Sync Center`, `Admin`). |
| **Vite 6** | Fast ESM dev server and optimized production bundle splitting. | Bundles the SPA (`apps/web/dist`) and proxies `/api` + `/socket.io` in local development ([vite.config.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/web/vite.config.ts)). |
| **React Router v7** | Client-side navigation across operational modules and QR deep links (`/q/fac/:token`, `/q/zone/:token`, `/q/ses/:token`). | Configured in [App.tsx](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/web/src/App.tsx) with a route-resetting [PageErrorBoundary](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/web/src/components/ErrorBoundary.tsx). |
| **Tailwind CSS** | Consistent, responsive desktop & mobile utility styling without heavy runtime CSS overhead. | Styled with an industrial charcoal, warm stone, deep teal, and amber parking-terminal theme ([tailwind.config.js](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/web/tailwind.config.js)). |
| **TanStack Query** | Standardized async query caching and state lifecycle management. | Wraps the application root in [App.tsx](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/web/src/App.tsx). |
| **Dexie.js + `dexie-react-hooks`** | `localStorage` is synchronous, size-limited, and lacks indexes/transactions; IndexedDB is required for structured offline databases and binary chunks. | Manages 14 indexed IndexedDB tables (`smart-parking-offline-db`) in [dexie.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/web/src/db/dexie.ts) with reactive `useLiveQuery` hooks. |
| **Workbox (`vite-plugin-pwa`)** | Enables offline app-shell loading, SPA navigation fallback, and Background Sync API integration. | Custom `injectManifest` Service Worker ([sw.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/web/src/sw.ts)) precaching JS/CSS/HTML and bundled `pdf.worker.min.mjs`. |
| **Zod** | Guarantees identical client-side and server-side form validation offline. | Imported from `@parking/shared` ([domain.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/packages/shared/src/schemas/domain.ts)). |
| **Socket.IO Client** | Receives live updates when another cashier/operator parks or exits a vehicle. | Connects via `connectLocalSocket` in [client.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/web/src/api/client.ts) and triggers immediate cache refresh + sync on `connect`. |
| **`html5-qrcode` & `qrcode`** | Camera-based QR scanning and offline SVG/PNG QR ticket & signage generation. | Powers live camera scanning and printable tickets/signage in [QRPage.tsx](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/web/src/features/qr/QRPage.tsx) and [QRDisplay.tsx](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/web/src/components/QRDisplay.tsx). |
| **`pdfjs-dist` (Bundled)** | Renders uploaded PDF documents offline without external CDN calls. | Worker imported via `?url` in [FilesPage.tsx](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/web/src/features/files/FilesPage.tsx) and precached by Workbox. |

### Shared Domain Package (`packages/shared`)
| Module | Purpose |
| :--- | :--- |
| [permissions.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/packages/shared/src/rbac/permissions.ts) | Defines 6 roles (`SUPER_ADMIN`, `PARKING_MANAGER`, `PARKING_OPERATOR`, `CASHIER`, `SECURITY_STAFF`, `AUDITOR`), 22 granular permissions, and `hasPermission()`. |
| [calculator.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/packages/shared/src/pricing/calculator.ts) | Deterministic fee & duration calculator using `RateSnapshot` (grace period, base fee, hourly rate, daily cap, multi-day calculation). |
| [qrPayload.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/packages/shared/src/qr/qrPayload.ts) | Non-PII permanent QR URL builder, WebCrypto CSPRNG + CRC8 session token generator, and QR/manual input parser. |
| [sync.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/packages/shared/src/types/sync.ts) | Sync status definitions, `ENTITY_SYNC_PRIORITY` ordering map, and exponential backoff with jitter (`calculateNextRetryDelayMs`). |
| [domain.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/packages/shared/src/schemas/domain.ts) | Shared Zod schemas for auth, devices, facilities, zones, slots, vehicles, entry/exit, payments, refunds, files, chat, and sync batches. |

### Backend (`apps/local-server`) & Database (`packages/database`)
| Technology | Why It Is Used | How It Is Used in This Project |
| :--- | :--- | :--- |
| **Node.js + Express 4** | Persistent HTTP runtime supporting WebSockets, streaming, and background workers. | Modular REST API mounted under `/api/v1` in [app.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/local-server/src/app.ts). |
| **PostgreSQL (NeonDB) + Prisma 7 (`@prisma/adapter-pg`)** | ACID transactions, foreign keys, UUID distributed IDs, and partial unique indexes. | Configured via [prisma.config.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/packages/database/prisma.config.ts) and [index.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/packages/database/src/index.ts). |
| **Argon2id (`argon2`)** | Memory-hard password hashing resistant to GPU cracking (`memoryCost: 65536`, `timeCost: 3`). | Used in [seed.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/packages/database/prisma/seed.ts), [auth.routes.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/local-server/src/modules/auth/auth.routes.ts), and [users.routes.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/local-server/src/modules/users/users.routes.ts). |
| **Socket.IO** | Real-time synchronization across connected facility terminals. | Authenticates JWT + Device credentials in handshake ([io.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/local-server/src/socket/io.ts)) and broadcasts events per `facility:<id>` room. |
| **`node-cron`** | Scheduled automated database backups on dedicated server deployments. | Configured in [index.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/local-server/src/index.ts) via `BACKUP_CRON_SCHEDULE` and `ENABLE_LOCAL_CRON_BACKUPS`. |
| **`file-type` + Node `crypto`** | Prevents spoofed file extensions and detects corrupted uploads/downloads. | Inspects magic bytes and verifies SHA-256 checksums in [files.routes.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/local-server/src/modules/files/files.routes.ts). |
| **`helmet`, `cors`, `express-rate-limit`, `cookie-parser`** | Hardens HTTP headers, CSP, cross-origin Vercel ↔ Render requests, and brute-force protection. | Configured globally and on `/api/v1/auth` (30 req / 15 min) in [app.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/local-server/src/app.ts). |

---

## 4. Cron Scheduler & Background Workers (Detailed)

The system uses **three distinct background scheduling/recovery mechanisms** across the backend and frontend:

### 1. Scheduled PostgreSQL Backup Cron (`node-cron`)
- **Location:** [apps/local-server/src/index.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/local-server/src/index.ts) & [apps/local-server/src/modules/ops/ops.routes.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/local-server/src/modules/ops/ops.routes.ts)
- **Configuration Variables:**
  - `ENABLE_LOCAL_CRON_BACKUPS`: Boolean flag (`true` by default for dedicated local basement servers; set to `"false"` on Render cloud containers via [render.yaml](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/render.yaml) because managed NeonDB provides cloud snapshots and Render containers do not store persistent local disk backups).
  - `BACKUP_CRON_SCHEDULE`: Standard 5-field cron expression (default `0 */6 * * *` — runs every 6 hours).
  - `BACKUP_DIR`: Target directory for timestamped `.sql` dumps (default `./backups/local`).
- **How It Works:**
  1. On server startup, if `ENABLE_LOCAL_CRON_BACKUPS=true`, `cron.schedule(env.BACKUP_CRON_SCHEDULE, ...)` registers the recurring job.
  2. Each trigger invokes `runDatabaseBackup()`, which executes `pg_dump --dbname <DATABASE_URL> --file parking_local_<timestamp>.sql --no-owner --no-acl`.
  3. Super Admins can also trigger backups manually via `POST /api/v1/ops/backups/run` and inspect backup sizes/timestamps via `GET /api/v1/ops/backups`.
  4. On `SIGINT` or `SIGTERM`, `backupTask?.stop()` shuts down the cron scheduler cleanly.

### 2. Server Cloud-Sync Background Worker & Crash Recovery
- **Location:** [apps/local-server/src/modules/sync/cloudSyncWorker.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/local-server/src/modules/sync/cloudSyncWorker.ts)
- **Startup Crash Recovery (`recoverInterruptedSyncs`):** Runs immediately on server boot before accepting sync cycles; resets any `SyncOperation` rows left in `PROCESSING` (from a sudden power loss or restart) back to `PENDING` so no operation is lost.
- **Periodic Loop (`startCloudSyncLoop`):** Runs via `setInterval` every `CLOUD_SYNC_INTERVAL_MS` (default `15000` ms) and is also kicked off reactively after `POST /api/v1/sync/push`. When `CLOUD_SYNC_ENABLED=false` (as in the current single-DB NeonDB deployment), it exits immediately with zero overhead; when enabled, it checks `/api/v1/health` on `CLOUD_API_URL`, pushes pending `SyncOperation` batches and `STORED_LOCAL` files with exponential backoff (`retryCount` + `nextRetryAt`), and updates `SyncCheckpoint (LOCAL_TO_CLOUD)`.

### 3. Browser Client Automatic Sync Scheduler (`SyncEngine`)
- **Location:** [apps/web/src/sync/syncEngine.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/web/src/sync/syncEngine.ts)
- **Never Relies Solely on Background Sync API:** Combines Workbox `BackgroundSyncPlugin` (`parking-outbox-sync` in [sw.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/web/src/sw.ts)) with deterministic client-side triggers:
  1. **Boot Recovery:** Resets any stuck `PROCESSING` outbox rows left by a closed/crashed browser tab back to `PENDING`.
  2. **Event-Driven Triggers:** Fires immediately (`force = true`, bypassing backoff) on `window.online`, `window.focus`, `document.visibilitychange` (`visible`), Service Worker `SYNC_NOW` message, Socket.IO `connect`, and directly after every offline mutation (`createOfflineVehicleAndEntry`, `recordOfflineExit`, `recordOfflinePayment`, `stageOfflineFile`, `sendChat`).
  3. **5-Second Recovery Sweep:** Runs `setInterval` every `5,000 ms` to probe `/api/v1/health` (10s timeout) and flush any remaining `PENDING`/`FAILED` items as soon as the server transitions from unreachable to reachable.
  4. **Hung-Sync Safety Valve:** If a mobile HTTP request stalls for > 45 seconds, the next trigger resets the `isSyncing` lock and retries cleanly.

---

## 5. Database Design (PostgreSQL + Prisma 7)

Defined in [schema.prisma](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/packages/database/prisma/schema.prisma) and [migration.sql](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/packages/database/prisma/migrations/202612190001_init/migration.sql), all entities use **UUID primary keys** for distributed offline generation without ID collisions.

### Normalized Models (21 Tables)
- **Identity, RBAC & Devices:** `Role`, `Permission`, `RolePermission`, `User`, `UserSession` (tracks `tokenFamily` for refresh-token reuse detection), `Device` (`PENDING_APPROVAL`, `ACTIVE`, `SUSPENDED`, `REVOKED`).
- **Facility Topology & Pricing:** `ParkingFacility` (supports multiple basements), `ParkingZone`, `ParkingSlot`, `ParkingRate`.
- **Vehicles & Parking Operations:** `VehicleOwner` (AES-256-GCM `phoneEncrypted`, `emailEncrypted`, HMAC-SHA256 `phoneHash` blind index, `phoneLast4`), `Vehicle`, `ParkingSession` (stores immutable JSON `rateSnapshot` at entry), `ParkingEventLog` (append-only event log with `idempotencyKey` and `sequenceNumber`).
- **Payments & QR:** `Payment`, `PaymentTransaction` (append-only ledger distinguishing `RECORDED_LOCALLY` vs `VERIFIED`), `QRIdentifier` (`PERMANENT_FACILITY`, `PERMANENT_ZONE`, `VEHICLE_SESSION`).
- **Files, Comms & Sync:** `FileMetadata`, `ChatMessage`, `Notification`, `AuditLog`, `SyncOperation`, `SyncCheckpoint`.

### Database-Level Integrity Constraints
Two PostgreSQL **partial unique indexes** in [migration.sql](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/packages/database/prisma/migrations/202612190001_init/migration.sql) prevent race conditions even across concurrent devices:
- `ParkingSession_one_active_per_vehicle`: Only one `PARKED` session per `vehicleId`.
- `ParkingSession_one_active_per_slot`: Only one `PARKED` session per `slotId`.

---

## 6. Offline Persistence & Synchronization Flow

1. **Client Atomic Write:** `db.transaction('rw', ...)` in [offlineMutations.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/web/src/db/offlineMutations.ts) writes both the domain entity (e.g., `VehicleOwner`, `Vehicle`, `ParkingSession`, `ParkingSlot`, `Payment`) and dependent `OutboxItem` rows (`PENDING`) atomically to IndexedDB (`db.version(2)`).
2. **Topological Single-Batch Push:** `SyncEngine` sorts eligible outbox rows by `ENTITY_SYNC_PRIORITY` and creation time, packing full dependency chains (`VEHICLE_OWNER` → `VEHICLE` → `PARKING_SESSION`) into one `POST /api/v1/sync/push` request, followed by any dependent chunked file uploads.
3. **Deterministic Server Validation & Conflict Handling:**
   - Duplicate `idempotencyKey` submissions are safely deduplicated without creating duplicate rows or payments.
   - Concurrent slot claims (`409 SLOT_UNAVAILABLE`), duplicate active sessions (`409 DUPLICATE_ACTIVE_SESSION`), or stale `payloadVersion` edits (`409 VERSION_MISMATCH`) are flagged as `CONFLICT` with a `Notification` and surfaced in [SyncCenterPage.tsx](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/web/src/features/sync-center/SyncCenterPage.tsx) instead of silently overwriting newer data.
4. **Authoritative Pull Hydration:** After pushing, `SyncEngine` calls `GET /api/v1/sync/pull`, hydrating up to **12 months (1 year)** of facilities, zones, slots, rates, vehicles, sessions, payments, files, and chat messages into IndexedDB while protecting any records with active unsynced local outbox entries.

---

## 7. Permanent & Session QR Architecture

- **Permanent Facility / Zone QR:** Fixed URLs (`/q/fac/FAC-<CODE>`, `/q/zone/ZONE-<FAC>-<ZONE>`) containing **zero PII**. Unauthenticated scans return only aggregate capacity and rates; authenticated staff scans (and offline IndexedDB lookups) also return historical vehicle sessions filtered by `1–12` months.
- **Vehicle Session QR:** Generated offline at entry using WebCrypto 24-byte CSPRNG + CRC8 check (`/q/ses/<token>.<crc>`). Contains no plate or owner data in the QR string itself. Protected by device + JWT + RBAC on `/api/v1/qr/session/:token` and resolves offline from IndexedDB, displaying vehicle details (`brand`, `model`, `color`, masked owner), current fee/payment status, and up to **1 year** of past visits for that vehicle with `1M` / `3M` / `6M` / `12M` (1–12 month) filtering.

---

## 8. File & Media Management

- **Supported Formats:** `jpg`, `jpeg`, `png`, `webp`, `pdf`, `docx`, `xlsx`, `txt`, `csv`, `json`, `mp4`, `webm` (configurable size cap via `MAX_FILE_SIZE_MB`, default `250 MB`).
- **Offline Staging & Preview:** Files are hashed client-side using WebCrypto `SHA-256`, split into 1 MB chunks in `db.fileChunks`, and previewed immediately offline (images via `ObjectURL`, PDFs via bundled `pdfjs-dist` worker, videos via `<video>` Blob playback, text/JSON inline).
- **Resumable Chunked Upload & Server Verification:** Uploads stream chunk-by-chunk (`POST /init` → `PUT /:id/chunk/:index` → `POST /:id/complete`). The server reassembles chunks, verifies exact byte length and SHA-256 checksum (marking mismatches as `CORRUPTED`), validates actual binary magic bytes via `file-type`, stores objects via `LocalObjectStorageProvider` (`./storage-data/local`), and streams them back with HTTP `206 Partial Content` `Range` support for video seeking.

---

## 9. Security Architecture

- **Password & Session Security:** Argon2id password hashing; 15-minute JWT access tokens; rotating opaque refresh tokens (`UserSession` table) with token-family revocation on replay detection; `POST /api/v1/auth/change-password` and admin password resets revoke all active sessions.
- **6-Role RBAC Matrix:** Every route and Socket.IO connection enforces `SUPER_ADMIN`, `PARKING_MANAGER`, `PARKING_OPERATOR`, `CASHIER`, `SECURITY_STAFF` (masked PII), or `AUDITOR` permissions.
- **Terminal Device Trust:** Every terminal generates an identity (`TERM-XXXXXXXX`) stored in IndexedDB; `SUPER_ADMIN` logins auto-activate their terminal, while staff terminals enter `PENDING_APPROVAL` until Super Admin activates and assigns them to a basement in [AdminPage.tsx](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/web/src/features/admin/AdminPage.tsx).
- **PII Encryption at Rest:** `VehicleOwner` phone numbers and emails are encrypted via `AES-256-GCM` (`ENCRYPTION_MASTER_KEY`) and searched via keyed `HMAC-SHA256` blind indexes (`BLIND_INDEX_KEY`).
- **HTTP Hardening:** Helmet CSP, strict CORS origin allowlist, `express-rate-limit` (300 req/min general, 30 req/15 min on `/auth`), Zod input validation, and parameterized Prisma queries.

---

## 10. API & Real-Time Reference (`/api/v1`)

- **Health & Ops:** `GET /health`, `GET /ops/backups`, `POST /ops/backups/run`
- **Auth & Users:** `POST /auth/login`, `POST /auth/refresh`, `POST /auth/logout`, `GET /auth/me`, `POST /auth/change-password`, `GET/POST /users`, `PATCH /users/:id/assignment`, `PATCH /users/:id/password`, `PATCH /users/:id/status`, `GET /users/audit-logs`, `GET /users/notifications`
- **Devices:** `POST /devices/request-enrollment`, `GET /devices`, `POST /devices/provision`, `PATCH /devices/:id/status`
- **Facilities, Zones, Slots & Rates:** `GET/POST /facilities`, `GET /facilities/overview`, `POST /facilities/:facilityId/zones`, `POST /facilities/zones/:zoneId/slots`, `POST /facilities/rates`
- **Vehicles & Sessions:** `GET/POST /vehicles`, `GET/PATCH /vehicles/:id`, `GET /sessions`, `POST /sessions/entry`, `POST /sessions/:id/exit`
- **QR & Payments:** `GET /qr/facility/:token`, `GET /qr/zone/:token`, `GET /qr/session/:token`, `GET/POST /payments`, `POST /payments/refund`, `POST /payments/transactions/:id/verify`
- **Files, Sync & Chat:** `GET /files`, `POST /files/init`, `PUT /files/:id/chunk/:index`, `POST /files/:id/complete`, `GET /files/:id/content`, `POST /sync/push`, `GET /sync/pull`, `GET /sync/status`, `POST /sync/conflicts/:id/resolve`, `POST /sync/cloud/trigger`, `GET/POST /chat`
- **Socket.IO Events (`facility:<id>` room):** `session:entry`, `session:exit`, `payment:recorded`, `rate:updated`, `facility:updated`, `chat:message`, `sync:cloud_updated`

---

## 11. Future Scope

1. **Managed Object Storage (S3 / Cloudflare R2 / MinIO):** Enable `STORAGE_DRIVER=s3` (already supported by `S3ObjectStorageProvider` in [objectStorage.ts](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/local-server/src/storage/objectStorage.ts)) using Cloudflare R2, AWS S3, or on-premise MinIO so uploaded images, PDFs, and inspection videos persist independently of container restarts and replicate across facilities.
2. **Dedicated Basement Mini-Server + Central Cloud Multi-Facility Aggregation:** Deploy `apps/local-server` on physical basement hardware over local Wi-Fi with Caddy internal-CA HTTPS ([infra/tls](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/infra/tls/provision-local-ca.ps1)), and enable `CLOUD_SYNC_ENABLED=true` to synchronize multiple disconnected basements into the central [apps/cloud-server](file:///c:/Users/siddh/OneDrive/Documents/offline%20architecture/apps/cloud-server/src/app.ts) analytics portal.
3. **Online Payment Gateway Verification & Webhooks:** Integrate UPI/card gateway webhooks (Razorpay/Stripe) to automatically transition `PaymentTransaction.verificationState` from `RECORDED_LOCALLY` to `VERIFIED` when connectivity returns.
4. **ANPR Camera & Boom-Barrier IoT Integration:** Connect entry/exit IP cameras for automatic license-plate OCR prefill and relay controllers/MQTT to open physical boom barriers upon verified entry/exit QR scans.
5. **Thermal ESC/POS Bluetooth Printing & Native Mobile App:** Direct silent printing to 58mm/80mm Bluetooth thermal ticket printers and Capacitor/React Native packaging for handheld parking attendants.
6. **Automated Shift Reconciliation & Analytics Exports:** Daily cashier shift cash-drawer closeout reports, occupancy heatmaps, and scheduled PDF/CSV financial exports for auditors.
