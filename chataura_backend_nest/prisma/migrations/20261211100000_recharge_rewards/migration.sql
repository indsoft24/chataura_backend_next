-- Recharge rewards: one row per recharge looked at (free first-recharge frame, Rs 500+ entry bar).
CREATE TABLE "recharge_reward_lots" (
    "id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "lot_key" VARCHAR(32) NOT NULL,
    "amount_inr" DECIMAL(12,2) NOT NULL,
    "status" VARCHAR(10) NOT NULL,
    "frame_id" BIGINT,
    "frame_days" INTEGER NOT NULL DEFAULT 0,
    "entry_bar_id" BIGINT,
    "entry_bar_days" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_at" TIMESTAMPTZ(6),
    CONSTRAINT "recharge_reward_lots_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "recharge_reward_lots_lot_key_key" ON "recharge_reward_lots"("lot_key");
CREATE INDEX "recharge_reward_lots_user_id_idx" ON "recharge_reward_lots"("user_id");
CREATE INDEX "recharge_reward_lots_status_idx" ON "recharge_reward_lots"("status");

-- Coin-seller transfers by time: the SVIP and recharge-reward minute checks read these.
CREATE INDEX IF NOT EXISTS "coin_transactions_seller_transfer_created_at_idx"
  ON "coin_transactions"("created_at") WHERE "type" = 'SELLER_TRANSFER';
