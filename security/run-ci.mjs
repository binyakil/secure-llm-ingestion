import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readdir, mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { scanProject } from './secret-scan.mjs';

// Keep assertion diffs, exception messages and child stdout/stderr out of CI logs.
const root = fileURLToPath(new URL('../', import.meta.url));
try {
  const files = (await readdir(new URL('./', import.meta.url))).filter(name => /\.test\.(?:cjs|mjs)$/.test(name)).sort();
  let output = '', succeeded = true;
  try {
    ({ stdout: output } = await promisify(execFile)(process.execPath, ['--test', '--test-reporter=tap', ...files.map(file => `security/${file}`)], {
      cwd: root, encoding: 'utf8', timeout: 45_000, maxBuffer: 2_000_000,
    }));
  } catch (error) { succeeded = false; output = error.stdout ?? ''; }
  const count = key => Number(output.match(new RegExp(`^# ${key} (\\d+)$`, 'm'))?.[1] ?? 0);
  const tests = { total: count('tests'), passed: count('pass'), failed: count('fail'), skipped: count('skipped') };
  const scan = await scanProject(root);
  const report = {
    event: 'security_checks', timestamp: new Date().toISOString(),
    status: succeeded && tests.total > 0 && tests.passed === tests.total && scan.status === 'passed' ? 'passed' : 'failed',
    tests, scan,
    scope: 'synthetic-offline-boundaries; no live model or production workflow calls',
  };
  await mkdir(new URL('../reports/', import.meta.url), { recursive: true });
  await writeFile(new URL('../reports/security-results.json', import.meta.url), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  process.stdout.write(`${JSON.stringify(report)}\n`);
  if (report.status !== 'passed') process.exitCode = 1;
} catch { process.stderr.write('SECURITY_CHECKS_FAILED\n'); process.exitCode = 1; }
