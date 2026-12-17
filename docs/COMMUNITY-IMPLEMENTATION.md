# YOLOPulse community implementation

## Code map

| Area | Files | Behavior |
|---|---|---|
| Hub and navigation | fwsb/src/components/dashboard/PulseBanner.tsx, components/RedditIcon.tsx, pages/LoginPage.tsx, community/Hub.tsx, App.tsx | Preserves the banner, uses three controls and adds public member and lounge routes. |
| Identity | fwsb/src/community/Identity.tsx, community/Frog.tsx, components/shell/AuthenticatedUserMenu.tsx | Local frog layers, level badges, profile portal, 250 ms pointer delay, keyboard and touch, 30-second bounded profile cache. The existing account menu remains a menu trigger. |
| Personal profile | fwsb/src/pages/AccountPage.tsx, community/Progression.tsx | Period points, eligible statistics, private prize history, XP ledger, native prediction history, featured achievement selection and a live preview of owned cosmetics. The existing profile photo uploader remains available. |
| Competitive surfaces | fwsb/src/components/arena/BetsFeed.tsx, YoloLeaderboard.tsx, PlaceBetPanel.tsx, BanbetUserHistory.tsx, components/dashboard/ArenaPanel.tsx, LeaderboardPanel.tsx, pages/CompetitionPage.tsx, api/yoloArenaApi.ts | Display YOLO Points and native identities. The dashboard shares its existing championship selection. Reddit handles remain separate. |
| Room | fwsb/src/community/Lounge.tsx | Eligibility checklist, connection status, message history, replies, reports, member controls and moderator actions. |
| Backend | bwsb/src/community/rules.ts, worker.ts, profiles.ts, routes.ts, src/server.ts, src/jobs/resolveYoloBets.job.ts | Authoritative progression and eligibility, append-only reconciliation, profile summaries, authenticated room and existing worker schedule. |
| Existing readers | bwsb/src/services/arena/predictions.ts, yoloLeaderboard.service.ts, src/routes/championships.ts | Batch identity lookup for visible native users. Standings and placements use the same SQL ranking view. |
| Persistence | bwsb/prisma/schema.prisma, prisma/migrations/20261216100000_community/migration.sql | CommunityProfiles, ExperienceEvents, AchievementUnlocks, LoungeMessages, LoungeActions, championship approval timestamp, championship_ranks view, grants, indexes and triggers. |

## API

All paths below start with /api/community. The existing Arena feed, leaderboard and tournament standings also return compact native identities. No account is inferred from a Reddit name.

| Method | Path | Purpose |
|---|---|---|
| GET | /profiles/:id | Public random identifier, display name, progression, points, eligible statistics, selected achievements. |
| GET | /identity, /me, /history?page=0 | Signed-in identity, personal profile and private ledger pages. Only /me returns previewState to show the owner how opting into automatic expressions would look. |
| POST | /preferences | Server-validated cosmetic, dynamic opt-out and up to three owned achievements. |
| GET | /access | Personal checks and room activation. |
| GET | /lounge/events | Authenticated SSE refresh hints with session revalidation. |
| GET, POST | /lounge/messages | Restricted cursor history using before, or plain-text submission with optional reply. |
| POST | /lounge/actions | Report, mute, block, moderator removal, silence, suspension or ban. |
| GET | /lounge/reports | Restricted moderator review. |

## Launch configuration

The backend owns all ten levels, from Newbie at 0 XP through YOLO Legend at 60,000 XP. The initial thresholds are 0, 250, 750, 1,500, 3,000, 6,000, 10,000, 20,000, 35,000 and 60,000. Each level pair maps to Rookie, DeGen, Diamond, Elite or Legend. XP progress measures the current interval. Competitive rank and points never substitute for XP.

