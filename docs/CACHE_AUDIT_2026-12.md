# Cache audit (resilience step 6, 2026-12-08)

Measured from production `/var/log/chataura/api.log-20261207.gz` (one day, 184,818 GET) and nginx `access.log.1`
(same picture). "hit@10s" = share of calls that repeat the same key within 10 s (what a 10 s cache would answer).

## Added (branch `feature/resilience`)

| Endpoint (calls/day) | DB queries before | What is cached | TTL | Cleared by |
|---|---|---|---|---|
| `GET relationships/broadcasts` (22.4k, #1) | 9 (types, then per type: type, scores, users, gift rule) | whole answer per room + limit; type + gift-rule list shared | 10 s / 60 s | admin type / gift-rule save, gift-rule sync |
| `GET bonuses/config` + `bonuses/status` (14.1k) | 1 admin_settings (+6 per-user counts on status) | admin_settings row only | 10 s | every admin_settings save |
| `GET rooms/:id/battle`, `rooms/:id/musical-chair` (11.3k) | 1 admin_settings + live game rows | admin_settings row only (game rows stay live) | 10 s | every admin_settings save |
| room list / show / create / join video flag | 1 admin_settings | admin_settings row only | 10 s | every admin_settings save |

Shared helper: `src/common/cache/admin-settings-cache.ts` (`cachedAdminSettings`, `clearAdminSettingsCache`), called after all
9 `adminSetting.upsert` sites. Read-modify-write saves, payouts, claims, game start and prices still read the table fresh.
Estimate on yesterday's traffic: ~170k fewer DB queries a day (broadcasts ~145k, admin_settings ~25k).
Per process (one API container), so no cross-process staleness beyond the TTL.

## Already cached (not touched)

- Room list (`GET rooms`), rankings, gift list (`gift-types`, `gifts`, TtlMemo 30 s), `svip/center` + SVIP level configs
  (`SvipService.config`, 30 s, cleared on SVIP admin save), Room Reward config, games state 2 s, YouTube search (Redis), room state (Redis).

## Measured, left alone

- Money / per-user state: `users/me`, `users/me/wallet`, `wallet/packages` (prices), `agency/me`, `users/:id/gifts*`, `conversations`.
- Live room data (changes every second): `rooms/:id/users`, `seats`, `is-blocked`, `rocket`, `reward-progress`, `gifts/stats`.
- Per-user, cheap or changes on user action: `users/:id/relationships/primary` (35 ms), `users/:id/privileges` (17 ms),
  `friend-requests/count` (15 ms), `levels`, `profile/frames`, `users/me/invite`.
- One small query each, 1–4k/day, ~20–30 ms: `banners`, `rooms/themes`, `fx-assets/map`, `countries`, `users/star-accounts`.
  Not worth an invalidation hook today; candidates if traffic grows.
