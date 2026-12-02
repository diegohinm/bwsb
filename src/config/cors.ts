import type { CorsOptions } from "cors";

import { env } from "./env.js";

/**
 * The API's CORS policy: the frontend origin only, with cookies allowed.
 *
 * Its own module so tests can exercise the exact options server.ts installs
 * (importing server.ts would start listening).
 */
export const corsOptions: CorsOptions = {
  origin: env.FRONTEND_ORIGIN,
  credentials: true,
};
