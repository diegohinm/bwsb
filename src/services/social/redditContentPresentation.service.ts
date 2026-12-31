import type { RequestHandler } from "express";

import {
  CONTENT_PROVENANCES,
  getRedditContentPolicy,
  isContentProvenance,
  mostRestrictive,
  permits,
  type ContentProvenance,
  type DisplayMode,
  type RedditContentPolicy,
} from "../../config/redditContentPolicy.js";
import { canonicalRedditUrl } from "./redditPermalink.js";
import type {
  PublicSocialItem,
  PublicSubredditPulseResponse,
  PublicTickerSocialFeedResponse,
  SocialPostItem,
  SubredditPulseResponse,
  TickerSocialFeedResponse,
} from "./socialData.types.js";

/**
 * THE ONE PLACE THAT DECIDES WHAT OF A REDDIT POST OR COMMENT LEAVES THE API.
 *
 * Every public serializer that carries Reddit-derived content calls into here.
 * The frontend truncating text is not enforcement — anything in a response is
 * readable in the network tab — so the decision is made before the DTO exists:
 *
 *   DISABLED       the item is not returned at all
 *   METADATA_ONLY  identity, time, score, tickers, sentiment, link; NO text
 *   PREVIEW        the above plus a bounded excerpt and a bounded title
 *   FULL           complete text, only when explicitly authorized
 *
 * The mode for an item is the most restrictive of the global mode and every
 * provider its stored copy came from (config/redditContentPolicy.ts). A record
 * seen by two providers is never upgraded to the more permissive one, and an
 * item whose provenance is missing or unknown is DISABLED.
 *
 * Nothing here reads the database except `redditAnalyticsPermission`, and
 * nothing here can make a provider request: a "Read on Reddit" link is a URL
 * handed to the browser, never a fetch.
 */

export type ProvenanceInput = string | null | undefined | readonly (string | null | undefined)[];

function provenances(input: ProvenanceInput): string[] {
  const list = Array.isArray(input) ? input : [input];
  return (list as (string | null | undefined)[]).filter((p): p is string => typeof p === "string" && p.length > 0);
}

/**
 * The effective display mode for content stored from these providers.
 *
 * With enforcement off (development only — refused in production at boot) the
 * global mode applies to every provider; the global mode is still the ceiling.
 */
export function displayModeFor(input: ProvenanceInput, policy: RedditContentPolicy = getRedditContentPolicy()): DisplayMode {
  if (!policy.enforcement) return policy.displayMode;
  const list = provenances(input);
  if (list.length === 0 || !list.every(isContentProvenance)) return "disabled";
  const mode = mostRestrictive(
    policy.displayMode,
    ...list.map((p) => policy.providers[p as ContentProvenance].displayMode),
  );
  return mode === "full" && !policy.fullDisplayEnabled ? "preview" : mode;
}

/** The shortest preview limit that applies. */
export function previewLengthFor(input: ProvenanceInput, policy: RedditContentPolicy = getRedditContentPolicy()): number {
  const list = provenances(input).filter(isContentProvenance);
  return Math.min(policy.previewMaxLength, ...list.map((p) => policy.providers[p].previewMaxLength));
}

/** May a real Reddit username be shown for content from these providers? */
export function usernamesAllowedFor(input: ProvenanceInput, policy: RedditContentPolicy = getRedditContentPolicy()): boolean {
  if (!permits(displayModeFor(input, policy), "metadata_only")) return false;
  if (!policy.enforcement) return true;
  const list = provenances(input);
  return list.length > 0 && list.every((p) => isContentProvenance(p) && policy.providers[p].usernames);
}

/** May derived statistics be published from content stored by these providers? */
export function analyticsAllowedFor(input: ProvenanceInput, policy: RedditContentPolicy = getRedditContentPolicy()): boolean {
  if (!policy.analyticsEnabled) return false;
  if (!policy.enforcement) return true;
  // Fails closed like the display mode: a row whose provenance is unknown is not
  // a row anybody granted analytics for.
  const list = provenances(input);
  return list.length > 0 && list.every((p) => isContentProvenance(p) && policy.providers[p].analytics);
}

