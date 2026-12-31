// One place for every simple setting (all saved through PATCH /admin/settings): the pages that edit them
// and the sidebar search both read this list, so a setting is always findable by its label.

export type Num = { kind: 'num'; key: string; label: string; hint?: string; unit?: string; min?: number; max?: number; step?: number };
export type Toggle = { kind: 'toggle'; key: string; label: string; hint?: string; defaultOn?: boolean };
export type Note = { kind: 'note'; text: string };
export type Select = { kind: 'select'; key: string; label: string; hint?: string; options: { value: string; label: string }[] };
/** superOnly: the API lets only the superadmin read / change these keys, so CEOs do not see the group. */
export type Group = { title?: string; hint?: string; cols?: 2 | 3 | 4; superOnly?: boolean; items: (Num | Toggle | Note | Select)[] };
/** check: returns an error message to block saving, or null. */
export type SettingsPage = { href: string; title: string; subtitle: string; groups: Group[]; check?: (form: Record<string, any>) => string | null };

const pct = (key: string, label: string, hint?: string): Num => ({ kind: 'num', key, label, hint, unit: '%', min: 0, max: 100 });
const coins = (key: string, label: string, hint?: string, min = 0): Num => ({ kind: 'num', key, label, hint, unit: 'coins', min });

export const RATES_PAGE: SettingsPage = {
  href: '/rates',
  title: 'Rates & Commissions',
  subtitle: 'How much the platform keeps from gifts and star chat, cash-out rules, withdrawal limits, exchange rates and staff shares.',
  groups: [
    { title: 'Gifts', hint: 'Platform fee on gifts sent in rooms; the rest goes to the person who receives the gift.', cols: 3, items: [
      pct('gift_commission_pct', 'Gift commission (platform keeps)'),
    ] },
    { title: 'Lucky gifts', superOnly: true, cols: 3, items: [
      coins('lucky_gift_min_coins', 'Lucky gift minimum price', 'Lucky gifts start at this many coins. Cheaper lucky gifts are hidden in the app. 0 = no minimum.'),
      pct('lucky_rebate_min_pct', 'Lucky gift return — lowest', 'Share of the gift value a sender can win back.'),
      pct('lucky_rebate_max_pct', 'Lucky gift return — highest', 'Share of the gift value a sender can win back.'),
    ] },
    { title: 'Star chat (1-on-1 paid chat)', items: [
      pct('star_chat_commission_pct', 'Star chat commission (platform keeps)'),
    ] },
    { superOnly: true, items: [
      coins('star_chat_price_per_min', 'Star chat price per minute'),
    ] },
    { title: 'Earnings & cash-out', hint: 'What hosts and coin sellers can do with the gems they earn.', items: [
      { kind: 'toggle', key: 'cashout_enabled', label: 'Allow cash-out requests', hint: 'Hosts and coin sellers can ask to withdraw their earnings as money.' },
      { kind: 'toggle', key: 'earnings_purchase_enabled', label: 'Spend earnings in the shop', hint: 'Users can buy shop items with the gems they earned.' },
      { kind: 'num', key: 'gems_per_coin', label: 'Gems per coin', hint: 'How many earned gems make 1 coin.', unit: 'gems', min: 1 },
    ] },
    { title: 'Withdrawal limits', superOnly: true, items: [
      { kind: 'num', key: 'min_withdrawal', label: 'Smallest withdrawal', unit: 'INR', min: 1 },
      { kind: 'num', key: 'max_withdrawal', label: 'Largest withdrawal', unit: 'INR', min: 1 },
    ] },
    { title: 'Exchange rates', superOnly: true, cols: 3, items: [
      { kind: 'num', key: 'inr_per_usd', label: 'Rupees per US dollar', step: 0.01 },
      { kind: 'num', key: 'gems_per_rupee', label: 'Gems per rupee', min: 1 },
      { kind: 'num', key: 'gems_per_dollar', label: 'Gems per dollar', min: 1 },
    ] },
    { title: 'Dollar prices (buyers outside India)', superOnly: true, cols: 3, items: [
      { kind: 'note', text: 'Packs are priced in rupees. A buyer outside India who picks "Pay in USD" pays: rupee price ÷ Rupees per US dollar, plus this markup, rounded up to a whole dollar.' },
      pct('usd_price_markup_pct', 'Extra on dollar prices', 'For example 10 → a ₹850 pack at 83.5 is $12.'),
    ] },
    { title: 'Staff commission (default)', hint: 'Share a staff member gets when no personal rate is set for them.', superOnly: true, cols: 3, items: [
      pct('staff_commission_ceo_percent', 'CEO'),
      pct('staff_commission_manager_percent', 'Manager'),
      pct('staff_commission_admin_percent', 'Admin'),
    ] },
    { title: 'Room host hourly pay', hint: "The room's host earns this for every full hour they stay in the room as host.", superOnly: true, items: [
      { kind: 'toggle', key: 'host_hourly_enabled', label: 'Pay hosts per hour', hint: "Counted from the host's heartbeats; resets at midnight IST." },
    ] },
    { superOnly: true, cols: 3, items: [
      { kind: 'select', key: 'host_hourly_reward', label: 'Paid as', options: [{ value: 'coins', label: 'Coins' }, { value: 'gems', label: 'Gems' }] },
      { kind: 'num', key: 'host_hourly_amount', label: 'Pay per hour', min: 0, step: 1 },
      { kind: 'num', key: 'host_hourly_max_hours', label: 'Paid hours per day (most)', unit: 'hours', min: 1, max: 24 },
    ] },
  ],
  check: (f) => (f.host_hourly_enabled === true && !(Number(f.host_hourly_amount) > 0) ? 'Set the host pay per hour before switching it on' : null),
};

