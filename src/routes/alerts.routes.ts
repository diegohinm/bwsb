import { Router } from "express";

import { ok, fail, asyncHandler } from "../lib/response.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { requireAdmin } from "../middleware/requireAdmin.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { alertsRepository } from "../repositories/alerts.repository.js";
import { generateAndPersistAlerts } from "../services/alerts/alertEngine.service.js";
import { DEMO_USER_ID } from "../types/domain.js";
import { requireCompleteRedditAnalytics } from "../services/social/redditContentPresentation.service.js";

export const alertsRouter = Router();

// Running the alert engine scans and WRITES the alerts table: signed-in users
// only (the Alerts page is behind login), and throttled per IP.
const generateLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, key: "alerts-generate" });

/** GET /api/alerts — evidence-based alerts, most recent first. */
alertsRouter.get(
  "/alerts",
  requireCompleteRedditAnalytics,
  asyncHandler(async (_req, res) => ok(res, await alertsRepository.list())),
);

/** POST /api/alerts/generate — run the alert engine and persist candidates. */
alertsRouter.post(
  "/alerts/generate",
  requireAuth,
  generateLimiter,
  asyncHandler(async (_req, res) => {
    const inserted = await generateAndPersistAlerts();
    return ok(res, { generated: inserted.length, alerts: inserted }, 201);
  }),
);

/** GET /api/alert-rules — demo user's alert rules (read-only demo data). */
alertsRouter.get(
  "/alert-rules",
  asyncHandler(async (_req, res) => ok(res, await alertsRepository.listRules(DEMO_USER_ID))),
);

/**
 * POST /api/alert-rules — create an alert rule for the DEMO user.
 *
 * Admin only (x-admin-secret, fails closed): it writes rows owned by the shared
 * demo account, which no visitor owns. A user's own rules are /api/my-alerts.
 */
alertsRouter.post(
  "/alert-rules",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = req.body ?? {};
    if (!body.rule_type) return fail(res, "rule_type is required");
    const rows = await alertsRepository.insertRule({
      user_id: DEMO_USER_ID,
      name: body.name ?? "Untitled rule",
      rule_type: body.rule_type,
      ticker: body.ticker ?? null,
      params: body.params ?? {},
    });
    return ok(res, rows[0], 201);
  }),
);
