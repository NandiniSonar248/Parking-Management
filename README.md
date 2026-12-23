# Offline-First Smart Parking Management System

Production-oriented, offline-first basement parking management system built with **React + Vite + Tailwind CSS + Dexie.js + Workbox PWA**, **Node.js + Express + Socket.IO + Argon2id**, **PostgreSQL + Prisma 7 (`@prisma/adapter-pg`)**, and **persistent local / S3-compatible object storage**.

---

## Key Capabilities

- **True Offline-First Operations:** All vehicle registration, slot allocation, entry/exit, payment recording (`RECORDED_LOCALLY`), chunked file uploads, shift chat, and QR scanning work without internet using **Dexie.js (IndexedDB)** and a **Workbox** Service Worker.
- **Automatic Transactional Outbox Sync:** Topological batch synchronization (`Owner → Vehicle → Session`) runs automatically on submit, reconnect, tab focus, Socket.IO connect, Service Worker wakeups, and 5-second background sweeps with exponential backoff and deterministic conflict detection.
- **Permanent & Session QR Codes (with 1-Year Offline History):**
  - **Permanent Facility / Zone QR:** Fixed non-PII identifiers (`FAC-*`, `ZONE-*`) returning live or cached capacity, rates, and authorized vehicle history.
  - **Vehicle Session QR:** CSPRNG + CRC8 opaque ticket tokens showing vehicle details (`brand`, `model`, `color`, masked owner), current fee/payment status, and past visits filtered by **1 to 12 months (up to 1 year)** completely offline or online.
- **Multi-Basement & Super Admin Controls:** Super Admin can create multiple basement facilities, add zones and vehicle-type slots, assign staff and terminals to specific basements, manage per-user passwords, and review audit logs.
- **Security Hardening:** Argon2id password hashing, unique per-role passwords, JWT + rotating refresh tokens with reuse-detection revocation, 6-role RBAC, terminal approval, `AES-256-GCM` PII encryption with `HMAC-SHA256` blind indexes, magic-byte + SHA-256 file checks, and Helmet/CORS/rate limiting.
- **Scheduled Backups & Recovery:** Configurable `node-cron` `pg_dump` backups (`BACKUP_CRON_SCHEDULE`, toggleable via `ENABLE_LOCAL_CRON_BACKUPS`) and startup crash recovery for interrupted sync jobs.

---

## Monorepo Structure

```text
├── packages/
│   ├── shared/         # Shared Zod schemas, RBAC permissions, pricing engine, QR & sync helpers
│   └── database/       # Prisma 7 schema, prisma.config.ts, SQL migrations + partial unique indexes, seed.ts
├── apps/
│   ├── web/            # React + Vite + Tailwind + Dexie + Workbox PWA (Vercel-ready)
│   ├── local-server/   # Express + Prisma 7 + Socket.IO + Cron + Sync & File APIs (Render / Basement-ready)
│   └── cloud-server/   # Optional secondary central cloud sync aggregation server
├── infra/              # Docker Compose, Caddy HTTPS config, internal CA TLS scripts, backup/restore scripts
├── tests/integration/  # Live PostgreSQL end-to-end API integration tests
└── docs/               # Technical documentation, deployment, security, disaster recovery & testing guides
```

---

## Quick Start (Local Workstation / Basement Server)

1. Copy `.env.example` to `.env` and populate:
   - `DATABASE_URL` (PostgreSQL connection string)
   - Strong random secrets (`JWT_ACCESS_SECRET`, `ENCRYPTION_MASTER_KEY`, `BLIND_INDEX_KEY`, `SEED_DEVICE_SECRET`)
   - Distinct per-role passwords (`SEED_SUPERADMIN_PASSWORD`, `SEED_MANAGER_PASSWORD`, `SEED_OPERATOR_PASSWORD`, `SEED_CASHIER_PASSWORD`, `SEED_SECURITY_PASSWORD`, `SEED_AUDITOR_PASSWORD`)
2. Generate Prisma 7 Client, deploy migrations (including partial unique indexes), and seed facility `B1-MAIN` (24 slots, 6 roles/users, permanent QRs):
   ```powershell
   npm run db:generate
   npm run db:deploy
   npm run db:seed
   ```
3. Start the Backend Server and Frontend PWA in separate terminals:
   ```powershell
   # Terminal 1: Backend API & Socket.IO (port 4000)
   npm run dev:local

   # Terminal 2: React Offline-First PWA (port 5173)
   npm run dev:web
   ```
4. Sign in at `http://localhost:5173/login` using `superadmin` and `SEED_SUPERADMIN_PASSWORD` from `.env` (only username and password are required; Super Admin terminals auto-activate, and staff terminals can be approved and assigned to basements from **Admin & Backups**).

---

## Cloud Deployment (Vercel + Render + NeonDB)

- **Database:** PostgreSQL on **NeonDB** (`npm run db:deploy` + `npm run db:seed`)
- **Backend (`apps/local-server`):** Deployed on **Render** via [render.yaml](./render.yaml)
- **Frontend (`apps/web`):** Deployed on **Vercel** via [vercel.json](./vercel.json) with `VITE_API_URL` pointing to your Render URL

See the full walkthrough in [Deploying to Vercel, Render & NeonDB](./docs/DEPLOY_VERCEL_RENDER_NEON.md).

---

## Build & Test Commands

```powershell
npm run build       # Build all 5 workspaces (including Vite PWA + Workbox Service Worker)
npm run typecheck   # Typecheck all workspaces
npm run test        # Run Vitest unit tests across shared, cloud-server, local-server & web

# Live PostgreSQL integration suite (requires configured .env & seeded DB)
$env:RUN_DB_INTEGRATION="1"; npx vitest run tests/integration/live-db.test.ts
```

---

## Documentation

- [Complete Technical Documentation](./docs/PROJECT_DOCUMENTATION.md)
- [Deploying to Vercel, Render & NeonDB](./docs/DEPLOY_VERCEL_RENDER_NEON.md)
- [Security & Offline TLS Provisioning](./docs/SECURITY_AND_TLS.md)
- [Disaster Recovery & Backups](./docs/DISASTER_RECOVERY.md)
- [Testing Scenarios Matrix](./docs/TESTING_MATRIX.md)
