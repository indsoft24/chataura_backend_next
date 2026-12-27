-- One row per user and XP level whose reward was given (or skipped on catch-up); the unique key stops a second grant.
CREATE TABLE "level_reward_grants" (
  "id" BIGSERIAL PRIMARY KEY,
  "user_id" BIGINT NOT NULL,
  "level" INTEGER NOT NULL,
  "coins" BIGINT NOT NULL DEFAULT 0,
  "frame_id" BIGINT,
  "entry_bar_id" BIGINT,
  "skipped" BOOLEAN NOT NULL DEFAULT false,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX "level_reward_grants_user_id_level_key" ON "level_reward_grants"("user_id", "level");
