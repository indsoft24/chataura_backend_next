-- Who changed the cash card settings, and from what to what.
CREATE TABLE "cash_card_settings_log" (
    "id" BIGSERIAL NOT NULL,
    "admin_id" BIGINT NOT NULL,
    "before" JSONB NOT NULL,
    "after" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "cash_card_settings_log_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "cash_card_settings_log_created_at_idx" ON "cash_card_settings_log"("created_at");