export const DAILY_REWARDS_PAGE: SettingsPage = {
  href: '/daily-rewards',
  title: 'Daily Streak, Referral & Ads',
  subtitle: 'Free coins users get for coming back every day, for inviting friends, and for watching ads.',
  groups: [
    { title: 'Daily streak', items: [{ kind: 'toggle', key: 'streak_enabled', defaultOn: true, label: 'Daily streak bonus', hint: 'Users earn coins for opening the app on days in a row.' }] },
    { cols: 4, items: [1, 2, 3, 4, 5, 6, 7].map((d) => coins(`streak_day_${d}_coins`, `Day ${d}`)) },
    { title: 'Invite a friend', items: [
      coins('referral_reward_referrer', 'Coins for the inviter', 'Paid to the user who shared the invite.'),
      coins('referral_reward_referee', 'Coins for the new user', 'Paid to the friend who joined.'),
    ] },
    { title: 'Invite bonus', items: [{ kind: 'toggle', key: 'referral_milestone_enabled', defaultOn: true, label: 'Extra bonus for many invites', hint: 'One-time bonus after inviting a set number of friends.' }] },
    { items: [
      { kind: 'num', key: 'referral_milestone_required_count', label: 'Friends needed', min: 1 },
      coins('referral_milestone_coins', 'Bonus coins'),
    ] },
    ...[2, 3].flatMap((n): Group[] => [
      { title: `Invite bonus ${n}`, items: [{ kind: 'toggle', key: `referral_milestone_${n}_enabled`, label: `Bonus ${n} for more invites`, hint: 'Another one-time bonus. Paid at the next invite to users who already have this many friends.' }] },
      { items: [
        { kind: 'num', key: `referral_milestone_${n}_required_count`, label: 'Friends needed', min: 1 },
        coins(`referral_milestone_${n}_coins`, `Bonus ${n} coins`),
      ] },
    ]),
    { title: 'Watch an ad', items: [{ kind: 'toggle', key: 'admob_enabled', label: 'Coins for watching ads', hint: 'Users can watch a video ad to earn coins.' }] },
    { items: [
      coins('admob_ad_coins', 'Coins per ad'),
      { kind: 'num', key: 'admob_daily_ad_limit', label: 'Ads per user per day', unit: 'ads', min: 0 },
    ] },
  ],
};

