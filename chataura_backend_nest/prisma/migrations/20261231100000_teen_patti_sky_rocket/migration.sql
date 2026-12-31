-- CreateTable
CREATE TABLE "teen_patti_rounds" (
    "id" BIGSERIAL NOT NULL,
    "phase" "GameRoundPhase" NOT NULL DEFAULT 'betting',
    "opens_at" TIMESTAMPTZ(6) NOT NULL,
    "closes_at" TIMESTAMPTZ(6) NOT NULL,
    "hands" JSONB,
    "ranks" JSONB,
    "winner" VARCHAR(1),
    "settled_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "teen_patti_rounds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "teen_patti_bets" (
    "id" BIGSERIAL NOT NULL,
    "round_id" BIGINT NOT NULL,
    "user_id" BIGINT NOT NULL,
    "hand" VARCHAR(1) NOT NULL,
    "amount" BIGINT NOT NULL,
    "payout" BIGINT NOT NULL DEFAULT 0,
    "status" "GameBetStatus" NOT NULL DEFAULT 'placed',
    "client_uuid" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "teen_patti_bets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sky_rocket_rounds" (
    "id" BIGSERIAL NOT NULL,
    "phase" "GameRoundPhase" NOT NULL DEFAULT 'betting',
    "opens_at" TIMESTAMPTZ(6) NOT NULL,
    "flight_at" TIMESTAMPTZ(6) NOT NULL,
    "crash_at" TIMESTAMPTZ(6) NOT NULL,
    "crash_x100" INTEGER NOT NULL,
    "seed" VARCHAR(64) NOT NULL,
    "seed_hash" VARCHAR(64) NOT NULL,
    "settled_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sky_rocket_rounds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sky_rocket_bets" (
    "id" BIGSERIAL NOT NULL,
    "round_id" BIGINT NOT NULL,
    "user_id" BIGINT NOT NULL,
    "amount" BIGINT NOT NULL,
    "cashout_x100" INTEGER,
    "payout" BIGINT NOT NULL DEFAULT 0,
    "status" "GameBetStatus" NOT NULL DEFAULT 'placed',
    "client_uuid" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sky_rocket_bets_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "teen_patti_rounds_phase_closes_at_idx" ON "teen_patti_rounds"("phase", "closes_at");

-- CreateIndex
CREATE INDEX "teen_patti_bets_round_id_user_id_idx" ON "teen_patti_bets"("round_id", "user_id");

-- CreateIndex
CREATE INDEX "teen_patti_bets_user_id_created_at_idx" ON "teen_patti_bets"("user_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "teen_patti_bets_user_id_client_uuid_key" ON "teen_patti_bets"("user_id", "client_uuid");

-- CreateIndex
CREATE INDEX "sky_rocket_rounds_phase_crash_at_idx" ON "sky_rocket_rounds"("phase", "crash_at");

-- CreateIndex
CREATE INDEX "sky_rocket_bets_user_id_created_at_idx" ON "sky_rocket_bets"("user_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "sky_rocket_bets_round_id_user_id_key" ON "sky_rocket_bets"("round_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "sky_rocket_bets_user_id_client_uuid_key" ON "sky_rocket_bets"("user_id", "client_uuid");

-- AddForeignKey
ALTER TABLE "teen_patti_bets" ADD CONSTRAINT "teen_patti_bets_round_id_fkey" FOREIGN KEY ("round_id") REFERENCES "teen_patti_rounds"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teen_patti_bets" ADD CONSTRAINT "teen_patti_bets_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sky_rocket_bets" ADD CONSTRAINT "sky_rocket_bets_round_id_fkey" FOREIGN KEY ("round_id") REFERENCES "sky_rocket_rounds"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sky_rocket_bets" ADD CONSTRAINT "sky_rocket_bets_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
