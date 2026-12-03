// scripts/apply-fix-bulk-delete-migration.mjs
// Applies migration 20261026140000_fix_bulk_delete_ordering.sql to a verified local DB.
// Prefer `supabase db push` for linked remote environments.
// Run: node scripts/apply-fix-bulk-delete-migration.mjs --confirm-flush-local

import pg from 'pg';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { assertVerifiedLocalPostgres, resolveGuardedLocalDbUrl } from './lib/local-db-guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.join(__dirname, '..', '.env.local');

let dbUrl;
try {
  dbUrl = resolveGuardedLocalDbUrl({
    envPath,
    requiredFlag: '--confirm-flush-local',
    actionLabel: 'manual fix-bulk-delete migration',
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const migrationFile = path.join(
  __dirname,
  '..',
  'supabase',
  'migrations',
  '20261026140000_fix_bulk_delete_ordering.sql'
);
const sql = readFileSync(migrationFile, 'utf8');

const client = new pg.Client({ connectionString: dbUrl, ssl: false });
try {
  await client.connect();
  await assertVerifiedLocalPostgres(client, 'manual fix-bulk-delete migration');
  console.log('Connected to verified local DB');

  const { rows: existing } = await client.query(
    "SELECT version FROM supabase_migrations.schema_migrations WHERE version = '20261026140000'"
  );
  if (existing.length > 0) {
    console.log('Migration 20261026140000 already applied');
    process.exit(0);
  }

  const { rows: prev } = await client.query(
    "SELECT version FROM supabase_migrations.schema_migrations WHERE version = '20261026120000'"
  );
  if (prev.length === 0) {
    console.error('Prerequisite migration 20261026120000 not found in schema_migrations');
    process.exit(1);
  }

  console.log('Applying fix migration 20261026140000...');
  await client.query(sql);

  await client.query(
    'INSERT INTO supabase_migrations.schema_migrations (version, name, statements) VALUES ($1, $2, ARRAY[$3])',
    ['20261026140000', '20261026140000_fix_bulk_delete_ordering', sql]
  );

  const { rows } = await client.query(
    "SELECT proname FROM pg_proc WHERE proname = 'bulk_delete_my_expenses'"
  );
  console.log('Function present after fix:', rows.length > 0 ? 'yes' : 'no');
  console.log('Migration 20261026140000 applied successfully');
} catch (err) {
  console.error('Error:', err instanceof Error ? err.message : String(err));
  process.exit(1);
} finally {
  await client.end().catch(() => {});
}
