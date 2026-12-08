-- Second phone id (MediaDrm / Widevine, hashed by the app): survives app clones, reinstalls and re-signed APKs.
ALTER TABLE "auth_devices" ADD COLUMN "drm_id" VARCHAR(128);
CREATE INDEX "auth_devices_drm_id_idx" ON "auth_devices"("drm_id");

-- Emails of banned people (Gmail dots / +tags removed), refused for new accounts.
CREATE TABLE "banned_emails" (
    "email" VARCHAR(255) NOT NULL,
    "user_id" BIGINT,
    "reason" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "banned_emails_pkey" PRIMARY KEY ("email")
);

-- Backfill: suspended normal accounts and normal accounts used on an already banned phone.
INSERT INTO "banned_emails" ("email", "user_id", "reason")
SELECT DISTINCT ON (c.email) c.email, c.id, c.reason FROM (
  SELECT u.id,
         CASE WHEN split_part(lower(u.email), '@', 2) IN ('gmail.com', 'googlemail.com')
              THEN replace(split_part(split_part(lower(u.email), '@', 1), '+', 1), '.', '') || '@gmail.com'
              ELSE split_part(split_part(lower(u.email), '@', 1), '+', 1) || '@' || split_part(lower(u.email), '@', 2) END AS email,
         CASE WHEN u.is_suspended OR u.account_status = 'suspended' THEN 'suspended' ELSE 'banned_device' END AS reason
  FROM "users" u
  WHERE u.role = 'user' AND u.deleted_at IS NULL AND u.email LIKE '%@%'
    AND (u.is_suspended OR u.account_status = 'suspended'
         OR EXISTS (SELECT 1 FROM "auth_devices" d JOIN "banned_devices" b ON b.device_id = d.device_id WHERE d.user_id = u.id))
) c
ORDER BY c.email, c.id
ON CONFLICT ("email") DO NOTHING;
