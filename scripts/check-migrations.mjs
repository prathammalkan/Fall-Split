import pg from 'pg';
import { readFileSync } from 'fs';

const env = readFileSync('.env.local', 'utf8');
const match = env.match(/^SUPABASE_DB_URL=(.+)$/m);
if (!match?.[1]?.trim()) {
  console.error('SUPABASE_DB_URL is missing in .env.local');
  process.exit(1);
}
const url = match[1].trim();
const client = new pg.Client({ connectionString: url });
try {
  await client.connect();
  const { rows } = await client.query(
    'SELECT COUNT(*) as cnt FROM supabase_migrations.schema_migrations'
  );
  const { rows: r2 } = await client.query(
    'SELECT version FROM supabase_migrations.schema_migrations ORDER BY version DESC LIMIT 5'
  );
  console.log('Total migrations:', rows[0].cnt);
  console.log('Last 5:', r2.map((r) => r.version).join(', '));
} finally {
  await client.end().catch(() => {});
}
