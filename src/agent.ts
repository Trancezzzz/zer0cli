import { existsSync, readFileSync } from 'node:fs';
import { platform, release } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { chat, type Message, type Part } from './api';
import { contextBudget, fitContext, learnContext } from './context';
import { runLocal } from './local-worker';
import { ruleFor, type Rules } from './permissions';
import { runHooks, type Hooks } from './hooks';
import { verifyChanges } from './verify';
import type { SubAgent } from './extensions';
import { route, type Provider } from './config';
import { READ_ONLY, shell, type Tool, type ToolResult } from './tools';

const EDIT_TOOLS = new Set(['edit_file', 'multi_edit', 'write_file']);
/** A path (relative to the project, or absolute) that stays inside the project folder. */
const isInside = (root: string, p: string) => {
  const r = relative(root, resolve(root, p));
  return !!p && !r.startsWith('..') && !isAbsolute(r);
};

/** The project's own instructions, like Claude Code's CLAUDE.md or Codex's AGENTS.md. */
export function projectInstructions(root: string): { file: string; text: string } | null {
  for (const file of ['ZER0.md', 'AGENTS.md', 'CLAUDE.md']) {
    const p = join(root, file);
    if (existsSync(p)) return { file, text: readFileSync(p, 'utf8').slice(0, 30_000) };
  }
  return null;
}

/**
 * What kind of project this is, read from its files (not guessed): language, package manager, the scripts
 * it defines. Lets the model run the right commands instead of inventing them.
 */
