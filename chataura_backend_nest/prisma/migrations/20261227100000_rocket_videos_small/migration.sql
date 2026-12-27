-- Rocket launch videos re-encoded to about a third of the size (8.7 MB -> 3 MB); on slow connections the big ones never
-- started and only the falling chests were shown. Only the stock files; a video uploaded in the admin panel is left alone.
UPDATE "app_fx_assets"
SET "url" = replace("url", '/fx/v1/rocket_launch/', '/fx/v2/rocket_launch/'), "version" = "version" + 1, "updated_at" = now()
WHERE "asset_key" IN ('rocket.launch_lv1', 'rocket.launch_lv2', 'rocket.launch_lv3', 'rocket.launch_lv4', 'rocket.launch_lv5', 'rocket.bottom_gift_drop')
  AND "url" LIKE '%/fx/v1/rocket_launch/%';
