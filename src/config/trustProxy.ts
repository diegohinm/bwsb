import { env, isProduction } from "./env.js";

/**
 * The Express `trust proxy` value: a HOP COUNT, never `true`.
 *
 * On Render the API sits behind Render's proxy, which appends the address it
 * saw to X-Forwarded-For. Trusting exactly that one hop makes `req.ip` the
 * right-most entry the proxy wrote — the real client — while anything a client
 * puts in X-Forwarded-For itself lands further left and is ignored. `true`
 * would trust the left-most, client-written entry: IP spoofing, and a fresh
 * rate-limit bucket per request.
 *
 * It also makes `req.secure` true behind TLS termination, which Express needs
 * before it will send a Secure cookie.
 *
 * TRUST_PROXY_HOPS overrides the default if the hop count is ever different
 * (e.g. a CDN added in front of Render). 0 disables proxy trust.
 */
export function resolveTrustProxy(
  hops: number | undefined,
  production: boolean,
): number | false {
  const effective = hops ?? (production ? 1 : 0);
  return effective > 0 ? effective : false;
}

export const trustProxy: number | false = resolveTrustProxy(env.TRUST_PROXY_HOPS, isProduction);
