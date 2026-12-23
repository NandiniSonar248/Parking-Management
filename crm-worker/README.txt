Zoho CRM worker for parking-main | Node backend, Prisma 7, PostgreSQL public schema

Stop the development server. Leave ZOHO_CRM_ENABLED=false in the project root .env.
Extract this folder under D:\parking-main. From that project root run

node .\crm-worker\install.mjs
npm.cmd run typecheck --workspace=@parking/local-server

The installer backs up index.ts, related.ts and worker.ts if present, updates
startup and shutdown, replaces related.ts and installs worker.ts. It leaves
.env, records.ts, zoho.ts and database data alone. It expects the previous
customer mapping and Zoho India client. No new npm package is needed.

Check that DATABASE_URL points to the correct local test database and that
the original application tables exist in public. Run in PowerShell

Push-Location .\packages\database
try { npx.cmd --no-install prisma db execute --file ..\..\crm-worker\queue.sql } finally { Pop-Location }

The SQL creates a separate crm_sync schema and four triggers. These queue new
changes even when the sender is disabled. It does not import historical rows.
Install only on your intended test DB. Keep this SQL with your database setup.
The runtime DB user needs access to crm_sync and its jobs table.

For a live test set ZOHO_CRM_ENABLED=true, ZOHO_DC=in and use the new secret and
refresh token. Enable ZOHO_INCLUDE_CONTACT_DETAILS=true only if phone sync is
intended. Start npm.cmd run dev:local and npm.cmd run dev:web in separate windows.
Use synthetic test data. Edit an owner twice, verify one Customers record with
the same Customer_Source_ID. To test offline recovery, disconnect the local
server from the internet, keep PostgreSQL reachable, save an edit and reconnect.
The browser must first deliver its offline changes to the local server.

Inspect in pgAdmin via Query Tool
SELECT kind, source, state, attempts, reason, remote_id FROM crm_sync.jobs ORDER BY due DESC;

Only messages explicitly tagged CUSTOMER with a valid session are eligible.
The existing FACILITY_GENERAL screen does not produce these. Only newly stored
linked files up to 20,000,000 bytes are eligible. This version does not delete
CRM data, replace uploaded files, or sync edits to old messages. Owner edits and
vehicle changes upsert the customer. A change in ownership stops pending
uploads for review. Each related upload also upserts its customer.
Pending jobs use increasing delays up to one hour. An abandoned working lease
is reclaimed after ten minutes. A timeout or crash once a note/file POST may
have begun requires manual review. Compare the file or note with CRM first.
Do not replay if it already exists. Never reset a job while a worker is active.
Pause sending by setting ZOHO_CRM_ENABLED=false and restarting the local server.
For rollback, stop the server, restore the source backups (remove worker.ts if
it did not exist), and run pause.sql against the same database to stop capture.
The queue remains intact. Reapplying queue.sql reinstalls capture.
