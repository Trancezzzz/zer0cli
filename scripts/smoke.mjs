// A real task on a real model, before a release: catches what tests with a scripted fake model can't
// (curly quotes, imports of files never written, "finishing" without checking). Builds nothing: run
// `pnpm build` first. Usage: pnpm smoke [model]   (default: ZER0_SMOKE_MODEL or the first local model)
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const zer0 = join(repo, 'dist', 'zer0.mjs');
if (!existsSync(zer0)) throw new Error('Build first: pnpm build');
const model = process.argv[2] || process.env.ZER0_SMOKE_MODEL || 'local/qwen3.5-4b-abliterated';

// Inside the repo, so zer0's automatic check finds this repo's TypeScript like in a real project.
mkdirSync(join(repo, 'test-fixtures'), { recursive: true });
const root = mkdtempSync(join(repo, 'test-fixtures', 'smoke-'));
writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'smoke', type: 'module', private: true }, null, 2));
const task =
  "Create src/math.ts that exports a function add(a: number, b: number): number, and src/main.ts that imports it with import { add } from './math.ts' and prints add(2, 3) with console.log. Then run it with: node src/main.ts";

console.log(`zer0 smoke test · ${model}\n${root}\n`);
const started = Date.now();
const run = spawnSync(process.execPath, [zer0, '-y', '-m', model, task], { cwd: root, encoding: 'utf8', timeout: 10 * 60_000, env: { ...process.env, NO_COLOR: '1' } });
const secs = Math.round((Date.now() - started) / 1000);

const results = [];
const check = (name, ok, detail = '') => results.push({ name, ok, detail });
check('zer0 finished', run.status === 0, run.status === null ? 'timed out after 10 minutes' : `exit code ${run.status}`);
const files = ['src/math.ts', 'src/main.ts'].map((f) => join(root, f));
check('both files written', files.every(existsSync), files.filter((f) => !existsSync(f)).join(', '));
const curly = files.filter((f) => existsSync(f) && /[‘’“”]/.test(readFileSync(f, 'utf8')));
check('straight quotes in code', !curly.length, curly.join(', '));
let output;
try {
  output = execFileSync(process.execPath, ['src/main.ts'], { cwd: root, encoding: 'utf8', timeout: 30_000 }).trim();
} catch (err) {
  output = String(err.stderr || err.message).trim().split('\n')[0];
}
check('the program prints 5', output === '5', output);
const tsc = join(repo, 'node_modules', 'typescript', 'bin', 'tsc');
const types = spawnSync(process.execPath, [tsc, '--noEmit', '--ignoreConfig', '--strict', '--target', 'es2022', '--module', 'nodenext', '--allowImportingTsExtensions', ...files.filter(existsSync)], { cwd: root, encoding: 'utf8' });
check('types check', types.status === 0, (types.stdout || '').split('\n').filter(Boolean).slice(0, 3).join(' | '));

for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `: ${r.detail}`}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${failed ? `${failed} problem${failed === 1 ? '' : 's'}` : 'All good'} · ${secs}s`);
if (failed) {
  console.log(`\nzer0's output (last 30 lines):\n${(run.stdout + run.stderr).trim().split('\n').slice(-30).join('\n')}\n\nThe project is kept for a look: ${root}`);
  process.exitCode = 1;
} else rmSync(root, { recursive: true, force: true });