/**
 * Provenances whose items are shown at `needed` or above — for SQL filters, so
 * a search matches only text the reader would actually see. Never null: an
 * empty list (`provider IN ()`) matches nothing, which is the point.
 */
export function provenancesPermitting(needed: DisplayMode, policy: RedditContentPolicy = getRedditContentPolicy()): string[] {
  return CONTENT_PROVENANCES.filter((p) => permits(displayModeFor(p, policy), needed));
}

/** Provenances whose items may carry derived badges (tickers, sentiment). */
export function provenancesWithAnalytics(policy: RedditContentPolicy = getRedditContentPolicy()): string[] {
  return CONTENT_PROVENANCES.filter((p) => analyticsAllowedFor(p, policy));
}

// ── Preview generation ───────────────────────────────────────────────────────

/** Reddit's own markers for content its author or a moderator removed. */
const DELETION_MARKERS = /^\s*\[\s*(deleted|removed|removed by reddit|deleted by user)\s*\]\s*$/i;

export function isDeletedText(text: string | null | undefined): boolean {
  return typeof text === "string" && DELETION_MARKERS.test(text);
}

/**
 * A short body is excerpted to at most this share of itself, so showing "a
 * preview" never means reproducing the whole comment.
 */
export const SHORT_CONTENT_RATIO = 0.5;
/** Below this many characters an excerpt says nothing: the item goes metadata-only. */
export const MIN_EXCERPT_GRAPHEMES = 12;
const ELLIPSIS = "…";

const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

function graphemes(text: string): string[] {
  return Array.from(segmenter.segment(text), (s) => s.segment);
}

const ENTITIES: Record<string, string> = {
  "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": "\"", "&#39;": "'", "&#x27;": "'", "&nbsp;": " ", "&#x200b;": "",
};

/**
 * Plain readable text from a stored body: entities decoded, HTML tags and
 * Markdown syntax dropped, invisible and direction-overriding characters
 * removed, whitespace collapsed. The result is TEXT — the client renders it as
 * text (React escapes it), so no markup survives in any form that could execute
 * or restyle the page. ZWJ (U+200D) is kept: it is part of emoji sequences.
 */
