-- Greedy Classic and Greedy Christmas run separate round loops; existing rounds are classic.
ALTER TABLE "greedy_rounds" ADD COLUMN "game" VARCHAR(16) NOT NULL DEFAULT 'greedy';
CREATE INDEX "greedy_rounds_game_phase_betting_ends_at_idx" ON "greedy_rounds"("game", "phase", "betting_ends_at");
