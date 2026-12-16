-- One-time: coin sellers lose their gems (they were converting them to coins to resell).
-- Run once on the deploy day. Keeps a backup table so it can be undone:
--   UPDATE users u SET gems = b.gems FROM seller_gems_bak_20261216 b WHERE u.id = b.id;
BEGIN;
CREATE TABLE IF NOT EXISTS seller_gems_bak_20261216 AS
  SELECT id, display_id, gems, now() AS saved_at FROM users WHERE role = 'seller' AND gems > 0;
SELECT count(*) AS sellers, COALESCE(sum(gems), 0) AS gems_removed FROM seller_gems_bak_20261216;
UPDATE users SET gems = 0 WHERE role = 'seller' AND gems > 0;
COMMIT;
