-- SVIP 3 frame redone: one bear head, two big flapping ice wings (files already on the CDN, immutable paths).
-- The avatar hole is 0.445 of the image width (same share as SVIP 2).
UPDATE "frames"
SET "image_url" = 'https://cdn.chataura.in/svip/v1/svip3_frame_v4.png',
    "animation_url" = 'https://cdn.chataura.in/svip/v1/svip3_frame_v4.webp',
    "avatar_scale" = 0.445
WHERE "slug" = 'svip3_frame';

UPDATE "svip_level_configs"
SET "art" = jsonb_set("art", '{frame}', '"https://cdn.chataura.in/svip/v1/svip3_frame_v4.webp"')
WHERE "level" = 3 AND "art" IS NOT NULL;
