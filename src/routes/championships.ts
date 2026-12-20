import { attach } from "../community/profiles.js";
import { Router } from "express";
import { prisma } from "../lib/prisma.js";
import { asyncHandler, fail, ok } from "../lib/response.js";
import { optionalAuth } from "../middleware/optionalAuth.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { offset } from "../services/arena/predictions.js";

export const championships = Router();
championships.use((_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});

// Both public reads are raw aggregate queries. A dashboard tab polls the list
// every 30 s and refetches standings with it (plus one call per search
// keystroke or page), a few requests a minute; 120 / min per client covers
// many tabs behind one address and still bounds the database work one client
// can cause. Separate buckets, so polling the list never spends standings.
const listLimiter = rateLimit({ windowMs: 60 * 1000, max: 120, key: "championships-list" });
const standingsLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  key: "championships-standings",
});

championships.get(
  "/",
  listLimiter,
  optionalAuth,
  asyncHandler(async (req, res) => {
    const viewer = req.user?.id ?? null;
    return ok(
      res,
      await prisma.$queryRaw`
 SELECT c.*, CASE WHEN finalized THEN 'Finalized' WHEN now()>=ends_at THEN 'Settling'
 WHEN now()<starts_at THEN 'Upcoming' ELSE 'Active' END AS status,
 (SELECT count(*)::int FROM championship_entries WHERE championship_id=c.id) AS participants,
 (SELECT count(*)::int FROM championship_bets WHERE championship_id=c.id) AS predictions,
 EXISTS(SELECT FROM championship_entries WHERE championship_id=c.id AND user_id=${viewer}::uuid) AS joined
 FROM championships c WHERE published AND approved AND funded
 ORDER BY ends_at<=now(), CASE WHEN ends_at>now() THEN starts_at END,ends_at DESC`,
    );
  }),
);

championships.post(
  "/:id/join",
  requireAuth,
  asyncHandler(async (req, res) => {
    const { country, birth, accepted } = req.body ?? {};
    if (
      accepted !== true ||
      typeof country !== "string" ||
      typeof birth !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(birth) ||
      !Number.isFinite(Date.parse(birth)) ||
      new Date(birth).toISOString().slice(0, 10) !== birth ||
      birth < "1900-01-01"
    )
      return fail(res, "Confirm your eligibility and accept the rules.");
    const inserted = await prisma.$executeRaw`
 INSERT INTO championship_entries(championship_id,user_id,country)
 SELECT id,${req.user!.id}::uuid,${country} FROM championships
 WHERE id::text=${req.params.id} AND published AND funded AND approved AND NOT finalized
 AND now()<cutoff-make_interval(secs=>min_seconds)
 AND ${country}=ANY(countries)
 AND ${birth}::date <= (now() AT TIME ZONE 'UTC')::date - make_interval(years=>minimum_age)
 ON CONFLICT DO NOTHING`;
    return inserted
      ? ok(res, true)
      : fail(res, "Registration closed, already registered or eligibility requirements unmet.", 409);
  }),
);

championships.get(
  "/:id/standings",
  standingsLimiter,
  optionalAuth,
  asyncHandler(async (req, res) => {
    const mine = req.query.mine === "1";
    if (mine && !req.user) return fail(res, "Sign in required", 401);
    const search = String(req.query.search ?? "").trim();
    return ok(
      res,
      await attach(
        await prisma.$queryRaw<{ owner: string; handle: string }[]>`
 WITH ranked AS (
 SELECT r.*,NULL::text AS avatar_url,
 CASE WHEN p.blocked THEN 'Trader' ELSE coalesce(nullif(u.display_name,''),'Trader '||left(p.public_id::text,6)) END AS handle,
 coalesce(r.user_id=${req.user?.id ?? null}::uuid,false) AS me
 FROM championship_ranks r JOIN app_users u ON u.id=r.user_id JOIN community_profiles p ON p.user_id=r.user_id WHERE championship_id::text=${req.params.id}
 )
 SELECT user_id as owner,rank,handle,avatar_url AS avatar,me,total,wins,losses,score::float FROM ranked
 WHERE (NOT ${req.query.preview === "1"} OR rank IS NOT NULL) AND (NOT ${mine} OR me) AND strpos(lower(handle),lower(${search}))>0
 ORDER BY rank NULLS LAST,user_id LIMIT ${req.query.preview === "1" ? 10 : 26} OFFSET ${offset(req.query.page)}`,
      ),
    );
  }),
);
