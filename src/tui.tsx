import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { Box, render, Text, useApp, useInput, useStdout } from 'ink';
import { useEffect, useMemo, useRef, useState } from 'react';
import { listAllModels, listModels } from './api';
import { runTurn, systemPrompt, type Approval, type Session } from './agent';
import { loadProviders, PRESETS, presetConnection, route, saveKey, saveState, type Provider } from './config';
import { diffLines, markdownLines, pad, stepTitle, style, theme, transcriptLines, welcomeLines } from './render';
import { listSessions, newSession, saveSession, titleFrom, type Agent, type Entry, type SavedSession } from './sessions';
import { projectFiles, READ_ONLY, type Tool } from './tools';

const SPINNER = ['·', '✢', '✳', '✶', '✻', '✽', '✻', '✶', '✳', '✢'];
const PLAN_NOTE =
  '\n\n(Plan mode: investigate with the read-only tools, then reply with a short, concrete step-by-step plan: files to change and how, and how to verify. Do not change anything yet.)';

interface DialogItem {
  label: string;
  hint?: string;
  run: () => void;
}
type Dialog = {
  title: string;
  items: DialogItem[];
  loading?: boolean;
  /** A text field instead of a list (e.g. pasting an API key). */
  input?: { label: string; secret?: boolean; note?: string; submit: (value: string) => void };
} | null;

