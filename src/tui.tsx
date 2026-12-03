import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { Box, measureElement, render, Static, Text, useApp, useInput, usePaste, useStdout, type DOMElement } from 'ink';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { listAllModels, listModels } from './api';
import { compact, runTurn, systemPrompt, type Approval, type Session } from './agent';
import { loadProviders, loadState, PRESETS, presetConnection, route, saveKey, saveState, type Provider } from './config';
import { diffLines, entryLines, markdownLines, pad, stepTitle, style, theme, welcomeLines } from './render';
import { backspace, cleanPaste, del, deleteWordLeft, end, home, insert, killToEnd, killToStart, left, right, vertical, wordLeft, wordRight } from './editor';
import { listSessions, newSession, saveSession, titleFrom, type Agent, type Entry, type SavedSession } from './sessions';
import { projectFiles, READ_ONLY, runShell, type Tool } from './tools';
import { listRules, loadRules, saveRule, suggestRule } from './permissions';
import { loadCommands, runCustom } from './commands';
import { loadHooks } from './hooks';
import { bar, clipboardImage, contextUsage, copyToClipboard, rememberNote, sessionMarkdown } from './session-tools';
import { tmpdir } from 'node:os';
import { runDoctor } from './doctor';
import { findIde, ideContext, ideNote, ideStatus, type IdeContext } from './ide';
import { updateNotice } from './update';
import { contextBudget } from './context';
import { withAttachments } from './attach';
import { createMcp, saveMcpServer, type Mcp, type McpStatus } from './mcp';
import { loadAgents, loadPlugins, loadSkills, pluginCommandDirs, skillTool } from './extensions';
import { configDir, setDisabled } from './config';

const SPINNER = ['·', '✢', '✳', '✶', '✻', '✽', '✻', '✶', '✳', '✢'];
/** What zer0 says it's doing while it thinks: one per turn, for a little personality (like Claude Code). */
const VERBS = ['Thinking', 'Pondering', 'Tinkering', 'Brewing', 'Crunching', 'Noodling', 'Conjuring', 'Wrangling', 'Puzzling', 'Forging', 'Untangling', 'Cooking', 'Scheming', 'Mulling'];
const tokensText = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const PLAN_NOTE =
  '\n\n(Plan mode: investigate with the read-only tools, then reply with a short, concrete step-by-step plan: files to change and how, and how to verify. Do not change anything yet.)';

interface DialogItem {
  label: string;
  hint?: string;
  /** A mark before the label: ● current, ✓ connected, ○ not connected, + add. */
  icon?: string;
  /** Section header shown above the first item of each group. */
  group?: string;
  run: () => void;
}
type Dialog = {
  title: string;
  items: DialogItem[];
  loading?: boolean;
  /** A line under the title: what's happening, or what went wrong (tone). */
  note?: string;
  tone?: 'info' | 'error';
  /** A text field instead of a list (e.g. pasting an API key). */
  input?: { label: string; secret?: boolean; note?: string; error?: string; submit: (value: string) => void };
} | null;

export interface TuiOptions {
  providers: Provider[];
  tools: Tool[];
  cwd: string;
  version: string;
  /** A session to continue (zer0 -c, zer0 -r <id>). */
  resume?: SavedSession;
  /** zer0 -r: open the session picker on start. */
  pickSession?: boolean;
  /** --dangerously-skip-permissions: shown as a warning while auto-approve is on. */
  dangerous?: boolean;
  /** Told about the session each time it's saved (for the "resume with" hint on quit). */
  onSession?: (s: SavedSession) => void;
  /** Fill the window (like opencode) instead of printing into the terminal (like Claude Code). */
  fullscreen?: boolean;
  /** null: nothing chosen yet, so the app opens the model (or connect) dialog first. */
  model: string | null;
  autoApprove: boolean;
  project: string | null;
}

/** Undo and /rewind keep whole files as they were: enough history to be useful, not unbounded. */
const MAX_TURNS = 30;
const MAX_UNDO = 200;

const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60_000);
  return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};

/** The word being typed at the cursor, if it is an @mention. */
const mentionAt = (value: string, cursor: number) => /(?:^|\s)@([^\s@]*)$/.exec(value.slice(0, cursor))?.[1] ?? null;

function useSize() {
  // The stream Ink draws to (a real TTY at runtime; Ink types it loosely).
  const stdout = useStdout().stdout as NodeJS.WriteStream;
  const [size, setSize] = useState({ cols: stdout.columns || 100, rows: stdout.rows || 30 });
  useEffect(() => {
    const on = () => setSize({ cols: stdout.columns || 100, rows: stdout.rows || 30 });
    stdout.on('resize', on);
    return () => void stdout.off('resize', on);
  }, [stdout]);
  return size;
}

