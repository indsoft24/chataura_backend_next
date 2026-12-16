-- SVIP 4 (Obsidian Dragon): art, frame, medal, three entrance bars, 15 gifts and 8 emoji stickers. Files live on the CDN
-- (https://cdn.chataura.in/..., immutable paths; list in chataura_assets/svip/svip4/UPLOAD.txt). The level itself stays OFF
-- (svip_level_configs.is_active) until the team says go. Buy / maintenance coins were set by 20261121090000_svip_coin_based.

UPDATE "svip_level_configs"
SET "art" = jsonb_build_object(
      'medal',     'https://cdn.chataura.in/svip/v1/svip4_medal.webp',
      'frame',     'https://cdn.chataura.in/svip/v1/svip4_frame.webp',
      'room_card', 'https://cdn.chataura.in/svip/v1/svip4_room_card.webp',
      'bubble',    'https://cdn.chataura.in/svip/v1/svip4_bubble.webp',
      'title',     'https://cdn.chataura.in/svip/v1/svip4_title.webp',
      'vehicle',   'https://cdn.chataura.in/svip/v1/svip4_vehicle.webp'
    )
WHERE "level" = 4;

-- Avatar hole is 0.5 of the image width (measured by the frame script).
INSERT INTO "frames" (
  "name", "slug", "category", "level_required", "coin_cost", "is_premium", "is_active",
  "image_url", "animation_url", "animation_key", "composite_mode", "avatar_scale", "avatar_offset_y"
)
SELECT 'SVIP 4', 'svip4_frame', 'svip', 4, NULL, true, true,
       'https://cdn.chataura.in/svip/v1/svip4_frame.png',
       'https://cdn.chataura.in/svip/v1/svip4_frame.webp', NULL, 'alpha', 0.5, 0.007
WHERE NOT EXISTS (SELECT 1 FROM "frames" WHERE "slug" = 'svip4_frame');

INSERT INTO "medals" ("slug", "name", "description", "image_url", "svip_level", "sort_order")
VALUES ('svip4_medal', 'SVIP 4', 'Worn by SVIP 4 members.', 'https://cdn.chataura.in/svip/v1/svip4_medal.webp', 4, 40)
ON CONFLICT ("slug") DO NOTHING;

-- Three entrance bars (same banner, different video). Banner art has the avatar hole at x137 y128 r66 of 900x240.
INSERT INTO "entry_bars" ("name", "level_required", "image_url", "animation_url", "is_active", "svip_level", "slug", "composite_mode", "sort_order")
SELECT v.n, 1, 'https://cdn.chataura.in/svip/v1/svip4_banner.webp',
       'https://cdn.chataura.in/entry-bars/svip/v4/svip4_entrybar_' || v.s || '.mp4', true, 4, 'svip4_' || v.s, 'screen', v.o
FROM (VALUES ('Dragon Eruption', 'eruption', 0), ('Dragon Spiral', 'spiral', 1), ('Dragon Eye', 'eye_reveal', 2)) AS v(n, s, o)
WHERE NOT EXISTS (SELECT 1 FROM "entry_bars" e WHERE e."slug" = 'svip4_' || v.s);

-- 15 movable animated gifts (same price ladder as SVIP 3; change the coins in the admin panel).
INSERT INTO "gifts" ("gift_key", "name", "coin_cost", "category", "image_url", "animation_url", "required_svip_level", "is_active")
SELECT v.k, v.n, v.c, 'svip',
       'https://cdn.chataura.in/gifts/v1/svip/svip4_gift_' || v.f || '_thumb.webp',
       'https://cdn.chataura.in/gifts/v1/svip/svip4_gift_' || v.f || '_animated.webp',
       4, true
FROM (VALUES
    ('svip4.obsidian_heart', 'Obsidian Heart', 600, 'heart'),
    ('svip4.dragon_card', 'Dragon Card', 1500, 'card'),
    ('svip4.gold_rose', 'Gold Rose', 30000, 'rose'),
    ('svip4.dragon_egg', 'Dragon Egg', 150000, 'egg'),
    ('svip4.black_bouquet', 'Black Rose Bouquet', 240000, 'bouquet'),
    ('svip4.ruby_ring', 'Dragon Ruby Ring', 350000, 'ring'),
    ('svip4.dragon_crown', 'Dragon Crown', 500000, 'crown'),
    ('svip4.baby_dragon', 'Baby Dragon', 500000, 'baby_dragon'),
    ('svip4.dragon_lantern', 'Dragon Lantern', 750000, 'lantern'),
    ('svip4.fire_pearl', 'Fire Pearl', 1000000, 'pearl'),
    ('svip4.dragon_treasure', 'Dragon Treasure', 1500000, 'treasure'),
    ('svip4.obsidian_palace', 'Obsidian Palace', 2000000, 'palace'),
    ('svip4.dragon_mount', 'Dragon Mount', 2500000, 'mount'),
    ('svip4.dragon_sovereign', 'Dragon Sovereign Crest', 3500000, 'sovereign'),
    ('svip4.svip_star_medal', 'SVIP 4 Star Medal', 5000000, 'star_medal')
) AS v(k, n, c, f)
WHERE NOT EXISTS (SELECT 1 FROM "gifts" g WHERE g."gift_key" = v.k);

-- 8 baby dragon emoji (free, SVIP 4 and higher). Safe to re-run: skips names that exist.
INSERT INTO "stickers" ("name", "coin_cost", "image_url", "is_active", "required_svip_level")
SELECT v.name, 0, v.url, true, 4
FROM (VALUES
  ('svip4-dragon-fire', 'https://cdn.chataura.in/svip/v1/svip4_sticker_01.webp'),
  ('svip4-dragon-cheers', 'https://cdn.chataura.in/svip/v1/svip4_sticker_02.webp'),
  ('svip4-dragon-sleepy', 'https://cdn.chataura.in/svip/v1/svip4_sticker_03.webp'),
  ('svip4-dragon-love', 'https://cdn.chataura.in/svip/v1/svip4_sticker_04.webp'),
  ('svip4-dragon-hello', 'https://cdn.chataura.in/svip/v1/svip4_sticker_05.webp'),
  ('svip4-dragon-heart', 'https://cdn.chataura.in/svip/v1/svip4_sticker_06.webp'),
  ('svip4-dragon-laugh', 'https://cdn.chataura.in/svip/v1/svip4_sticker_07.webp'),
  ('svip4-dragon-wow', 'https://cdn.chataura.in/svip/v1/svip4_sticker_08.webp')
) AS v(name, url)
WHERE NOT EXISTS (SELECT 1 FROM "stickers" s WHERE s."name" = v.name);