export const ROOM_SETTINGS_PAGE: SettingsPage = {
  href: '/room-settings',
  title: 'Room settings',
  subtitle: 'Video in rooms, when an idle member is removed, and how long gift animations play.',
  groups: [
    { title: 'Video', items: [
      { kind: 'toggle', key: 'room_video_enabled', defaultOn: true, label: 'Camera video in rooms', hint: 'When off, nobody can turn on a camera in any room. Works at once, no app update needed.' },
    ] },
    { title: 'Greedy games', items: [
      { kind: 'toggle', key: 'greedy_enabled', defaultOn: true, label: 'Greedy (classic)', hint: 'The normal Greedy game. When off, new bets are refused. Works at once.' },
      { kind: 'toggle', key: 'greedy_christmas_enabled', label: 'Greedy Christmas', hint: 'A separate Christmas Greedy game with its own rounds, bets and results. Same odds and payouts as classic. Needs the new app version.' },
    ] },
    { title: 'Room banners', hint: 'A banner at the top of the app for everyone: a Lucky Bag was put, a rocket is about to launch, a big gift was sent, or someone won big in a game. "Go" opens that room. Password rooms are never shown.', cols: 3, items: [
      { kind: 'toggle', key: 'room_banner_enabled', label: 'Show room banners', hint: 'Needs the new app version.' },
      coins('room_banner_bag_min_coins', 'Lucky Bag banner from', 'Smaller bags show only inside their own room.'),
      coins('room_banner_gift_min_coins', 'Big gift banner from', 'Total value of one gift send.'),
      coins('room_banner_royal_min_coins', 'Royal (black-gold) gift banner from', 'Gifts this big get the royal look.'),
      coins('room_banner_win_min_coins', 'Game win banner from', 'Coins won in one round, after the bet. Shows only if the winner is in an open room.'),
    ] },
    { title: 'Idle members', items: [
      { kind: 'num', key: 'room_member_timeout_seconds', label: 'Remove a silent member after', unit: 'sec', min: 45, max: 600, hint: 'If the app stops answering for this long, the member leaves and the seat is freed. 45–600, normal 90.' },
    ] },
    { title: 'Gift animations', cols: 3, items: [
      coins('room_gift_big_animation_threshold_coins', 'Full-screen animation from', 'Gifts worth at least this play the big animation.', 1),
      { kind: 'num', key: 'room_gift_banner_duration_small_ms', label: 'Small gift banner shows for', unit: 'ms', min: 500, max: 30000 },
      { kind: 'num', key: 'room_gift_banner_duration_big_ms', label: 'Big gift banner shows for', unit: 'ms', min: 500, max: 30000 },
    ] },
  ],
};

export const APP_UPDATE_PAGE: SettingsPage = {
  href: '/app-update',
  title: 'App update',
  subtitle: 'Ask users on an old app version to update.',
  groups: [
    { items: [
      { kind: 'note', text: 'Enter the version code of a build (for example 63 for 1.6.3). Users on an older build see an update prompt; below the minimum they must update. 0 = off. Set these only after the build is live on Google Play.' },
      { kind: 'num', key: 'app_latest_version_code', label: 'Latest version code', min: 0 },
      { kind: 'num', key: 'app_min_version_code', label: 'Minimum version code (must update)', min: 0 },
    ] },
  ],
};

export const SETTINGS_PAGES = [RATES_PAGE, DAILY_REWARDS_PAGE, ROOM_SETTINGS_PAGE, APP_UPDATE_PAGE];

// direct: a plain on/off, safe to flip here. Otherwise the switch lives on the feature's own page, because
// turning it on there also needs prices / prizes set first (and some features start counting from that moment).
export type SwitchItem = { key: string; name: string; what: string; page: string; direct?: boolean; defaultOn?: boolean };

