-- Room gift stats read gifts by meta.room_id (only statement: CONCURRENTLY cannot run in a transaction).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "coin_transactions_gift_room_idx" ON "coin_transactions" ((meta->>'room_id')) WHERE type = 'GIFT' AND coin_amount < 0;
