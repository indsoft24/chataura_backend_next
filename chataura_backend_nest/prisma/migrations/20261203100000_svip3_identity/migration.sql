-- SVIP 3 (Frost Polar Bear): art, frame, medal, two entrance bars, 15 gifts and 8 emoji stickers. Every file is already on the CDN
-- (https://cdn.chataura.in/..., immutable paths). The level itself stays OFF (svip_level_configs.is_active) until the team says go.
-- Buy / maintenance coins (recharge_coins 375M, renew_coins 275M) were set by 20261121090000_svip_coin_based.

UPDATE "svip_level_configs"
SET "art" = jsonb_build_object(
      'medal',     'https://cdn.chataura.in/svip/v1/svip3_medal.webp',
      'frame',     'https://cdn.chataura.in/svip/v1/svip3_frame.webp',
      'room_card', 'https://cdn.chataura.in/svip/v1/svip3_room_card.webp',
      'bubble',    'https://cdn.chataura.in/svip/v1/svip3_bubble.webp',
      'title',     'https://cdn.chataura.in/svip/v1/svip3_title.webp',
      'vehicle',   'https://cdn.chataura.in/svip/v1/svip3_vehicle.webp'
    ),
    "monthly_reward" = 3000000
WHERE "level" = 3;

-- Avatar hole is 0.428 of the image width (measured from the art, 8% transparent margin for the glow).
INSERT INTO "frames" (
  "name", "slug", "category", "level_required", "coin_cost", "is_premium", "is_active",
  "image_url", "animation_url", "animation_key", "composite_mode", "avatar_scale", "avatar_offset_y"
)
SELECT 'SVIP 3', 'svip3_frame', 'svip', 3, NULL, true, true,
       'https://cdn.chataura.in/svip/v1/svip3_frame.png',
       'https://cdn.chataura.in/svip/v1/svip3_frame.webp', NULL, 'alpha', 0.428, 0
WHERE NOT EXISTS (SELECT 1 FROM "frames" WHERE "slug" = 'svip3_frame');

INSERT INTO "medals" ("slug", "name", "description", "image_url", "svip_level", "sort_order")
VALUES ('svip3_medal', 'SVIP 3', 'Worn by SVIP 3 members.', 'https://cdn.chataura.in/svip/v1/svip3_medal.webp', 3, 30)
ON CONFLICT ("slug") DO NOTHING;

-- Two entrance bars (same banner, different video). Banner art has the avatar hole at x112 y120 r67 of 900x240.
INSERT INTO "entry_bars" ("name", "level_required", "image_url", "animation_url", "is_active", "svip_level", "slug", "composite_mode", "sort_order")
SELECT v.n, 1, 'https://cdn.chataura.in/svip/v1/svip3_banner.webp',
       'https://cdn.chataura.in/entry-bars/svip/v3/svip3_entrybar_' || v.s || '.mp4', true, 3, 'svip3_' || v.s, 'screen', v.o
FROM (VALUES ('Frost Bear', 'frost_bear', 0), ('Glacier Bear', 'glacier_bear', 1)) AS v(n, s, o)
WHERE NOT EXISTS (SELECT 1 FROM "entry_bars" e WHERE e."slug" = 'svip3_' || v.s);

-- 15 movable animated gifts (same price ladder as SVIP 1; change the coins in the admin panel).
INSERT INTO "gifts" ("gift_key", "name", "coin_cost", "category", "image_url", "animation_url", "required_svip_level", "is_active")
SELECT v.k, v.n, v.c, 'svip',
       'https://cdn.chataura.in/gifts/v1/svip/svip3_gift_' || v.f || '_thumb.webp',
       'https://cdn.chataura.in/gifts/v1/svip/svip3_gift_' || v.f || '_animated.webp',
       3, true
FROM (VALUES
    ('svip3.frost_heart', 'Frost Heart', 600, 'frost_heart'),
    ('svip3.ice_card', 'Ice Card', 1500, 'ice_card'),
    ('svip3.sapphire_rose', 'Sapphire Rose', 30000, 'sapphire_rose'),
    ('svip3.frozen_gem', 'Frozen Gem', 150000, 'frozen_gem'),
    ('svip3.snow_bouquet', 'Snowflake Bouquet', 240000, 'snow_bouquet'),
    ('svip3.sapphire_ring', 'Sapphire Ring', 350000, 'sapphire_ring'),
    ('svip3.frost_crown', 'Frost Crown', 500000, 'frost_crown'),
    ('svip3.polar_bear', 'Polar Bear Cub', 500000, 'polar_bear'),
    ('svip3.ice_swan', 'Ice Swan', 750000, 'ice_swan'),
    ('svip3.frozen_moon', 'Frozen Moon', 1000000, 'frozen_moon'),
    ('svip3.glacier_sleigh', 'Glacier Sleigh', 1500000, 'glacier_sleigh'),
    ('svip3.ice_palace', 'Ice Palace', 2000000, 'ice_palace'),
    ('svip3.aurora_mount', 'Aurora Mount', 2500000, 'aurora_mount'),
    ('svip3.bear_sovereign', 'Bear Sovereign Crest', 3500000, 'bear_sovereign'),
    ('svip3.svip_star_medal', 'SVIP 3 Star Medal', 5000000, 'svip_star_medal')
) AS v(k, n, c, f)
WHERE NOT EXISTS (SELECT 1 FROM "gifts" g WHERE g."gift_key" = v.k);

-- 8 polar bear cub emoji (free, SVIP 3 and higher). Safe to re-run: skips names that exist.
INSERT INTO "stickers" ("name", "coin_cost", "image_url", "is_active", "required_svip_level")
SELECT v.name, 0, v.url, true, 3
FROM (VALUES
  ('svip3-bear-hello', 'https://cdn.chataura.in/svip/v1/svip3_sticker_01.webp'),
  ('svip3-bear-love', 'https://cdn.chataura.in/svip/v1/svip3_sticker_02.webp'),
  ('svip3-bear-laugh', 'https://cdn.chataura.in/svip/v1/svip3_sticker_03.webp'),
  ('svip3-bear-wow', 'https://cdn.chataura.in/svip/v1/svip3_sticker_04.webp'),
  ('svip3-bear-crown', 'https://cdn.chataura.in/svip/v1/svip3_sticker_05.webp'),
  ('svip3-bear-cheers', 'https://cdn.chataura.in/svip/v1/svip3_sticker_06.webp'),
  ('svip3-bear-sleepy', 'https://cdn.chataura.in/svip/v1/svip3_sticker_07.webp'),
  ('svip3-bear-thanks', 'https://cdn.chataura.in/svip/v1/svip3_sticker_08.webp')
) AS v(name, url)
WHERE NOT EXISTS (SELECT 1 FROM "stickers" s WHERE s."name" = v.name);
