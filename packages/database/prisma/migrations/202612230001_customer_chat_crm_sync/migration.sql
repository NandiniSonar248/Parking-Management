-- Non-destructive migration for Customer-Specific Chat & Zoho CRM synchronization tracking
DO $$ BEGIN
  CREATE TYPE "CrmSyncStatus" AS ENUM ('PENDING', 'SYNCING', 'SYNCED', 'FAILED');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "ChatMessage"
  ADD COLUMN IF NOT EXISTS "vehicleId" UUID,
  ADD COLUMN IF NOT EXISTS "ownerId" UUID,
  ADD COLUMN IF NOT EXISTS "registrationNumber" TEXT,
  ADD COLUMN IF NOT EXISTS "crmSyncStatus" "CrmSyncStatus",
  ADD COLUMN IF NOT EXISTS "crmRecordId" TEXT,
  ADD COLUMN IF NOT EXISTS "crmLastError" TEXT,
  ADD COLUMN IF NOT EXISTS "crmSyncedAt" TIMESTAMP(3);

DO $$ BEGIN
  ALTER TABLE "ChatMessage"
    ADD CONSTRAINT "ChatMessage_vehicleId_fkey"
    FOREIGN KEY ("vehicleId") REFERENCES "Vehicle"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "ChatMessage"
    ADD CONSTRAINT "ChatMessage_ownerId_fkey"
    FOREIGN KEY ("ownerId") REFERENCES "VehicleOwner"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS "ChatMessage_vehicleId_createdAt_idx" ON "ChatMessage"("vehicleId", "createdAt");
CREATE INDEX IF NOT EXISTS "ChatMessage_crmSyncStatus_idx" ON "ChatMessage"("crmSyncStatus");
