# Mandatory Testing Scenarios Matrix

All 25 mandatory scenarios from Section 18 and how they map to automated tests & verification:

| # | Scenario | Automated Coverage / Verification Path |
|---|---|---|
| 1–9 | Open online → disconnect → register vehicle offline → submit → refresh → close & reopen browser → verify persistence | `apps/web/tests/offline-persistence.test.ts` + Browser IndexedDB (`Dexie.js`) + Workbox Service Worker (`apps/web/src/sw.ts`) |
| 10–11 | Scan permanent parking QR → retrieve local facility/zone info | `packages/shared/tests/shared.test.ts` + `GET /api/v1/qr/facility/:token` + `QRPage.tsx` IndexedDB fallback |
| 12–13 | Scan vehicle session QR → retrieve parking details | `GET /api/v1/qr/session/:token` + `QRPage.tsx` + `apps/local-server/tests/security.test.ts` |
| 14 | Record payment offline (`RECORDED_LOCALLY`, never gateway verified) | `apps/web/tests/offline-persistence.test.ts` + `payments.service.ts` |
| 15–17 | Upload image, PDF, and video offline + preview | `apps/web/tests/offline-persistence.test.ts` + `FilesPage.tsx` (`pdfjs-dist` local worker + `<video>` Blob/Range) + `files.routes.ts` |
| 18–20 | Reconnect → automatic sync → interrupt midway & recover | `syncEngine.ts` + `cloudSyncWorker.ts` (`recoverInterruptedSyncs`) + `sync.routes.ts` |
| 21 | Attempt duplicate submissions / duplicate active sessions | `offlineMutations.ts` + `sessions.service.ts` + PostgreSQL partial unique indexes (`ParkingSession_one_active_per_vehicle`) |
| 22 | Attempt unauthorized / unregistered device access | `apps/local-server/tests/security.test.ts` + `requireDevice` / `requireAuth` / `requirePermission` |
| 23–24 | Restart local server → PostgreSQL & object storage retain records | Persistent PostgreSQL + `LocalObjectStorageProvider` / MinIO + `recoverInterruptedSyncs()` |
| 25 | Simultaneous updates from multiple devices | Socket.IO `facility:<id>` broadcast + optimistic `version` check (`409 CONFLICT`) + slot partial unique index |

## Live Database Integration Suite

Once `.env` is configured with your local PostgreSQL credentials:
```powershell
npm run db:deploy
npm run db:seed
$env:RUN_DB_INTEGRATION="1"; npx vitest run tests/integration/live-db.test.ts
```
