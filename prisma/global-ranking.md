# Community rankings

## Release decision

Global is off by default. FEATURE_GLOBAL_RANKING_ENABLED=true in the API is the
release switch after approval of score comparability and historical coverage.
Do not enable for the current data. No migration, rescore, ingestion request,
new XP award or backfill is needed to read existing scores.

The source of truth for current Reddit imports is banbetIngest.service.ts
calling calculateBanbetScore, version "1". The older banbetScoring.service.ts
calls calculateYoloScore. Its presence alone does not establish parity.
The read-only audit on December 20, 2026 found 746 of 754 confirmed wins
and 1,889 of 1,895 confirmed losses scored under "1", 545 awaiting outcomes,
4 open and no native rows. These counts describe stored records before
identity and time filters. They do not establish complete archive coverage.

## Scoring review

* Reddit uses 10 × absolute target move in percent ^ 0.8. A win multiplies
  that by (24 / max(hours to win, 1)) ^ 0.3. A loss charges the base magnitude.
  Over 1,000% is unscored. Wins require a positive duration.
* Native v1 uses 100 × (absolute log price ratio / expected move) ^ 0.8,
  capped at 1,000 by default. Expected move uses annualized volatility
  frozen at placement times the square root of the deadline horizon in years.
  Losses cost 25% by default. Creation enforces a 1% minimum move by default,
  fresh quotes, measured volatility and deadline bounds. A touched target
  uses the native price bars. Reddit verdicts come from the bot.
* A one-day native call from 100 to 110 at 50% volatility paired with a
  Reddit call from 100 to 90 gives about +218.12 when only native wins,
  -7.21 when only Reddit wins at 24 hours, and -133.41 if both lose.
  Both may win if both targets are reached under the respective rules.
  This demonstrates asymmetric exposure. It does not establish profitability
  across market paths. Faster wins and overlapping targets can amplify it.
* Proposed for separate approval: compare outcome distributions on real
  native history, calibrate scales and loss ratios on a held-out period,
  and version any future change with an explicit historical policy. Existing
  scores, settlement, eligibility and XP rules remain in effect.

## Attribution

All periods use resolved_at and yoloPeriodBounds. Global counts scored wins
and losses once per stored prediction and uses the configured minimum number
of decisions across both sources. Score ties use decision count then stable
identity keys. Source-specific qualification is independent. Verified,
timestamped reddit_accounts links are read on each query. External accounts
use the normalized Reddit author. Internal owner IDs stay server-side.
Linking and unlinking change current attribution without rewriting predictions.
The verification request records the approval and unlink time.

The championship_bets view evaluates each enrolled event separately.
Creation and entry must follow acceptance, creation must fall inside the event,
and expiry cannot exceed cutoff. Published ticker and duration limits apply.
Existing finalization safeguards handle unresolved eligible bets. Neither
championship standings nor rewards are inputs to Global. Community reconciliation
continues to derive progression from eligible native records and placements.

## Implementation inventory

Backend paths are relative to bwsb/src.

* services/arena/globalRanking.ts and routes/yoloArena.routes.ts implement
  the paginated Global read. The same endpoint serves the monthly preview.
  The calendar clock is America/New_York. The source views retain their
  existing aggregation and public handle rules in services/arena/yoloLeaderboard.service.ts.
* community/profiles.ts adds an all-time breakdown using the same query
  and verified links. services/reddit/redditVerification.service.ts scopes
  approval to an active, unexpired request and its owner. The existing
  unique username constraint prevents simultaneous claims.
* services/arena/yoloBetCreate.service.ts serializes the configurable active
  limit per account. The existing unique active ticker index is stricter
  than price or horizon similarity. It prevents concurrent native calls on
  that ticker regardless of direction, price, duration or changed conditions.
  No new tolerance rule was introduced. Different platforms are independent.
* services/arena/predictions.ts returns eligible championship kinds for
  native rows using the existing SQL view.
* services/arena/__tests__/globalScoring.test.ts exercises the actual
  scoring and touch helpers. __integration__/globalRanking.test.ts runs
  the production ranking query on temporary PostgreSQL tables and a test
  copy of the active-ticker constraint. It uses the local postgres:16-alpine
  image. The separate prisma/championship-check.sql uses the championship
  migration in an isolated database.

Frontend paths are relative to fwsb.

* src/components/dashboard/LeaderboardPanel.tsx and panelNavigation.css
  reuse Panel, preview preferences, podium, linked profiles and the upper
  championship selector. Tabs change the destination of Full ranking.
* src/pages/CompetitionPage.tsx, src/components/arena/GlobalRanking.tsx,
  YoloLeaderboard.tsx and src/api/yoloArenaApi.ts keep source and competition
  navigation within Arena. Global pages show 25 results. The Dashboard
  requests ten. Existing source reads still sort aggregates in the API.
* src/community/Identity.tsx and src/components/arena/BetsFeed.tsx show
  profile totals and native tournament eligibility.
* src/components/dashboard/ArenaPanel.test.tsx, e2e/compactCards.spec.ts,
  e2e/dashboardIntegrity.spec.ts and e2e/reputation.spec.ts cover tabs,
  compact views, navigation, progression and interaction.

## Verification limits

The browser tests use simulated responses. The PostgreSQL fixtures check
ranking attribution separately from the manual verification flow. Live
Reddit verification, simultaneous placement requests and end-to-end
settlement were not exercised. Production-scale latency remains unmeasured.
No existing championship disqualification, prize, XP, cosmetics or
finalization rules were changed. Score attribution uses current stored
outcomes, without a new historical score ledger or correction worker.
