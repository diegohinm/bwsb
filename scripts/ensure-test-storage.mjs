#!/usr/bin/env node
/**
 * Make sure the Supabase TEST project has the public `avatars` Storage bucket
 * the API uploads to (AVATAR_BUCKET in src/services/storage/avatarStorage.service.ts),
 * as production has, so the avatar round trip in src/__integration__/supabase.test.ts
 * runs instead of failing.
 *
 * Called by scripts/setup-test-db.sh AFTER its guard, so it only ever sees the
 * TEST project's URL and service-role key (TEST_SUPABASE_URL,
 * TEST_SUPABASE_SERVICE_ROLE_KEY). It uses the project's own Storage API, not
 * the Supabase Management API. Idempotent: an existing bucket is left exactly as
 * it is. Messages never include the URL or the key.
 */
import { createClient } from '@supabase/supabase-js'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/** Must equal AVATAR_BUCKET (pinned by scripts/__tests__/integration-runner.test.mjs). */
export const AVATAR_BUCKET = 'avatars'

/**
 * @param storage a supabase-js StorageClient (`createClient(...).storage`)
 * @returns "exists" or "created"
 */
export async function ensureAvatarBucket(storage, log = console.log) {
  const listed = await storage.listBuckets()
  if (listed.error) throw new Error(`could not list storage buckets: ${listed.error.message}`)
  const existing = (listed.data ?? []).find(
    (bucket) => bucket.id === AVATAR_BUCKET || bucket.name === AVATAR_BUCKET,
  )
  if (existing) {
    log(`OK: storage bucket "${AVATAR_BUCKET}" exists${existing.public ? '' : ' (private; production\'s is public)'}.`)
    return 'exists'
  }
  const created = await storage.createBucket(AVATAR_BUCKET, { public: true })
  // A concurrent setup may have created it in between.
  if (created.error && !/already exists/i.test(created.error.message)) {
    throw new Error(`could not create storage bucket "${AVATAR_BUCKET}": ${created.error.message}`)
  }
  log(`OK: created public storage bucket "${AVATAR_BUCKET}".`)
  return 'created'
}

async function main() {
  const url = process.env.TEST_SUPABASE_URL?.trim()
  const key = process.env.TEST_SUPABASE_SERVICE_ROLE_KEY?.trim()
  if (!url || !key) {
    console.error('ERROR: TEST_SUPABASE_URL and TEST_SUPABASE_SERVICE_ROLE_KEY are required.')
    return 1
  }
  const supabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  try {
    await ensureAvatarBucket(supabase.storage)
    return 0
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = await main()
}
