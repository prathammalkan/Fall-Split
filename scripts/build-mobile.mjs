import { execSync } from 'node:child_process';

const shouldSync = process.argv.includes('--sync');
const env = {
  ...process.env,
  CAPACITOR_BUILD: 'true',
  CAPACITOR_APP_URL: process.env.CAPACITOR_APP_URL?.trim() || 'https://fall-split.vercel.app',
};

execSync('npx tsc -b', { stdio: 'inherit', env });
execSync('npx vite build', { stdio: 'inherit', env });

if (shouldSync) {
  execSync('npx cap sync', { stdio: 'inherit', env });
}