export function App(opts: TuiOptions) {
  const { tools, cwd, version } = opts;
  const [providers, setProviders] = useState(opts.providers);
  const { exit } = useApp();
  const { cols, rows } = useSize();

  // --- session -------------------------------------------------------------------------------
  const [saved, setSaved] = useState<SavedSession>(() => (opts.resume ? { ...opts.resume, model: opts.model ?? opts.resume.model } : newSession(cwd, opts.model ?? '', systemPrompt(cwd))));
  const [, bump] = useState(0);
  const refresh = () => bump((n) => n + 1);
  const trusted = useRef(new Set<string>());
  const [autoApprove, setAutoApprove] = useState(opts.autoApprove);
  const [acceptEdits, setAcceptEdits] = useState(false);
  // Rules are re-read each turn, so edits to .zer0/settings.json apply at once.
  const agentSession = (): Session => ({ messages: saved.messages, model: saved.model, trusted: trusted.current, autoApprove, acceptEdits, usage: saved.usage, rules: loadRules(cwd), hooks: { ...loadHooks(), cwd }, cwd, agents: loadAgents(cwd, undefined, plugins) });
  const add = (e: Entry) => {
    saved.entries.push(e);
    refresh();
  };

  // --- run state -----------------------------------------------------------------------------
  const [live, setLive] = useState('');
  const liveRef = useRef('');
  const [busy, setBusy] = useState<{ since: number; label: string } | null>(null);
  const abort = useRef<AbortController | null>(null);
  // typing: the answer to "what should zer0 do instead?" while it's being written.
  const [approval, setApproval] = useState<{ tool: string; description: string; args: Record<string, unknown>; resolve: (a: Approval) => void; sel: number; rule: string; typing?: string } | null>(null);
  const queue = useRef<string[]>([]);
  const notes = useRef<string[]>([]); // context for the next message (shell output, undo)
  const undo = useRef<{ path: string; before: string | null }[]>([]);
  const turns = useRef<{ messages: number; prompt: string; changes: { path: string; before: string | null }[] }[]>([]);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => setTick((n) => n + 1), 90);
    return () => clearInterval(t);
  }, [busy]);

  // --- input ---------------------------------------------------------------------------------
  const [value, setValue] = useState('');
  const [cursor, setCursor] = useState(0);
  const [history, setHistory] = useState<string[]>([]);
  const [back, setBack] = useState(-1);
  const [suggest, setSuggest] = useState(0);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [filter, setFilter] = useState('');
  const [dsel, setDsel] = useState(0);
  const [leader, setLeader] = useState(false);
  const lastCtrlC = useRef(0);
  const lastEsc = useRef(0);
  // Pasted screenshots: "[Image #1]" in the prompt → the saved PNG.
  const pasted = useRef(new Map<string, string>());
  // This turn: characters received (≈ tokens × 4) and its verb.
  const turnChars = useRef(0);
  const verb = useRef('Thinking');
  const [flash, setFlash] = useState<string | null>(null);
  // Quitting: the prompt and status bar are cleared first, then zer0 exits (only the conversation stays).
  const [quitting, setQuitting] = useState(false);
  useEffect(() => {
    if (!quitting) return;
    persist();
    exit();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once, after the cleared frame is drawn
  }, [quitting]);
  const [files, setFiles] = useState<string[]>([]);
  // Plugins and skills: reloaded when switched on or off (pluginTick / skillTick).
  const [pluginTick, setPluginTick] = useState(0);
  const [skillTick, setSkillTick] = useState(0);
  const plugins = useMemo(() => loadPlugins(), [pluginTick]); // eslint-disable-line react-hooks/exhaustive-deps -- reload on toggle
  const skills = useMemo(() => loadSkills(cwd, undefined, plugins), [cwd, plugins, skillTick]); // eslint-disable-line react-hooks/exhaustive-deps -- reload on toggle
  const skillT = useMemo(() => skillTool(skills), [skills]);
  // MCP servers connect in the background; their tools join once ready. Recreated when servers are
  // added or removed, or plugins (which can bring servers) change.
  const [mcpConfigTick, setMcpConfigTick] = useState(0);
  const [, setMcpTick] = useState(0);
  const mcpRef = useRef<Mcp | null>(null);
  useEffect(() => {
    const m = createMcp(cwd, { onChange: () => setMcpTick((t) => t + 1) });
    mcpRef.current = m;
    void m.start().then(() => {
      const failed = m.list().filter((x) => x.state === 'failed');
      if (mcpConfigTick === 0 && failed.length) add({ kind: 'info', text: `MCP: ${failed.map((x) => `${x.name} failed (${x.error})`).join(' · ')}. /mcp to retry.` });
    });
    return () => {
      mcpRef.current = null;
      void m.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reconnect only when the server list changes
  }, [cwd, pluginTick, mcpConfigTick]);
  const mcpStatus = (): McpStatus[] => mcpRef.current?.list() ?? [];
  useEffect(() => void projectFiles(cwd).then(setFiles), [cwd]);
  // VS Code (the zer0 companion): what's open there, for the status bar. Checked every 1.5 s.
  const [ide, setIde] = useState<IdeContext | null>(null);
  useEffect(() => {
    let last = '';
    const poll = async () => {
      const link = findIde(cwd);
      const ctx = link ? await ideContext(link, 500) : null;
      const key = ctx ? ideStatus(ctx) : '';
      if (key !== last) {
        last = key;
        setIde(ctx);
      }
    };
    void poll();
    const t = setInterval(() => void poll(), 1500);
    return () => clearInterval(t);
  }, [cwd]);
  // Once a day: a newer zer0 is out? (like Claude Code's update notice)
  useEffect(() => void updateNotice(version).then((n) => n && add({ kind: 'info', text: n })), []); // eslint-disable-line react-hooks/exhaustive-deps -- once, on start
  // First run: nothing connected → connect a provider; connected but no model chosen → pick one.
  useEffect(() => {
    if (opts.pickSession) return openSessions(true);
    if (saved.model) return;
    if (providers.some((p) => p.source !== 'local')) openModels();
    else openConnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on start
  }, []);

  const setInput = (v: string, c = v.length) => {
    setValue(v);
    setCursor(c);
    setSuggest(0);
  };
  const say = (msg: string) => {
    setFlash(msg);
    setTimeout(() => setFlash((f) => (f === msg ? null : f)), 2500);
  };

  // --- actions -------------------------------------------------------------------------------
  // Streaming text is drawn in batches (~25 a second), not on every token: long replies stay smooth.
  const liveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showLive = () => {
    liveTimer.current ??= setTimeout(() => {
      liveTimer.current = null;
      setLive(liveRef.current);
    }, 40);
  };
  const flushLive = () => {
    if (liveTimer.current) clearTimeout(liveTimer.current);
    liveTimer.current = null;
    if (liveRef.current.trim()) saved.entries.push({ kind: 'assistant', text: liveRef.current });
    liveRef.current = '';
    setLive('');
  };

  const persist = () => {
    opts.onSession?.(saved);
    try {
      saveSession(saved);
    } catch {
      /* a read-only disk shouldn't break the session */
    }
  };

  async function ask(text: string) {
    if (busy) {
      queue.current.push(text);
      return say(`Queued: it runs when zer0 finishes (${queue.current.length} waiting)`);
    }
    if (!route(providers, saved.model)) {
      setInput(text);
      say('Pick a model first');
      return providers.some((p) => p.source !== 'local') ? openModels() : openConnect();
    }
    if (!saved.entries.some((e) => e.kind === 'user')) saved.title = titleFrom(text);
    add({ kind: 'user', text });
    // @path mentions: text files go in as their contents, images as images.
    // [Image #1] placeholders from pasted screenshots become real image attachments.
    const withImages = text.replace(/\[Image #(\d+)\]/g, (m) => (pasted.current.has(m) ? `@${pasted.current.get(m)}` : m));
    // What the user is looking at in VS Code right now (open file, selection, errors), if it's connected.
    const link = findIde(cwd);
    const editor = link ? await ideContext(link) : null;
    const seen = editor ? ideNote(editor, cwd) : null;
    const message = withAttachments([...notes.current, ...(seen ? [seen] : []), withImages].join('\n\n'), cwd, saved.agent === 'plan' ? PLAN_NOTE : '');
    notes.current = [];
    // A checkpoint: where this turn starts, and every file it changes (for /rewind).
    setScroll(0);
    const turn = { messages: saved.messages.length, prompt: text, changes: [] as { path: string; before: string | null }[] };
    const started = Date.now();
    turnChars.current = 0;
    verb.current = VERBS[Math.floor(Math.random() * VERBS.length)]!;
    turns.current.push(turn);
    if (turns.current.length > MAX_TURNS) turns.current.splice(0, turns.current.length - MAX_TURNS);
    const ctrl = new AbortController();
    abort.current = ctrl;
    setBusy({ since: Date.now(), label: 'Thinking' });
    let running = ''; // the step now running, for its transcript line
    let runningName = '';
    let stepStart = 0;
    let thinkingSince = 0; // reasoning models: shown afterwards as "Thought for Ns"
    const doneThinking = () => {
      if (!thinkingSince) return;
      if (Date.now() - thinkingSince >= 2000) saved.entries.push({ kind: 'thought', ms: Date.now() - thinkingSince }); // short ones are noise
      thinkingSince = 0;
    };
    const session = agentSession();
    // Plan mode: read-only built-ins only (MCP tools can do anything, so they wait for Build).
    const extra = skillT ? [skillT] : [];
    const allowed = saved.agent === 'plan' ? [...tools.filter((t) => READ_ONLY.has(t.spec.function.name)), ...extra] : [...tools, ...extra, ...(mcpRef.current?.tools() ?? [])];
    try {
      await runTurn(providers, session, allowed, message, {
        text: (t) => {
          doneThinking();
          turnChars.current += t.length;
          liveRef.current += t;
          showLive();
        },
        reasoning: (t) => {
          turnChars.current += t.length;
          if (!thinkingSince) thinkingSince = Date.now();
        },
        status: (s) => setBusy({ since: Date.now(), label: `${s}…` }),
        notice: (s) => say(s),
        toolStart: (name, description) => {
          doneThinking();
          flushLive();
          running = description;
          runningName = name;
          stepStart = Date.now();
          setBusy({ since: Date.now(), label: description });
        },
        toolEnd: (_n, r) => {
          if (r.changed) {
            undo.current.push(r.changed);
            if (undo.current.length > MAX_UNDO) undo.current.splice(0, undo.current.length - MAX_UNDO);
            turn.changes.push(r.changed);
          }
          if (r.todos) saved.entries.push({ kind: 'todos', items: r.todos }); // the checklist itself is the step
          else saved.entries.push({ kind: 'tool', name: runningName, description: running, ok: !r.isError, summary: r.summary ?? (r.isError ? r.content.split('\n')[0]!.slice(0, 160) : ''), diff: r.diff, ms: Date.now() - stepStart, ...(r.output !== undefined && { output: r.output }) });
          setBusy({ since: Date.now(), label: 'Thinking' });
          refresh();
        },
        approve: (tool, description, args) =>
          new Promise<Approval>((done) => {
            flushLive();
            const rule = suggestRule(tool, args);
            // "always allow in this project": saved to .zer0/settings.json, and applies for the rest of this turn too.
            const resolve = (a: Approval | 'project') => {
              if (a !== 'project') return done(a);
              saveRule('allow', rule, 'project', cwd);
              session.rules = { allow: [...(session.rules?.allow ?? []), rule], deny: session.rules?.deny ?? [] };
              say(`Saved: always allow ${rule} in this project (/permissions to change)`);
              done('yes');
            };
            setApproval({ tool, description, args, resolve: resolve as (a: Approval) => void, sel: 0, rule });
          }),
      }, ctrl.signal);
    } catch (err) {
      doneThinking();
      if (!ctrl.signal.aborted) saved.entries.push({ kind: 'error', text: `Error: ${(err as Error).message}` });
    } finally {
      flushLive();
      if (ctrl.signal.aborted) saved.entries.push({ kind: 'info', text: 'Interrupted. Tell zer0 what to do instead.' });
      abort.current = null;
      setBusy(null);
      persist();
      refresh();
      // A long turn just finished: ring the terminal bell (taskbar flash / tab badge) in case you switched away.
      if (!ctrl.signal.aborted && Date.now() - started > 30_000 && !process.env['ZER0_NO_BELL']) process.stdout.write('\x07');
      const next = queue.current.shift();
      if (next) setTimeout(() => void ask(next), 0);
      else if (!ctrl.signal.aborted && !process.env['ZER0_NO_AUTO_COMPACT'] && saved.messages.length >= 4 && contextUsage(saved.messages).total >= 0.9 * contextBudget(route(providers, saved.model)?.provider.kind, process.env, saved.model)) {
        setTimeout(() => void doCompact(true), 0);
      }
    }
  }

  function shell(command: string) {
    setBusy({ since: Date.now(), label: `$ ${command}` });
    const ctrl = new AbortController();
    abort.current = ctrl;
    void runShell(command, cwd, ctrl.signal, 600_000).then(({ code, output }) => {
      abort.current = null;
      add({ kind: 'shell', command, output: output || '(no output)', ok: code === 0 });
      notes.current.push(`I ran \`${command}\` in the project folder (exit code ${code}). Output:\n\`\`\`\n${output.slice(-4000)}\n\`\`\``);
      setBusy(null);
      persist();
    });
  }

  /** /rewind: undo the whole last turn: every file back as it was, the turn removed from the conversation, its prompt back in the box. */
  /** Goes back to just before one of your earlier prompts (the last by default): files and conversation. */
  function rewind(count = 1) {
    if (busy) return say('Wait for zer0 to finish (or press esc) first');
    if (!turns.current.length) return say('Nothing to rewind in this session');
    const undone = turns.current.splice(Math.max(0, turns.current.length - count));
    const changes = undone.flatMap((t) => t.changes);
    // Restore newest first, so a file changed several times ends up as it was before the first of them.
    for (const c of [...changes].reverse()) {
      if (c.before === null) rmSync(c.path, { force: true });
      else writeFileSync(c.path, c.before);
    }
    undo.current = undo.current.filter((u) => !changes.includes(u));
    saved.messages.splice(undone[0]!.messages);
    const files = new Set(changes.map((c) => relative(cwd, c.path).split(sep).join('/')));
    const what = undone.length === 1 ? 'the last turn' : `${undone.length} turns`;
    add({ kind: 'info', text: `Rewound ${what}${files.size ? `: restored ${[...files].join(', ')}` : ' (no files changed)'}. That prompt is back in the box.` });
    setInput(undone[0]!.prompt);
    persist();
  }

  /** /rewind or esc esc (like Claude Code): pick which of your prompts to go back to. */
  function openRewind() {
    if (busy) return say('Wait for zer0 to finish (or press esc) first');
    const list = [...turns.current].reverse();
    if (!list.length) return say('Nothing to rewind in this session');
    openDialog({
      title: 'Rewind to before…',
      note: 'Files zer0 changed since then go back too, and the conversation continues from there. The prompt goes back in the box to edit.',
      items: list.map((t, i): DialogItem => {
        const n = new Set(list.slice(0, i + 1).flatMap((x) => x.changes.map((c) => c.path))).size;
        return { label: t.prompt.replace(/\s+/g, ' ').slice(0, 90), hint: `${i === 0 ? 'last turn' : `${i + 1} turns back`}${n ? ` · ${n} file${n === 1 ? '' : 's'}` : ''}`, run: () => rewind(i + 1) };
      }),
    });
  }

  function undoLast() {
    const last = undo.current.pop();
    if (!last) return say('Nothing to undo');
    if (last.before === null) rmSync(last.path, { force: true });
    else writeFileSync(last.path, last.before);
    const rel = relative(cwd, last.path).split(sep).join('/');
    add({ kind: 'info', text: `Undid zer0's last change to ${rel}.` });
    notes.current.push(`(I undid your last change to ${rel}; it is back to how it was before.)`);
  }

  async function doCompact(auto = false) {
    if (busy && !auto) return say('Wait for zer0 to finish first');
    if (saved.messages.length < 4) return say('Nothing to compact yet');
    const ctrl = new AbortController();
    abort.current = ctrl;
    setBusy({ since: Date.now(), label: auto ? 'The context is nearly full: compacting the conversation' : 'Compacting the conversation' });
    try {
      const summary = await compact(providers, agentSession(), ctrl.signal);
      add({ kind: 'info', text: `Compacted: the conversation now continues from a ${summary.split(/\s+/).length}-word summary.` });
      persist();
    } catch (err) {
      if (!ctrl.signal.aborted) add({ kind: 'error', text: `Couldn't compact: ${(err as Error).message}` });
    } finally {
      abort.current = null;
      setBusy(null);
    }
  }

  const startNew = () => {
    persist();
    if (abort.current) abort.current.abort();
    setSaved(newSession(cwd, saved.model, systemPrompt(cwd)));
    undo.current = [];
    turns.current = [];
    trusted.current = new Set();
  };
  const setAgent = (a: Agent) => {
    saved.agent = a;
    refresh();
    say(a === 'plan' ? 'Plan: read-only, proposes a plan first' : 'Build: can edit files and run commands');
  };
  const openDialog = (d: NonNullable<Dialog>) => {
    setDialog(d);
    setFilter('');
    setDsel(0);
  };
  const chooseModel = (id: string) => {
    saved.model = id;
    const recent = [id, ...(loadState().recent ?? []).filter((r) => r !== id)].slice(0, 5);
    saveState({ model: id, recent }); // remembered for next time
    refresh();
    say(`Model: ${id}`);
  };
  const providerName = (id: string) => providers.find((p) => id.startsWith(`${p.id}/`))?.name ?? id.split('/')[0]!;
  /** Models grouped by provider, recently used first; providers that failed are explained in the panel. */
  const openModels = (from: Provider[] = providers) => {
    openDialog({ title: 'Choose a model', items: [], loading: true });
    void listAllModels(from).then(({ models, errors }) => {
      const recent = (loadState().recent ?? []).filter((r) => models.includes(r));
      const item = (id: string, group: string): DialogItem => ({
        label: id.slice(id.indexOf('/') + 1),
        hint: id.startsWith('local/') ? 'runs on this computer' : undefined,
        icon: id === saved.model ? '●' : undefined,
        group,
        run: () => chooseModel(id),
      });
      const items: DialogItem[] = [
        ...recent.map((id) => item(id, 'Recent')),
        ...models.filter((m) => !recent.includes(m)).map((id) => item(id, providerName(id))),
        { label: 'Connect another provider…', hint: 'API key or local server', icon: '+', group: ' ', run: openConnect },
      ];
      setDialog((d) =>
        d?.title === 'Choose a model'
          ? {
              title: 'Choose a model',
              note: errors.length ? errors.map((e) => `${e.provider.name}: ${e.message}`).join(' · ') : models.length ? undefined : 'No models yet. Connect a provider, or start Ollama / LM Studio.',
              tone: errors.length ? 'error' : 'info',
              items,
            }
          : d,
      );
      setDsel(Math.max(0, items.findIndex((i) => i.icon === '●'))); // start on the current model
    });
  };
  /** Cloud providers (key status) and this computer (downloaded models, local servers checked live). */
  const openConnect = () => {
    const local = providers.find((p) => p.kind === 'gguf');
    const servers = PRESETS.filter((p) => p.local);
    const build = (status: Record<string, string>): DialogItem[] => [
      ...PRESETS.filter((p) => !p.local).map((p): DialogItem => {
        const current = providers.find((x) => x.id === p.id);
        return {
          label: p.name,
          icon: current ? '✓' : '○',
          hint: current ? (current.source === 'env' ? `connected · ${p.env[0]}` : 'connected') : 'add an API key',
          group: 'Cloud',
          run: () => askKey(p.id),
        };
      }),
      ...(local ? [{ label: 'Models downloaded in zer0bot', icon: '✓', hint: 'ready, no key needed', group: 'This computer', run: () => openModels([local]) }] : []),
      ...servers.map((p): DialogItem => ({
        label: p.name.replace(' (this computer)', ''),
        icon: status[p.id]?.startsWith('running') ? '✓' : '○',
        hint: status[p.id] ?? 'checking…',
        group: 'This computer',
        run: () => (status[p.id]?.startsWith('running') ? openModels(providers.filter((x) => x.id === p.id)) : say(`${p.name.replace(' (this computer)', '')} isn't running. Start it, then try again.`)),
      })),
      { label: 'Custom server (URL)…', icon: '+', hint: 'any OpenAI-compatible server', group: 'This computer', run: () => askServer() },
    ];
    openDialog({ title: 'Connect a provider', items: build({}) });
    const status: Record<string, string> = {};
    void Promise.all(
      servers.map(async (p) => {
        try {
          const ids = await listModels({ baseUrl: p.baseUrl, apiKey: '' }, AbortSignal.timeout(1500));
          status[p.id] = `running · ${ids.length} ${ids.length === 1 ? 'model' : 'models'}`;
        } catch {
          status[p.id] = 'not running';
        }
      }),
    ).then(() => setDialog((d) => (d?.title === 'Connect a provider' ? { ...d, items: build(status) } : d)));
  };
  /** Any OpenAI-compatible server (another port, another machine): checked by listing its models. */
  const askServer = (problem?: string) =>
    openDialog({
      title: 'Connect a server',
      items: [],
      input: {
        label: 'URL',
        note: 'For example http://127.0.0.1:8080/v1 (llama.cpp, LocalAI, vLLM, or a server on your network).',
        error: problem,
        submit: (url) => {
          const u = url.trim().replace(/\/+$/, '');
          if (!/^https?:\/\//.test(u)) return askServer('Start the URL with http:// or https://');
          openDialog({ title: 'Connect a server', items: [], loading: true, note: `Checking ${u}…` });
          listModels({ baseUrl: u, apiKey: '' }, AbortSignal.timeout(10_000)).then(
            () => {
              saveState({ serverUrl: u });
              const next = loadProviders();
              setProviders(next);
              add({ kind: 'info', text: `Connected ${u}.` });
              openModels(next.filter((p) => p.id === 'custom'));
            },
            (err: unknown) => askServer(`Couldn't reach ${u} (${(err as Error).message}). Check it's running.`),
          );
        },
      },
    });
  const askKey = (id: string, problem?: string) => {
    const preset = PRESETS.find((p) => p.id === id)!;
    openDialog({
      title: `Connect ${preset.name}`,
      items: [],
      input: {
        label: 'API key',
        secret: true,
        note: `Get a key at ${preset.keyUrl}. It is checked with ${preset.name}, then saved on this computer for zer0 only.`,
        error: problem,
        submit: (key) => {
          const k = key.trim();
          if (!k) return;
          openDialog({ title: `Connect ${preset.name}`, items: [], loading: true, note: `Checking your key with ${preset.name}…` });
          listModels(presetConnection(preset, k), AbortSignal.timeout(15_000)).then(
            () => {
              saveKey(id, k);
              const next = loadProviders();
              setProviders(next);
              add({ kind: 'info', text: `Connected ${preset.name}.` });
              openModels(next.filter((p) => p.id === id)); // straight to its models
            },
            (err: unknown) => askKey(id, `That key didn't work: ${(err as Error).message}. Paste it again.`),
          );
        },
      },
    });
  };
  const openDisconnect = () =>
    openDialog({
      title: 'Forget a saved key',
      items: providers
        .filter((p) => p.source === 'saved')
        .map((p) => ({
          label: p.name,
          hint: 'remove its key from this computer',
          run: () => {
            saveKey(p.id, null);
            setProviders(loadProviders());
            add({ kind: 'info', text: `Removed the ${p.name} key.` });
          },
        })),
    });
  /** Sessions in this folder, newest first, grouped by day; enter resumes one. */
  function openSessions(onStart = false) {
    const list = listSessions(cwd);
    const day = (t: number) => {
      const d = Math.floor((new Date().setHours(0, 0, 0, 0) - new Date(t).setHours(0, 0, 0, 0)) / 86_400_000);
      return d <= 0 ? 'Today' : d === 1 ? 'Yesterday' : d < 7 ? 'This week' : 'Earlier';
    };
    openDialog({
      title: onStart ? 'Resume a session' : 'Sessions in this folder',
      note: list.length ? undefined : 'No sessions in this folder yet. Esc to start a new one.',
      items: [
        ...(onStart ? [{ label: 'Start a new session', icon: '+', group: ' ', run: () => {} }] : []),
        ...list.map((x): DialogItem => {
          const asks = x.entries.filter((e) => e.kind === 'user').length;
          return {
            label: x.title,
            icon: x.id === saved.id ? '●' : undefined,
            hint: `${ago(x.updatedAt)} · ${asks} ${asks === 1 ? 'message' : 'messages'} · ${x.id.slice(0, 8)}`,
            group: day(x.updatedAt),
            run: () => {
              if (x.id === saved.id) return;
              persist();
              setSaved(x);
              undo.current = [];
              turns.current = [];
              say(`Resumed "${x.title}" · ${x.model}`);
            },
          };
        }),
      ],
    });
  }
  const openHelp = () =>
    openDialog({
      title: 'Keys',
      items: [
        ['enter', 'send (while busy: queue it)'],
        ['shift/alt+enter, ctrl+j', 'new line (or end the line with \\ and press enter)'],
        ['ctrl+←/→, home/end', 'move by word / to line start or end'],
        ['ctrl+w, ctrl+u, ctrl+k', 'delete word / to line start / to line end'],
        ['shift+tab', 'cycle modes: normal · accept edits · plan'],
        ['tab', 'switch Build / Plan (or accept a suggestion)'],
        ['@file', 'attach a file or image'],
        ['!command', 'run a shell command yourself'],
        ['# note', 'remember it for this project (added to ZER0.md)'],
        ['/', 'commands: /models /connect /resume /doctor /context …'],
        ['pgup / pgdn', 'scroll (full screen)'],
        ['esc', 'interrupt zer0 · close · clear the prompt'],
        ['ctrl+p', 'command palette'],
        ['ctrl+r', 'search what you typed before'],
        ['ctrl+o', 'the full output of the latest command'],
        ['alt+v (ctrl+v)', 'paste an image from the clipboard (a screenshot)'],
        ['ctrl+x then m / c / l / n / u / r / a', 'models · connect · sessions · new · undo · rewind turn · auto-approve'],
        ['ctrl+c', 'stop · clear the prompt · twice to quit'],
        ['esc esc', 'rewind to before an earlier prompt'],
      ].map(([k, d]) => ({ label: k!, hint: d, run: () => {} })),
    });
  const toggleAuto = () => {
    setAutoApprove((v) => {
      say(v ? 'zer0 asks before changes again' : 'Auto-approve on: no more questions this session');
      return !v;
    });
  };
  const COMMANDS: { name: string; hint: string; run: () => void }[] = [
    { name: '/new', hint: 'start a new session', run: startNew },
    { name: '/resume', hint: 'resume an earlier session', run: () => openSessions() },
    {
      name: '/rename',
      hint: 'name this session (shown in /resume)',
      run: () =>
        openDialog({
          title: 'Rename this session',
          items: [],
          input: {
            label: 'name',
            note: `Now: ${saved.title}`,
            submit: (t) => {
              if (!t.trim()) return;
              saved.title = t.trim().slice(0, 80);
              persist();
              setDialog(null);
              say(`Renamed to "${saved.title}"`);
            },
          },
        }),
    },
    { name: '/sessions', hint: 'open an earlier session', run: () => openSessions() },
    { name: '/models', hint: 'switch model', run: () => openModels() },
    { name: '/connect', hint: 'connect a provider (paste an API key)', run: openConnect },
    { name: '/disconnect', hint: 'forget a saved API key', run: openDisconnect },
    { name: '/agent', hint: 'switch Build / Plan', run: () => setAgent(saved.agent === 'build' ? 'plan' : 'build') },
    { name: '/undo', hint: "undo zer0's last file change", run: undoLast },
    { name: '/rewind', hint: 'go back to before an earlier prompt (files and conversation)', run: openRewind },
    { name: '/auto', hint: 'toggle auto-approve', run: toggleAuto },
    { name: '/clear', hint: 'clear the conversation (same session)', run: () => { saved.entries = []; saved.messages = saved.messages.slice(0, 1); refresh(); } },
    { name: '/compact', hint: 'summarise the conversation to free up context', run: () => void doCompact() },
    { name: '/context', hint: 'how full the context window is, and what fills it', run: () => openContext() },
    {
      name: '/copy',
      hint: "copy zer0's last answer",
      run: () => {
        const last = [...saved.entries].reverse().find((e) => e.kind === 'assistant');
        if (!last || last.kind !== 'assistant') return say('Nothing to copy yet');
        void copyToClipboard(last.text).then((how) => say(how === 'system' ? 'Copied the last answer' : 'Sent the last answer to the terminal clipboard'));
      },
    },
    {
      name: '/export',
      hint: 'save this conversation as Markdown in this folder',
      run: () => {
        if (!saved.entries.length) return say('Nothing to export yet');
        const slug = saved.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'session';
        let file = `zer0-${slug}.md`;
        for (let i = 2; existsSync(join(cwd, file)); i++) file = `zer0-${slug}-${i}.md`;
        writeFileSync(join(cwd, file), sessionMarkdown(saved.title, saved.model, saved.entries));
        say(`Saved ${file}`);
      },
    },
    { name: '/permissions', hint: 'rules that always allow or block actions', run: () => openPermissions() },
    {
      name: '/doctor',
      hint: 'check the setup: model, providers, shell, search, MCP',
      run: () => {
        openDialog({ title: 'Doctor', items: [], loading: true });
        void runDoctor(providers, saved.model, cwd, mcpStatus()).then((checks) => {
          const bad = checks.filter((c) => c.ok === false).length;
          openDialog({
            title: 'Doctor',
            note: bad ? `${bad} problem${bad === 1 ? '' : 's'} found.` : 'Everything zer0 needs is working.',
            tone: bad ? 'error' : undefined,
            items: checks.map((c): DialogItem => ({ label: c.label, icon: c.ok === true ? '✓' : c.ok === false ? '✗' : '○', hint: c.detail, run: () => {} })),
          });
        });
      },
    },
    {
      name: '/fullscreen',
      hint: 'fill the window (like opencode) or print inline (like Claude Code)',
      run: () => {
        const on = loadState().fullscreen === false;
        saveState({ fullscreen: on });
        say(`${on ? 'Full screen' : 'Inline'} from the next start (zer0 --${on ? 'inline' : 'fullscreen'} for one run)`);
      },
    },
    {
      name: '/init',
      hint: 'write ZER0.md describing this project',
      run: () =>
        void ask(
          'Explore this project (list files; read the README, package or build files and main entry points), then write ZER0.md at the project root: what the project is, how it is organised (key folders and files), how to build, run and test it, conventions to follow, and anything a new contributor must know. Keep it under 80 lines. If ZER0.md, AGENTS.md or CLAUDE.md already exists, improve that file instead.',
        ),
    },
    {
      name: '/review',
      hint: 'review my uncommitted changes',
      run: () =>
        void ask(
          'Review my uncommitted changes: run git status, git diff and git diff --cached. Point out bugs, risky changes, missing tests and unclear code, most serious first, with file:line. Do not change any files.',
        ),
    },
    {
      name: '/commit',
      hint: 'commit my changes with a good message',
      run: () =>
        void ask(
          'Look at the uncommitted changes (git status, git diff, git diff --cached), stage the files that belong to this change, and commit with a clear message: a short summary line, then details if useful. Do not push.',
        ),
    },
    { name: '/mcp', hint: 'MCP servers: enable, disable, reconnect, add', run: () => openMcp() },
    { name: '/skills', hint: 'skills the model can load: switch on or off', run: () => openSkills() },
    {
      name: '/agents',
      hint: 'helpers zer0 can hand work to (.zer0/agents, .claude/agents)',
      run: () => {
        const list = loadAgents(cwd, undefined, plugins);
        openDialog({
          title: 'Agents',
          note: `zer0 hands a job to one of these with its task tool. Add your own: a <name>.md in .zer0/agents (this project) or ${join(configDir(), 'agents')} with name, description and optionally tools and model in its front matter; the text is its instructions. Claude Code agents work too.`,
          items: [
            { label: 'general', hint: 'research with read-only tools (built in)', group: 'Built in', run: () => {} },
            ...list.map((x): DialogItem => ({ label: x.name, hint: `${x.description}`.slice(0, 60), group: x.source === 'project' ? 'This project' : x.source === 'yours' ? 'Yours' : x.source.replace(/^plugin /, 'Plugin: '), run: () => {} })),
          ],
        });
      },
    },
    { name: '/plugins', hint: 'plugins (commands, skills, MCP servers): switch on or off', run: () => openPlugins() },
    { name: '/help', hint: 'keys and commands', run: openHelp },
    {
      name: '/exit',
      hint: 'quit',
      run: () => setQuitting(true),
    },
  ];
  // Your own commands (.zer0/commands/*.md, plugins…); built-in names win.
  const custom = useMemo(() => loadCommands(cwd, undefined, pluginCommandDirs(plugins)).filter((c) => !COMMANDS.some((b) => b.name === c.name)), [cwd, plugins]); // eslint-disable-line react-hooks/exhaustive-deps -- COMMANDS names are fixed

  /** Ctrl+O: the whole output of the latest command (the transcript shows its first lines). */
  function openOutput() {
    const last = [...saved.entries].reverse().find((e): e is Extract<Entry, { kind: 'tool' }> => e.kind === 'tool' && e.output !== undefined);
    if (!last) return say('No command output yet');
    const lines = last.output!.split(/\r?\n/);
    openDialog({
      title: `Output · ${last.description.replace(/^run:\s*/, '$ ')}`.slice(0, 80),
      note: `${lines.length} lines${last.ok ? '' : ' · failed'}. Type to filter.`,
      items: lines.map((l, i): DialogItem => ({ label: l || ' ', hint: String(i + 1), run: () => openOutput() })),
    });
  }

  /** Ctrl+R: everything you've typed in this folder, newest first; enter puts it back in the prompt. */
  function openHistory() {
    const earlier = listSessions(cwd).flatMap((x) => x.entries.flatMap((e) => (e.kind === 'user' ? [e.text] : [])).reverse());
    const all = [...new Set([...[...history].reverse(), ...earlier])].slice(0, 300);
    openDialog({
      title: 'Search your prompts',
      note: all.length ? undefined : 'Nothing typed in this folder yet.',
      items: all.map((t): DialogItem => ({ label: t.replace(/\s+/g, ' ').slice(0, 200), run: () => setInput(t) })),
    });
  }

  // --- context and permissions panels -----------------------------------------------------------
  function openContext() {
    const target = route(providers, saved.model);
    const budget = contextBudget(target?.provider.kind, process.env, saved.model);
    const u = contextUsage(saved.messages);
    const k = (n: number) => `~${Math.round(n / 4 / 100) / 10}K tokens`;
    const row = (label: string, n: number): DialogItem => ({ label, hint: `${k(n)} · ${Math.round((n / budget) * 100)}%`, group: 'What fills it', run: () => openContext() });
    openDialog({
      title: 'Context',
      note: `${bar(u.total / budget, 32)}  ${Math.round((u.total / budget) * 100)}% of ${k(budget)} for ${saved.model || 'no model'}\nWhen it fills up, old tool output is trimmed first. /compact summarises the conversation to make room.`,
      items: [
        row('Instructions (system prompt, ZER0.md)', u.system),
        row('Conversation', u.conversation),
        row('Tool results', u.tools),
        { label: 'Compact now', icon: '↻', group: ' ', run: () => void doCompact() },
      ],
    });
  }
  function openPermissions(at = 0) {
    const rules = listRules(cwd);
    openDialog({
      title: 'Permissions',
      note: 'Allowed actions run without asking; blocked ones never run (block wins). Enter removes a rule.',
      items: [
        ...rules.map((r): DialogItem => ({
          label: r.rule,
          icon: r.kind === 'deny' ? '✗' : '✓',
          hint: r.scope === 'project' ? 'this project' : 'all projects',
          group: r.kind === 'deny' ? 'Blocked' : 'Always allowed',
          run: () => {
            saveRule(r.kind, r.rule, r.scope, cwd, undefined, true);
            say(`Removed ${r.rule}`);
            setTimeout(() => openPermissions(Math.max(0, rules.indexOf(r) - 1)), 0);
          },
        })),
        { label: 'Add a rule', icon: '+', group: ' ', run: () => addPermission() },
      ],
    });
    setDsel(at);
  }
  function addPermission(error?: string) {
    openDialog({
      title: 'Add a rule',
      items: [],
      input: {
        label: 'allow|block  rule',
        note: 'e.g.  allow run_command(npm test*)    block edit_file(.env*)    allow web_fetch(https://docs.*)\nSaved in this project (.zer0/settings.json).',
        error,
        submit: (text) => {
          const m = /^(allow|block|deny)\s+([\w-]+(?:\(.*\))?)\s*$/i.exec(text.trim());
          if (!m) return addPermission('Start with allow or block, then a tool name, optionally with a pattern in brackets.');
          saveRule(m[1]!.toLowerCase() === 'allow' ? 'allow' : 'deny', m[2]!, 'project', cwd);
          say(`Saved ${m[1]!.toLowerCase()} ${m[2]}`);
          openPermissions();
        },
      },
    });
  }

  // --- MCP, skills and plugins panels ---------------------------------------------------------
  const MCP_ICON: Record<McpStatus['state'], string> = { connected: '✓', failed: '✗', disabled: '○', connecting: '…' };
  const mcpHint = (x: McpStatus) =>
    x.state === 'connected' ? `${x.tools.length} tools · ${x.source}` : x.state === 'failed' ? `failed · ${x.error ?? ''}`.slice(0, 60) : x.state === 'disabled' ? `off · ${x.source}` : 'connecting…';
  function openMcp(at = 0) {
    const list = mcpStatus();
    openDialog({
      title: 'MCP servers',
      note: list.length ? undefined : 'No servers yet. Add one below, or run zer0 mcp add <name> <command> [args…] in a terminal.',
      items: [
        ...list.map((x): DialogItem => ({ label: x.name, icon: MCP_ICON[x.state], hint: mcpHint(x), group: 'Servers', run: () => openMcpServer(x.name) })),
        { label: 'Add a server', icon: '+', group: ' ', run: addMcp },
      ],
    });
    setDsel(Math.min(at, list.length));
  }
  function openMcpServer(name: string) {
    const m = mcpRef.current;
    const x = m?.list().find((y) => y.name === name);
    if (!m || !x) return openMcp();
    const at = m.list().findIndex((y) => y.name === name);
    const act = (label: string, work: () => Promise<void>, done: string) => {
      say(`${label} ${name}…`);
      void work().then(() => {
        say(done);
        openMcpServer(name);
      });
    };
    const removable = x.source === 'yours' || x.source === 'project';
    openDialog({
      title: `MCP · ${name}`,
      note: `${x.transport === 'http' ? 'Remote server' : 'Program'} from ${x.source === 'yours' ? 'your settings' : x.source === 'project' ? 'this project' : x.source}. ${x.state === 'failed' ? `Failed: ${x.error}` : x.state === 'disabled' ? 'Switched off.' : x.state === 'connecting' ? 'Connecting…' : `Connected, ${x.tools.length} tools.`}`,
      tone: x.state === 'failed' ? 'error' : undefined,
      items: [
        ...(x.state !== 'disabled'
          ? [
              { label: x.state === 'failed' ? 'Retry' : 'Reconnect', icon: '↻', group: 'Actions', run: () => act('Connecting', () => m.reconnect(name), `${name}: ${m.list().find((y) => y.name === name)?.state ?? 'done'}`) },
              { label: 'Disable', icon: '○', group: 'Actions', hint: 'keeps it configured', run: () => act('Disabling', () => m.setEnabled(name, false), `${name} is off`) },
            ]
          : [{ label: 'Enable', icon: '✓', group: 'Actions', run: () => act('Enabling', () => m.setEnabled(name, true), `${name}: ${m.list().find((y) => y.name === name)?.state ?? 'on'}`) }]),
        ...(removable
          ? [{ label: 'Remove', icon: '✗', group: 'Actions', hint: x.source === 'project' ? 'from .mcp.json' : 'from your settings', run: () => {
              if (!saveMcpServer(name, null, x.source === 'project' ? 'project' : 'user', cwd)) saveMcpServer(name, null, 'project', cwd);
              setDisabled('mcpDisabled', name, false);
              setMcpConfigTick((t) => t + 1);
              say(`Removed ${name}`);
            } }]
          : []),
        { label: 'Back', icon: '←', group: 'Actions', run: () => openMcp(at) },
        ...x.tools.map((t): DialogItem => ({ label: t, group: 'Tools', run: () => openMcpServer(name) })),
      ],
    });
  }
  function addMcp() {
    const ask = (error?: string) =>
      openDialog({
        title: 'Add an MCP server',
        items: [],
        input: {
          label: 'name  command [args…] or URL',
          note: 'e.g.  github npx -y @modelcontextprotocol/server-github    or    docs https://example.com/mcp\nSaved in your settings (all projects). For environment variables or headers use zer0 mcp add.',
          error,
          submit: (text) => {
            const [name, target, ...args] = text.trim().split(/\s+/);
            if (!name || !target || !/^[\w.-]+$/.test(name)) return ask('Type a name, then the command or URL.');
            if (mcpStatus().some((y) => y.name === name)) return ask(`There's already a server called ${name}.`);
            saveMcpServer(name, /^https?:\/\//.test(target) ? { url: target } : { command: target, ...(args.length && { args }) }, 'user', cwd);
            setDialog(null);
            setMcpConfigTick((t) => t + 1);
            say(`Added ${name}; connecting…`);
          },
        },
      });
    ask();
  }
  function openSkills(at = 0) {
    const list = loadSkills(cwd); // fresh: called again right after a toggle
    openDialog({
      title: 'Skills',
      note: list.length
        ? 'The model reads a skill only when a task needs it. Enter switches one on or off.'
        : `No skills yet. A skill is a folder with SKILL.md (name and description in front matter) in .zer0/skills, .claude/skills or ${join(configDir(), 'skills')}.`,
      items: list.map((k): DialogItem => ({
        label: k.name,
        icon: k.enabled ? '✓' : '○',
        hint: `${k.description}`.slice(0, 50),
        group: k.source === 'project' ? 'This project' : k.source === 'yours' ? 'Yours' : k.source.replace(/^plugin /, 'Plugin: '),
        run: () => {
          setDisabled('skillsDisabled', k.name, k.enabled);
          setSkillTick((t) => t + 1);
          say(`${k.name} ${k.enabled ? 'off' : 'on'}`);
          setTimeout(() => openSkills(list.indexOf(k)), 0);
        },
      })),
    });
    setDsel(at);
  }
  function openPlugins(at = 0) {
    const list = loadPlugins();
    openDialog({
      title: 'Plugins',
      note: list.length
        ? 'Plugins bring commands, skills and MCP servers. Enter switches one on or off.'
        : `No plugins yet. Put plugin folders (commands/, skills/, .mcp.json, plugin.json) in ${join(configDir(), 'plugins')}. Claude Code plugins work too.`,
      items: list.map((pl): DialogItem => ({
        label: pl.name,
        icon: pl.enabled ? '✓' : '○',
        hint: `${pl.version ? `v${pl.version} · ` : ''}${pl.description}`.slice(0, 50),
        group: 'Installed',
        run: () => {
          setDisabled('pluginsDisabled', pl.name, pl.enabled);
          setPluginTick((t) => t + 1);
          say(`${pl.name} ${pl.enabled ? 'off' : 'on'}`);
          setTimeout(() => openPlugins(list.indexOf(pl)), 0);
        },
      })),
    });
    setDsel(at);
  }
  const openPalette = () =>
    openDialog({
      title: 'Commands',
      items: [
        ...COMMANDS.map((c) => ({ label: c.name.slice(1), hint: c.hint, run: c.run, group: custom.length ? 'Built in' : undefined })),
        ...custom.map((c) => ({ label: c.name.slice(1), hint: c.hint, group: 'Yours', run: () => void ask(runCustom(custom, c.name)!) })),
      ],
    });

  function submit(raw: string) {
    const text = raw.trim();
    if (!text) return;
    setHistory((h) => [...h.filter((x) => x !== text), text]);
    setBack(-1);
    setInput('');
    if (text.startsWith('!')) return shell(text.slice(1).trim());
    // "# always use pnpm": saved to the project's instructions for every future session (like Claude Code).
    if (/^#\s+\S/.test(text)) {
      const note = text.replace(/^#\s+/, '');
      const file = rememberNote(cwd, note);
      notes.current.push(`(From now on in this project: ${note})`);
      return say(`Remembered in ${file}`);
    }
    if (text.startsWith('/model ')) return chooseModel(text.slice(7).trim());
    const prompt = text.startsWith('/') ? runCustom(custom, text) : null;
    if (prompt !== null) return void ask(prompt);
    if (text.startsWith('/') && !text.includes(' ')) {
      const c = COMMANDS.find((x) => x.name === text);
      return c ? c.run() : say(`Unknown command ${text}`);
    }
    void ask(text);
  }

  // --- suggestions under the prompt --------------------------------------------------------
  const mention = mentionAt(value, cursor);
  const suggestions: { label: string; hint?: string; apply: () => void }[] = useMemo(() => {
    if (mention !== null) {
      const q = mention.toLowerCase();
      return files
        .filter((f) => f.toLowerCase().includes(q))
        .sort((a, b) => Number(!a.toLowerCase().startsWith(q)) - Number(!b.toLowerCase().startsWith(q)) || a.length - b.length)
        .slice(0, 8)
        .map((f) => ({
          label: `@${f}`,
          apply: () => {
            const start = cursor - mention.length - 1;
            const v = `${value.slice(0, start)}@${f} ${value.slice(cursor)}`;
            setInput(v, start + f.length + 2);
          },
        }));
    }
    if (value.startsWith('/') && !value.includes(' '))
      return [...COMMANDS, ...custom].filter((c) => c.name.startsWith(value.toLowerCase())).map((c) => ({ label: c.name, hint: c.hint, apply: () => setInput(`${c.name}`) }));
    return [];
    // eslint-disable-next-line react-hooks/exhaustive-deps -- COMMANDS closes over state but only names/hints are read here
  }, [mention, value, cursor, files, custom]);

  // --- keys ------------------------------------------------------------------------------------
  // Ctrl+C, like Claude Code: close a panel, stop zer0, clear what you typed; on an empty prompt,
  // press it twice to quit. On Windows a press can also arrive as a console signal (SIGINT), which would
  // otherwise kill zer0 on the spot (no resume hint); both lead here, and one press arriving both ways
  // counts once.
  const ctrlC = useRef<(from: 'key' | 'signal') => void>(() => {});
  const lastPress = useRef<{ at: number; from: string }>({ at: 0, from: '' });
  ctrlC.current = (from) => {
    const now = Date.now();
    if (lastPress.current.from !== from && now - lastPress.current.at < 200) return;
    lastPress.current = { at: now, from };
    if (dialog) return setDialog(null);
    if (approval) {
      approval.resolve('no');
      setApproval(null);
    }
    if (abort.current) return void abort.current.abort();
    if (approval) return;
    if (value) {
      lastCtrlC.current = 0;
      return setInput('');
    }
    if (now - lastCtrlC.current < 1500) return setQuitting(true);
    lastCtrlC.current = now;
    say('Press ctrl+c again to quit');
  };
  useEffect(() => {
    const onSignal = () => ctrlC.current('signal');
    process.on('SIGINT', onSignal);
    return () => void process.off('SIGINT', onSignal);
  }, []);
  useInput((input, key) => {
    if (opts.fullscreen && !dialog && (key.pageUp || key.pageDown)) {
      const page = Math.max(3, rows - 10);
      return setScroll((s) => (key.pageUp ? s + page : Math.max(0, s - page)));
    }
    if (key.ctrl && input === 'c') return ctrlC.current('key');
    if (approval) {
      const pick = (a: Approval | 'project') => {
        approval.resolve(a as Approval);
        setApproval(null);
      };
      // Writing what to do instead: enter sends it, esc goes back to the choices.
      if (approval.typing !== undefined) {
        if (key.escape) return setApproval({ ...approval, typing: undefined });
        if (key.return) return pick(approval.typing.trim() ? { no: approval.typing.trim() } : 'no');
        if (key.backspace || key.delete) return setApproval({ ...approval, typing: approval.typing.slice(0, -1) });
        if (input && !key.ctrl && !key.meta) return setApproval({ ...approval, typing: approval.typing + cleanPaste(input) });
        return;
      }
      const choose = (i: number) => (i === 3 ? setApproval({ ...approval, sel: 3, typing: '' }) : pick((['yes', 'always', 'project'] as const)[i]!));
      if (key.upArrow) return setApproval({ ...approval, sel: (approval.sel + 3) % 4 });
      if (key.downArrow || key.tab) return setApproval({ ...approval, sel: (approval.sel + 1) % 4 });
      if (key.return) return choose(approval.sel);
      if (key.escape) return pick('no');
      if (/^[1-4]$/.test(input)) return choose(Number(input) - 1);
      if (/^[yapn]$/i.test(input)) return choose('yapn'.indexOf(input.toLowerCase()));
      return;
    }
    if (dialog) {
      const shown = filterItems(dialog.items, filter);
      if (key.escape) return setDialog(null);
      if (key.upArrow) return setDsel((s) => Math.max(0, s - 1));
      if (key.downArrow) return setDsel((s) => Math.min(shown.length - 1, s + 1));
      if (key.return) {
        if (dialog.input) return dialog.input.submit(filter);
        if (dialog.loading) return;
        const item = shown[dsel];
        setDialog(null);
        return item?.run();
      }
      if (key.backspace) return setFilter((f) => f.slice(0, -1));
      if (input && !key.ctrl && !key.meta) {
        setFilter((f) => f + input);
        setDsel(0);
      }
      return;
    }
    if (leader) {
      setLeader(false);
      const k = input.toLowerCase();
      if (k === 'm') return openModels();
      if (k === 'c') return openConnect();
      if (k === 'l') return openSessions();
      if (k === 'n') return startNew();
      if (k === 'u') return undoLast();
      if (k === 'r') return openRewind();
      if (k === 'a') return toggleAuto();
      if (k === 'h' || k === '?') return openHelp();
      if (k === 'q') return exit();
      return say('ctrl+x then m model · l sessions · n new · u undo · a auto-approve · h help');
    }
    if (key.ctrl && input === 'x') return void setLeader(true);
    if (key.ctrl && input === 'p') return openPalette();
    if (key.ctrl && input === 'r') return openHistory();
    // Paste an image from the clipboard (alt+v on Windows, where the terminal keeps ctrl+v for text).
    if ((key.ctrl || key.meta) && input === 'v') {
      say('Reading the clipboard…');
      // A folder without spaces, so the attachment path survives as one word.
      const dir = /\s/.test(tmpdir()) ? join(cwd, '.zer0', 'pasted') : join(tmpdir(), 'zer0-pasted');
      void clipboardImage(dir).then((file) => {
        if (!file) return say('No image on the clipboard: copy a screenshot first');
        const label = `[Image #${pasted.current.size + 1}]`;
        pasted.current.set(label, file.split('\\').join('/'));
        const at = value.slice(0, cursor);
        setInput(`${at}${at && !at.endsWith(' ') ? ' ' : ''}${label} ${value.slice(cursor)}`, at.length + label.length + (at && !at.endsWith(' ') ? 2 : 1));
        say(`Attached ${label}`);
      });
      return;
    }
    if (key.ctrl && input === 'o') return openOutput();
    if (key.escape) {
      if (abort.current) return void abort.current.abort();
      // esc twice on an empty prompt: rewind (Claude Code).
      if (!value && Date.now() - lastEsc.current < 800) return openRewind();
      lastEsc.current = Date.now();
      return setInput('');
    }
    if (suggestions.length) {
      if (key.upArrow) return setSuggest((s) => (s + suggestions.length - 1) % suggestions.length);
      if (key.downArrow) return setSuggest((s) => (s + 1) % suggestions.length);
      if (key.tab || (key.return && mention !== null)) return suggestions[suggest]?.apply();
    }
    if (key.tab && key.shift) {
      if (saved.agent === 'plan') return setAgent('build');
      if (acceptEdits) {
        setAcceptEdits(false);
        return setAgent('plan');
      }
      setAcceptEdits(true);
      return say('Accept edits: file changes in this project run without asking; commands still ask');
    }
    if (key.tab) return setAgent(saved.agent === 'build' ? 'plan' : 'build');
    if (input === '?' && !value) return openHelp();
    const e = { value, cursor };
    const apply = (n: { value: string; cursor: number }) => setInput(n.value, n.cursor);
    if (key.return) {
      // Shift+Enter (terminals that report it), Alt+Enter, or a trailing "\" add a line; Enter sends.
      if (key.shift || key.meta) return apply(insert(e, '\n'));
      if (value.endsWith('\\') && cursor === value.length) return setInput(`${value.slice(0, -1)}\n`);
      return submit(value);
    }
    if (input === '\n') return apply(insert(e, '\n')); // Ctrl+J
    if (key.backspace) return apply(key.ctrl || key.meta ? deleteWordLeft(e) : backspace(e));
    if (key.delete) return apply(del(e));
    if (key.leftArrow) return apply(key.ctrl || key.meta ? wordLeft(e) : left(e));
    if (key.rightArrow) return apply(key.ctrl || key.meta ? wordRight(e) : right(e));
    if (key.home) return apply(home(e));
    if (key.end) return apply(end(e));
    if (key.ctrl) {
      if (input === 'a') return apply(home(e));
      if (input === 'e') return apply(end(e));
      if (input === 'w') return apply(deleteWordLeft(e));
      if (input === 'u') return apply(killToStart(e));
      if (input === 'k') return apply(killToEnd(e));
      return;
    }
    if (key.meta && input === 'b') return apply(wordLeft(e));
    if (key.meta && input === 'f') return apply(wordRight(e));
    if (key.upArrow || key.downArrow) {
      // Inside a multi-line message, move between its lines; at the top/bottom, browse history.
      const moved = vertical(e, key.upArrow ? -1 : 1);
      if (moved) return apply(moved);
      if (key.upArrow && history.length) {
        const n = Math.min(history.length - 1, back + 1);
        setBack(n);
        return setInput(history[history.length - 1 - n]!);
      }
      if (key.downArrow && back >= 0) {
        const n = back - 1;
        setBack(n);
        return setInput(n < 0 ? '' : history[history.length - 1 - n]!);
      }
      return;
    }
    if (key.meta || !input) return;
    apply(insert(e, cleanPaste(input)));
  });

  // Pasting (bracketed paste): the whole text arrives at once, so a multi-line paste never sends early.
  usePaste((text) => {
    if (approval) return;
    if (dialog) return setFilter((f) => f + (dialog.input ? text.trim() : text.replace(/\s+/g, ' ')));
    const clean = cleanPaste(text);
    setInput(value.slice(0, cursor) + clean + value.slice(cursor), cursor + clean.length);
  });

  // --- layout ----------------------------------------------------------------------------------
  // Like Claude Code, zer0 writes the conversation into the terminal itself: finished entries are
  // printed once (Ink <Static>) and stay in the scrollback, so the mouse wheel, selecting and copying
  // all work and nothing flickers. Only the small live area at the bottom is redrawn.
  const width = Math.max(40, cols - 2);
  const [scroll, setScroll] = useState(0);
  const lineCache = useRef(new WeakMap<Entry, { width: number; lines: string[] }>());
  // Full screen: how tall the bottom (prompt, panels, status) is, measured after each layout, so the
  // conversation gets exactly the lines above it (flex layout would cut overflowing text at the bottom).
  const bottomRef = useRef<DOMElement>(null);
  const [bottomH, setBottomH] = useState(6);
  // Measured after every layout on purpose; it only sets state when the height changes, so it settles.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    if (!opts.fullscreen || !bottomRef.current) return;
    const h = measureElement(bottomRef.current).height;
    if (h !== bottomH) setBottomH(h);
  });
  const printed = useRef<{ session: SavedSession | null; count: number; log: { key: string; text: string }[]; items: { key: string; text: string }[]; freed: number; printedUpTo: number }>({ session: null, count: 0, log: [], items: [], freed: 0, printedUpTo: 0 });
  const p = printed.current;
  const full = !!opts.fullscreen;
  if (!full && (p.session !== saved || saved.entries.length < p.count)) {
    // First paint, another session opened, a new one started, or /clear.
    const head = p.session === null ? welcomeLines(version, saved.model, cwd, opts.project, width).join('\n') : style.gray(`\n${'─'.repeat(3)} ${saved.entries.length ? `resumed: ${saved.title}` : 'new session'} ${'─'.repeat(3)}`);
    p.log.push({ key: `${p.log.length}`, text: head });
    p.session = saved;
    p.count = 0;
  }
  if (!full) {
    if (saved.entries.length > p.count) {
      for (const e of saved.entries.slice(p.count)) p.log.push({ key: `${p.log.length}`, text: entryLines(e, width).join('\n') });
      p.count = saved.entries.length;
    }
    // Ink prints <Static> items once and never reads them again, so earlier items drop their text (long
    // sessions would otherwise keep every printed line twice). Items added in this render keep theirs.
    for (let i = p.freed; i < p.printedUpTo; i++) p.log[i]!.text = '';
    p.freed = p.printedUpTo;
    p.printedUpTo = p.log.length;
    // A new array only when items were added (Static notices new items by the array changing), not on
    // every spinner tick or streamed chunk.
    if (p.items.length !== p.log.length) p.items = [...p.log];
  }

  // The live area must stay shorter than the window, or the terminal scrolls mid-redraw and duplicates lines.
  const room = Math.max(4, rows - 9 - (suggestions.length ? Math.min(8, suggestions.length) + 2 : 0));
  const liveLines = live ? markdownLines(live, width - 2).map((l, i) => (i === 0 ? `${style.text('●')} ${l}` : `  ${l}`)) : [];
  const liveShown = full ? [] : liveLines.length > room ? [style.gray(`  … ${liveLines.length - room} lines above (shown in full when done)`), ...liveLines.slice(-room)] : liveLines;

  // Full screen: the conversation is drawn here, newest at the bottom, above the prompt. Only the lines
  // that can show (plus how far you've scrolled up) are built; each entry's lines are kept per width.
  let view: string[] = [];
  let below = 0;
  if (full) {
    const linesOf = (e: Entry) => {
      const c = lineCache.current.get(e);
      if (c?.width === width) return c.lines;
      const lines = entryLines(e, width);
      lineCache.current.set(e, { width, lines });
      return lines;
    };
    const need = rows + scroll + 4;
    let tail: string[] = liveLines.length ? ['', ...liveLines] : [];
    let i = saved.entries.length - 1;
    for (; i >= 0 && tail.length < need; i--) tail = [...linesOf(saved.entries[i]!), ...tail];
    if (i < 0 && tail.length < need) tail = [...welcomeLines(version, saved.model, cwd, opts.project, width), ...tail];
    below = Math.min(scroll, Math.max(0, tail.length - 3));
    view = below ? tail.slice(0, tail.length - below) : tail;
    const fits = Math.max(1, rows - 1 - bottomH - (below > 0 ? 1 : 0));
    if (view.length > fits) view = view.slice(-fits);
  }

  const tokens = saved.usage.input + saved.usage.output;
  const badge = saved.agent === 'plan' ? style.yellow(style.bold('plan')) : style.violet(style.bold('build'));
  const status = flash
    ? style.yellow(flash)
    : leader
      ? style.yellow('ctrl+x … m model · c connect · l sessions · n new · u undo · a auto-accept · h help')
      : saved.agent === 'plan'
        ? style.yellow('⏸ plan mode on (shift+tab to cycle)')
        : autoApprove && opts.dangerous
          ? style.red(style.bold('⚠ permissions skipped: zer0 acts without asking (ctrl+x a to stop)'))
          : autoApprove
          ? style.green('⏵⏵ auto-accept on (ctrl+x a)')
          : acceptEdits
          ? style.violet('⏵⏵ accept edits on (shift+tab to cycle)')
          : busy
            ? style.gray('esc to interrupt')
            : style.gray(opts.fullscreen ? 'pgup/pgdn scroll · ? for shortcuts' : '? for shortcuts');
  // How full the model's context is (what's sent each turn), like Claude Code's meter.
  const ctxPct = saved.messages.length > 1 ? Math.round((contextUsage(saved.messages).total / contextBudget(route(providers, saved.model)?.provider.kind, process.env, saved.model)) * 100) : 0;
  const ctxText = ctxPct ? ` · ${ctxPct}% context` : '';
  const ctxShown = ctxPct >= 90 ? style.red(`${ctxText} (/compact)`) : ctxPct >= 70 ? style.yellow(ctxText) : style.gray(ctxText);
  const statusRight = `${ide ? `${style.lavender(`⧉ ${ideStatus(ide)}`)} ${style.gray('·')} ` : ''}${style.gray(saved.model || 'no model yet')}${tokens ? style.gray(` · ${tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : tokens} tokens`) : ''}${ctxShown} ${style.gray('·')} ${badge}`;

  const bottom = (
      <Box ref={bottomRef} flexDirection="column" width={width + 2} paddingX={1} flexShrink={0}>
        {!dialog && liveShown.length > 0 && (
          <Box flexDirection="column" marginTop={1}>
            {liveShown.map((l, i) => (
              <Text key={i}>{l || ' '}</Text>
            ))}
          </Box>
        )}
        {busy && !approval && !dialog && (
          <Box marginTop={1}>
            <Text>
              {style.accent(SPINNER[tick % SPINNER.length]!)} {style.lavender(busy.label === 'Thinking' ? `${verb.current}…` : busy.label)}
              {style.gray(`  (${Math.floor((Date.now() - busy.since) / 1000)}s${turnChars.current ? ` · ↓ ${tokensText(Math.round(turnChars.current / 4))} tokens` : ''} · esc to interrupt)`)}
            </Text>
          </Box>
        )}
        {approval && <ApprovalView approval={approval} width={width} />}
        {dialog && <DialogView dialog={dialog} filter={filter} sel={dsel} rows={rows} width={width} />}
        {!dialog && !approval && suggestions.length > 0 && (
          <Box flexDirection="column" backgroundColor={theme.obsidian} borderStyle="round" borderColor={theme.obsidianEdge} paddingX={1} marginTop={1}>
            {suggestions.slice(0, 8).map((s, i) => (
              <Text key={s.label} wrap="truncate" backgroundColor={i === suggest ? theme.obsidianRow : undefined}>
                {pad(`${i === suggest ? style.bold(style.lavender(s.label)) : s.label}${s.hint ? style.ash(`  ${s.hint}`) : ''}`, width - 4)}
              </Text>
            ))}
          </Box>
        )}
        {/* While a panel is open it takes the keyboard, so the prompt steps aside. */}
        {!dialog && (
          <>
            <Box marginTop={1} borderStyle="round" borderColor={saved.agent === 'plan' ? '#FBBF24' : leader ? theme.violet : theme.obsidianEdge} paddingX={1}>
              <Prompt value={value} cursor={cursor} busy={!!busy} />
            </Box>
            <Box justifyContent="space-between" paddingX={2}>
              <Text wrap="truncate">{status}</Text>
              <Text wrap="truncate">{statusRight}</Text>
            </Box>
          </>
        )}
      </Box>
  );

  if (full)
    // One line short of the window: a frame as tall as the window makes terminals scroll and Ink redraw everything.
    return quitting ? null : (
      <Box flexDirection="column" height={rows - 1} width={cols}>
        <Box flexDirection="column" flexGrow={1} flexShrink={1} overflow="hidden" justifyContent="flex-start" paddingX={1}>
          <Text>{view.join('\n')}</Text>
        </Box>
        {below > 0 && <Text>{style.ash(`   ↓ ${below} more lines below · pgdn`)}</Text>}
        {bottom}
      </Box>
    );
  return (
    <>
      <Static items={p.items}>{(item) => <Text key={item.key}>{item.text}</Text>}</Static>
      {!quitting && bottom}
    </>
  );
}

function Prompt({ value, cursor, busy }: { value: string; cursor: number; busy: boolean }) {
  const shown = value.split('\n').slice(-6).join('\n');
  const c = cursor - (value.length - shown.length);
  const mark = value.startsWith('!') ? style.yellow('!') : style.gray('>');
  if (!value)
    return (
      <Text>
        {mark} {style.inverse(' ')}
        {style.gray(busy ? 'zer0 is working… type to queue a message' : 'Try "find and fix the failing test" · @ attach a file · ! run a command')}
      </Text>
    );
  const at = shown[c] ?? ' ';
  return (
    <Text>
      {mark} {shown.slice(0, Math.max(0, c))}
      {at === '\n' ? `${style.inverse(' ')}\n` : style.inverse(at)}
      {shown.slice(c + 1)}
    </Text>
  );
}

/** Claude Code-style permission box: what is about to happen, then numbered choices. */
function ApprovalView({ approval, width }: { approval: { tool: string; description: string; args: Record<string, unknown>; sel: number; rule: string; typing?: string }; width: number }) {
  const a = approval.args;
  const path = String(a['path'] ?? '');
  const inner = width - 4;
  const preview: string[] =
    approval.tool === 'edit_file'
      ? diffLines([...String(a['old_string'] ?? '').split('\n').map((l) => `-${l}`), ...String(a['new_string'] ?? '').split('\n').map((l) => `+${l}`)], inner, 10)
      : approval.tool === 'multi_edit' && Array.isArray(a['edits'])
        ? diffLines((a['edits'] as { old_string?: unknown; new_string?: unknown }[]).flatMap((e) => [...String(e.old_string ?? '').split('\n').map((l) => `-${l}`), ...String(e.new_string ?? '').split('\n').map((l) => `+${l}`)]), inner, 12)
      : approval.tool === 'write_file'
        ? diffLines(String(a['content'] ?? '').split('\n').map((l) => `+${l}`), inner, 8)
        : approval.tool === 'run_command'
          ? [style.code(pad(`  ${style.yellow('$')} ${String(a['command'] ?? '')}`, inner))]
          : [];
  const [title, question] =
    approval.tool === 'edit_file' || approval.tool === 'multi_edit' ? ['Edit file', `Do you want to make ${approval.tool === 'multi_edit' ? 'these edits' : 'this edit'} to ${style.bold(path)}?`]
    : approval.tool === 'write_file' ? ['Write file', `Do you want to write ${style.bold(path)}?`]
    : approval.tool === 'run_command' ? ['Run command', 'Do you want to run this command?']
    : ['Allow access', `Allow zer0 to ${approval.description}?`];
  const verb = stepTitle(approval.tool, '').replace(/\(.*$/, '').replace(/\x1b\[[0-9;]*m/g, '') || approval.tool; // eslint-disable-line no-control-regex
  const options = [
    'Yes',
    `Yes, and don't ask again for ${({ edit_file: 'edits', multi_edit: 'edits', write_file: 'new files', run_command: 'commands' } as Record<string, string>)[approval.tool] ?? verb.toLowerCase()} this session`,
    `Yes, and always allow ${style.lavender(approval.rule)} in this project`,
    'No, and tell zer0 what to do instead',
  ];
  return (
    <Box borderStyle="round" borderColor={theme.obsidianEdge} backgroundColor={theme.obsidian} flexDirection="column" paddingX={1} marginTop={1}>
      <Text>{style.bold(title)}</Text>
      {preview.length > 0 && <Text> </Text>}
      {preview.map((l, i) => (
        <Text key={i} wrap="truncate">
          {l}
        </Text>
      ))}
      <Text> </Text>
      <Text wrap="truncate">{question}</Text>
      {options.map((o, i) => (
        <Text key={o} wrap="truncate">
          {i === approval.sel ? style.bold(style.lavender(`${style.violet('▌')}${i + 1}. ${o}`)) : style.ash(`  ${i + 1}. `) + o}
        </Text>
      ))}
      {approval.typing !== undefined ? (
        <Box borderStyle="round" borderColor={theme.violet} paddingX={1} marginTop={1}>
          <Text>
            {style.dusk('Instead:  ')}
            {approval.typing}
            {style.inverse(' ')}
          </Text>
        </Box>
      ) : null}
      <Text> </Text>
      <Text wrap="truncate">
        {approval.typing !== undefined
          ? keys([['enter', 'send'], ['esc', 'back']])
          : keys([['1-4', 'choose'], ['y a p n', 'yes · always · project · no'], ['esc', 'no']])}
      </Text>
    </Box>
  );
}

/** Items that match the filter (label, hint or group). */
export const filterItems = (items: DialogItem[], filter: string) => {
  const q = filter.trim().toLowerCase();
  return q ? items.filter((i) => `${i.label} ${i.hint ?? ''} ${i.group ?? ''}`.toLowerCase().includes(q)) : items;
};

/** The filter text highlighted inside a label. */
function mark(label: string, filter: string, on: boolean): string {
  const q = filter.trim();
  const at = q ? label.toLowerCase().indexOf(q.toLowerCase()) : -1;
  const paint = on ? style.lavender : (s: string) => s;
  if (at < 0) return paint(label);
  return paint(label.slice(0, at)) + style.bold(style.accent(label.slice(at, at + q.length))) + paint(label.slice(at + q.length));
}

/** Footer key hints: keys in lavender, what they do in dusk. */
const keys = (pairs: [string, string][]) => pairs.map(([k, v]) => `${style.lavender(k)} ${style.ash(v)}`).join(style.ash('  ·  '));

/**
 * An obsidian panel (models, connect, sessions, commands, MCP, skills, plugins, key entry), drawn
 * full width under the conversation like Claude Code's. zer0 redraws this area in place, so it must
 * always fit in the window: if it were taller, the terminal would scroll mid-redraw and leave copies
 * of the frame behind. The list gets whatever rows the window has left.
 */
function DialogView({ dialog, filter, sel, rows: termRows, width }: { dialog: NonNullable<Dialog>; filter: string; sel: number; rows: number; width: number }) {
  const w = width;
  const inner = w - 6; // border + padding
  const shown = filterItems(dialog.items, filter);
  const noteLines = dialog.note ? dialog.note.split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / inner)), 0) : 0;
  // Fixed lines: margin, frame (2), title, note, blank, search + blank, "more" markers (2), blank + footer,
  // up to 3 group headers, and one spare so the cursor line never scrolls the window.
  const fixed = 1 + 2 + 1 + noteLines + 1 + 2 + 2 + 2 + 3 + 1;
  const rows = Math.max(3, Math.min(termRows - fixed, 14));
  const start = Math.max(0, Math.min(sel - Math.floor(rows / 2), shown.length - rows));
  const visible = shown.slice(start, start + rows);
  const footer = dialog.input
    ? keys([['enter', 'continue'], ['esc', 'cancel']])
    : keys([['↑↓', 'move'], ['enter', 'choose'], ['type', 'to search'], ['esc', 'close']]);
  return (
    <Box flexDirection="column" width={width} marginTop={1}>
      <Box flexDirection="column" width={w} borderStyle="round" borderColor={theme.obsidianEdge} backgroundColor={theme.obsidian} paddingX={2}>
        <Box justifyContent="space-between">
          <Text>
            {style.accent('◆ ')}
            {style.bold(style.lavender(dialog.title))}
          </Text>
          <Text>{style.ash(dialog.loading ? 'loading…' : dialog.input ? '' : `${shown.length} ${shown.length === 1 ? 'item' : 'items'}`)}</Text>
        </Box>
        {dialog.note && <Text wrap="wrap">{dialog.tone === 'error' ? style.red(dialog.note) : style.dusk(dialog.note)}</Text>}
        <Text> </Text>
        {dialog.input ? (
          <>
            <Box borderStyle="round" borderColor={dialog.input.error ? '#F87171' : '#A78BFA'} paddingX={1}>
              <Text>
                {style.dusk(`${dialog.input.label}  `)}
                {/* Secrets show only their length, never their characters. */}
                {dialog.input.secret ? '•'.repeat(Math.min(filter.length, 48)) : filter}
                {style.inverse(' ')}
              </Text>
            </Box>
            {dialog.input.error && <Text wrap="wrap">{style.red(dialog.input.error)}</Text>}
            {dialog.input.note && <Text wrap="wrap">{style.ash(dialog.input.note)}</Text>}
          </>
        ) : (
          <>
            <Text>
              {style.violet('⌕ ')}
              {filter ? style.lavender(filter) : style.ash('Search')}
              {style.inverse(' ')}
            </Text>
            <Text> </Text>
            {dialog.loading && <Text>{style.dusk('Loading…')}</Text>}
            {!dialog.loading && !shown.length && <Text>{style.dusk(filter ? `Nothing matches "${filter}".` : 'Nothing here.')}</Text>}
            {start > 0 && <Text>{style.ash(`  ↑ ${start} more`)}</Text>}
            {visible.map((item, i) => {
              const on = start + i === sel;
              const prev = visible[i - 1] ?? shown[start - 1];
              const header = item.group && item.group !== prev?.group ? item.group : null;
              const ok = item.icon === '●' || item.icon === '✓';
              const icon = item.icon ? `${ok ? style.green(item.icon) : item.icon === '✗' ? style.red(item.icon) : on ? style.violet(item.icon) : style.ash(item.icon)} ` : '  ';
              const hint = item.hint ? (on ? style.dusk(item.hint) : style.ash(item.hint)) : '';
              return (
                <Box key={`${item.group}-${item.label}-${i}`} flexDirection="column">
                  {header && header.trim() && <Text>{style.dusk(style.bold(header.toUpperCase()))}</Text>}
                  {header === ' ' && <Text> </Text>}
                  <Text wrap="truncate" backgroundColor={on ? theme.obsidianRow : undefined}>
                    {pad(`${on ? style.violet('▌') : ' '}${icon}${on ? style.bold(mark(item.label, filter, true)) : mark(item.label, filter, false)}`, inner - (item.hint ? Math.min(item.hint.length, inner - 12) + 1 : 0))}
                    {hint}
                    {item.hint ? ' ' : ''}
                  </Text>
                </Box>
              );
            })}
            {start + rows < shown.length && <Text>{style.ash(`  ↓ ${shown.length - start - rows} more`)}</Text>}
          </>
        )}
        <Text> </Text>
        <Text wrap="truncate">{footer}</Text>
      </Box>
    </Box>
  );
}

/** Runs inline (like Claude Code): the conversation stays in your scrollback; after quitting, says how to resume. */
export async function startTui(opts: TuiOptions): Promise<void> {
  const last: { session: SavedSession | null } = { session: null };
  // Full screen: the terminal's alternate screen (like vim, less or opencode); quitting puts back exactly
  // what was there before.
  const restore = () => process.stdout.write('\x1b[?1049l');
  if (opts.fullscreen) {
    process.stdout.write('\x1b[?1049h\x1b[H');
    process.once('exit', restore);
  }
  const app = render(<App {...opts} onSession={(s) => (last.session = s)} />, { exitOnCtrlC: false });
  await app.waitUntilExit();
  process.on('SIGINT', () => {}); // the same ctrl+c can still arrive as a console signal while zer0 shuts down
  if (opts.fullscreen) {
    process.off('exit', restore);
    restore();
  }
  const current = last.session;
  if (current?.entries.some((e) => e.kind === 'user')) {
    process.stdout.write(`\n${style.gray('Resume this session with:')}\n${style.lavender(`zer0 --resume ${current.id}`)}\n`);
  }
}
