import { resolve } from 'node:path';

/** Command-line options (see the help text in main.ts). */
export interface Args {
  model?: string;
  yes: boolean;
  cwd: string;
  prompt: string;
  models: boolean;
  status: boolean;
  help: boolean;
  version: boolean;
  continue: boolean;
  /** true: open the session picker; a string: find that session. */
  resume?: string | true;
  dangerous: boolean;
  /** --fullscreen / --inline for this run (otherwise the saved choice, full screen by default). */
  screen?: 'full' | 'inline';
}

export function parseArgs(argv: string[]): Args {
  const a: Args = { yes: false, cwd: process.cwd(), prompt: '', models: false, status: false, help: false, version: false, continue: false, dangerous: false };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i]!;
    if (x === '-m' || x === '--model') a.model = argv[++i];
    else if (x === '-y' || x === '--yes') a.yes = true;
    else if (x === '-C' || x === '--cwd') a.cwd = resolve(argv[++i] ?? '.');
    else if (x === '--models') a.models = true;
    else if (x === '--status') a.status = true;
    else if (x === '-h' || x === '--help') a.help = true;
    else if (x === '-v' || x === '--version') a.version = true;
    else if (x === '-c' || x === '--continue') a.continue = true;
    else if (x === '-r' || x === '--resume') a.resume = argv[i + 1] && !argv[i + 1]!.startsWith('-') ? argv[++i]! : true;
    else if (x === '--dangerously-skip-permissions') a.yes = a.dangerous = true;
    else if (x === '--fullscreen') a.screen = 'full';
    else if (x === '--inline') a.screen = 'inline';
    else rest.push(x);
  }
  a.prompt = rest.join(' ').trim();
  return a;
}
