-- Recharge levels: one row per level a user reached (so its rewards are given once).
CREATE TABLE "recharge_level_grants" (
    "id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "level" INTEGER NOT NULL,
    "total_inr" DECIMAL(12,2) NOT NULL,
    "frame_id" BIGINT,
    "entry_bar_id" BIGINT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "recharge_level_grants_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "recharge_level_grants_user_id_level_key" ON "recharge_level_grants"("user_id", "level");

-- Coin-seller transfers by time: the minute check reads these.
CREATE INDEX IF NOT EXISTS "coin_transactions_seller_transfer_created_at_idx"
  ON "coin_transactions"("created_at") WHERE "type" = 'SELLER_TRANSFER';