export function projectFacts(root: string): string[] {
  const facts: string[] = [];
  type Pkg = { type?: string; scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  let pkg: Pkg | null = null;
  try {
    pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Pkg;
  } catch {
    /* not a Node project, or no package.json yet */
  }
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  const ts = existsSync(join(root, 'tsconfig.json')) || 'typescript' in deps;
  if (pkg) {
    const pm = existsSync(join(root, 'pnpm-lock.yaml')) ? 'pnpm' : existsSync(join(root, 'yarn.lock')) ? 'yarn' : existsSync(join(root, 'bun.lockb')) || existsSync(join(root, 'bun.lock')) ? 'bun' : 'npm';
    const tools = ['react', 'vue', 'svelte', 'next', 'vite', 'electron', 'express', 'vitest', 'jest'].filter((d) => d in deps);
    facts.push(
      `This project: ${ts ? 'TypeScript' : 'JavaScript'}${pkg.type === 'module' ? ' (ES modules)' : ''}, ${pm}${tools.length ? `, uses ${tools.join(', ')}` : ''}.${existsSync(join(root, 'node_modules')) ? '' : ` Dependencies aren't installed yet (run ${pm} install first).`}`,
      pkg.scripts && Object.keys(pkg.scripts).length
        ? `Its scripts (${pm} run <name>): ${Object.entries(pkg.scripts).map(([k, v]) => `${k} = ${v}`).join('; ').slice(0, 600)}.`
        : 'It defines no scripts in package.json.',
    );
  } else if (existsSync(join(root, 'Cargo.toml'))) facts.push('This project: Rust (cargo build, cargo test).');
  else if (existsSync(join(root, 'go.mod'))) facts.push('This project: Go (go build ./..., go test ./...).');
  else if (existsSync(join(root, 'pyproject.toml')) || existsSync(join(root, 'requirements.txt'))) facts.push('This project: Python.');
  else facts.push('No project files here yet (no package.json, Cargo.toml, go.mod or pyproject.toml).');
  if (ts)
    facts.push(
      'TypeScript rules: every import must point at a file that exists (create it first, or don\'t import it); keep types strict (no any, no @ts-ignore to silence errors); match the tsconfig module settings; after changing .ts files run the typecheck (the typecheck script, or npx tsc --noEmit) and fix every error.',
    );
  return facts;
}

export function systemPrompt(root: string, now = new Date()): string {
  const project = projectInstructions(root);
  return [
    'You are zer0, a coding agent working in the user\'s terminal. You read, write and run code in their project using your tools.',
    `Project folder: ${root}. OS: ${platform()} ${release()}. Shell for run_command: ${shell().name}. Today: ${now.toISOString().slice(0, 10)}.`,
    'How to work:',
    '- Use tools only when the request is about this project\'s files or needs a command. Answer greetings and general questions directly, without tools. Never claim you changed something unless a tool result says so.',
    '- Look before you change: list or search files, then read the relevant ones. Never guess file contents.',
    '- Before running a project\'s build, test or start command, check it exists (list_files, read package.json or the build file) and use the command it defines. run_command already starts in the project folder: never cd into it.',
    '- When a command fails, read its output and fix the cause before running anything again. Never rerun the same failing command unchanged; if the folder has no project in it, say so instead of guessing.',
    '- Make the smallest correct change that fully solves the task. Match the code style already there.',
    '- Use edit_file for changes to existing files (exact old_string from a fresh read); write_file only for new files or full rewrites.',
    '- Verify: run the build, tests or the program with run_command after changing code, and fix what fails. A dev server keeps running in the background: do not start it again; check it by requesting its address (curl), and stop it with kill_shell when you are done with it.',
    '- For work with several steps, keep a checklist with todo_write: one item in_progress at a time, marked done as you finish.',
    "- You have the internet: web_search finds pages (docs, error messages, versions, news, anything current or outside the project) and web_fetch reads one (say what you need in its prompt); it reads GitHub files, issues, pull requests and releases and npm / PyPI packages through their APIs. For private GitHub repositories or anything that needs signing in, use the gh command with run_command if it is installed (gh issue view, gh pr diff, gh api). Search instead of guessing or saying you can't browse; mention the links you used.",
    '- Carry the task through on your own across many steps. Ask the user only when a wrong guess would waste real effort.',
    '- Never print secrets, never run destructive commands (deleting data, force-pushing, rewriting history) unless the user asked for exactly that.',
    ...projectFacts(root),
    '- Code uses straight ASCII quotes (\' and "), never curly ones (‘ ’ “ ”).',
    '- Never say a task is done until you have checked it works: build, typecheck or test it when the project can. zer0 also checks the files you change before you finish, and sends back what it finds.',
    'How to answer: short and direct. Say what you changed and how you checked it, in a sentence. No em dashes. Use fenced code blocks only for code the user needs to see.',
    '- The user already sees every tool call and file change on screen. Never restate them: no "File created: <path>", no "Content: …", no echoing what you wrote or a list of the steps you took.',
    ...(project ? [`Project instructions (${project.file}):\n${project.text}`] : []),
  ].join('\n');
}

/** 'always': for the rest of the session. { no }: declined, with what the user wants instead. */
export type Approval = 'yes' | 'always' | 'no' | { no: string };

export interface AgentIO {
  text: (t: string) => void;
  reasoning?: (t: string) => void;
  /** Progress worth showing, e.g. "Loading Qwen 3.5 4B". */
  status?: (s: string) => void;
  /** Something to tell the user outside the reply, e.g. a hook that failed. */
  notice?: (s: string) => void;
  /** A tool is about to run (after approval). */
  toolStart: (name: string, description: string) => void;
  toolEnd: (name: string, result: ToolResult) => void;
  /** Ask before a change; args let the UI preview it (the edit, the file, the command). */
  approve: (name: string, description: string, args: Record<string, unknown>) => Promise<Approval>;
}

export interface Session {
  messages: Message[];
  model: string;
  /** Tools the user chose "always" for, this session. */
  trusted: Set<string>;
  autoApprove: boolean;
  /** Accept-edits mode (shift+tab, like Claude Code): file edits inside the project don't ask; commands still do. */
  acceptEdits?: boolean;
  usage: { input: number; output: number };
  /** Permission rules (.zer0/settings.json): always allow / never allow specific calls. */
  rules?: Rules;
  /** Your hooks (settings.json), run in `cwd`. */
  hooks?: Hooks & { cwd: string };
  /** Custom sub-agents (.zer0/agents, .claude/agents…) the task tool can hand work to. */
  agents?: SubAgent[];
  /** The project folder: files the model changes there are checked before it may finish (ZER0_NO_VERIFY=1 turns it off). */
  cwd?: string;
}

/** One user request: model → tools → model … until it answers without tools (or hits the step limit). */
export async function runTurn(providers: Provider[], session: Session, baseTools: Tool[], input: string | Part[], io: AgentIO, signal: AbortSignal, maxSteps = 60, depth = 0): Promise<void> {
  await turn(providers, session, baseTools, input, io, signal, maxSteps, depth);
  // "stop" hooks: once per finished top-level turn (not for sub-agents, not when interrupted).
  const h = session.hooks;
  if (depth === 0 && h?.stop.length && !signal.aborted) {
    const failed = await runHooks(h.stop, h.cwd, signal);
    if (failed) io.notice?.(failed);
  }
}

async function turn(providers: Provider[], session: Session, baseTools: Tool[], input: string | Part[], io: AgentIO, signal: AbortSignal, maxSteps: number, depth: number): Promise<void> {
  const target = route(providers, session.model);
  if (!target) throw new Error(`No connected provider for "${session.model}". Pick a model (/models) or connect a provider (/connect).`);
  session.messages.push({ role: 'user', content: input });
  // The main agent can hand research to a helper; helpers can't start helpers of their own.
  const tools = depth === 0 ? [...baseTools, taskTool(providers, session, baseTools, io)] : baseTools;
  const byName = new Map(tools.map((t) => [t.spec.function.name, t]));
  let lastCall = '';
  let repeats = 0;
  const changed = new Set<string>(); // files changed this turn, checked before the model may finish
  let checks = 0;
  for (let step = 0; step < maxSteps; step++) {
    // Only what is sent is trimmed to fit; the session keeps the full history.
    // Re-read each step: a local model's real context size is learned when it loads.
    const req = { messages: fitContext(session.messages, contextBudget(target.provider.kind, process.env, session.model)), tools: tools.map((t) => t.spec) };
    const turn =
      target.provider.kind === 'gguf'
        ? await runLocal(target.model, req, { text: io.text, reasoning: io.reasoning, status: io.status }, signal)
        : await chat(target.provider, { model: target.model, ...req }, { text: io.text, reasoning: io.reasoning }, signal);
    if (turn.contextTokens) learnContext(session.model, turn.contextTokens);
    if (turn.usage) {
      session.usage.input += turn.usage.prompt_tokens;
      session.usage.output += turn.usage.completion_tokens;
    }
    session.messages.push({ role: 'assistant', content: turn.text || null, ...(turn.toolCalls.length && { tool_calls: turn.toolCalls }) });
    if (!turn.toolCalls.length) {
      // Before "done" counts: check what this turn changed (small models often finish without building).
      if (session.cwd && changed.size && checks < 2 && !process.env['ZER0_NO_VERIFY'] && !signal.aborted) {
        checks++;
        io.status?.('Checking the changes');
        const v = await verifyChanges(session.cwd, [...changed], signal);
        // Shown only when something's wrong: a passing check after the answer would just be noise.
        if (v.problems) {
          io.toolStart('verify', 'check the changed files');
          io.toolEnd('verify', { content: v.report, isError: true, summary: `${v.problems} problem${v.problems === 1 ? '' : 's'} found · fixing` });
          session.messages.push({ role: 'user', content: `zer0 checked the files you changed and found problems. Fix every one (read the file first), then answer. Don't say it's done until they're fixed.\n${v.report}` });
          continue;
        }
      }
      return;
    }
    for (const call of turn.toolCalls) {
      const tool = byName.get(call.function.name);
      let result: ToolResult;
      if (!tool) result = { content: `Unknown tool "${call.function.name}". Available: ${[...byName.keys()].join(', ')}.`, isError: true };
      else {
        let args: Record<string, unknown>;
        try {
          args = call.function.arguments ? (JSON.parse(call.function.arguments) as Record<string, unknown>) : {};
        } catch {
          result = { content: `Arguments were not valid JSON: ${call.function.arguments.slice(0, 200)}`, isError: true };
          session.messages.push({ role: 'tool', tool_call_id: call.id, content: result.content });
          continue;
        }
        const name = call.function.name;
        // A model stuck repeating the identical call gets told instead of looping until the step limit.
        const signature = `${name} ${JSON.stringify(args)}`;
        repeats = signature === lastCall ? repeats + 1 : 1;
        lastCall = signature;
        if (repeats >= 3) {
          session.messages.push({ role: 'tool', tool_call_id: call.id, content: 'You have made this exact call 3 times in a row. It will not give a different result: change approach, or answer the user with what you have.' });
          continue;
        }
        const description = tool.describe(args);
        const rule = session.rules ? ruleFor(session.rules, name, args) : null;
        if (rule === 'deny') {
          result = { content: `Blocked by a permission rule in .zer0/settings.json: ${description}. Don't retry it; find another way or tell the user.`, isError: true, summary: 'blocked by a permission rule' };
          io.toolStart(name, description);
          io.toolEnd(name, result);
          session.messages.push({ role: 'tool', tool_call_id: call.id, content: result.content });
          continue;
        }
        const editInProject = session.acceptEdits && EDIT_TOOLS.has(name) && !!session.cwd && isInside(session.cwd, String(args['path'] ?? ''));
        const needsAsk = rule !== 'allow' && tool.risk(args) === 'change' && !session.autoApprove && !editInProject && !session.trusted.has(name);
        const decision: Approval = needsAsk ? await io.approve(name, description, args) : 'yes';
        if (decision === 'always') session.trusted.add(name);
        if (decision === 'no') result = { content: 'The user declined this action. Ask what they want instead, or try another approach.', isError: true };
        else if (typeof decision === 'object') result = { content: `The user declined this action and said what to do instead: ${decision.no}\nDo that.`, isError: true, summary: `declined: ${decision.no.slice(0, 80)}` };
        else {
          io.toolStart(name, description);
          try {
            result = await tool.run(args, signal);
            if (result.changed && !result.isError) changed.add(result.changed.path);
            // afterEdit hooks (formatters, linters): failures go back to the model to fix.
            const h = session.hooks;
            if (h?.afterEdit.length && !result.isError && (name === 'edit_file' || name === 'multi_edit' || name === 'write_file') && typeof args['path'] === 'string') {
              const failed = await runHooks(h.afterEdit, h.cwd, signal, args['path']);
              if (failed) result = { ...result, content: `${result.content}\n\n${failed}` };
            }
          } catch (err) {
            result = { content: err instanceof Error ? err.message : String(err), isError: true };
          }
          io.toolEnd(name, result);
        }
      }
      session.messages.push({ role: 'tool', tool_call_id: call.id, content: result.content });
      if (signal.aborted) return;
    }
  }
  io.text(`\n(Stopped after ${maxSteps} steps. Say "continue" to keep going.)\n`);
}

/**
 * /compact: the model summarises the conversation so far (no tools), and the session continues from
 * that summary instead of the full history. Frees context on long sessions.
 */
export async function compact(providers: Provider[], session: Session, signal: AbortSignal): Promise<string> {
  const target = route(providers, session.model);
  if (!target) throw new Error(`No connected provider for "${session.model}".`);
  const ask: Message = {
    role: 'user',
    content:
      'Summarise this conversation so it can continue without the full history: the goal, what has been done (files changed and how), decisions made, open problems, and the next steps. Be specific: paths, names, commands. Plain text, under 300 words.',
  };
  const req = { messages: fitContext([...session.messages, ask], contextBudget(target.provider.kind, process.env, session.model)) };
  const turn =
    target.provider.kind === 'gguf' ? await runLocal(target.model, req, {}, signal) : await chat(target.provider, { model: target.model, ...req }, {}, signal);
  const summary = turn.text.trim();
  if (!summary) throw new Error('The model returned an empty summary; nothing was changed.');
  session.messages.splice(1, session.messages.length - 1, { role: 'user', content: `Summary of our conversation so far:\n\n${summary}` }, { role: 'assistant', content: 'Understood. I will continue from this summary.' });
  return summary;
}

/**
 * Sub-agents: `task` hands a self-contained research job to a helper with a fresh context and
 * read-only tools. Only its report comes back, so a broad search doesn't fill the main context.
 */
/** Claude Code's tool names, so agent files written for it work here too. */
const CLAUDE_TOOLS: Record<string, string> = {
  read: 'read_file', write: 'write_file', edit: 'edit_file', multiedit: 'multi_edit', bash: 'run_command', grep: 'search', glob: 'list_files', ls: 'list_files',
  webfetch: 'web_fetch', websearch: 'web_search', todowrite: 'todo_write', killshell: 'kill_shell',
};

export function taskTool(providers: Provider[], parent: Session, tools: Tool[], io: AgentIO): Tool {
  const readOnly = tools.filter((t) => READ_ONLY.has(t.spec.function.name) && t.spec.function.name !== 'todo_write');
  const agents = parent.agents ?? [];
  const toolsFor = (names: string[] | null) =>
    names ? tools.filter((t) => names.some((n) => (CLAUDE_TOOLS[n.toLowerCase()] ?? n) === t.spec.function.name)) : readOnly;
  return {
    spec: {
      type: 'function',
      function: {
        name: 'task',
        description: [
          'Hand a self-contained job to a helper with its own fresh context, e.g. "find everywhere auth tokens are validated and explain the flow". Returns its report. Use it for broad searches that would fill your context.',
          'Helpers (subagent_type):',
          '- general: research with read-only tools (read, list, search, web); do edits yourself',
          ...agents.map((a) => `- ${a.name}: ${a.description}`),
        ].join('\n'),
        parameters: {
          type: 'object',
          properties: {
            description: { type: 'string', description: 'A few words, shown to the user' },
            prompt: { type: 'string', description: 'The full job: what to do and what to report' },
            subagent_type: { type: 'string', enum: ['general', ...agents.map((a) => a.name)], description: 'Which helper (default general)' },
          },
          required: ['description', 'prompt'],
        },
      },
    },
    risk: () => 'none', // the helper's own steps ask when they need to
    describe: (a) => `task: ${String(a['description'] ?? 'research')}${a['subagent_type'] && a['subagent_type'] !== 'general' ? ` (${String(a['subagent_type'])})` : ''}`,
    async run(a, signal) {
      const agent = agents.find((x) => x.name === a['subagent_type']);
      if (a['subagent_type'] && a['subagent_type'] !== 'general' && !agent)
        return { content: `No helper called "${String(a['subagent_type'])}". Available: general${agents.map((x) => `, ${x.name}`).join('')}.`, isError: true };
      const system = parent.messages[0]?.role === 'system' ? parent.messages[0].content : '';
      const helperTools = toolsFor(agent?.tools ?? null);
      const canChange = helperTools.some((t) => !READ_ONLY.has(t.spec.function.name));
      const helper: Session = {
        messages: [
          {
            role: 'system',
            content: agent
              ? `${system}\n\nYou are now the "${agent.name}" helper for zer0. ${agent.prompt}\n\nWhen done, reply with a concise report of what you found or changed (file paths and line numbers). Do not ask questions.`
              : `${system}\n\nYou are now a research helper for zer0. Investigate using your read-only tools, then reply with a concise report: findings with file paths and line numbers, and anything uncertain. Do not ask questions; you can't change files.`,
          },
        ],
        model: agent?.model && route(providers, agent.model) ? agent.model : parent.model,
        trusted: parent.trusted,
        autoApprove: parent.autoApprove,
        acceptEdits: parent.acceptEdits,
        usage: parent.usage, // counted in the session's totals
        rules: parent.rules,
        cwd: parent.cwd,
        hooks: parent.hooks,
      };
      let report = '';
      let steps = 0;
      await runTurn(
        providers,
        helper,
        helperTools,
        String(a['prompt'] ?? ''),
        {
          text: (t) => (report += t),
          toolStart: (_n, d) => io.status?.(`${agent?.name ?? 'task'}: ${d} (${++steps})`),
          toolEnd: () => {},
          // A helper that may change things asks you the usual way; a read-only one never needs to.
          approve: canChange ? io.approve : async () => 'no',
        },
        signal,
        25,
        1,
      );
      const text = report.trim() || '(the helper returned no report)';
      return { content: text, summary: `${steps} ${steps === 1 ? 'step' : 'steps'} · ${text.split('\n')[0]!.slice(0, 80)}` };
    },
  };
}
