# Deploying to Vercel (Frontend) + Render (Backend) + NeonDB (PostgreSQL)

> **Architecture Note:** Vercel + Render + NeonDB is ideal for hosting an online demo or the **Cloud Sync API** (`apps/cloud-server`). Remember that in a true internet-disconnected basement facility, the basement mini-server runs `apps/local-server` + local PostgreSQL + MinIO on the local Wi-Fi LAN.

---

## Step 1: Set Up PostgreSQL on NeonDB

1. Create a free account at **Neon** (`https://neon.tech`) and create a project (e.g., `smart-parking`).
2. Copy the **Connection String** (make sure it ends with `?sslmode=require`), for example:
   ```text
   postgresql://neondb_owner:YOUR_PASSWORD@ep-xxxx.us-east-2.aws.neon.tech/neondb?sslmode=require
   ```
3. Run the database migration & seed once from your local terminal using your Neon connection string:
   ```powershell
   $env:DATABASE_URL="postgresql://neondb_owner:YOUR_PASSWORD@ep-xxxx.aws.neon.tech/neondb?sslmode=require"
   $env:SEED_SUPERADMIN_PASSWORD="StrongSuperAdminPass123!"
   $env:SEED_MANAGER_PASSWORD="StrongManagerPass123!"
   $env:SEED_OPERATOR_PASSWORD="StrongOperatorPass123!"
   $env:SEED_CASHIER_PASSWORD="StrongCashierPass123!"
   $env:SEED_SECURITY_PASSWORD="StrongSecurityPass123!"
   $env:SEED_AUDITOR_PASSWORD="StrongAuditorPass123!"
   $env:SEED_DEVICE_SECRET="StrongDeviceSecretHexMin16Chars"
   npm run db:deploy
   npm run db:seed
   ```
   *(Save those passwords in a password manager before continuing.)*

---

## Step 2: Deploy the Backend (`apps/local-server`) on Render

1. Push this repository to GitHub (confirm `.env` is ignored by `.gitignore` and never committed).
2. In **Render** (`https://dashboard.render.com`), click **New → Web Service** (or **Blueprint** using `render.yaml`) and connect your GitHub repo:
   - **Root Directory:** `.` (repo root)
   - **Build Command:**
     ```bash
     npm ci --include=dev && npm run db:generate && npm --workspace=@parking/shared run build && npm --workspace=@parking/database run build && npm --workspace=@parking/local-server run build
     ```
   - **Start Command:**
     ```bash
     npm --workspace=@parking/database run migrate:deploy && npm --workspace=@parking/local-server run start
     ```
   - **Health Check Path:** `/api/v1/health`
3. Add these **Environment Variables** in Render:
   - `NODE_ENV` = `production`
   - `DATABASE_URL` = *(your NeonDB connection string with `?sslmode=require`)*
   - `CROSS_ORIGIN_COOKIES` = `true`
   - `ENABLE_LOCAL_CRON_BACKUPS` = `false`
   - `JWT_ACCESS_SECRET` = *(random 64-char hex string)*
   - `ENCRYPTION_MASTER_KEY` = *(exact 64-char hex string — generate with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`, never all zeros)*
   - `BLIND_INDEX_KEY` = *(different 64-char hex string)*
   - `LOCAL_ORIGIN_URL` = `https://YOUR_VERCEL_APP.vercel.app`
   - `CORS_ALLOWED_ORIGINS` = `https://YOUR_VERCEL_APP.vercel.app`
   - **Object Storage (Recommended for Render Free Tier):** Render free tier resets local disk on restarts/deploys, so configure an S3-compatible bucket (e.g., Cloudflare R2 / Supabase Storage / Backblaze B2):
     - `STORAGE_DRIVER` = `s3`
     - `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_REGION=auto`, `S3_FORCE_PATH_STYLE=true`
     *(If left as `STORAGE_DRIVER=local`, uploads work while the container stays awake, but wipe on redeploy.)*
4. Deploy and verify `https://YOUR_RENDER_SERVICE.onrender.com/api/v1/health` returns `{"status":"HEALTHY",...}`.

---

## Step 3: Deploy the Frontend PWA (`apps/web`) on Vercel

1. In **Vercel** (`https://vercel.com`), click **Add New → Project** and import your GitHub repo.
2. Keep **Root Directory** as `.` (repo root — `vercel.json` is already configured for the monorepo).
3. Add this **Environment Variable** in Vercel:
   - `VITE_API_URL` = `https://YOUR_RENDER_SERVICE.onrender.com` *(no trailing slash)*
4. Deploy.
5. Once Vercel gives you the production domain (e.g. `https://smart-parking-xyz.vercel.app`), verify `CORS_ALLOWED_ORIGINS` and `LOCAL_ORIGIN_URL` on Render match that exact Vercel URL (and redeploy Render if you updated them).

---

## Step 4: Verify Production Sign-In & Offline Mode

1. Open `https://YOUR_VERCEL_APP.vercel.app/login`.
2. Sign in with `superadmin` and the `SEED_SUPERADMIN_PASSWORD` you seeded in Step 1 (first request may take ~30–50s if Render's free tier is waking from sleep).
3. Test offline mode by opening DevTools → **Network → Offline**, submitting a vehicle entry, refreshing the browser, and turning **Online** back on to watch automatic sync complete.
