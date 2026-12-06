#!/usr/bin/env node
import process from 'node:process';
import console from 'node:console';
import { URL } from 'node:url';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const major = Number(process.versions.node.split('.')[0]);
const minor = Number(process.versions.node.split('.')[1]);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error('[FAIL] runtime: Node.js 22.13+ is required.');
  process.exitCode = 1;
} else {
  console.log('[PASS] runtime: supported Node.js version.');
  const flags = process.argv.slice(2);
  if (flags.some((flag) => !['--local-only', '--help'].includes(flag))) {
    console.error('[FAIL] arguments: use npm run smoke -- [--local-only].');
    process.exitCode = 1;
  } else if (flags.includes('--help')) {
    console.log(
      'npm run smoke: checks configuration, MongoDB writes/indexes, Redis writes/Lua, Telegram getMe/webhook mode, and a synthetic briefing with the selected provider (cloud usage may be billable).',
    );
    console.log('npm run smoke -- --local-only: skips all provider requests.');
    console.log(
      'Never sends Telegram messages, consumes updates, changes webhooks, reads private events, or contacts Gmail/GitHub.',
    );
  } else {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const required = [...Object.keys(manifest.dependencies), 'tsx'];
    const missing = required.filter((name) => {
      try {
        require.resolve(name);
        return false;
      } catch {
        return true;
      }
    });
    if (missing.length) {
      console.error(`[FAIL] dependencies: missing ${missing.join(', ')}. Run npm ci.`);
      process.exitCode = 1;
    } else {
      console.log(
        '[PASS] dependencies: required runtime packages and smoke-test loader are installed.',
      );
      try {
        const { config } = await import('dotenv');
        config({ path: new URL('../.env', import.meta.url), quiet: true });
        // Disable third-party debug traces inside diagnostics; only the fixed report is printed.
        process.env.DEBUG = '';
        const { tsImport } = await import('tsx/esm/api');
        const { runSmokeChecks } = await tsImport('../src/diagnostics/smoke.ts', import.meta.url);
        const results = await runSmokeChecks(process.env, flags.includes('--local-only'));
        for (const result of results)
          console.log(`[${result.status}] ${result.check}: ${result.detail}`);
        const failed = results.some((result) => result.status === 'FAIL');
        console.log(
          failed
            ? 'Smoke test failed; fix the reported checks before starting CallBot.'
            : flags.includes('--local-only')
              ? 'Local checks passed. Real-provider checks remain pending.'
              : 'Connectivity checks passed. Complete /start → /brief in your private Telegram chat to verify actual delivery.',
        );
        process.exitCode = failed ? 1 : 0;
      } catch {
        // Never print raw SDK/network errors: Telegram URLs contain the bot token.
        console.error(
          '[FAIL] smoke: could not complete diagnostics. Check installed dependencies and configuration locally; no credential values were logged.',
        );
        process.exitCode = 1;
      }
    }
  }
}
