-- Referral cash card balances, history, paid recharges, worker cursor (additive only).
CREATE TABLE "cash_card_wallets" (
    "user_id" BIGINT NOT NULL,
    "balance_paise" BIGINT NOT NULL DEFAULT 0,
    "expires_at" TIMESTAMPTZ(6),
    "expiry_warned_at" TIMESTAMPTZ(6),
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "cash_card_wallets_pkey" PRIMARY KEY ("user_id"),
    CONSTRAINT "cash_card_wallets_balance_not_negative" CHECK ("balance_paise" >= 0)
);
CREATE INDEX "cash_card_wallets_expires_at_idx" ON "cash_card_wallets"("expires_at");

CREATE TABLE "cash_card_ledger" (
    "id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "amount_paise" BIGINT NOT NULL,
    "balance_after" BIGINT NOT NULL,
    "reference_id" VARCHAR(128) NOT NULL,
    "source_id" BIGINT,
    "level" SMALLINT,
    "other_user_id" BIGINT,
    "coins" BIGINT,
    "package_id" BIGINT,
    "admin_id" BIGINT,
    "reason" TEXT,
    "meta" JSONB,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "cash_card_ledger_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "cash_card_ledger_user_id_reference_id_key" ON "cash_card_ledger"("user_id", "reference_id");
CREATE INDEX "cash_card_ledger_user_id_created_at_idx" ON "cash_card_ledger"("user_id", "created_at");
CREATE INDEX "cash_card_ledger_source_id_idx" ON "cash_card_ledger"("source_id");
CREATE INDEX "cash_card_ledger_other_user_id_kind_created_at_idx" ON "cash_card_ledger"("other_user_id", "kind", "created_at");
CREATE INDEX "cash_card_ledger_kind_created_at_idx" ON "cash_card_ledger"("kind", "created_at");

CREATE TABLE "cash_card_sources" (
    "id" BIGSERIAL NOT NULL,
    "coin_transaction_id" BIGINT NOT NULL,
    "payer_id" BIGINT NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "amount_paise" BIGINT NOT NULL,
    "paid_paise" BIGINT NOT NULL DEFAULT 0,
    "status" VARCHAR(16) NOT NULL,
    "skip_reason" VARCHAR(32),
    "shortfall_paise" BIGINT NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "cash_card_sources_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "cash_card_sources_coin_transaction_id_key" ON "cash_card_sources"("coin_transaction_id");
CREATE INDEX "cash_card_sources_payer_id_created_at_idx" ON "cash_card_sources"("payer_id", "created_at");
CREATE INDEX "cash_card_sources_status_created_at_idx" ON "cash_card_sources"("status", "created_at");

CREATE TABLE "cash_card_cursor" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "last_tx_id" BIGINT NOT NULL,
    "floor_tx_id" BIGINT NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "cash_card_cursor_pkey" PRIMARY KEY ("id")
);
