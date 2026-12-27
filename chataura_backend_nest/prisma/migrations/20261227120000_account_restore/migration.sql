-- Self-deleted accounts keep their login email / phone for 30 days so an admin can restore them.
ALTER TABLE "users" ADD COLUMN "deleted_email" VARCHAR(255), ADD COLUMN "deleted_phone" VARCHAR(32);
