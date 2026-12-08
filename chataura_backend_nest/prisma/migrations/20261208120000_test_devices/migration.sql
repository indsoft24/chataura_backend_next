CREATE TABLE "test_devices" (
    "id" BIGSERIAL NOT NULL,
    "device_id" VARCHAR(128) NOT NULL,
    "drm_id" VARCHAR(128) NOT NULL,
    "label" VARCHAR(80) NOT NULL,
    "from_user_id" BIGINT,
    "added_by" BIGINT NOT NULL,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "signature" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removed_at" TIMESTAMPTZ(6),
    "removed_by" BIGINT,
    CONSTRAINT "test_devices_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "test_devices_device_id_idx" ON "test_devices"("device_id");