export function normalizeForPreview(text: string): string {
  return text
    .replace(/&(amp|lt|gt|quot|#39|#x27|nbsp|#x200b);/gi, (m) => ENTITIES[m.toLowerCase()] ?? m)
    .replace(/<[^>]*>/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/>!|!</g, "")
    .replace(/^\s{0,3}(#{1,6}|>+|[-*+]\s)\s*/gm, "")
    .replace(/(\*\*|__|~~|`+)/g, "")
    // eslint-disable-next-line no-control-regex -- removing control characters is the point
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B\u200C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export type Preview = {
  text: string | null;
  isTruncated: boolean;
  /** Why there is no text: nothing stored, removed on Reddit, or too short to excerpt. */
  omitted: null | "empty" | "deleted" | "short_content";
};

/**
 * A bounded, grapheme-safe excerpt — never more than `maxLength` user-perceived
 * characters including the ellipsis, never splitting an emoji or a combining
 * sequence, cut at a word boundary where one is reasonably close.
 *
 * `short` decides what happens when the whole text would fit: "excerpt" (bodies)
 * shows at most half of it, or nothing when that half is too short to mean
 * anything; "whole" (titles, which are a post's label) shows it. The text is
 * never invented, padded or summarized — every character returned was stored.
 */
export function generatePreview(
  input: string | null | undefined,
  options: { maxLength: number; short: "excerpt" | "whole" },
): Preview {
  if (input === null || input === undefined) return { text: null, isTruncated: false, omitted: "empty" };
  if (isDeletedText(input)) return { text: null, isTruncated: false, omitted: "deleted" };
  const normalized = normalizeForPreview(input);
  if (normalized.length === 0) return { text: null, isTruncated: false, omitted: "empty" };

  const chars = graphemes(normalized);
  let limit = options.maxLength;
  if (chars.length <= options.maxLength) {
    if (options.short === "whole") return { text: normalized, isTruncated: false, omitted: null };
    limit = Math.floor(chars.length * SHORT_CONTENT_RATIO);
    if (limit < MIN_EXCERPT_GRAPHEMES) return { text: null, isTruncated: false, omitted: "short_content" };
  }

  // Room for the ellipsis inside the limit.
  const room = Math.max(1, limit - 1);
  let cut = chars.slice(0, room);
  // Prefer the last word boundary, unless it would throw away most of the room.
  const lastSpace = cut.lastIndexOf(" ");
  if (lastSpace >= Math.floor(room * 0.6)) cut = cut.slice(0, lastSpace);
  const text = cut.join("").replace(/[\s.,;:!?\-–—]+$/u, "");
  if (graphemes(text).length < Math.min(MIN_EXCERPT_GRAPHEMES, room)) {
    return { text: null, isTruncated: false, omitted: "short_content" };
  }
  return { text: `${text}${ELLIPSIS}`, isTruncated: true, omitted: null };
}

// ── Links ────────────────────────────────────────────────────────────────────

/**
 * A link to the original on Reddit, or null.
 *
 * Only an https URL on a Reddit host survives — canonicalRedditUrl already
 * refuses every other host and scheme (javascript:, data:, an article the post
 * links out to); this re-parses its result so nothing with credentials,
 * whitespace or control characters can reach an href. Never constructed from a
 * title or a guess, and null when REDDIT_CONTENT_EXTERNAL_LINK=false.
 */
export function safeRedditLink(raw: string | null | undefined, policy: RedditContentPolicy = getRedditContentPolicy()): string | null {
  if (!policy.externalLinks) return null;
  const canonical = canonicalRedditUrl(raw);
  if (!canonical) return null;
  let parsed: URL;
  try {
    parsed = new URL(canonical);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (!(host === "reddit.com" || host.endsWith(".reddit.com") || host === "i.redd.it" || host === "v.redd.it")) return null;
  const href = parsed.toString();
  // eslint-disable-next-line no-control-regex -- refusing control characters is the point
  return /[\s\u0000-\u001F\u007F]/.test(href) ? null : href;
}

// ── Item presentation ────────────────────────────────────────────────────────

export type ContentKind = "post" | "comment";

export type PresentableContent = {
  kind: ContentKind;
  provenance: ProvenanceInput;
  title?: string | null;
  body?: string | null;
  authorHandle?: string | null;
};

export type PresentedContent = {
  displayMode: Exclude<DisplayMode, "disabled">;
  /** Post title per policy; null in METADATA_ONLY and for comments. */
  title: string | null;
  /** The excerpt; null in METADATA_ONLY, for removed content, or when too short. */
  preview: string | null;
  isTruncated: boolean;
  previewOmitted: Preview["omitted"];
  /** Complete text — present ONLY in an authorized FULL mode. */
  body?: string;
  /** Pseudonymous handle; "[deleted]" content shows none. */
  authorHandle: string | null;
  deleted: boolean;
};

/**
 * Decide what of one item may be shown. Null means "do not return this item".
 *
 * The caller builds its DTO from THIS result and the item's own metadata — it
 * never copies a stored body, title or raw record into a public object.
 */
export function presentContent(
  item: PresentableContent,
  policy: RedditContentPolicy = getRedditContentPolicy(),
): PresentedContent | null {
  const mode = displayModeFor(item.provenance, policy);
  if (mode === "disabled") return null;
  const deleted = isDeletedText(item.body) || (item.kind === "post" && isDeletedText(item.title));
  const base = {
    displayMode: mode,
    isTruncated: false,
    deleted,
    authorHandle: deleted ? null : (item.authorHandle ?? null),
  };
  if (mode === "metadata_only" || deleted) {
    return { ...base, title: null, preview: null, previewOmitted: deleted ? "deleted" : null };
  }

  const maxLength = previewLengthFor(item.provenance, policy);
  const title = item.kind === "post" ? generatePreview(item.title, { maxLength, short: "whole" }).text : null;
  if (mode === "full") {
    const body = item.body ? normalizeForPreview(item.body) : "";
    return {
      ...base,
      title: item.kind === "post" ? (item.title ? normalizeForPreview(item.title) : null) : null,
      preview: body || null,
      previewOmitted: body ? null : "empty",
      ...(body ? { body } : {}),
    };
  }
  const preview = generatePreview(item.body, { maxLength, short: "excerpt" });
  return { ...base, title, preview: preview.text, isTruncated: preview.isTruncated, previewOmitted: preview.omitted };
}

/** Field names that must never appear in a public response below FULL. */
export const RAW_CONTENT_KEYS = ["body", "fullBody", "rawText", "selftext", "originalContent", "rawProviderResponse", "raw_data", "rawData"] as const;

/** Every path in `value` whose key is a raw-content field. For tests and diagnostics. */
export function findRawContentKeys(value: unknown, path = "$"): string[] {
  if (value === null || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.flatMap((v, i) => findRawContentKeys(v, `${path}[${i}]`));
  const out: string[] = [];
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if ((RAW_CONTENT_KEYS as readonly string[]).includes(key)) out.push(`${path}.${key}`);
    out.push(...findRawContentKeys(child, `${path}.${key}`));
  }
  return out;
}

// ── Public availability ──────────────────────────────────────────────────────

/** The machine-readable reason a Reddit surface is off, for the client's notice. */
export type RedditUnavailableReason = "reddit_content_disabled" | "reddit_analytics_disabled";

/**
 * HTTP 451 (RFC 7725), not 503: nothing is broken and retrying will not help —
 * the content is withheld until its use is authorized. `no-store` so enabling
 * it later is not hidden behind a cached refusal.
 */
export function sendRedditUnavailable(
  res: Parameters<RequestHandler>[1],
  reason: RedditUnavailableReason,
  detail?: string,
): void {
  res.setHeader("Cache-Control", "no-store");
  res.status(451).json({
    error:
      reason === "reddit_analytics_disabled"
        ? "Reddit analytics are not enabled in this deployment."
        : "Reddit content is not enabled in this deployment.",
    reason,
    ...(detail ? { detail } : {}),
  });
}

/** Guard for routes whose whole purpose is showing Reddit content. */
export const requireRedditContent: RequestHandler = (_req, res, next) => {
  const policy = getRedditContentPolicy();
  if (policy.displayMode === "disabled") {
    sendRedditUnavailable(res, "reddit_content_disabled", "REDDIT_CONTENT_DISPLAY_MODE=disabled");
    return;
  }
  res.setHeader("X-Reddit-Content-Policy", policy.version);
  next();
};

export type AnalyticsPermission = {
  /** Statistics may be published: analytics are on and at least one provenance is permitted. */
  allowed: boolean;
  /**
   * EVERY provenance present in the stored corpus is permitted, so nothing is
   * excluded anywhere. Only the strict guard (`requireCompleteRedditAnalytics`)
   * needs this; record-level surfaces exclude and report instead.
   */
  complete: boolean;
  reason: string | null;
  /** Provenances present in the stored corpus (inside the raw-retention window, and every Banbet). */
  provenances: string[];
  /** Provenances whose records statistics are computed from. */
  permitted: string[];
  /** Stored provenances whose records are excluded from every statistic. */
  excluded: string[];
};

type CorpusReader = (sinceDays: number) => Promise<(string | null)[]>;

let corpusCache: { at: number; version: string; value: AnalyticsPermission } | null = null;
const CORPUS_TTL_MS = 60_000;

/**
 * May derived Reddit statistics be published right now, and from which records?
 *
 * ELIGIBILITY IS PER RECORD. A statistic is computed only from records whose
 * provenance is permitted analytics; the rest are excluded and the exclusion is
 * reported as incomplete coverage. So a handful of rows from a provider that is
 * not permitted no longer withholds every statistic: it is simply not counted.
 * Publication needs analytics on and at least one permitted provenance.
 *
 * `complete` says whether the stored corpus (inside the raw-retention window,
 * and every Banbet) holds ONLY permitted provenances. It matters to surfaces
 * whose stored statistics carry no per-record provenance and so cannot exclude
 * anything (see requireCompleteRedditAnalytics). A row with no provenance is
 * never permitted. Cached for a minute per policy version — one small DISTINCT
 * query — and fails closed, uncached, when the corpus cannot be read.
 */
export async function redditAnalyticsPermission(
  readCorpus: CorpusReader = corpusReader,
  policy: RedditContentPolicy = getRedditContentPolicy(),
  now: () => number = Date.now,
): Promise<AnalyticsPermission> {
  const closed = (reason: string): AnalyticsPermission =>
    ({ allowed: false, complete: false, reason, provenances: [], permitted: [], excluded: [] });
  if (!policy.analyticsEnabled) return closed("REDDIT_ANALYTICS_ENABLED=false");
  const permitted = provenancesWithAnalytics(policy);
  if (permitted.length === 0) return closed("no provider is permitted analytics (<PROVIDER>_ANALYTICS_ENABLED)");
  if (corpusCache && corpusCache.version === policy.version && now() - corpusCache.at < CORPUS_TTL_MS) {
    return corpusCache.value;
  }
  let stored: (string | null)[];
  try {
    stored = await readCorpus(policy.retentionDays);
  } catch {
    // Fail closed, and do not cache: the next request checks again.
    return closed("analytics permission could not be verified");
  }
  const labels = [...new Set(stored.map((p) => p ?? "<none>"))].sort();
  const excluded = policy.enforcement
    ? labels.filter((p) => !isContentProvenance(p) || !analyticsAllowedFor(p, policy))
    : [];
  const value: AnalyticsPermission = {
    allowed: true,
    complete: excluded.length === 0,
    reason: excluded.length === 0 ? null : `records excluded from statistics (analytics not permitted): ${excluded.join(", ")}`,
    provenances: labels,
    permitted,
    excluded,
  };
  corpusCache = { at: now(), version: policy.version, value };
  return value;
}

/** Tests only. */
export function resetAnalyticsPermissionCache(): void {
  corpusCache = null;
}

let corpusReader: CorpusReader = readStoredProvenances;

/** Tests only: what the stored corpus contains, without a database. `undefined` restores the real reader. */
export function setAnalyticsCorpusReaderForTests(reader: CorpusReader | undefined): void {
  corpusReader = reader ?? readStoredProvenances;
  corpusCache = null;
}

async function readStoredProvenances(sinceDays: number): Promise<(string | null)[]> {
  // Imported lazily so the pure parts of this module load without a database.
  const { prisma } = await import("../../lib/prisma.js");
  const rows = await prisma.$queryRaw<{ provider: string | null }[]>`
    SELECT DISTINCT provider FROM social_posts
      WHERE COALESCE(posted_at, fetched_at) >= now() - make_interval(days => ${sinceDays}::int)
    UNION
    SELECT DISTINCT provider FROM social_comments
      WHERE COALESCE(posted_at, fetched_at) >= now() - make_interval(days => ${sinceDays}::int)
    UNION
    SELECT DISTINCT provider FROM wsb_banbets`;
  return rows.map((r) => r.provider);
}

function analyticsGuard(requireComplete: boolean): RequestHandler {
  return (_req, res, next) => {
    redditAnalyticsPermission()
      .then((permission) => {
        if (!permission.allowed) {
          sendRedditUnavailable(res, "reddit_analytics_disabled", permission.reason ?? undefined);
          return;
        }
        if (requireComplete && !permission.complete) {
          sendRedditUnavailable(res, "reddit_analytics_disabled", permission.reason ?? undefined);
          return;
        }
        res.setHeader("X-Reddit-Content-Policy", getRedditContentPolicy().version);
        next();
      })
      .catch(next);
  };
}

/**
 * Guard for routes that publish statistics derived from Reddit content and
 * compute them from PERMITTED RECORDS ONLY (record-level provenance filters,
 * or worker snapshots stamped with the provenances they counted).
 */
export const requireRedditAnalytics: RequestHandler = analyticsGuard(false);

/**
 * Guard for routes whose stored statistics carry NO per-record provenance (the
 * legacy signal, trend, screener, alert and bet-extraction tables), so nothing
 * can be excluded from them: published only while the whole stored corpus is
 * permitted. Fails closed exactly as the per-record guard does.
 */
export const requireCompleteRedditAnalytics: RequestHandler = analyticsGuard(true);

// ── Analytics eligibility, per record ───────────────────────────────────────

/** Stored provenances that may feed a statistic, for SQL filters. Never null: empty matches nothing. */
export function analyticsEligibleProvenances(policy: RedditContentPolicy = getRedditContentPolicy()): string[] {
  return provenancesWithAnalytics(policy);
}

/**
 * Is a worker-computed statistic, stamped with the provenances it counted
 * ("arctic_shift", "arctic_shift+pullpush", or comma-joined), publishable now?
 * Every provenance on the stamp must be permitted, so a snapshot computed
 * before a provider lost its permission (or by a worker with a different
 * policy) is not served. No stamp, no publication.
 */
export function stampPermitsAnalytics(
  stamp: string | null | undefined,
  policy: RedditContentPolicy = getRedditContentPolicy(),
): boolean {
  if (!stamp) return false;
  const list = stamp.split(/[+,]/).map((p) => p.trim()).filter(Boolean);
  return list.length > 0 && analyticsAllowedFor(list, policy);
}

/** The stamp for a set of counted provenances: sorted, de-duplicated, "+"-joined; null when none. */
export function provenanceStamp(provenances: Iterable<string | null | undefined>): string | null {
  const list = [...new Set([...provenances].filter((p): p is string => typeof p === "string" && p.trim() !== ""))].sort();
  return list.length > 0 ? list.join("+") : null;
}

/** Records excluded from a statistic, for its coverage note. */
export type AnalyticsExclusion = { items: number; provenances: string[] };

/**
 * Split records by whether their provenance may feed a statistic. Pure. The
 * worker uses it before aggregating; `excluded` is what the snapshot reports.
 */
export function partitionByAnalytics<T>(
  items: readonly T[],
  provenanceOf: (item: T) => ProvenanceInput,
  policy: RedditContentPolicy = getRedditContentPolicy(),
): { eligible: T[]; excluded: AnalyticsExclusion } {
  const eligible: T[] = [];
  const excludedProvenances = new Set<string>();
  let excludedItems = 0;
  for (const item of items) {
    const p = provenanceOf(item);
    if (analyticsAllowedFor(p, policy)) {
      eligible.push(item);
      continue;
    }
    excludedItems += 1;
    const labels = provenances(p);
    if (labels.length === 0) excludedProvenances.add("<none>");
    for (const label of labels) if (!analyticsAllowedFor(label, policy)) excludedProvenances.add(label);
  }
  return { eligible, excluded: { items: excludedItems, provenances: [...excludedProvenances].sort() } };
}

/**
 * May this process COMPUTE Reddit-derived statistics? Processing and publication
 * are authorized separately: the worker's own policy authorizes processing, the
 * API's authorizes publication, and the API never publishes a snapshot whose
 * stamp it does not permit (stampPermitsAnalytics).
 */
export function analyticsProcessingEnabled(policy: RedditContentPolicy = getRedditContentPolicy()): boolean {
  return policy.analyticsEnabled && provenancesWithAnalytics(policy).length > 0;
}

/** The run metadata a statistics job records when its policy does not authorize processing. */
export function analyticsProcessingSkipped(): { status: "success_without_change"; reason: string } {
  return {
    status: "success_without_change",
    reason: "Reddit analytics processing is not enabled in this process's content policy; previous snapshots kept.",
  };
}

// ── Social items (Pulse, ticker social feed) ─────────────────────────────────

/**
 * A stored social item as the public may see it, or null (not returned).
 *
 * Built field by field: no spread of the stored item, so a field added to
 * SocialPostItem later (or a raw payload riding along) cannot reach a response
 * by default.
 */
export function presentSocialItem(
  item: SocialPostItem,
  policy: RedditContentPolicy = getRedditContentPolicy(),
): PublicSocialItem | null {
  const kind: ContentKind = item.type === "comment" ? "comment" : "post";
  const shown = presentContent(
    { kind, provenance: item.provider, title: item.title, body: item.text, authorHandle: item.authorHash ?? null },
    policy,
  );
  if (!shown) return null;
  const derived = analyticsAllowedFor(item.provider, policy);
  return {
    id: item.id,
    provider: item.provider,
    source: item.source,
    subreddit: item.subreddit,
    type: item.type,
    displayMode: shown.displayMode,
    title: shown.title,
    preview: shown.preview,
    isTruncated: shown.isTruncated,
    previewOmitted: shown.previewOmitted,
    ...(shown.body !== undefined ? { body: shown.body } : {}),
    url: safeRedditLink(item.url, policy),
    authorHash: shown.authorHandle,
    ...(item.score !== undefined ? { score: item.score } : {}),
    ...(item.numComments !== undefined ? { numComments: item.numComments } : {}),
    createdAt: item.createdAt,
    tickers: derived ? [...item.tickers] : [],
    sentiment: derived ? item.sentiment : null,
    stance: derived ? item.stance : null,
    confidence: derived ? item.confidence : null,
    isScreenshot: item.isScreenshot,
    ...(item.flair ? { flair: item.flair } : {}),
  };
}

/**
 * The item as a SEARCH may see it: title only where titles are displayed, body
 * only under FULL. Searching text the reader cannot see would let repeated
 * queries reconstruct it.
 */
export function searchableSocialItem(
  item: SocialPostItem,
  policy: RedditContentPolicy = getRedditContentPolicy(),
): SocialPostItem {
  const mode = displayModeFor(item.provider, policy);
  const { text: _text, title: _title, ...rest } = item;
  return {
    ...rest,
    ...(permits(mode, "preview") && item.title !== undefined ? { title: item.title } : {}),
    ...(mode === "full" && item.text !== undefined ? { text: item.text } : {}),
  };
}

function presentList(items: readonly SocialPostItem[], byId: Map<string, PublicSocialItem | null>): PublicSocialItem[] {
  return items.flatMap((i) => {
    const shown = byId.has(i.id) ? byId.get(i.id) : presentSocialItem(i);
    return shown ? [shown] : [];
  });
}

/**
 * Replace every item inside an assembled Pulse response with its public form.
 * `originals` supplies the stored text the excerpt is cut from (the assembly
 * itself only ever saw the searchable view).
 */
export function presentPulseResponse(
  response: SubredditPulseResponse,
  originals: readonly SocialPostItem[] = [],
): PublicSubredditPulseResponse {
  const byId = new Map(originals.map((i) => [i.id, presentSocialItem(i)] as const));
  return {
    ...response,
    subreddits: response.subreddits.map((s) => ({
      ...s,
      recentPosts: presentList(s.recentPosts, byId),
      recentComments: presentList(s.recentComments, byId),
    })),
  };
}

export function presentTickerFeedResponse(
  response: TickerSocialFeedResponse,
  originals: readonly SocialPostItem[] = [],
): PublicTickerSocialFeedResponse {
  const byId = new Map(originals.map((i) => [i.id, presentSocialItem(i)] as const));
  return { ...response, items: presentList(response.items, byId) };
}
