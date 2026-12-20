CREATE TABLE "lucky_bags" (
    "id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "creator_id" BIGINT NOT NULL,
    "total_coins" BIGINT NOT NULL,
    "slots" INTEGER NOT NULL,
    "payout_budget" BIGINT NOT NULL,
    "paid_coins" BIGINT NOT NULL DEFAULT 0,
    "claim_count" INTEGER NOT NULL DEFAULT 0,
    "refund_coins" BIGINT,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ended_at" TIMESTAMPTZ(6),
    CONSTRAINT "lucky_bags_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "lucky_bags_room_id_ended_at_idx" ON "lucky_bags"("room_id", "ended_at");
CREATE INDEX "lucky_bags_ended_at_expires_at_idx" ON "lucky_bags"("ended_at", "expires_at");

CREATE TABLE "lucky_bag_claims" (
    "id" BIGSERIAL NOT NULL,
    "bag_id" UUID NOT NULL,
    "user_id" BIGINT NOT NULL,
    "coins" BIGINT NOT NULL,
    "gift_coins" BIGINT NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "lucky_bag_claims_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "lucky_bag_claims_bag_id_user_id_key" ON "lucky_bag_claims"("bag_id", "user_id");
ALTER TABLE "lucky_bag_claims" ADD CONSTRAINT "lucky_bag_claims_bag_id_fkey" FOREIGN KEY ("bag_id") REFERENCES "lucky_bags"("id") ON DELETE CASCADE ON UPDATE CASCADE;
