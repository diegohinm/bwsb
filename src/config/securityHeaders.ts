import type { HelmetOptions } from "helmet";

/**
 * Helmet configuration for a JSON API.
 *
 * Helmet's defaults stay (HSTS, nosniff, X-Frame-Options, Referrer-Policy,
 * Cross-Origin-Resource-Policy: same-origin, no X-Powered-By, …). Only the
 * Content-Security-Policy changes: its default is written for HTML pages and
 * allows same-origin scripts, styles and images. This API serves no documents,
 * so nothing may load from — or frame — a response at all.
 */
export const helmetOptions: HelmetOptions = {
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'none'"],
      formAction: ["'none'"],
    },
  },
};