Eligible wins grant 100 XP, with a 50 XP first-win bonus. Three and five wins in an uninterrupted run grant 150 and 300 once each. First, second, third and remaining top-ten placements grant 1,000 / 600 / 400 / 250 weekly or 3,000 / 1,800 / 1,200 / 750 monthly. Only one placement applies per approved championship.

The twelve unlocks cover the first win, streaks of three, five and ten, both championship types, repeat champions, both prediction directions at difficulty 2, at least 70% accuracy over 30 eligible results, and levels eight and ten. Champion celebration lasts seven days. The recent window covers up to ten eligible decisions in 30 days. Three consecutive wins with positive points or three losses with negative points change the expression unless disabled. Championship wins also grant permanent weekly or monthly accessories.

Lounge access requires level eight, 30 eligible results, at least 55% wins, positive recent points, 30 days of membership, verified email and clear moderation and account standing. The activation threshold is cached for up to 15 seconds. Individual authorizations are checked separately. Review the [operations guide](COMMUNITY.md) for flags, fraud controls, rollout, artwork, moderation and reconciliation.

## Avatar assets and preview

The shared Frog component uses inline original SVG paths with a common 80-unit frame. The outfit map selects a background, jacket and trim for each server-provided tier. The server supplies the current expression and approved accessories. A missing tier falls back to Rookie. An unknown expression falls back to neutral. No external avatar server or download is required.

The weekly trophy and monthly crown remain available independently of automatic expression changes. A crown takes precedence over the generic cap, leaving the facial expression visible. The account preview is local until the user saves. The server checks ownership again on save. Public summaries never expose an opted-out expression through the private preview field.

## Validation and release status

| Check | Result |
|---|---|
| Frontend Vitest | 705 passed in 41 files |
| Frontend script tests | 27 passed |
| Backend Node tests | 1,241 passed |
| PostgreSQL integration | 34 passed across the community, database, seed and both Banbet suites |
| Playwright desktop and mobile | 42 passed |
| Prisma validation and migration deployment | Passed in a disposable PostgreSQL 16 instance |
| Backend TypeScript and frontend production build | Passed. Vite warned about the 1,080 kB main bundle. |

New coverage lives in fwsb/src/community/Identity.test.tsx, fwsb/src/community/Lounge.test.tsx, fwsb/e2e/community.spec.ts, bwsb/src/community/__tests__/progression.test.ts and bwsb/src/__integration__/community.test.ts and communityLounge.test.ts (the latter on the throwaway database of `npm run test:integration`, pass 2). The Arena label and feed navigation expectations were updated in fwsb/src/pages/YoloArena.test.tsx and fwsb/src/components/dashboard/ArenaPanel.test.tsx. The community browser checks intercept test responses. The existing Arena browser checks used the actual Arena router and local test-only records. Database checks exercised real migrations, reconciliation, championship activation, opt-out, access controls, message delivery notifications, reply pagination, mute enforcement, reports, bans and session revocation. The isolated lounge test seeds eligibility fixtures and authenticates HTTP and SSE requests through the actual session cookies and middleware. No live user activity was inspected or modified.

The launch-2 review added pending-entry reservations, settlement ordering for streak XP, separate lifetime and eligible prediction counts, the correct /competition feed link and live mute status. The server still enforces mutes on every send. Personal XP progress and public eligibility statistics exclude pending entries.

The avatar review covered all 20 tier and expression combinations at 24, 32, 40, 64 and 108 pixels, plus equipped weekly and monthly accessories. Tests cover local rendering, the unknown-tier fallback, option previews, saving, the three-achievement limit and the privacy boundary between personal and public profile responses.

The Supabase Storage integration suite needs a separate test service and was not run. No production deployment, historical award run, moderation staffing validation or sustained concurrency test was performed. The room remains disabled by default. Artwork approval, trademark review, official links, operator configuration, production fraud review and load testing remain release dependencies. The room currently rechecks access on a polling interval and does not provide subsecond delivery. No paid-prize status is inferred from finalized prizes.

