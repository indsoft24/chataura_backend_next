-- SVIP 3 extras: own ID, animated profile picture, 2 custom room themes. Additive only.

ALTER TABLE "user_svips" ADD COLUMN "vip_id" VARCHAR(32);
-- show-only own ID: unique, so a number can belong to one member only (NULLs do not clash)
CREATE UNIQUE INDEX "user_svips_vip_id_key" ON "user_svips"("vip_id");
ALTER TABLE "user_svips" ADD COLUMN "motion_avatar_url" TEXT;

ALTER TABLE "room_themes" ADD COLUMN "owner_user_id" BIGINT;
ALTER TABLE "room_themes" ADD COLUMN "status" VARCHAR(12) NOT NULL DEFAULT 'approved';
ALTER TABLE "room_themes" ADD COLUMN "slot" SMALLINT;
ALTER TABLE "room_themes" ADD COLUMN "reject_reason" TEXT;
ALTER TABLE "room_themes" ADD COLUMN "reviewed_by" BIGINT;
ALTER TABLE "room_themes" ADD COLUMN "reviewed_at" TIMESTAMPTZ(6);
ALTER TABLE "room_themes" ADD CONSTRAINT "room_themes_slot_chk" CHECK ("slot" IS NULL OR "slot" IN (1, 2));
ALTER TABLE "room_themes" ADD CONSTRAINT "room_themes_owner_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- the database itself refuses a third theme: a member holds slot 1 and slot 2 at most (rejected ones free their slot)
CREATE UNIQUE INDEX "room_themes_owner_slot_key" ON "room_themes"("owner_user_id", "slot") WHERE "owner_user_id" IS NOT NULL AND "status" <> 'rejected';
CREATE INDEX "room_themes_status_owner_user_id_idx" ON "room_themes"("status", "owner_user_id");

CREATE TABLE "svip_motion_photos" (
  "user_id" BIGINT NOT NULL,
  "pending_url" TEXT,
  "status" VARCHAR(12) NOT NULL DEFAULT 'pending',
  "reject_reason" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reviewed_by" BIGINT,
  "reviewed_at" TIMESTAMPTZ(6),
  CONSTRAINT "svip_motion_photos_pkey" PRIMARY KEY ("user_id"),
  CONSTRAINT "svip_motion_photos_user_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "svip_motion_photos_status_idx" ON "svip_motion_photos"("status");
