import { rmSync, writeFileSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { Box, render, Static, Text, useApp, useInput, usePaste, useStdout } from 'ink';
import { useEffect, useMemo, useRef, useState } from 'react';
import { listAllModels, listModels } from './api';
import { compact, runTurn, systemPrompt, type Approval, type Session } from './agent';
import { loadProviders, loadState, PRESETS, presetConnection, route, saveKey, saveState, type Provider } from './config';
import { diffLines, entryLines, markdownLines, pad, stepTitle, style, theme, welcomeLines } from './render';
import { backspace, cleanPaste, del, deleteWordLeft, end, home, insert, killToEnd, killToStart, left, right, vertical, wordLeft, wordRight } from './editor';
import { listSessions, newSession, saveSession, titleFrom, type Agent, type Entry, type SavedSession } from './sessions';
import { projectFiles, READ_ONLY, runShell, type Tool } from './tools';
import { loadRules } from './permissions';
import { loadCommands, runCustom } from './commands';
import { loadHooks } from './hooks';
import { withAttachments } from './attach';
import { connectMcp, type McpStatus } from './mcp';

const SPINNER = ['·', '✢', '✳', '✶', '✻', '✽', '✻', '✶', '✳', '✢'];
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
  /** A session to continue (zer0 -c). */
  resume?: SavedSession;
  /** null: nothing chosen yet, so the app opens the model (or connect) dialog first. */
  model: string | null;
  autoApprove: boolean;
  project: string | null;
}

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
  // Rules are re-read each turn, so edits to .zer0/settings.json apply at once.
  const agentSession = (): Session => ({ messages: saved.messages, model: saved.model, trusted: trusted.current, autoApprove, usage: saved.usage, rules: loadRules(cwd), hooks: { ...loadHooks(), cwd } });
  const add = (e: Entry) => {
    saved.entries.push(e);
    refresh();
  };

  // --- run state -----------------------------------------------------------------------------
  const [live, setLive] = useState('');
  const liveRef = useRef('');
  const [busy, setBusy] = useState<{ since: number; label: string } | null>(null);
  const abort = useRef<AbortController | null>(null);
  const [approval, setApproval] = useState<{ tool: string; description: string; args: Record<string, unknown>; resolve: (a: Approval) => void; sel: number } | null>(null);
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
  const [flash, setFlash] = useState<string | null>(null);
  const [files, setFiles] = useState<string[]>([]);
  // MCP servers connect in the background; their tools join once ready.
  const [mcp, setMcp] = useState<{ tools: Tool[]; status: McpStatus[] }>({ tools: [], status: [] });
  useEffect(() => {
    let close: (() => Promise<void>) | null = null;
    let live = true;
    void connectMcp(cwd).then((m) => {
      close = m.close;
      if (!live) return void m.close();
      setMcp(m);
      if (m.status.length)
        add({ kind: 'info', text: `MCP: ${m.status.map((s) => (s.ok ? `${s.name} (${s.tools} tools)` : `${s.name} failed: ${s.error}`)).join(' · ')}` });
    });
    return () => {
      live = false;
      void close?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per folder
  }, [cwd]);
  useEffect(() => void projectFiles(cwd).then(setFiles), [cwd]);
  // First run: nothing connected → connect a provider; connected but no model chosen → pick one.
  useEffect(() => {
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
    const message = withAttachments([...notes.current, text].join('\n\n'), cwd, saved.agent === 'plan' ? PLAN_NOTE : '');
    notes.current = [];
    // A checkpoint: where this turn starts, and every file it changes (for /rewind).
    const turn = { messages: saved.messages.length, prompt: text, changes: [] as { path: string; before: string | null }[] };
    turns.current.push(turn);
    const ctrl = new AbortController();
    abort.current = ctrl;
    setBusy({ since: Date.now(), label: 'Thinking' });
    let running = ''; // the step now running, for its transcript line
    let runningName = '';
    let stepStart = 0;
    let thinkingSince = 0; // reasoning models: shown afterwards as "Thought for Ns"
    const doneThinking = () => {
      if (!thinkingSince) return;
      saved.entries.push({ kind: 'thought', ms: Date.now() - thinkingSince });
      thinkingSince = 0;
    };
    const session = agentSession();
    // Plan mode: read-only built-ins only (MCP tools can do anything, so they wait for Build).
    const allowed = saved.agent === 'plan' ? tools.filter((t) => READ_ONLY.has(t.spec.function.name)) : [...tools, ...mcp.tools];
    try {
      await runTurn(providers, session, allowed, message, {
        text: (t) => {
          doneThinking();
          liveRef.current += t;
          showLive();
        },
        reasoning: () => {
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
            turn.changes.push(r.changed);
          }
          if (r.todos) saved.entries.push({ kind: 'todos', items: r.todos }); // the checklist itself is the step
          else saved.entries.push({ kind: 'tool', name: runningName, description: running, ok: !r.isError, summary: r.isError ? r.content.split('\n')[0]!.slice(0, 160) : (r.summary ?? ''), diff: r.diff, ms: Date.now() - stepStart });
          setBusy({ since: Date.now(), label: 'Thinking' });
          refresh();
        },
        approve: (tool, description, args) =>
          new Promise<Approval>((done) => {
            flushLive();
            setApproval({ tool, description, args, resolve: done, sel: 0 });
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
      const next = queue.current.shift();
      if (next) setTimeout(() => void ask(next), 0);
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
  function rewind() {
    if (busy) return say('Wait for zer0 to finish (or press esc) first');
    const turn = turns.current.pop();
    if (!turn) return say('Nothing to rewind in this session');
    // Restore in reverse, so a file changed twice ends up as it was before the turn.
    for (const c of [...turn.changes].reverse()) {
      if (c.before === null) rmSync(c.path, { force: true });
      else writeFileSync(c.path, c.before);
    }
    undo.current = undo.current.filter((u) => !turn.changes.includes(u));
    saved.messages.splice(turn.messages);
    const files = new Set(turn.changes.map((c) => relative(cwd, c.path).split(sep).join('/')));
    add({ kind: 'info', text: `Rewound the last turn${files.size ? `: restored ${[...files].join(', ')}` : ' (it changed no files)'}. Its prompt is back in the box.` });
    setInput(turn.prompt);
    persist();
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

  async function doCompact() {
    if (busy) return say('Wait for zer0 to finish first');
    if (saved.messages.length < 4) return say('Nothing to compact yet');
    const ctrl = new AbortController();
    abort.current = ctrl;
    setBusy({ since: Date.now(), label: 'Compacting the conversation' });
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
  const openSessions = () =>
    openDialog({
      title: 'Sessions in this folder',
      items: listSessions(cwd).map((s) => ({
        label: s.title,
        hint: `${ago(s.updatedAt)} · ${s.model}`,
        run: () => {
          persist();
          setSaved(s);
          undo.current = [];
          turns.current = [];
              },
      })),
    });
  const openHelp = () =>
    openDialog({
      title: 'Keys',
      items: [
        ['enter', 'send (while busy: queue it)'],
        ['shift/alt+enter, ctrl+j', 'new line (or end the line with \\ and press enter)'],
        ['ctrl+←/→, home/end', 'move by word / to line start or end'],
        ['ctrl+w, ctrl+u, ctrl+k', 'delete word / to line start / to line end'],
        ['tab', 'switch Build / Plan (or accept a suggestion)'],
        ['@file', 'attach a file · !command runs a shell command'],
        ['esc', 'interrupt zer0 · close · clear the prompt'],
        ['ctrl+p', 'command palette'],
        ['ctrl+x then m / c / l / n / u / r / a', 'models · connect · sessions · new · undo · rewind turn · auto-approve'],
        ['ctrl+c twice', 'quit'],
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
    { name: '/sessions', hint: 'open an earlier session', run: openSessions },
    { name: '/models', hint: 'switch model', run: () => openModels() },
    { name: '/connect', hint: 'connect a provider (paste an API key)', run: openConnect },
    { name: '/disconnect', hint: 'forget a saved API key', run: openDisconnect },
    { name: '/agent', hint: 'switch Build / Plan', run: () => setAgent(saved.agent === 'build' ? 'plan' : 'build') },
    { name: '/undo', hint: "undo zer0's last file change", run: undoLast },
    { name: '/rewind', hint: 'undo the whole last turn (files and conversation)', run: rewind },
    { name: '/auto', hint: 'toggle auto-approve', run: toggleAuto },
    { name: '/clear', hint: 'clear the conversation (same session)', run: () => { saved.entries = []; saved.messages = saved.messages.slice(0, 1); refresh(); } },
    { name: '/compact', hint: 'summarise the conversation to free up context', run: () => void doCompact() },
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
    {
      name: '/mcp',
      hint: 'MCP servers and their tools',
      run: () =>
        openDialog({
          title: 'MCP servers',
          note: mcp.status.length ? undefined : 'None configured. Add servers to .mcp.json in this folder: {"mcpServers": {"name": {"command": "…", "args": []}}}',
          items: mcp.status.map((s) => ({ label: s.name, icon: s.ok ? '✓' : '○', hint: s.ok ? `${s.tools} tools` : (s.error ?? 'failed'), group: 'Servers', run: () => {} })),
        }),
    },
    { name: '/help', hint: 'keys and commands', run: openHelp },
    { name: '/exit', hint: 'quit', run: () => exit() },
  ];
  // Your own commands (.zer0/commands/*.md …), read once per folder; built-in names win.
  const custom = useMemo(() => loadCommands(cwd).filter((c) => !COMMANDS.some((b) => b.name === c.name)), [cwd]); // eslint-disable-line react-hooks/exhaustive-deps -- COMMANDS names are fixed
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
  useInput((input, key) => {
    // Ctrl+C: stop, or quit when pressed twice.
    if (key.ctrl && input === 'c') {
      if (abort.current) return void abort.current.abort();
      if (Date.now() - lastCtrlC.current < 1500) return exit();
      lastCtrlC.current = Date.now();
      return say('Press ctrl+c again to quit');
    }
    if (approval) {
      const options: Approval[] = ['yes', 'always', 'no'];
      const pick = (a: Approval) => {
        approval.resolve(a);
        setApproval(null);
      };
      if (key.upArrow) return setApproval({ ...approval, sel: (approval.sel + 2) % 3 });
      if (key.downArrow || key.tab) return setApproval({ ...approval, sel: (approval.sel + 1) % 3 });
      if (key.return) return pick(options[approval.sel]!);
      if (key.escape) return pick('no');
      if (/^[123]$/.test(input)) return pick(options[Number(input) - 1]!);
      if (/^[yan]$/i.test(input)) return pick(input.toLowerCase() === 'y' ? 'yes' : input.toLowerCase() === 'a' ? 'always' : 'no');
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
      if (k === 'r') return rewind();
      if (k === 'a') return toggleAuto();
      if (k === 'h' || k === '?') return openHelp();
      if (k === 'q') return exit();
      return say('ctrl+x then m model · l sessions · n new · u undo · a auto-approve · h help');
    }
    if (key.ctrl && input === 'x') return void setLeader(true);
    if (key.ctrl && input === 'p') return openPalette();
    if (key.escape) {
      if (abort.current) return void abort.current.abort();
      return setInput('');
    }
    if (suggestions.length) {
      if (key.upArrow) return setSuggest((s) => (s + suggestions.length - 1) % suggestions.length);
      if (key.downArrow) return setSuggest((s) => (s + 1) % suggestions.length);
      if (key.tab || (key.return && mention !== null)) return suggestions[suggest]?.apply();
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
  const printed = useRef<{ session: SavedSession | null; count: number; log: { key: string; text: string }[] }>({ session: null, count: 0, log: [] });
  const p = printed.current;
  if (p.session !== saved || saved.entries.length < p.count) {
    // First paint, another session opened, a new one started, or /clear.
    const head = p.session === null ? welcomeLines(version, saved.model, cwd, opts.project, width).join('\n') : style.gray(`\n${'─'.repeat(3)} ${saved.entries.length ? `resumed: ${saved.title}` : 'new session'} ${'─'.repeat(3)}`);
    p.log.push({ key: `${p.log.length}`, text: head });
    p.session = saved;
    p.count = 0;
  }
  if (saved.entries.length > p.count) {
    for (const e of saved.entries.slice(p.count)) p.log.push({ key: `${p.log.length}`, text: entryLines(e, width).join('\n') });
    p.count = saved.entries.length;
  }

  // The live area must stay shorter than the window, or the terminal scrolls mid-redraw and duplicates lines.
  const room = Math.max(4, rows - 9 - (suggestions.length ? Math.min(8, suggestions.length) + 2 : 0));
  const liveLines = live ? markdownLines(live, width - 2).map((l, i) => (i === 0 ? `${style.text('●')} ${l}` : `  ${l}`)) : [];
  const liveShown = liveLines.length > room ? [style.gray(`  … ${liveLines.length - room} lines above (shown in full when done)`), ...liveLines.slice(-room)] : liveLines;

  const tokens = saved.usage.input + saved.usage.output;
  const badge = saved.agent === 'plan' ? style.yellow(style.bold('plan')) : style.accent(style.bold('build'));
  const status = flash
    ? style.yellow(flash)
    : leader
      ? style.yellow('ctrl+x … m model · c connect · l sessions · n new · u undo · a auto-accept · h help')
      : saved.agent === 'plan'
        ? style.yellow('⏸ plan mode on (tab to switch)')
        : autoApprove
          ? style.green('⏵⏵ auto-accept on (ctrl+x a)')
          : busy
            ? style.gray('esc to interrupt')
            : style.gray('? for shortcuts');
  const statusRight = `${style.gray(saved.model || 'no model yet')}${tokens ? style.gray(` · ${tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : tokens} tokens`) : ''} ${style.gray('·')} ${badge}`;

  return (
    <>
      <Static items={[...p.log]}>{(item) => <Text key={item.key}>{item.text}</Text>}</Static>
      <Box flexDirection="column" width={width + 2} paddingX={1}>
        {liveShown.length > 0 && (
          <Box flexDirection="column" marginTop={1}>
            {liveShown.map((l, i) => (
              <Text key={i}>{l || ' '}</Text>
            ))}
          </Box>
        )}
        {busy && !approval && (
          <Box marginTop={1}>
            <Text>
              {style.accent(SPINNER[tick % SPINNER.length]!)} {style.accent(busy.label === 'Thinking' ? 'Thinking…' : busy.label)}
              {style.gray(`  (${Math.floor((Date.now() - busy.since) / 1000)}s · esc to interrupt)`)}
            </Text>
          </Box>
        )}
        {approval && <ApprovalView approval={approval} width={width} />}
        {dialog && <DialogView dialog={dialog} filter={filter} sel={dsel} room={Math.max(3, rows - 12)} width={width} />}
        {!dialog && !approval && suggestions.length > 0 && (
          <Box flexDirection="column" backgroundColor={theme.panel} paddingX={1} marginTop={1}>
            {suggestions.slice(0, 8).map((s, i) => (
              <Text key={s.label} wrap="truncate" backgroundColor={i === suggest ? theme.selected : undefined}>
                {pad(`${i === suggest ? style.accent(s.label) : s.label}${s.hint ? style.gray(`  ${s.hint}`) : ''}`, width - 2)}
              </Text>
            ))}
          </Box>
        )}
        <Box marginTop={1} borderStyle="round" borderColor={saved.agent === 'plan' ? '#FBBF24' : leader ? theme.accent : theme.border} paddingX={1}>
          <Prompt value={value} cursor={cursor} busy={!!busy} />
        </Box>
        <Box justifyContent="space-between" paddingX={2}>
          <Text wrap="truncate">{status}</Text>
          <Text wrap="truncate">{statusRight}</Text>
        </Box>
      </Box>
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
function ApprovalView({ approval, width }: { approval: { tool: string; description: string; args: Record<string, unknown>; sel: number }; width: number }) {
  const a = approval.args;
  const path = String(a['path'] ?? '');
  const inner = width - 4;
  const preview: string[] =
    approval.tool === 'edit_file'
      ? diffLines([...String(a['old_string'] ?? '').split('\n').map((l) => `-${l}`), ...String(a['new_string'] ?? '').split('\n').map((l) => `+${l}`)], inner, 10)
      : approval.tool === 'write_file'
        ? diffLines(String(a['content'] ?? '').split('\n').map((l) => `+${l}`), inner, 8)
        : approval.tool === 'run_command'
          ? [style.code(pad(`  ${style.yellow('$')} ${String(a['command'] ?? '')}`, inner))]
          : [];
  const [title, question] =
    approval.tool === 'edit_file' ? ['Edit file', `Do you want to make this edit to ${style.bold(path)}?`]
    : approval.tool === 'write_file' ? ['Write file', `Do you want to write ${style.bold(path)}?`]
    : approval.tool === 'run_command' ? ['Run command', 'Do you want to run this command?']
    : ['Allow access', `Allow zer0 to ${approval.description}?`];
  const verb = stepTitle(approval.tool, '').replace(/\(.*$/, '').replace(/\x1b\[[0-9;]*m/g, '') || approval.tool; // eslint-disable-line no-control-regex
  const options = ['Yes', `Yes, and don't ask again for ${verb.toLowerCase()} this session`, 'No, and tell zer0 what to do differently (esc)'];
  return (
    <Box borderStyle="round" borderColor={theme.border} flexDirection="column" paddingX={1} marginTop={1}>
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
          {i === approval.sel ? style.accent(`❯ ${i + 1}. ${o}`) : style.gray(`  ${i + 1}. `) + o}
        </Text>
      ))}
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
  const paint = on ? style.accent : (s: string) => s;
  if (at < 0) return paint(label);
  return paint(label.slice(0, at)) + style.bold(style.accent(label.slice(at, at + q.length))) + paint(label.slice(at + q.length));
}

/** A panel (opencode-style) for choosing models, connecting providers, sessions, commands and key entry. */
function DialogView({ dialog, filter, sel, room, width }: { dialog: NonNullable<Dialog>; filter: string; sel: number; room: number; width: number }) {
  const w = Math.min(width, 84);
  const rowW = w - 4;
  const shown = filterItems(dialog.items, filter);
  const rows = Math.max(3, Math.min(room, 14));
  const start = Math.max(0, Math.min(sel - Math.floor(rows / 2), shown.length - rows));
  const visible = shown.slice(start, start + rows);
  const note = dialog.note ? (dialog.tone === 'error' ? style.red(dialog.note) : style.gray(dialog.note)) : '';
  const footer = dialog.input ? 'paste · enter to continue · esc to cancel' : '↑↓ move · enter choose · type to search · esc close';
  return (
    <Box flexDirection="column" width={w} backgroundColor={theme.panel} paddingX={2} paddingY={1} marginTop={1}>
      <Box justifyContent="space-between">
        <Text>
          {style.accent('▍')}
          {style.bold(dialog.title)}
        </Text>
        <Text>{style.gray(dialog.loading ? 'loading…' : dialog.input ? '' : `${shown.length} ${shown.length === 1 ? 'item' : 'items'}`)}</Text>
      </Box>
      {note && <Text wrap="wrap">{note}</Text>}
      <Text> </Text>
      {dialog.input ? (
        <>
          <Box borderStyle="round" borderColor={dialog.input.error ? '#F87171' : theme.accent} paddingX={1}>
            <Text>
              {style.gray(`${dialog.input.label}  `)}
              {/* Secrets show only their length, never their characters. */}
              {dialog.input.secret ? '•'.repeat(Math.min(filter.length, 48)) : filter}
              {style.inverse(' ')}
            </Text>
          </Box>
          {dialog.input.error && <Text wrap="wrap">{style.red(dialog.input.error)}</Text>}
          {dialog.input.note && <Text wrap="wrap">{style.gray(dialog.input.note)}</Text>}
        </>
      ) : (
        <>
          <Text>
            {style.accent('⌕ ')}
            {filter || style.gray('Search')}
            {style.inverse(' ')}
          </Text>
          <Text> </Text>
          {dialog.loading && <Text>{style.gray('Loading…')}</Text>}
          {!dialog.loading && !shown.length && <Text>{style.gray(filter ? `Nothing matches "${filter}".` : 'Nothing here.')}</Text>}
          {start > 0 && <Text>{style.gray(`  ↑ ${start} more`)}</Text>}
          {visible.map((item, i) => {
            const on = start + i === sel;
            const prev = visible[i - 1] ?? shown[start - 1];
            const header = item.group && item.group !== prev?.group ? item.group : null;
            const icon = item.icon ? `${item.icon === '●' || item.icon === '✓' ? style.green(item.icon) : style.gray(item.icon)} ` : '  ';
            const hint = item.hint ? style.gray(item.hint) : '';
            return (
              <Box key={`${item.group}-${item.label}-${i}`} flexDirection="column">
                {header && header.trim() && <Text>{style.gray(style.bold(header.toUpperCase()))}</Text>}
                {header === ' ' && <Text> </Text>}
                <Text wrap="truncate" backgroundColor={on ? theme.selected : undefined}>
                  {pad(`${on ? style.accent('❯') : ' '} ${icon}${mark(item.label, filter, on)}`, rowW - (item.hint ? item.hint.length + 1 : 0))}
                  {hint}
                  {item.hint ? ' ' : ''}
                </Text>
              </Box>
            );
          })}
          {start + rows < shown.length && <Text>{style.gray(`  ↓ ${shown.length - start - rows} more`)}</Text>}
        </>
      )}
      <Text> </Text>
      <Text>{style.gray(footer)}</Text>
    </Box>
  );
}

/** Runs inline in the terminal (like Claude Code): the conversation stays in your scrollback after quitting. */
export async function startTui(opts: TuiOptions): Promise<void> {
  const app = render(<App {...opts} />, { exitOnCtrlC: false });
  await app.waitUntilExit();
}
