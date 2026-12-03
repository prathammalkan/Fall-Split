// scripts/apply-bulk-delete-migration.mjs
// Applies migration 20261026120000_bulk_delete_my_expenses.sql to a verified local DB.
// Prefer `supabase db push` for linked remote environments.
// Run: node scripts/apply-bulk-delete-migration.mjs --confirm-flush-local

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
    actionLabel: 'manual bulk-delete migration',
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
  '20261026120000_bulk_delete_my_expenses.sql'
);
const sql = readFileSync(migrationFile, 'utf8');

const client = new pg.Client({ connectionString: dbUrl, ssl: false });
try {
  await client.connect();
  await assertVerifiedLocalPostgres(client, 'manual bulk-delete migration');
  console.log('Connected to verified local DB');

  const { rows: existing } = await client.query(
    "SELECT version FROM supabase_migrations.schema_migrations WHERE version = '20261026120000'"
  );
  if (existing.length > 0) {
    console.log('Migration already applied');
    process.exit(0);
  }

  await client.query(sql);

  await client.query(
    'INSERT INTO supabase_migrations.schema_migrations (version, name, statements) VALUES ($1, $2, ARRAY[$3])',
    ['20261026120000', '20261026120000_bulk_delete_my_expenses', sql]
  );

  const { rows } = await client.query(
    "SELECT proname FROM pg_proc WHERE proname = 'bulk_delete_my_expenses'"
  );
  console.log('Function created:', rows.length > 0 ? 'yes' : 'no');
  console.log('Migration applied successfully');
} catch (err) {
  console.error('Error:', err instanceof Error ? err.message : String(err));
  process.exit(1);
} finally {
  await client.end().catch(() => {});
}
