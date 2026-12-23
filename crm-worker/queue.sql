BEGIN;
CREATE SCHEMA IF NOT EXISTS crm_sync;
CREATE TABLE IF NOT EXISTS crm_sync.jobs (
  kind text NOT NULL, source uuid NOT NULL, customer uuid NOT NULL,
  state text NOT NULL DEFAULT 'pending', due timestamptz NOT NULL DEFAULT now(),
  lease uuid, dirty boolean NOT NULL DEFAULT false, attempts integer NOT NULL DEFAULT 0,
  remote_id text, reason text, PRIMARY KEY(kind,source)
);
CREATE INDEX IF NOT EXISTS jobs_due ON crm_sync.jobs(state,due);
CREATE OR REPLACE FUNCTION crm_sync.customer_changed(uid uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO crm_sync.jobs AS j(kind,source,customer) VALUES ('customer',uid,uid)
  ON CONFLICT (kind,source) DO UPDATE SET
    dirty=(j.state='working'),state=CASE WHEN j.state='working' THEN 'working' ELSE 'pending' END,
    due=CASE WHEN j.state='working' THEN j.due ELSE now() END, attempts=0,reason=NULL;
$$;
CREATE OR REPLACE FUNCTION crm_sync.capture() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE uid uuid; vid uuid;
BEGIN
  IF TG_TABLE_NAME='VehicleOwner' THEN
    IF NEW."deletedAt" IS NULL THEN PERFORM crm_sync.customer_changed(NEW.id); END IF;
  ELSIF TG_TABLE_NAME='Vehicle' THEN
    IF TG_OP='DELETE' THEN PERFORM crm_sync.customer_changed(OLD."ownerId"); RETURN NULL; END IF;
    IF TG_OP='UPDATE' AND NEW."ownerId"<>OLD."ownerId" THEN
      PERFORM crm_sync.customer_changed(OLD."ownerId");
    END IF;
    PERFORM crm_sync.customer_changed(NEW."ownerId");
  ELSE
    SELECT "vehicleId" INTO vid FROM public."ParkingSession"
      WHERE id=NEW."sessionId" AND "deletedAt" IS NULL;
    IF TG_TABLE_NAME='ChatMessage' THEN
      IF NEW.channel <> 'CUSTOMER' THEN RETURN NULL; END IF;
      IF TG_OP='UPDATE' AND coalesce(NEW."crmSyncStatus"::text,'') <> 'PENDING' THEN RETURN NULL; END IF;
      vid := coalesce(NEW."vehicleId", vid);
      uid := NEW."ownerId";
      IF uid IS NULL AND vid IS NOT NULL THEN
        SELECT "ownerId" INTO uid FROM public."Vehicle" WHERE id=vid AND "deletedAt" IS NULL;
      END IF;
      IF uid IS NOT NULL THEN
        INSERT INTO crm_sync.jobs(kind,source,customer,state,due,reason) VALUES ('chat',NEW.id,uid,'pending',now(),NULL)
        ON CONFLICT (kind,source) DO UPDATE SET
          customer=EXCLUDED.customer,
          state=CASE WHEN crm_sync.jobs.state='sent' THEN 'sent' ELSE 'pending' END,
          due=CASE WHEN crm_sync.jobs.state='sent' THEN crm_sync.jobs.due ELSE now() END,
          reason=CASE WHEN crm_sync.jobs.state='sent' THEN crm_sync.jobs.reason ELSE NULL END;
      END IF;
      RETURN NULL;
    ELSE
      IF NEW."deletedAt" IS NOT NULL OR NEW."uploadStatus"::text NOT IN
        ('STORED_LOCAL','SYNCING_CLOUD','SYNCED_CLOUD') THEN RETURN NULL; END IF;
      IF NEW."sessionId" IS NOT NULL AND vid IS NULL THEN RETURN NULL; END IF;
      IF vid <> NEW."vehicleId" THEN RETURN NULL; END IF;
      vid := coalesce(vid,NEW."vehicleId");
    END IF;
    SELECT "ownerId" INTO uid FROM public."Vehicle" WHERE id=vid AND "deletedAt" IS NULL;
    IF uid IS NOT NULL THEN
      INSERT INTO crm_sync.jobs(kind,source,customer) VALUES
        ('file', NEW.id, uid)
        ON CONFLICT DO NOTHING;
    END IF;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS crm_capture ON public."VehicleOwner";
CREATE TRIGGER crm_capture AFTER INSERT OR UPDATE OF "fullName","phoneEncrypted","deletedAt"
ON public."VehicleOwner" FOR EACH ROW EXECUTE FUNCTION crm_sync.capture();
DROP TRIGGER IF EXISTS crm_capture ON public."Vehicle";
CREATE TRIGGER crm_capture AFTER INSERT OR DELETE OR UPDATE OF "ownerId","registrationNumber","deletedAt"
ON public."Vehicle" FOR EACH ROW EXECUTE FUNCTION crm_sync.capture();
DROP TRIGGER IF EXISTS crm_capture ON public."ChatMessage";
CREATE TRIGGER crm_capture AFTER INSERT OR UPDATE OF "crmSyncStatus","vehicleId","ownerId" ON public."ChatMessage"
FOR EACH ROW WHEN (NEW.channel = 'CUSTOMER')
EXECUTE FUNCTION crm_sync.capture();
DROP TRIGGER IF EXISTS crm_capture ON public."FileMetadata";
CREATE TRIGGER crm_capture AFTER INSERT OR UPDATE OF "uploadStatus","vehicleId","sessionId"
ON public."FileMetadata" FOR EACH ROW EXECUTE FUNCTION crm_sync.capture();
COMMIT;
