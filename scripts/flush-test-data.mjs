// scripts/flush-test-data.mjs
// Local-only data flush: removes test data from a verified local test database.
// Run: node scripts/flush-test-data.mjs --confirm-flush-local

import pg from 'pg';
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
    actionLabel: 'test data flush',
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const sql = `
BEGIN;

SET session_replication_role = replica;

TRUNCATE TABLE public.expense_item_allocations CASCADE;
TRUNCATE TABLE public.expense_items CASCADE;
TRUNCATE TABLE public.expense_comments CASCADE;
TRUNCATE TABLE public.expense_approvals CASCADE;
TRUNCATE TABLE public.expense_history CASCADE;
TRUNCATE TABLE public.expense_shares CASCADE;
TRUNCATE TABLE public.expense_payers CASCADE;
TRUNCATE TABLE public.expenses CASCADE;
TRUNCATE TABLE public.recurring_expenses CASCADE;
TRUNCATE TABLE public.guest_expenses CASCADE;
TRUNCATE TABLE public.guest_contacts CASCADE;
TRUNCATE TABLE public.settlements CASCADE;
TRUNCATE TABLE public.activity_log CASCADE;
TRUNCATE TABLE public.notifications CASCADE;
TRUNCATE TABLE public.notification_preferences CASCADE;
TRUNCATE TABLE public.push_subscriptions CASCADE;
TRUNCATE TABLE public.idempotency_records CASCADE;
TRUNCATE TABLE public.group_members CASCADE;
TRUNCATE TABLE public.groups CASCADE;
TRUNCATE TABLE public.friend_requests CASCADE;
TRUNCATE TABLE public.invitation_tokens CASCADE;

SET session_replication_role = DEFAULT;

COMMIT;
`;

const client = new pg.Client({ connectionString: dbUrl, ssl: false });

try {
  await client.connect();
  const target = await assertVerifiedLocalPostgres(client, 'test data flush');
  console.log(`Connected to local test database: ${target.database} (${target.address}:${target.port})`);

  await client.query(sql);
  console.log('All local test data flushed successfully');

  const tables = [
    'expenses',
    'recurring_expenses',
    'guest_contacts',
    'guest_expenses',
    'settlements',
    'groups',
    'friend_requests',
    'expense_approvals',
    'expense_comments',
    'notifications',
    'push_subscriptions',
    'idempotency_records',
    'invitation_tokens',
  ];

  for (const table of tables) {
    const result = await client.query(`SELECT COUNT(*) FROM public.${table}`);
    console.log(`  ${table}: ${result.rows[0].count} rows`);
  }
} catch (err) {
  console.error('Error:', err instanceof Error ? err.message : String(err));
  process.exit(1);
} finally {
  await client.end().catch(() => {});
}
