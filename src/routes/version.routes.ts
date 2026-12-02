import { Router, type Request, type Response } from "express";

import { getBuildInfo, type BuildInfo } from "../lib/buildInfo.js";

/**
 * GET /version — which build of bwsb is answering.
 *
 *   { "application": "bwsb", "version": "1.0.15", "commit": "abc1234",
 *     "buildDate": "2026-12-02T18:00:00Z" }
 *
 * Public and unauthenticated, like /health, and just as cheap: no database, no
 * provider, only the metadata written at build time. The frontend logs it in
 * the browser console at startup.
 *
 * Never cached: a stale answer after a deploy would report the PREVIOUS build,
 * which is exactly the question this endpoint exists to settle.
 *
 * Plain JSON, not the `{ data }` envelope of /api: the shape is a fixed public
 * contract.
 */
export function createVersionRouter(getInfo: () => BuildInfo = getBuildInfo): Router {
  const router = Router();
  router.get("/version", (_req: Request, res: Response) => {
    const info = getInfo();
    res.set({
      "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
      Pragma: "no-cache",
      Expires: "0",
    });
    // Field by field: only these four are public.
    res.json({
      application: info.application,
      version: info.version,
      commit: info.commit,
      buildDate: info.buildDate,
    });
  });
  return router;
}

export const versionRouter = createVersionRouter();
