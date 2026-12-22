import { readdir, readFile, lstat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { containsSecret } from './sensitive-data.mjs';

const OMIT_DIRS = new Set(['.git', 'node_modules', '.codex', '.agents', '.aws', 'reports', 'RESEARCH', 'representative source outputs']);
const OMIT_FILES = new Set(['security conversation.md', '.mcp.json', 'security/n8n/LIVE-REVIEW.md', 'security/n8n/deployment.json']);
const TEXT = /(?:\.(?:[cm]?js|json|md|txt|ya?ml|toml|sh|conf|csv)|(?:^|\/)\.env(?:\..*)?|(?:^|\/)Dockerfile)$/i;

const privateFile = file => OMIT_FILES.has(file) ||
  ['RESEARCH/', 'reports/', 'representative source outputs/'].some(prefix => file.startsWith(prefix));

async function sourceFiles(root, prefix = '') {
  const files = [];
  for (const item of await readdir(path.join(root, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${item.name}` : item.name;
    if (OMIT_FILES.has(relative) || relative === 'security/demo/runtime' || /^\.env(?:\.|$)/.test(relative)) continue;
    if (item.isDirectory() && !OMIT_DIRS.has(item.name)) files.push(...await sourceFiles(root, relative));
    else if (item.isFile() && TEXT.test(relative)) files.push(relative);
  }
  return files;
}

export async function scanProject(root = process.cwd()) {
  let files;
  // Follow Git's publishable file set, including tracked files now in .gitignore.
  try {
    files = new Set(execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).split('\0').filter(Boolean));
  } catch { files = new Set(await sourceFiles(root)); }
  const findings = [];
  let checked = 0;
  for (const file of [...files].sort()) {
    // Filenames and matching values never appear in output, even on a failure.
    if (path.isAbsolute(file) || file.split('/').includes('..')) throw new Error('UNSAFE_SCAN_PATH');
    const full = path.join(root, file);
    if (!(await lstat(full)).isFile()) { findings.push({ code: 'UNSAFE_SOURCE_FILE' }); continue; }
    if (/(?:^|\/)\.env(?:\.|$)/.test(file) || file.startsWith('security/demo/runtime/')) {
      findings.push({ code: 'TRACKED_CREDENTIAL_FILE' }); continue;
    }
    if (privateFile(file)) { findings.push({ code: 'TRACKED_PRIVATE_FILE' }); continue; }
    if (!TEXT.test(file)) continue;
    checked += 1;
    const value = await readFile(full, 'utf8');
    if (containsSecret(value)) findings.push({ code: 'POSSIBLE_SECRET' });
    if (file.endsWith('.json')) {
      try {
        // Detect credentials hidden behind JSON escapes as well.
        const inspect = (node, key = '') => {
          if (typeof node === 'string') {
            if (containsSecret(node)) findings.push({ code: 'POSSIBLE_ENCODED_SECRET' });
            if (/^(?:clientSecret|apiKey|password|accessToken|refreshToken)$/i.test(key) && node.trim()) {
              findings.push({ code: 'LITERAL_CREDENTIAL' });
            }
          } else if (node && typeof node === 'object') {
            for (const [name, child] of Object.entries(node)) inspect(child, name);
          }
        };
        inspect(JSON.parse(value));
      } catch { findings.push({ code: 'INVALID_SOURCE_JSON' }); }
    }
  }
  return { checked, findings, status: findings.length ? 'failed' : 'passed' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await scanProject();
    process.stdout.write(`${JSON.stringify({ event: 'secret_scan', ...result })}\n`);
    if (result.status !== 'passed') process.exitCode = 1;
  } catch {
    process.stderr.write('SECRET_SCAN_FAILED\n'); process.exitCode = 1;
  }
}
