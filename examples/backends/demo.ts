// Starts the API and the calling service with the settings in .env, waits for the traffic to
// finish, then stops the API so both flush their spans.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

if (!existsSync('.env')) {
  console.error('Copy .env.sentry.example or .env.posthog.example to .env and fill it in first.');
  process.exit(1);
}
const run = (file: string, service: string) =>
  spawn(process.execPath, ['--env-file=.env', '--import', './instrumentation.ts', file], {
    env: { ...process.env, OTEL_SERVICE_NAME: service },
    stdio: ['ignore', 'inherit', 'inherit'],
  });

const api = run('server.ts', 'example-api');
await new Promise((resolve) => setTimeout(resolve, 1500));
const web = run('traffic.ts', 'example-web');
await new Promise((resolve) => web.on('exit', resolve));
api.kill('SIGTERM');
await new Promise((resolve) => api.on('exit', resolve));
console.log('\nDone. Spans can take up to a minute to show up.');
