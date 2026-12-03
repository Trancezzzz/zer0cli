// Bundles the CLI (and Ink/React) into one dependency-free file: dist/zer0.mjs.
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));

await build({
  entryPoints: ['src/main.ts'],
  outfile: 'dist/zer0.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  minify: true,
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"', ZER0_VERSION: JSON.stringify(version) },
  // Ink loads React DevTools only when debugging; an empty stand-in keeps it out of the bundle.
  alias: { 'react-devtools-core': './src/devtools-stub.ts' },
  // Some bundled CommonJS dependencies call require(); ESM output needs one made for it. The version line
  // lets the app and `zer0 update` tell copies apart without running them.
  banner: { js: `#!/usr/bin/env node\n// zer0 ${version}\nimport { createRequire as __zr } from 'node:module';\nconst require = __zr(import.meta.url);` },
  logLevel: 'info',
});
