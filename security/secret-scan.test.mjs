import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { scanProject } from './secret-scan.mjs';

test('source scan rejects secrets and encoded credentials without logging paths or values', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pipeline-scan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'safe.mjs'), 'export const value = 42;');
  assert.equal((await scanProject(root)).status, 'passed');
  const marker = 'sk-' + 'z'.repeat(30);
  await writeFile(path.join(root, 'private-name.json'), JSON.stringify({ note: marker }).replaceAll('z', '\\u007a'));
  const result = await scanProject(root);
  assert.equal(result.status, 'failed');
  assert.ok(result.findings.some(finding => finding.code === 'POSSIBLE_ENCODED_SECRET'));
  assert.ok(!JSON.stringify(result).includes(marker));
  assert.ok(!JSON.stringify(result).includes('private-name'));
});

test('tracked credentials cannot hide behind ignore rules; generated demo credentials stay local', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pipeline-scan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'security/demo/runtime'), { recursive: true });
  await writeFile(path.join(root, 'security/demo/runtime/credentials.json'), JSON.stringify({ ['pass' + 'word']: 'synthetic-value' }));
  await writeFile(path.join(root, '.env.local'), 'synthetic configuration');
  assert.equal((await scanProject(root)).status, 'passed');
  execFileSync('git', ['init', '-q', root], { stdio: 'ignore' });
  execFileSync('git', ['add', '.env.local'], { cwd: root, stdio: 'ignore' });
  assert.equal((await scanProject(root)).findings[0].code, 'TRACKED_CREDENTIAL_FILE');
});

test('Git exclusions keep private inputs out of the scan and forced private additions block publication', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pipeline-scan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root], { stdio: 'ignore' });
  await writeFile(path.join(root, '.gitignore'), 'RESEARCH/\n.mcp.json\nignored.json\n');
  await mkdir(path.join(root, 'RESEARCH'));
  const marker = 'sk-' + 'z'.repeat(30);
  await writeFile(path.join(root, 'RESEARCH/private.txt'), marker);
  await writeFile(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: {} }));
  await writeFile(path.join(root, 'ignored.json'), 'invalid JSON containing ' + marker);
  await writeFile(path.join(root, 'safe.mjs'), 'export const safe = true;');
  assert.equal((await scanProject(root)).status, 'passed');
  execFileSync('git', ['add', '-f', '.mcp.json', 'RESEARCH/private.txt'], { cwd: root, stdio: 'ignore' });
  const result = await scanProject(root);
  assert.equal(result.status, 'failed');
  assert.equal(result.findings.filter(item => item.code === 'TRACKED_PRIVATE_FILE').length, 2);
  assert.ok(!JSON.stringify(result).includes(marker));
  assert.ok(!JSON.stringify(result).includes('private.txt'));
});
