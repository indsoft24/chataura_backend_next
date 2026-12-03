-- Room Target resets every week (Monday 00:00 India time): progress, partner race and paid levels are per week.
-- room_reward_progress.lifetime_coins now means "coins this week" (the column name is kept).

ALTER TABLE "room_reward_progress" ADD COLUMN "period_key" VARCHAR(10);
ALTER TABLE "room_reward_gifting" ADD COLUMN "period_key" VARCHAR(10);
-- Payouts made before this change belong to no week; they keep their own label and stay in the history.
ALTER TABLE "room_reward_payouts" ADD COLUMN "period_key" VARCHAR(16) NOT NULL DEFAULT 'before-weekly';
ALTER TABLE "room_reward_payouts" ALTER COLUMN "period_key" DROP DEFAULT;

-- A level is paid once per room PER WEEK (it was once per room, ever).
DROP INDEX "room_reward_payouts_room_id_level_key";
CREATE UNIQUE INDEX "room_reward_payouts_room_id_period_key_level_key" ON "room_reward_payouts"("room_id", "period_key", "level");

-- Fresh start for the current week: every room's meter and partner race go back to zero (the payouts stay as history).
UPDATE "room_reward_progress"
SET "lifetime_coins" = 0, "last_level" = 0, "last_level_at" = NULL, "pending_level" = NULL, "pending_since" = NULL,
    "period_key" = to_char(date_trunc('week', now() AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM-DD');
UPDATE "room_reward_gifting"
SET "level_coins" = 0,
    "period_key" = to_char(date_trunc('week', now() AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM-DD');
