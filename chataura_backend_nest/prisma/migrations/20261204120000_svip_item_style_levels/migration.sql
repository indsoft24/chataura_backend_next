-- SVIP members may show a lower level's chat bubble / room card / mic wave design. Null = own level.
ALTER TABLE "user_svips" ADD COLUMN "bubble_level" INTEGER;
ALTER TABLE "user_svips" ADD COLUMN "room_card_level" INTEGER;
ALTER TABLE "user_svips" ADD COLUMN "mic_wave_level" INTEGER;

-- Members above SVIP 1 also own every lower level's SVIP frame and medal, for as long as their own one lasts.
INSERT INTO "user_unlocked_frames" ("user_id", "frame_id", "coins_paid", "expires_at", "unlock_type")
SELECT uf."user_id", lf."id", 0, uf."expires_at", 'svip'
FROM "user_svips" s
JOIN "frames" f ON f."slug" = 'svip' || s."level" || '_frame'
JOIN "user_unlocked_frames" uf ON uf."user_id" = s."user_id" AND uf."frame_id" = f."id" AND uf."unlock_type" = 'svip'
JOIN "frames" lf ON lf."is_active" AND lf."slug" IN (SELECT 'svip' || n || '_frame' FROM generate_series(1, s."level" - 1) n)
WHERE s."status" <> 'expired' AND s."level" > 1 AND uf."expires_at" > now()
ON CONFLICT ("user_id", "frame_id") DO UPDATE SET "expires_at" = EXCLUDED."expires_at", "unlock_type" = 'svip';

INSERT INTO "user_medals" ("user_id", "medal_id", "expires_at", "source")
SELECT um."user_id", lm."id", um."expires_at", 'svip'
FROM "user_svips" s
JOIN "medals" m ON m."svip_level" = s."level" AND m."is_active"
JOIN "user_medals" um ON um."user_id" = s."user_id" AND um."medal_id" = m."id" AND um."source" = 'svip'
JOIN "medals" lm ON lm."is_active" AND lm."svip_level" BETWEEN 1 AND s."level" - 1
WHERE s."status" <> 'expired' AND s."level" > 1 AND (um."expires_at" IS NULL OR um."expires_at" > now())
ON CONFLICT ("user_id", "medal_id") DO UPDATE SET "expires_at" = EXCLUDED."expires_at", "source" = 'svip';
