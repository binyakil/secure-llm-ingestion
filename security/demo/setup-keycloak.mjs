import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { buildRealm } from './realm.mjs';

try {
  // Non-recursive mkdir intentionally refuses an existing directory or symlink.
  await mkdir(new URL('./runtime/', import.meta.url), { mode: 0o700 });
  const credentials = {
    serviceSecrets: Object.fromEntries(['youtube', 'telegram'].map(source => [source, randomBytes(32).toString('base64url')])),
    userPassword: randomBytes(24).toString('base64url'),
  };
  for (const [name, value] of [['credentials.json', credentials], ['secure-pipeline-realm.json', buildRealm(credentials)]]) {
    await writeFile(new URL(`./runtime/${name}`, import.meta.url), JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  }
  process.stdout.write('Demo configuration created in ignored security/demo/runtime/ (no credentials logged).\n');
} catch {
  process.stderr.write('DEMO_SETUP_FAILED: runtime must not exist; existing credentials were not overwritten.\n');
  process.exitCode = 1;
}
