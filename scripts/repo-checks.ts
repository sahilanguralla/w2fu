import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

export const SECRET_SKIP_PATHS: ReadonlySet<string> = new Set([
  'scripts/repo-checks.ts',
  '.env.example',
]);

export const SECRET_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['private key block', /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/],
  ['AWS access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['GitHub token', /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/],
  ['OpenAI API key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/],
  ['Slack token', /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
];

const CONFLICT_PREFIXES: readonly string[] = ['<<<<<<< ', '=======', '>>>>>>> '];
const JS_TS_EXTS: ReadonlySet<string> = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);

export function isBlockedPath(relPath: string): string | null {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const base = path.posix.basename(norm);

  if (base === '.env' || (base.startsWith('.env.') && base !== '.env.example')) {
    return `Blocked environment/secret file path: ${norm}`;
  }

  const lower = base.toLowerCase();
  if (lower.endsWith('.pem') || lower.endsWith('.key')) {
    return `Blocked key/certificate file path: ${norm}`;
  }

  if (base === 'id_rsa' || base === 'id_ed25519') {
    return `Blocked SSH private key path: ${norm}`;
  }

  if (norm === 'data' || norm.startsWith('data/')) {
    return `Blocked local runtime data path: ${norm}`;
  }

  return null;
}

export function findConflictMarkers(text: string): number[] {
  const lines = text.split(/\r?\n/);
  const badLines: number[] = [];
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    if (
      line.startsWith(CONFLICT_PREFIXES[0]!) ||
      line === '=======' ||
      line.startsWith(CONFLICT_PREFIXES[2]!)
    ) {
      badLines.push(idx + 1);
    }
  }
  return badLines;
}

function esbuildLoaderForExt(ext: string): 'ts' | 'tsx' | 'js' | 'jsx' {
  if (ext === '.ts') return 'ts';
  if (ext === '.tsx') return 'tsx';
  if (ext === '.jsx') return 'jsx';
  return 'js';
}

export function checkFileContents(relPath: string, rawBytes: Buffer): string[] {
  const errors: string[] = [];
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const ext = path.posix.extname(norm).toLowerCase();

  // Binary files are skipped after path checks
  if (rawBytes.includes(0)) {
    return errors;
  }

  let text: string;
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    text = decoder.decode(rawBytes);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errors.push(`${norm}: invalid UTF-8 (${msg})`);
    return errors;
  }

  const conflictLines = findConflictMarkers(text);
  if (conflictLines.length > 0) {
    errors.push(`${norm}: merge conflict marker on line(s) ${conflictLines.join(', ')}`);
  }

  if (!SECRET_SKIP_PATHS.has(norm)) {
    for (const [label, pattern] of SECRET_PATTERNS) {
      if (pattern.test(text)) {
        errors.push(`${norm}: potential ${label} detected`);
      }
    }
  }

  if (ext === '.json') {
    try {
      JSON.parse(text);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${norm}: invalid JSON (${msg})`);
    }
  } else if (JS_TS_EXTS.has(ext)) {
    try {
      esbuild.transformSync(text, {
        loader: esbuildLoaderForExt(ext),
        sourcefile: norm,
        format: 'esm',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${norm}: syntax error (${msg})`);
    }
  }

  return errors;
}

export function checkPaths(repoRoot: string, relPaths: string[]): string[] {
  const errors: string[] = [];
  for (const relPath of relPaths) {
    const blocked = isBlockedPath(relPath);
    if (blocked) {
      errors.push(blocked);
      continue;
    }
    const fullPath = path.join(repoRoot, relPath);
    if (!existsSync(fullPath)) {
      continue;
    }
    const rawBytes = readFileSync(fullPath);
    errors.push(...checkFileContents(relPath, rawBytes));
  }
  return errors;
}

function gitPaths(repoRoot: string, stagedOnly: boolean): string[] {
  const args = stagedOnly
    ? ['diff', '--cached', '--name-only', '--diff-filter=ACMR']
    : ['ls-files'];
  const out = execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function main(argv: string[] = process.argv.slice(2)): number {
  let stagedOnly = false;
  if (argv.includes('--staged')) {
    stagedOnly = true;
  } else if (argv.includes('--all') || argv.length === 0) {
    stagedOnly = false;
  } else {
    console.error('Usage: node scripts/repo-checks.ts [--staged | --all]');
    return 2;
  }

  const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
  }).trim();
  const relPaths = gitPaths(repoRoot, stagedOnly);
  const errors = checkPaths(repoRoot, relPaths);

  if (errors.length > 0) {
    for (const err of errors) {
      console.error(`ERROR: ${err}`);
    }
    return 1;
  }

  console.log(`repo-checks passed (${relPaths.length} file(s) checked).`);
  return 0;
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  process.exitCode = main();
}
