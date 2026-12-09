-- Read-only cash card checks. Every query should return nothing.

-- 1. A wallet balance that is not the sum of its history.
SELECT w.user_id, w.balance_paise, COALESCE(l.s, 0) AS ledger_sum
  FROM cash_card_wallets w
  LEFT JOIN (SELECT user_id, SUM(amount_paise) s FROM cash_card_ledger GROUP BY user_id) l USING (user_id)
 WHERE w.balance_paise <> COALESCE(l.s, 0);

-- 2. History with no wallet row.
SELECT DISTINCT l.user_id FROM cash_card_ledger l
 WHERE NOT EXISTS (SELECT 1 FROM cash_card_wallets w WHERE w.user_id = l.user_id);

-- 3. A paid recharge whose total does not match its EARN rows.
SELECT s.id, s.paid_paise, COALESCE(e.s, 0) AS earned
  FROM cash_card_sources s
  LEFT JOIN (SELECT source_id, SUM(amount_paise) s FROM cash_card_ledger WHERE kind = 'EARN' GROUP BY source_id) e
    ON e.source_id = s.id
 WHERE s.status IN ('paid', 'reversed') AND s.paid_paise <> COALESCE(e.s, 0);

-- 4. A recharge that paid more than 20% of itself (settings allow at most 2% + 7 x 1% today).
SELECT id, amount_paise, paid_paise FROM cash_card_sources WHERE paid_paise * 5 > amount_paise;

-- 5. A normal user holding a balance with no clock running (it would never expire).
SELECT w.user_id, w.balance_paise FROM cash_card_wallets w JOIN users u ON u.id = w.user_id
 WHERE u.role <> 'seller' AND w.balance_paise > 0 AND w.expires_at IS NULL;

-- 6. A cash card paid to someone on the payer's own phone.
SELECT l.id, l.user_id, l.other_user_id FROM cash_card_ledger l
 WHERE l.kind = 'EARN' AND EXISTS (
   SELECT 1 FROM auth_devices a JOIN auth_devices b ON b.device_id = a.device_id
    WHERE a.user_id = l.other_user_id AND b.user_id = l.user_id AND a.first_seen_at < l.created_at AND b.first_seen_at < l.created_at);

-- 7. A tree row that does not follow from its parent link.
SELECT a.user_id, a.depth FROM referral_ancestors a
 WHERE (a.depth = 1 AND NOT EXISTS (SELECT 1 FROM referral_links k WHERE k.user_id = a.user_id AND k.parent_id = a.ancestor_id))
    OR (a.depth > 1 AND NOT EXISTS (
          SELECT 1 FROM referral_links k JOIN referral_ancestors p ON p.user_id = k.parent_id
           WHERE k.user_id = a.user_id AND p.depth = a.depth - 1 AND p.ancestor_id = a.ancestor_id));

-- 8. A reversed recharge where taken back + shortfall is not what it paid.
SELECT s.id, s.paid_paise, s.shortfall_paise, COALESCE(-SUM(l.amount_paise), 0) AS taken
  FROM cash_card_sources s LEFT JOIN cash_card_ledger l ON l.source_id = s.id AND l.kind = 'REVERSE'
 WHERE s.status = 'reversed'
 GROUP BY s.id HAVING COALESCE(-SUM(l.amount_paise), 0) + s.shortfall_paise <> s.paid_paise;

-- 9. An admin change without an admin or a reason.
SELECT id, user_id, kind FROM cash_card_ledger
 WHERE kind IN ('ADMIN_ADJUST', 'SETTLE', 'REVERSE') AND (admin_id IS NULL OR COALESCE(reason, '') = '');