export interface TuiOptions {
  providers: Provider[];
  tools: Tool[];
  cwd: string;
  version: string;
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
  const [saved, setSaved] = useState<SavedSession>(() => newSession(cwd, opts.model ?? '', systemPrompt(cwd)));
  const [rev, bump] = useState(0);
  const refresh = () => bump((n) => n + 1);
  const trusted = useRef(new Set<string>());
  const [autoApprove, setAutoApprove] = useState(opts.autoApprove);
  const agentSession = (): Session => ({ messages: saved.messages, model: saved.model, trusted: trusted.current, autoApprove, usage: saved.usage });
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
  const [scroll, setScroll] = useState(0);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [filter, setFilter] = useState('');
  const [dsel, setDsel] = useState(0);
  const [leader, setLeader] = useState(false);
  const lastCtrlC = useRef(0);
  const [flash, setFlash] = useState<string | null>(null);
  const [files, setFiles] = useState<string[]>([]);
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
  const flushLive = () => {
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
    // @path mentions: the file's text goes to the model with the message.
    const attached = [...new Set([...text.matchAll(/(?:^|\s)@([^\s@]+)/g)].map((m) => m[1]!))].flatMap((p) => {
      const full = resolve(cwd, p);
      if (!existsSync(full)) return [];
      try {
        return [`<file path="${p}">\n${readFileSync(full, 'utf8').slice(0, 100_000)}\n</file>`];
      } catch {
        return [];
      }
    });
    const message = [...notes.current, text, ...attached].join('\n\n') + (saved.agent === 'plan' ? PLAN_NOTE : '');
    notes.current = [];
    const ctrl = new AbortController();
    abort.current = ctrl;
    setScroll(0);
    setBusy({ since: Date.now(), label: 'Thinking' });
    let running = ''; // the step now running, for its transcript line
    let runningName = '';
    const session = agentSession();
    const allowed = saved.agent === 'plan' ? tools.filter((t) => READ_ONLY.has(t.spec.function.name)) : tools;
    try {
      await runTurn(providers, session, allowed, message, {
        text: (t) => {
          liveRef.current += t;
          setLive(liveRef.current);
        },
        toolStart: (name, description) => {
          flushLive();
          running = description;
          runningName = name;
          setBusy({ since: Date.now(), label: description });
        },
        toolEnd: (_n, r) => {
          if (r.changed) undo.current.push(r.changed);
          saved.entries.push({ kind: 'tool', name: runningName, description: running, ok: !r.isError, summary: r.isError ? r.content.split('\n')[0]!.slice(0, 160) : (r.summary ?? ''), diff: r.diff });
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
    const child = spawn(command, { cwd, shell: true, windowsHide: true });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    child.on('close', (code) => {
      add({ kind: 'shell', command, output: out || '(no output)', ok: code === 0 });
      notes.current.push(`I ran \`${command}\` in the project folder (exit code ${code}). Output:\n\`\`\`\n${out.slice(-4000)}\n\`\`\``);
      setBusy(null);
      persist();
    });
    child.on('error', (err) => {
      add({ kind: 'error', text: err.message });
      setBusy(null);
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

  const startNew = () => {
    persist();
    if (abort.current) abort.current.abort();
    setSaved(newSession(cwd, saved.model, systemPrompt(cwd)));
    undo.current = [];
    trusted.current = new Set();
    setScroll(0);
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
    saveState({ model: id }); // remembered for next time
    refresh();
    say(`Model: ${id}`);
  };
  const openModels = (from: Provider[] = providers) => {
    openDialog({ title: 'Switch model', items: [], loading: true });
    void listAllModels(from).then(({ models, errors }) => {
      for (const e of errors) add({ kind: 'error', text: `${e.provider.name}: ${e.message}` });
      setDialog((d) =>
        d?.title === 'Switch model'
          ? {
              title: 'Switch model',
              items: [
                ...models.map((id) => ({ label: id, hint: id === saved.model ? 'current' : undefined, run: () => chooseModel(id) })),
                { label: '+ Connect a provider…', hint: 'add an API key', run: openConnect },
              ],
            }
          : d,
      );
    });
  };
  /** Pick a provider, paste its key; the key is checked against the provider before it is saved. */
  const openConnect = () =>
    openDialog({
      title: 'Connect a provider',
      items: PRESETS.filter((p) => !p.local).map((p) => {
        const current = providers.find((x) => x.id === p.id);
        return {
          label: p.name,
          hint: current ? (current.source === 'env' ? `connected (${p.env[0]})` : 'connected') : p.env[0],
          run: () => askKey(p.id),
        };
      }),
    });
  const askKey = (id: string, problem?: string) => {
    const preset = PRESETS.find((p) => p.id === id)!;
    openDialog({
      title: `Connect ${preset.name}`,
      items: [],
      input: {
        label: 'API key',
        secret: true,
        note: problem ?? `Create one at ${preset.keyUrl}. It is saved on this computer, for zer0 only.`,
        submit: (key) => {
          const k = key.trim();
          if (!k) return;
          openDialog({ title: `Checking your ${preset.name} key…`, items: [], loading: true });
          listModels(presetConnection(preset, k), AbortSignal.timeout(15_000)).then(
            () => {
              saveKey(id, k);
              const next = loadProviders();
              setProviders(next);
              add({ kind: 'info', text: `Connected ${preset.name}.` });
              openModels(next.filter((p) => p.id === id)); // straight to its models
            },
            (err: unknown) => askKey(id, `That key did not work (${(err as Error).message}). Paste it again.`),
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
          setScroll(0);
        },
      })),
    });
  const openHelp = () =>
    openDialog({
      title: 'Keys',
      items: [
        ['enter', 'send (while busy: queue it)'],
        ['alt+enter, \\ then enter', 'new line'],
        ['tab', 'switch Build / Plan (or accept a suggestion)'],
        ['@file', 'attach a file · !command runs a shell command'],
        ['esc', 'interrupt zer0 · close · clear the prompt'],
        ['ctrl+p', 'command palette'],
        ['ctrl+x then m / c / l / n / u / a', 'models · connect · sessions · new · undo · auto-approve'],
        ['pgup / pgdn', 'scroll the conversation'],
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
    { name: '/auto', hint: 'toggle auto-approve', run: toggleAuto },
    { name: '/clear', hint: 'clear the conversation (same session)', run: () => { saved.entries = []; saved.messages = saved.messages.slice(0, 1); refresh(); } },
    { name: '/help', hint: 'keys and commands', run: openHelp },
    { name: '/exit', hint: 'quit', run: () => exit() },
  ];
  const openPalette = () => openDialog({ title: 'Commands', items: COMMANDS.map((c) => ({ label: c.name.slice(1), hint: c.hint, run: c.run })) });

  function submit(raw: string) {
    const text = raw.trim();
    if (!text) return;
    setHistory((h) => [...h.filter((x) => x !== text), text]);
    setBack(-1);
    setInput('');
    if (text.startsWith('!')) return shell(text.slice(1).trim());
    if (text.startsWith('/') && !text.includes(' ')) {
      const c = COMMANDS.find((x) => x.name === text);
      return c ? c.run() : say(`Unknown command ${text}`);
    }
    if (text.startsWith('/model ')) return chooseModel(text.slice(7).trim());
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
      return COMMANDS.filter((c) => c.name.startsWith(value)).map((c) => ({ label: c.name, hint: c.hint, apply: () => setInput(`${c.name}`) }));
    return [];
    // eslint-disable-next-line react-hooks/exhaustive-deps -- COMMANDS closes over state but only names/hints are read here
  }, [mention, value, cursor, files]);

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
      const shown = dialog.items.filter((i) => `${i.label} ${i.hint ?? ''}`.toLowerCase().includes(filter.toLowerCase()));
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
      if (key.backspace || key.delete) return setFilter((f) => f.slice(0, -1));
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
      if (k === 'a') return toggleAuto();
      if (k === 'h' || k === '?') return openHelp();
      if (k === 'q') return exit();
      return say('ctrl+x then m model · l sessions · n new · u undo · a auto-approve · h help');
    }
    if (key.ctrl && input === 'x') return void setLeader(true);
    if (key.ctrl && input === 'p') return openPalette();
    if (key.pageUp) return setScroll((s) => s + Math.max(3, rows - 12));
    if (key.pageDown) return setScroll((s) => Math.max(0, s - Math.max(3, rows - 12)));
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
    if (key.return) {
      if (key.meta || value.endsWith('\\')) return setInput(`${value.endsWith('\\') ? value.slice(0, -1) : value}\n`);
      return submit(value);
    }
    if (key.backspace || key.delete) {
      if (cursor === 0) return;
      return setInput(value.slice(0, cursor - 1) + value.slice(cursor), cursor - 1);
    }
    if (key.leftArrow) return setCursor((c) => Math.max(0, c - 1));
    if (key.rightArrow) return setCursor((c) => Math.min(value.length, c + 1));
    if (key.upArrow && !value.includes('\n') && history.length) {
      const n = Math.min(history.length - 1, back + 1);
      setBack(n);
      return setInput(history[history.length - 1 - n]!);
    }
    if (key.downArrow && !value.includes('\n')) {
      const n = back - 1;
      setBack(Math.max(-1, n));
      return setInput(n < 0 ? '' : history[history.length - 1 - n]!);
    }
    if (key.ctrl || key.meta || !input) return;
    const text = input.replace(/\r\n?/g, '\n'); // a paste arrives in one piece
    setInput(value.slice(0, cursor) + text + value.slice(cursor), cursor + text.length);
  });

  // --- layout ----------------------------------------------------------------------------------
  const contentW = Math.max(40, Math.min(cols - 4, 110)); // one centred, readable column
  const inputLines = Math.min(6, value.split('\n').length);
  const suggestRows = !dialog && !approval ? Math.min(8, suggestions.length) : 0;
  const bodyH = Math.max(5, rows - 1 /* header */ - (inputLines + 2) /* prompt */ - 1 /* status */ - (suggestRows ? suggestRows + 2 : 0) - 2);

  // Wrapping the transcript is the costly part: redo it only when it changes (`rev`), not on every spinner frame.
  const transcript = useMemo(
    () => (saved.entries.length ? transcriptLines(saved.entries, contentW) : welcomeLines(version, saved.model, cwd, opts.project, contentW)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `saved` is mutated in place; `rev` is what changes
    [rev, saved, contentW, version, cwd, opts.project],
  );
  const lines = [...transcript];
  if (live) lines.push('', ...markdownLines(live, contentW - 2).map((l, i) => (i === 0 ? `${style.text('●')} ${l}` : `  ${l}`)));
  if (busy && !approval) {
    const label = busy.label === 'Thinking' ? 'Thinking…' : busy.label;
    lines.push('', `${style.accent(SPINNER[tick % SPINNER.length]!)} ${style.accent(label)}${style.gray(`  (${Math.floor((Date.now() - busy.since) / 1000)}s · esc to interrupt)`)}`);
  }
  const maxScroll = Math.max(0, lines.length - bodyH);
  const off = Math.min(scroll, maxScroll);
  const visible = lines.slice(Math.max(0, lines.length - bodyH - off), lines.length - off);

  const tokens = saved.usage.input + saved.usage.output;
  const badge = saved.agent === 'plan' ? style.yellow(style.bold('PLAN')) : style.accent(style.bold('BUILD'));
  const status = flash
    ? style.yellow(flash)
    : leader
      ? style.yellow('ctrl+x … m model · c connect · l sessions · n new · u undo · a auto-accept · h help')
      : saved.agent === 'plan'
        ? style.yellow('⏸ plan mode on · zer0 only reads and proposes (tab to switch)')
        : autoApprove
          ? style.green('⏵⏵ auto-accept on (ctrl+x a to turn off)')
          : busy
            ? style.gray('esc to interrupt · type to queue a message')
            : style.gray('? for shortcuts');

  return (
    <Box flexDirection="column" width={cols} height={rows - 1} alignItems="center">
      <Box width={contentW} justifyContent="space-between">
        <Text wrap="truncate">
          {style.bold('zer')}
          {style.bold(style.accent('0'))}
          {'  '}
          {style.gray(saved.entries.length ? saved.title : 'new session')}
        </Text>
        <Text>
          {off ? style.gray(`↑ ${off} lines above · pgdn  `) : ''}
          {tokens ? style.gray(`${tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : tokens} tokens  `) : ''}
          {badge}
        </Text>
      </Box>
      <Box flexDirection="column" width={contentW} flexGrow={1}>
        {dialog ? (
          <DialogView dialog={dialog} filter={filter} sel={dsel} height={bodyH} width={contentW} />
        ) : approval ? (
          <ApprovalView approval={approval} width={contentW} lines={visible} height={bodyH} />
        ) : (
          visible.map((l, i) => (
            <Text key={i} wrap="truncate">
              {l || ' '}
            </Text>
          ))
        )}
      </Box>
      {suggestRows > 0 && (
        <Box width={contentW} flexDirection="column" backgroundColor={theme.panel} paddingX={1} paddingY={1}>
          {suggestions.slice(0, suggestRows).map((s, i) => (
            <Text key={s.label} wrap="truncate" backgroundColor={i === suggest ? theme.selected : undefined}>
              {pad(`${i === suggest ? style.accent(s.label) : s.label}${s.hint ? style.gray(`  ${s.hint}`) : ''}`, contentW - 2)}
            </Text>
          ))}
        </Box>
      )}
      <Box width={contentW} borderStyle="round" borderColor={saved.agent === 'plan' ? '#FBBF24' : leader ? theme.accent : theme.border} paddingX={1}>
        <Prompt value={value} cursor={cursor} busy={!!busy} />
      </Box>
      <Box width={contentW} justifyContent="space-between" paddingX={2}>
        <Text wrap="truncate">{status}</Text>
        <Text wrap="truncate">{style.gray(saved.model || 'no model yet')}</Text>
      </Box>
    </Box>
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
function ApprovalView({ approval, width, lines, height }: { approval: { tool: string; description: string; args: Record<string, unknown>; sel: number }; width: number; lines: string[]; height: number }) {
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
  const boxH = preview.length + options.length + 6;
  return (
    <>
      {lines.slice(Math.max(0, lines.length - Math.max(0, height - boxH))).map((l, i) => (
        <Text key={i} wrap="truncate">
          {l || ' '}
        </Text>
      ))}
      <Box borderStyle="round" borderColor={theme.border} flexDirection="column" paddingX={1} width={width}>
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
    </>
  );
}

/** A floating panel (opencode-style) for the palette, models, sessions, connect and key entry. */
function DialogView({ dialog, filter, sel, height, width }: { dialog: NonNullable<Dialog>; filter: string; sel: number; height: number; width: number }) {
  const w = Math.min(width, 76);
  const rowW = w - 4;
  const shown = dialog.items.filter((i) => `${i.label} ${i.hint ?? ''}`.toLowerCase().includes(filter.toLowerCase()));
  const room = Math.max(3, height - 8);
  const start = Math.max(0, Math.min(sel - Math.floor(room / 2), shown.length - room));
  const header = (
    <Box justifyContent="space-between">
      <Text>{style.bold(dialog.title)}</Text>
      <Text>{style.gray('esc')}</Text>
    </Box>
  );
  return (
    <Box width={width} justifyContent="center" marginTop={1}>
      <Box flexDirection="column" width={w} backgroundColor={theme.panel} paddingX={2} paddingY={1}>
        {header}
        <Text> </Text>
        {dialog.input ? (
          <>
            <Text>
              {style.gray(`${dialog.input.label}  `)}
              {/* Secrets show only their length, never their characters. */}
              {dialog.input.secret ? '•'.repeat(Math.min(filter.length, 48)) : filter}
              {style.inverse(' ')}
            </Text>
            {dialog.input.note && (
              <>
                <Text> </Text>
                <Text wrap="wrap">{style.gray(dialog.input.note)}</Text>
              </>
            )}
            <Text> </Text>
            <Text>{style.gray('paste · enter to save')}</Text>
          </>
        ) : (
          <>
            <Text>
              {style.accent('› ')}
              {filter || style.gray('Search')}
            </Text>
            <Text> </Text>
            {dialog.loading && <Text>{style.gray('Loading…')}</Text>}
            {!dialog.loading && !shown.length && <Text>{style.gray('Nothing here.')}</Text>}
            {shown.slice(start, start + room).map((item, i) => {
              const on = start + i === sel;
              const hint = item.hint ? style.gray(item.hint) : '';
              const left = on ? style.accent(item.label) : item.label;
              return (
                <Text key={`${item.label}-${i}`} wrap="truncate" backgroundColor={on ? theme.selected : undefined}>
                  {pad(` ${left}`, rowW - (item.hint ? item.hint.length + 1 : 0))}
                  {hint}
                  {item.hint ? ' ' : ''}
                </Text>
              );
            })}
          </>
        )}
      </Box>
    </Box>
  );
}

/** Full-screen TUI on the terminal's alternate screen (restored on exit, like opencode or vim). */
export async function startTui(opts: TuiOptions): Promise<void> {
  const out = process.stdout;
  out.write('\x1b[?1049h\x1b[H');
  const restore = () => out.write('\x1b[?1049l');
  process.on('exit', restore);
  const app = render(<App {...opts} />, { exitOnCtrlC: false });
  try {
    await app.waitUntilExit();
  } finally {
    restore();
    process.off('exit', restore);
  }
}

