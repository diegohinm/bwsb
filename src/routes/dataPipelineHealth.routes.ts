import { Router } from "express";

import { asyncHandler, ok } from "../lib/response.js";
import { sharedResult } from "../lib/sharedResult.js";
import { requireInternalOrAdmin } from "../middleware/requireInternalOrAdmin.js";
import { readDataPipelineHealth } from "../services/ingestion/dataPipelineHealth.service.js";

/**
 * GET /api/internal/data-pipeline/health — OPERATOR ONLY (x-admin-secret or an
 * admin session; see middleware/requireInternalOrAdmin). Database reads only,
 * shared for 10 s so a dashboard of operators costs one set of queries.
 */
export const dataPipelineHealthRouter = Router();

const readShared = sharedResult(() => readDataPipelineHealth(), 10_000);

dataPipelineHealthRouter.get(
  "/internal/data-pipeline/health",
  requireInternalOrAdmin,
  asyncHandler(async (_req, res) => ok(res, await readShared())),
);
