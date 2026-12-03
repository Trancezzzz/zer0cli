import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';

/**
 * Checks zer0 runs on the files a turn changed before the model may say it's done: problems that
 * small models leave behind and never notice (they "finish" without building). Cheap checks on every
 * code file, plus the project's own TypeScript compiler when it has one.
 */
export interface Problem {
  file: string;
  line?: number;
  message: string;
}

const CODE = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const TS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const RESOLVE = ['', '.ts', '.tsx', '.d.ts', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.json', '/index.ts', '/index.tsx', '/index.js', '/index.jsx', '/index.mjs'];

const isFile = (p: string) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/** A relative import resolves the way bundlers and TypeScript do (extensions, index files, .js → .ts). */
export function resolvesImport(fromFile: string, spec: string): boolean {
  const base = resolve(dirname(fromFile), spec.replace(/[?#].*$/, ''));
  if (RESOLVE.some((ext) => isFile(base + ext))) return true;
  // TypeScript ESM style: import './util.js' for util.ts.
  const swapped = base.replace(/\.(m|c)?js$/, (_m, k: string | undefined) => `.${k ?? ''}ts`);
  return swapped !== base && (isFile(swapped) || isFile(swapped.replace(/\.ts$/, '.tsx')));
}

/** Code with comments blanked out (keeping line numbers), so quotes and imports in comments don't count. */
const withoutComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:"'`\\])\/\/[^\n]*/g, '$1');

/** Problems found without running anything: curly quotes as code quotes, missing imports, broken JSON. */
export function quickChecks(root: string, files: string[]): Problem[] {
  const out: Problem[] = [];
  for (const file of [...new Set(files)]) {
    if (!isFile(file)) continue;
    const rel = relative(root, file).split('\\').join('/');
    const ext = extname(file).toLowerCase();
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    if (ext === '.json') {
      try {
        JSON.parse(text.replace(/^\uFEFF/, ''));
      } catch (err) {
        if (!/tsconfig|jsconfig|\.vscode/.test(rel)) out.push({ file: rel, message: `isn't valid JSON: ${(err as Error).message}` });
      }
      continue;
    }
    if (!CODE.has(ext)) continue;
    const code = withoutComments(text);
    const lines = code.split('\n');
    // Typographic quotes where the code needs ' or ": next to code punctuation, not inside words (don’t).
    const curly = lines.findIndex((l) => /(^|[\s(=,:[{+])[‘’“”]|[‘’“”](?=\s*[;,)\]}:.+]|\s*$)/.test(l));
    if (curly >= 0) out.push({ file: rel, line: curly + 1, message: 'uses curly quotes (‘ ’ “ ”) as code quotes; code needs straight quotes (\' or ")' });
    const specs = [...code.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\(\s*)(['"])(\.{1,2}\/[^'"]+)\1/g)];
    for (const m of specs) {
      if (resolvesImport(file, m[2]!)) continue;
      out.push({ file: rel, line: code.slice(0, m.index).split('\n').length, message: `imports "${m[2]}", which doesn't exist (create it, or fix the path)` });
    }
  }
  return out;
}

/** The project's own TypeScript compiler (in node_modules here or in a parent folder), if it has one. */
export function findTsc(root: string): string | null {
  for (let dir = resolve(root); ; dir = dirname(dir)) {
    const tsc = join(dir, 'node_modules', 'typescript', 'bin', 'tsc');
    if (existsSync(tsc)) return tsc;
    if (dirname(dir) === dir) return null;
  }
}

/** TypeScript 6+ won't check a list of files under a folder with a tsconfig.json unless told to ignore it. */
const tsMajor = (tsc: string) => {
  try {
    return Number((JSON.parse(readFileSync(join(dirname(tsc), '..', 'package.json'), 'utf8')) as { version: string }).version.split('.')[0]);
  } catch {
    return 0;
  }
};

/** Type errors from the project's TypeScript (whole project with a tsconfig, else just these files). Null when it can't run. */
export async function typeCheck(root: string, files: string[], signal: AbortSignal, timeoutMs = 120_000): Promise<string[] | null> {
  const tsc = findTsc(root);
  const ts = files.filter((f) => TS.has(extname(f).toLowerCase()) && isFile(f));
  if (!tsc || !ts.length) return null;
  const args = existsSync(join(root, 'tsconfig.json'))
    ? [tsc, '--noEmit', '--pretty', 'false', '-p', root]
    : [tsc, '--noEmit', '--pretty', 'false', ...(tsMajor(tsc) >= 6 ? ['--ignoreConfig'] : []), '--skipLibCheck', '--target', 'es2022', '--module', 'esnext', '--moduleResolution', 'bundler', '--jsx', 'react-jsx', '--allowImportingTsExtensions', '--lib', 'es2022,dom', ...ts];
  return new Promise((done) => {
    const child = spawn(process.execPath, args, { cwd: root, signal, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d));
    child.stderr.on('data', (d: Buffer) => (out += d));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('error', () => (clearTimeout(timer), done(null)));
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) return done([]);
      const errors = out.split(/\r?\n/).filter((l) => /error TS\d+/.test(l));
      done(errors.length ? errors.map((l) => l.replace(root, '').replace(/^[\\/]/, '')) : null);
    });
  });
}

/** Everything above, as one report for the model (empty when all is well). */
export async function verifyChanges(root: string, files: string[], signal: AbortSignal): Promise<{ report: string; problems: number; typechecked: boolean }> {
  const quick = quickChecks(root, files);
  const checked = await typeCheck(root, files, signal);
  // "Cannot find module" for an import already reported above would say the same thing twice.
  const missing = quick.filter((p) => p.message.startsWith('imports ')).map((p) => `${p.file}(${p.line},`);
  const types = checked && checked.filter((l) => !(/error TS2307/.test(l) && missing.some((m) => l.split('\\').join('/').startsWith(m))));
  const lines = [...quick.map((p) => `${p.file}${p.line ? `:${p.line}` : ''}: ${p.message}`), ...(types ?? []).slice(0, 25)];
  const more = (types?.length ?? 0) > 25 ? `\n… and ${types!.length - 25} more type errors` : '';
  return { report: lines.join('\n') + more, problems: quick.length + (types?.length ?? 0), typechecked: types !== null };
}
