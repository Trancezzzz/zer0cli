import { existsSync, readFileSync } from 'node:fs';
import { platform, release } from 'node:os';
import { join } from 'node:path';
import { chat, type Message } from './api';
import { runLocal } from './local-worker';
import { route, type Provider } from './config';
import { shell, type Tool, type ToolResult } from './tools';

/** The project's own instructions, like Claude Code's CLAUDE.md or Codex's AGENTS.md. */
export function projectInstructions(root: string): { file: string; text: string } | null {
  for (const file of ['ZER0.md', 'AGENTS.md', 'CLAUDE.md']) {
    const p = join(root, file);
    if (existsSync(p)) return { file, text: readFileSync(p, 'utf8').slice(0, 30_000) };
  }
  return null;
}

export function systemPrompt(root: string, now = new Date()): string {
  const project = projectInstructions(root);
  return [
    'You are zer0, a coding agent working in the user\'s terminal. You read, write and run code in their project using your tools.',
    `Project folder: ${root}. OS: ${platform()} ${release()}. Shell for run_command: ${shell().name}. Today: ${now.toISOString().slice(0, 10)}.`,
    'How to work:',
    '- Use tools only when the request is about this project\'s files or needs a command. Answer greetings and general questions directly, without tools. Never claim you changed something unless a tool result says so.',
    '- Look before you change: list or search files, then read the relevant ones. Never guess file contents.',
    '- Make the smallest correct change that fully solves the task. Match the code style already there.',
    '- Use edit_file for changes to existing files (exact old_string from a fresh read); write_file only for new files or full rewrites.',
    '- Verify: run the build, tests or the program with run_command after changing code, and fix what fails.',
    '- For work with several steps, keep a checklist with todo_write: one item in_progress at a time, marked done as you finish.',
    '- Use fetch_url to read documentation or a page the user links, rather than guessing an API.',
    '- Carry the task through on your own across many steps. Ask the user only when a wrong guess would waste real effort.',
    '- Never print secrets, never run destructive commands (deleting data, force-pushing, rewriting history) unless the user asked for exactly that.',
    'How to answer: short and direct. Say what you changed and how you checked it, with file paths. No em dashes. Use fenced code blocks only for code the user needs to see.',
    ...(project ? [`Project instructions (${project.file}):\n${project.text}`] : []),
  ].join('\n');
}

export type Approval = 'yes' | 'always' | 'no';

export interface AgentIO {
  text: (t: string) => void;
  reasoning?: (t: string) => void;
  /** Progress worth showing, e.g. "Loading Qwen 3.5 4B". */
  status?: (s: string) => void;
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
  usage: { input: number; output: number };
}

/** One user request: model → tools → model … until it answers without tools (or hits the step limit). */
export async function runTurn(providers: Provider[], session: Session, tools: Tool[], input: string, io: AgentIO, signal: AbortSignal, maxSteps = 60): Promise<void> {
  const target = route(providers, session.model);
  if (!target) throw new Error(`No connected provider for "${session.model}". Pick a model (/models) or connect a provider (/connect).`);
  session.messages.push({ role: 'user', content: input });
  const byName = new Map(tools.map((t) => [t.spec.function.name, t]));
  for (let step = 0; step < maxSteps; step++) {
    const req = { messages: session.messages, tools: tools.map((t) => t.spec) };
    const turn =
      target.provider.kind === 'gguf'
        ? await runLocal(target.model, req, { text: io.text, reasoning: io.reasoning, status: io.status }, signal)
        : await chat(target.provider, { model: target.model, ...req }, { text: io.text, reasoning: io.reasoning }, signal);
    if (turn.usage) {
      session.usage.input += turn.usage.prompt_tokens;
      session.usage.output += turn.usage.completion_tokens;
    }
    session.messages.push({ role: 'assistant', content: turn.text || null, ...(turn.toolCalls.length && { tool_calls: turn.toolCalls }) });
    if (!turn.toolCalls.length) return;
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
        const description = tool.describe(args);
        const needsAsk = tool.risk(args) === 'change' && !session.autoApprove && !session.trusted.has(name);
        const decision: Approval = needsAsk ? await io.approve(name, description, args) : 'yes';
        if (decision === 'always') session.trusted.add(name);
        if (decision === 'no') result = { content: 'The user declined this action. Ask what they want instead, or try another approach.', isError: true };
        else {
          io.toolStart(name, description);
          try {
            result = await tool.run(args, signal);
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
