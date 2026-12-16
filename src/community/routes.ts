import { Router, type Request } from "express";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { asyncHandler, ok, fail } from "../lib/response.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { SESSION_COOKIE_NAME, verifySessionToken } from "../services/auth/session.service.js";
import { identities, attach, record, eligibility, profile } from "./profiles.js";
import { rules } from "./rules.js";
export const community = Router();
const uuid = (s: unknown): s is string =>
  typeof s === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(s);
const reads = rateLimit({ key: "community", windowMs: 60000, max: 180 });
const writes = rateLimit({ key: "community-write", windowMs: 60000, max: 35 });
community.use(reads, (req, res, next) => {
  if (req.method !== "GET" && !req.is("application/json")) {
    fail(res, "JSON required", 415);
    return;
  }
  next();
});
community.get(
  "/profiles/:id",
  asyncHandler(async (req, res) => {
    const data = uuid(req.params.id) ? await profile(req.params.id) : null;
    return data ? ok(res, data) : fail(res, "Profile information unavailable.", 404);
  }),
);
community.use(requireAuth);
community.get(
  "/identity",
  asyncHandler(async (req, res) => ok(res, (await identities([req.user!.id])).get(req.user!.id) ?? null)),
);
community.get(
  "/me",
  asyncHandler(async (req, res) => ok(res, await profile(req.user!.id, true))),
);
community.get(
  "/history",
  asyncHandler(async (req, res) => {
    const page = Math.min(100000, Math.max(0, Math.floor(Number(req.query.page) || 0)));
    return ok(
      res,
      await prisma.$queryRaw`select id,created_at,kind,amount from experience_events where user_id=${req.user!.id}::uuid order by created_at desc,id limit 21 offset ${page * 20}`,
    );
  }),
);
community.post(
  "/preferences",
  writes,
  asyncHandler(async (req, res) => {
    const { dynamic, cosmetic, featured } = req.body ?? {};
    const id = req.user!.id;
    const account = await profile(id, true);
    if (
      !account ||
      !("badges" in account) ||
      typeof dynamic !== "boolean" ||
      (cosmetic !== null && !account.cosmetics.includes(cosmetic)) ||
      !Array.isArray(featured) ||
      featured.length > 3 ||
      new Set(featured).size !== featured.length ||
      !featured.every((name) => account.badges.some((b) => b.badge === name))
    )
      return fail(res, "Choose unlocked rewards only.");
    await prisma.$executeRaw`update community_profiles set dynamic=${dynamic},cosmetic=${cosmetic},featured=ARRAY(select jsonb_array_elements_text(${JSON.stringify(featured)}::jsonb)) where user_id=${id}::uuid`;
    return ok(res, true);
  }),
);

