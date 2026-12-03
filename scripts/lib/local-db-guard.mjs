// scripts/lib/local-db-guard.mjs
// Shared non-production database guard for destructive/admin local scripts.

import { existsSync, readFileSync } from 'node:fs';

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const LOOPBACK_IPS = new Set(['127.0.0.1', '::1']);

/**
 * Resolves and validates a strictly local non-production database URL and
 * enforces an explicit CLI confirmation flag before any connection is made.
 */
export function resolveGuardedLocalDbUrl({ envPath, requiredFlag, actionLabel }) {
  if (!process.argv.includes(requiredFlag)) {
    throw new Error(
      `Refusing ${actionLabel}: pass ${requiredFlag} to confirm execution against a local test database.`
    );
  }

  let dbUrl = process.env.LOCAL_SUPABASE_DB_URL ?? process.env.SUPABASE_DB_URL;
  if (!dbUrl && envPath && existsSync(envPath)) {
    const envContent = readFileSync(envPath, 'utf8');
    const match = envContent.match(/^SUPABASE_DB_URL=(.+)$/m);
    if (match) {
      dbUrl = match[1].trim().replace(/^['"]|['"]$/g, '');
    }
  }

  if (!dbUrl) {
    throw new Error('Missing database URL: set LOCAL_SUPABASE_DB_URL or SUPABASE_DB_URL.');
  }

  let parsed;
  try {
    parsed = new URL(dbUrl);
  } catch {
    throw new Error('Refusing database operation: invalid database connection URL.');
  }

  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTNAMES.has(host)) {
    throw new Error(
      `Refusing ${actionLabel}: host "${parsed.hostname}" is not a local loopback host (localhost / 127.0.0.1 / ::1).`
    );
  }

  return dbUrl;
}

/**
 * Verifies after connect that the server itself is running on loopback and
 * targets a local test/dev database rather than a remote/production cluster.
 */
export async function assertVerifiedLocalPostgres(client, actionLabel) {
  const {
    rows: [target],
  } = await client.query(`
    SELECT current_database() AS database,
      current_user AS role,
      inet_server_addr()::text AS address,
      inet_server_port() AS port
  `);

  const serverAddress = target?.address?.split('/')[0] ?? '';
  const isLoopbackIp = LOOPBACK_IPS.has(serverAddress);
  const isAllowedLocalDb =
    target?.database === 'fall_split_test' ||
    (Number(target?.port) === 54322 && target?.database === 'postgres');

  if (!isLoopbackIp || !isAllowedLocalDb) {
    throw new Error(
      `Refusing ${actionLabel}: target was ${target?.database}/${target?.role} at ${target?.address}:${target?.port}.`
    );
  }

  return target;
}