export const FEATURE_SWITCHES: { title: string; items: SwitchItem[] }[] = [
  { title: 'Rewards', items: [
    { key: 'streak_enabled', name: 'Daily streak bonus', what: 'Coins for opening the app on days in a row.', page: '/daily-rewards', direct: true, defaultOn: true },
    { key: 'referral_milestone_enabled', name: 'Extra bonus for many invites', what: 'One-time bonus after inviting a set number of friends.', page: '/daily-rewards', direct: true, defaultOn: true },
    { key: 'referral_milestone_2_enabled', name: 'Invite bonus 2', what: 'Second one-time bonus for more invites.', page: '/daily-rewards', direct: true },
    { key: 'referral_milestone_3_enabled', name: 'Invite bonus 3', what: 'Third one-time bonus for more invites.', page: '/daily-rewards', direct: true },
    { key: 'admob_enabled', name: 'Coins for watching ads', what: 'Users watch a video ad to earn coins.', page: '/daily-rewards', direct: true },
    { key: 'room_reward_enabled', name: 'Room reward levels', what: 'Rooms earn rewards for time spent and gifts.', page: '/room-rewards' },
    { key: 'gold_mine_enabled', name: 'Gold Mine', what: 'Daily free draws for prizes.', page: '/gold-mine' },
    { key: 'recharge_reward_enabled', name: 'Recharge rewards', what: 'Gifts for users when they recharge.', page: '/recharge-rewards' },
    { key: 'app_popups_enabled', name: 'In-app popups', what: 'Recharge offers / pictures shown when the app opens.', page: '/popups' },
    { key: 'level_reward_enabled', name: 'Level rewards', what: 'Coins, frame and entry bar for passing an XP level.', page: '/level-rewards' },
    { key: 'recharge_level_enabled', name: 'Recharge levels', what: 'Levels 1-10 by total money recharged.', page: '/recharge-levels' },
    { key: 'cash_card_enabled', name: 'Referral cash card', what: 'Inviters earn money from their friends\' recharges.', page: '/cash-card' },
  ] },
  { title: 'SVIP', items: [
    { key: 'svip_enabled', name: 'SVIP', what: 'Members earn SVIP levels by recharging.', page: '/svip' },
    { key: 'svip_promo_enabled', name: 'Free SVIP 1 offer', what: 'Every user without SVIP gets SVIP 1 free. Needs SVIP on too.', page: '/svip' },
  ] },
  { title: 'Games', items: [
    { key: 'slot_enabled', name: 'Lucky Slots', what: 'Slot machine game in rooms.', page: '/slot' },
    { key: 'lucky_fruit_enabled', name: 'Lucky Fruit', what: 'Fruit betting game in rooms.', page: '/lucky-fruit' },
    { key: 'teen_patti_enabled', name: '3 Patti Showdown', what: 'Card game in rooms: bet on which of three hands wins.', page: '/teen-patti' },
    { key: 'sky_rocket_enabled', name: 'Sky Rocket', what: 'Crash game in rooms: cash out before the rocket crashes.', page: '/sky-rocket' },
    { key: 'battle_enabled', name: 'Battle', what: 'Two sides of a room compete with gifts.', page: '/battle' },
    { key: 'greedy_enabled', name: 'Greedy (classic)', what: 'The normal Greedy game.', page: '/room-settings', direct: true, defaultOn: true },
    { key: 'greedy_christmas_enabled', name: 'Greedy Christmas', what: 'Separate Christmas Greedy game (own rounds and bets).', page: '/room-settings', direct: true },
    { key: 'musical_chair_enabled', name: 'Musical Chair', what: 'Seat game for people on the mic.', page: '/musical-chair' },
    { key: 'lucky_bag_enabled', name: 'Lucky Bag', what: 'Anyone in a room puts coins in a bag; people in the room tap for a share.', page: '/lucky-bag' },
  ] },
  { title: 'App look', items: [
    { key: 'themes_enabled', name: 'App themes', what: 'Festival look (Home, Me, profile sheet, seats) from the App Themes page.', page: '/app-themes' },
  ] },
  { title: 'Rooms', items: [
    { key: 'room_banner_enabled', name: 'Room banners', what: 'Everyone sees a banner when a room has a Lucky Bag, a rocket about to launch, a big gift or a big game win.', page: '/room-settings', direct: true },
    { key: 'room_video_enabled', name: 'Camera video in rooms', what: 'When off, nobody can turn on a camera in any room.', page: '/room-settings', direct: true, defaultOn: true },
  ] },
  { title: 'Money', items: [
    { key: 'cashout_enabled', name: 'Cash-out requests', what: 'Hosts and coin sellers can withdraw earnings as money.', page: '/rates', direct: true },
    { key: 'host_hourly_enabled', name: 'Room host hourly pay', what: 'Hosts earn for every full hour in their room. Needs an amount first.', page: '/rates' },
    { key: 'earnings_purchase_enabled', name: 'Spend earnings in the shop', what: 'Users can buy shop items with gems they earned.', page: '/rates', direct: true },
  ] },
];

/** Settings inside bigger pages, so the search box can jump straight to the right tab. */
export const DEEP_LINKS: { name: string; page: string; href: string; text: string }[] = [
  { name: 'SVIP on/off, maintenance fee, grace days', page: 'SVIP', href: '/svip#overview', text: 'svip enable switch maintenance fee percent grace period recharge window renew days' },
  { name: 'Free SVIP 1 offer (promo)', page: 'SVIP', href: '/svip#overview', text: 'svip promo free offer days' },
  { name: 'SVIP level prices', page: 'SVIP', href: '/svip#levels', text: 'svip level price buy renew fee base seller price daily coins dice gold mine draws' },
  { name: 'Give SVIP to a user', page: 'SVIP', href: '/svip#members', text: 'svip grant give member user' },
  { name: 'SVIP coin sellers', page: 'SVIP', href: '/svip#sellers', text: 'svip seller give' },
  { name: 'Room rewards on/off', page: 'Room Reward Levels', href: '/room-rewards#overview', text: 'room reward enable switch presence minutes gap' },
  { name: 'Room reward level targets & prizes', page: 'Room Reward Levels', href: '/room-rewards#levels', text: 'room reward level target prize owner partners coins' },
  { name: 'Room reward payouts', page: 'Room Reward Levels', href: '/room-rewards#payouts', text: 'room reward payout paid history' },
  { name: 'Rocket targets & prizes', page: 'Rocket', href: '/rockit', text: 'rocket level target prize contribution reset campaign' },
];