// Share only the room-wide launch threshold. Individual permissions are always read afresh.
let readiness: { expires: number; value: Promise<boolean> } | undefined;
async function enabled() {
  if (
    process.env.ELITE_LOUNGE_ENABLED !== "true" ||
    process.env.ELITE_REVIEWED !== "true" ||
    !process.env.ELITE_MODERATORS?.split(",").some(uuid)
  )
    return false;
  if (!readiness || readiness.expires <= Date.now()) {
    readiness = {
      expires: Date.now() + 15000,
      value: activeCohort().catch((err) => {
        readiness = undefined;
        throw err;
      }),
    };
  }
  return readiness.value;
}
async function activeCohort() {
  const people = await prisma.$queryRaw<
    Awaited<ReturnType<typeof record>>[]
  >`select p.*,u.created_at,true verified,false suspended from community_profiles p join app_users u on u.id=p.user_id
 where not p.blocked and u.email_verified_at is not null and u.last_login_at>now()-interval '30 days' and p.xp>=${rules.levels[rules.lounge.level - 1][0]}
 and not exists(select from lounge_actions where target=u.id and action in ('ban','suspend') and (until_at is null or until_at>now()))`;
  const qualified = people.map(eligibility).filter((a) => a.qualified);
  return qualified.length >= rules.lounge.minimumActive && qualified.some((a) => a.moderator);
}
async function access(id: string) {
  const p = await record(id);
  return p ? eligibility(p) : null;
}
community.get(
  "/access",
  asyncHandler(async (req, res) => ok(res, { enabled: await enabled(), ...(await access(req.user!.id)) })),
);
const room = Router();
community.use("/lounge", room);
room.use(requireLounge);
function requireLounge(req: Request, res: import("express").Response, next: import("express").NextFunction) {
  Promise.all([enabled(), access(req.user!.id)])
    .then(([active, a]) => {
      if (!active || !a?.qualified) {
        fail(res, "Lounge access unavailable", 403);
        return;
      }
      res.locals.access = a;
      next();
    })
    .catch(next);
}
// Invalidation only. No private payload can leak through the public discussion fanout.
room.get(
  "/events",
  asyncHandler(async (req, res) => {
    const token = req.cookies?.[SESSION_COOKIE_NAME];
    if (!token) return fail(res, "Session required", 401);
    res.set({ "Content-Type": "text/event-stream", "X-Accel-Buffering": "no", "Cache-Control": "no-store" });
    res.flushHeaders();
    let version = "",
      closed = false;
    let muted: boolean | undefined;
    let timer: ReturnType<typeof setTimeout>;
    res.on("close", () => {
      closed = true;
      clearTimeout(timer);
    });
    async function tick() {
      try {
        const user = await verifySessionToken(token);
        const permissions =
          user && user.id === req.user!.id && (await enabled()) ? await access(user.id) : null;
        if (!permissions?.qualified) {
          res.write("event: revoked\ndata: denied\n\n");
          res.end();
          return;
        }
        const [v] = await prisma.$queryRaw<
          { stamp: string }[]
        >`select concat((select max(sent) from lounge_messages),'/',(select max(created_at) from lounge_actions)) stamp`;
        if (closed) return;
        const change = permissions.muted === muted ? "" : `event: muted\ndata: ${permissions.muted}\n\n`;
        muted = permissions.muted;
        res.write(change + (v.stamp === version ? ": alive\n\n" : "data: refresh\n\n"));
        version = v.stamp;
        timer = setTimeout(tick, 4000);
      } catch {
        res.end();
      }
    }
    await tick();
  }),
);
function visible(id: string) {
  return Prisma.sql`not m.removed and not exists(select from lounge_actions a where
 (a.actor=${id}::uuid and a.target=m.author and a.action in ('mute','block') or a.actor=m.author and a.target=${id}::uuid and a.action='block')
 and (a.until_at is null or a.until_at>now()))`;
}
room.get(
  "/messages",
  asyncHandler(async (req, res) => {
    const id = req.user!.id,
      before = req.query.before;
    if (before && !uuid(before)) return fail(res, "Invalid cursor");
    const rows = await prisma.$queryRaw<
      { owner: string; handle: string }[]
    >`select m.id,m.body,m.sent,m.reply,m.author as owner,'' as handle,m.author=${id}::uuid as me from lounge_messages m
 where ${visible(id)} ${before ? Prisma.sql`and (m.sent,m.id)<(select sent,id from lounge_messages where id=${before}::uuid)` : Prisma.empty}
 order by m.sent desc,m.id desc limit 31`;
    return ok(res, await attach(rows));
  }),
);
export function clean(text: unknown) {
  if (typeof text !== "string") return "";
  const value = text.normalize("NFKC").trim().replace(/\s+/g, " ");
  return value.length <= 500 && !/[<>\p{Cc}\p{Cf}]|https?:|www\.|\w+\.\p{L}{2,}\b|\w+:\/\//iu.test(value)
    ? value
    : "";
}
room.post(
  "/messages",
  writes,
  asyncHandler(async (req, res) => {
    const id = req.user!.id,
      body = clean(req.body?.body),
      reply = req.body?.reply ?? null;
    if (res.locals.access.muted) return fail(res, "Muted", 403);
    if (!body || (reply !== null && !uuid(reply)))
      return fail(res, "Use plain text without links, up to 500 characters.");
    const sent = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`select user_id from community_profiles where user_id=${id}::uuid for update`;
      return tx.$executeRaw`insert into lounge_messages(author,body,reply)
 select ${id}::uuid,${body},${reply}::uuid where (${reply}::uuid is null or exists(select from lounge_messages m where m.id=${reply}::uuid and ${visible(id)}))
 and not exists(select from lounge_messages where author=${id}::uuid and (sent>now()-interval '2 seconds' or (sent>now()-interval '10 minutes' and lower(body)=lower(${body}))))
 and (select count(*) from lounge_messages where author=${id}::uuid and sent>now()-interval '1 minute')<12`;
    });
    return sent ? ok(res, true, 201) : fail(res, "Wait before sending again, or check your reply.", 429);
  }),
);
room.get(
  "/reports",
  asyncHandler(async (_req, res) => {
    if (!res.locals.access.moderator) return fail(res, "Forbidden", 403);
    return ok(
      res,
      await prisma.$queryRaw`select a.message,a.reason,m.body,m.removed from lounge_actions a join lounge_messages m on a.message=m.id where a.action='report' order by a.created_at desc limit 100`,
    );
  }),
);
room.post(
  "/actions",
  writes,
  asyncHandler(async (req, res) => {
    const id = req.user!.id,
      { action, message } = req.body ?? {},
      reason = clean(req.body?.reason);
    const personal = ["report", "mute", "block"].includes(action);
    if (
      !personal &&
      (!res.locals.access.moderator || !["remove", "silence", "suspend", "ban"].includes(action))
    )
      return fail(res, "Forbidden", 403);
    if (!uuid(message) || !reason) return fail(res, "Message and reason required.");
    const done = await prisma.$transaction(async (tx) => {
      const result =
        await tx.$executeRaw`insert into lounge_actions(actor,target,message,action,reason,until_at)
 select ${id}::uuid,m.author,m.id,${action},${reason},case when ${action} in ('mute','silence') then now()+interval '1 hour' when ${action}='suspend' then now()+interval '24 hours' end
 from lounge_messages m where m.id=${message}::uuid and m.author<>${id}::uuid and ${personal ? visible(id) : Prisma.sql`true`}`;
      if (result && action === "remove")
        await tx.$executeRaw`update lounge_messages set removed=true where id=${message}::uuid`;
      return result;
    });
    return done ? ok(res, true) : fail(res, "Message unavailable", 404);
  }),
);
