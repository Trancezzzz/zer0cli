// Screenshots the HTML screens written by src/snapshot.test.tsx: node scripts/shot.mjs <dir>
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const dir = resolve(process.argv[2] ?? 'snapshots');
// Uses an already-installed Chromium if given (PLAYWRIGHT_CHROME), so no download is needed.
const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROME ? { executablePath: process.env.PLAYWRIGHT_CHROME } : {});
const page = await browser.newPage({ viewport: { width: 1180, height: 760 }, deviceScaleFactor: 1 });
for (const f of readdirSync(dir).filter((f) => f.endsWith('.html'))) {
  await page.goto(pathToFileURL(join(dir, f)).href);
  await page.locator('pre').screenshot({ path: join(dir, f.replace(/\.html$/, '.png')) });
  console.log('wrote', f.replace(/\.html$/, '.png'));
}
await browser.close();
