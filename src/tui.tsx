import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { Box, render, Text, useApp, useInput, useStdout } from 'ink';
import { useEffect, useMemo, useRef, useState } from 'react';
import { listAllModels, listModels } from './api';
import { runTurn, systemPrompt, type Approval, type Session } from './agent';
import { loadProviders, PRESETS, presetConnection, route, saveKey, saveState, type Provider } from './config';
import { markdownLines, style, transcriptLines } from './render';
import { listSessions, newSession, saveSession, titleFrom, type Agent, type Entry, type SavedSession } from './sessions';
import { projectFiles, READ_ONLY, type Tool } from './tools';

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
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
  const [approval, setApproval] = useState<{ tool: string; description: string; resolve: (a: Approval) => void; sel: number } | null>(null);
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
    let running = '';
    const session = agentSession();
    const allowed = saved.agent === 'plan' ? tools.filter((t) => READ_ONLY.has(t.spec.function.name)) : tools;
    try {
      await runTurn(providers, session, allowed, message, {
        text: (t) => {
          liveRef.current += t;
          setLive(liveRef.current);
        },
        toolStart: (_n, description) => {
          flushLive();
          running = description;
          setBusy({ since: Date.now(), label: description });
        },
        toolEnd: (_n, r) => {
          if (r.changed) undo.current.push(r.changed);
          saved.entries.push({ kind: 'tool', description: running, ok: !r.isError, summary: r.isError ? r.content.split('\n')[0]!.slice(0, 160) : (r.summary ?? ''), diff: r.diff });
          setBusy({ since: Date.now(), label: 'Thinking' });
          refresh();
        },
        approve: (tool, description) =>
          new Promise<Approval>((done) => {
            flushLive();
            setApproval({ tool, description, resolve: done, sel: 0 });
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
  const sidebar = cols >= 110 ? 34 : 0;
  const mainW = cols - sidebar - (sidebar ? 1 : 0);
  const inputLines = Math.min(6, value.split('\n').length);
  const suggestRows = !dialog && !approval ? Math.min(8, suggestions.length) : 0;
  const bodyH = Math.max(5, rows - 1 /* header */ - (inputLines + 2) /* prompt box */ - 1 /* footer */ - suggestRows - 1);

  // Wrapping the transcript is the costly part: redo it only when it changes (`rev`), not on every spinner frame.
  const transcript = useMemo(
    () => (saved.entries.length ? transcriptLines(saved.entries, mainW - 2) : welcome(version, saved.model, cwd, opts.project, mainW - 2)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `saved` is mutated in place; `rev` is what changes
    [rev, saved, mainW, version, cwd, opts.project],
  );
  const lines = [...transcript];
  if (live) lines.push('', ...markdownLines(live, mainW - 2));
  if (busy && !approval) lines.push('', `${style.accent(SPINNER[tick % SPINNER.length]!)} ${busy.label}${style.gray(`  ${Math.floor((Date.now() - busy.since) / 1000)}s · esc to interrupt`)}`);
  const maxScroll = Math.max(0, lines.length - bodyH);
  const off = Math.min(scroll, maxScroll);
  const visible = lines.slice(Math.max(0, lines.length - bodyH - off), lines.length - off);

  const changedFiles = [...new Set(undo.current.map((u) => relative(cwd, u.path).split(sep).join('/')))];
  const agentBadge = saved.agent === 'plan' ? style.inverse(style.yellow(' PLAN ')) : style.inverse(style.accent(' BUILD '));

  return (
    <Box flexDirection="column" width={cols} height={rows - 1}>
      <Box justifyContent="space-between">
        <Text>
          {' '}
          {style.bold('zer')}
          {style.bold(style.accent('0'))} {style.gray('·')} {saved.title}
        </Text>
        <Text>
          {off ? style.gray(`↑ ${off} lines  `) : ''}
          {agentBadge}{' '}
        </Text>
      </Box>
      <Box flexGrow={1}>
        <Box flexDirection="column" width={mainW} paddingX={1}>
          {dialog ? (
            <DialogView dialog={dialog} filter={filter} sel={dsel} height={bodyH} width={mainW - 2} />
          ) : approval ? (
            <>
              {visible.slice(Math.max(0, visible.length - (bodyH - 6))).map((l, i) => (
                <Text key={i} wrap="truncate">{l || ' '}</Text>
              ))}
              <Box borderStyle="round" borderColor="yellow" flexDirection="column" paddingX={1}>
                <Text>{style.bold(`Allow zer0 to ${approval.description}?`)}</Text>
                {['Yes', `Yes, and don't ask again for ${approval.tool} this session`, 'No, tell zer0 what to do instead'].map((o, i) => (
                  <Text key={o}>{i === approval.sel ? style.accent(`❯ ${o}`) : `  ${o}`}</Text>
                ))}
              </Box>
            </>
          ) : (
            visible.map((l, i) => (
              <Text key={i} wrap="truncate">
                {l || ' '}
              </Text>
            ))
          )}
        </Box>
        {sidebar > 0 && (
          <Box flexDirection="column" width={sidebar} borderStyle="single" borderTop={false} borderRight={false} borderBottom={false} borderColor="gray" paddingX={1}>
            <Text>{style.bold(saved.title)}</Text>
            <Text> </Text>
            <Text>{style.gray('Agent')}  {saved.agent === 'plan' ? 'Plan (read-only)' : 'Build'}</Text>
            <Text wrap="truncate">{style.gray('Model')}  {saved.model || style.yellow('none yet (ctrl+x m)')}</Text>
            <Text wrap="truncate">{style.gray('Folder')} {cwd}</Text>
            {opts.project && <Text>{style.gray('Rules')}  {opts.project}</Text>}
            <Text> </Text>
            <Text>{style.gray('Context')}</Text>
            <Text>  {(saved.usage.input + saved.usage.output).toLocaleString()} tokens</Text>
            <Text>  {saved.messages.length} messages</Text>
            <Text> </Text>
            <Text>{style.gray('Changed files')}</Text>
            {changedFiles.length ? changedFiles.slice(0, 8).map((f) => <Text key={f} wrap="truncate">  {style.green('●')} {f}</Text>) : <Text>  {style.gray('none yet')}</Text>}
            <Text> </Text>
            <Text>{style.gray('Always allowed')}</Text>
            <Text wrap="truncate">  {autoApprove ? 'everything (auto-approve)' : [...trusted.current].join(', ') || style.gray('nothing yet')}</Text>
          </Box>
        )}
      </Box>
      {suggestRows > 0 && (
        <Box flexDirection="column" paddingX={2}>
          {suggestions.slice(0, suggestRows).map((s, i) => (
            <Text key={s.label} wrap="truncate">
              {i === suggest ? style.accent(`❯ ${s.label}`) : `  ${s.label}`}
              {s.hint ? style.gray(`  ${s.hint}`) : ''}
            </Text>
          ))}
        </Box>
      )}
      <Box borderStyle="round" borderColor={leader ? 'yellow' : busy ? 'gray' : saved.agent === 'plan' ? 'yellow' : 'cyan'} paddingX={1} flexDirection="column">
        <Prompt value={value} cursor={cursor} busy={!!busy} />
      </Box>
      <Text wrap="truncate">
        {' '}
        {flash ? style.yellow(flash) : leader ? style.yellow('ctrl+x … m model · l sessions · n new · u undo · a auto-approve · h help') : style.gray(`${saved.model} · tab ${saved.agent === 'plan' ? 'build' : 'plan'} · @ file · ! shell · ctrl+p commands · ctrl+x m model · ctrl+x l sessions · esc interrupt`)}
      </Text>
    </Box>
  );
}

function welcome(version: string, model: string, cwd: string, project: string | null, width: number): string[] {
  const logo = [' ███████ ███████ ██████   ██████ ', '    ███  ██      ██   ██ ██  ████', '   ███   █████   ██████  ██ ██ ██', '  ███    ██      ██   ██ ████  ██', ' ███████ ███████ ██   ██  ██████ '];
  return [
    '',
    ...(width >= 40 ? logo.map((l) => style.accent(l)) : [style.bold('zer0')]),
    '',
    `${style.bold('zer0')} ${style.gray(version)}  ${style.gray('a coding agent in your terminal')}`,
    `${style.gray('model ')} ${model}`,
    `${style.gray('folder')} ${cwd}${project ? style.gray(`  (${project})`) : ''}`,
    '',
    style.gray('Ask for anything in this project. Try:'),
    `  ${style.accent('›')} explain how this project is organised`,
    `  ${style.accent('›')} find and fix the failing test`,
    `  ${style.accent('›')} @README.md make this clearer`,
    '',
    style.gray('tab switches Build / Plan · ctrl+p for commands · ctrl+x h for keys'),
  ];
}

function Prompt({ value, cursor, busy }: { value: string; cursor: number; busy: boolean }) {
  const shown = value.split('\n').slice(-6).join('\n');
  const offset = value.length - shown.length;
  const c = cursor - offset;
  if (!value)
    return (
      <Text>
        {style.accent('› ')}
        {style.inverse(' ')}
        {style.gray(busy ? ' zer0 is working. Type to queue a message, esc to interrupt' : ' Ask zer0 anything · @ to attach a file · ! to run a command')}
      </Text>
    );
  const before = shown.slice(0, Math.max(0, c));
  const at = shown[c] ?? ' ';
  const after = shown.slice(c + 1);
  const mode = value.startsWith('!') ? style.yellow('$ ') : style.accent('› ');
  return (
    <Text>
      {mode}
      {before}
      {at === '\n' ? `${style.inverse(' ')}\n` : style.inverse(at)}
      {after}
    </Text>
  );
}

function DialogView({ dialog, filter, sel, height, width }: { dialog: NonNullable<Dialog>; filter: string; sel: number; height: number; width: number }) {
  const shown = dialog.items.filter((i) => `${i.label} ${i.hint ?? ''}`.toLowerCase().includes(filter.toLowerCase()));
  const room = Math.max(3, height - 5);
  const start = Math.max(0, Math.min(sel - Math.floor(room / 2), shown.length - room));
  if (dialog.input)
    return (
      <Box borderStyle="round" borderColor="cyan" flexDirection="column" paddingX={1} width={Math.min(width, 90)}>
        <Text>
          {style.bold(dialog.title)}
          {style.gray('   paste · enter to save · esc to cancel')}
        </Text>
        <Text> </Text>
        <Text>
          {style.gray(`${dialog.input.label} `)}
          {style.accent('› ')}
          {/* Secrets show only their length, never their characters. */}
          {dialog.input.secret ? '•'.repeat(Math.min(filter.length, 48)) : filter}
          {style.inverse(' ')}
        </Text>
        {dialog.input.note && <Text wrap="wrap">{style.gray(dialog.input.note)}</Text>}
      </Box>
    );
  return (
    <Box borderStyle="round" borderColor="cyan" flexDirection="column" paddingX={1} width={Math.min(width, 90)}>
      <Text>
        {style.bold(dialog.title)}
        {style.gray('   type to filter · ↑↓ · enter · esc')}
      </Text>
      <Text>
        {style.accent('› ')}
        {filter || style.gray('filter')}
      </Text>
      {dialog.loading && <Text>{style.gray('Loading…')}</Text>}
      {!dialog.loading && !shown.length && <Text>{style.gray('Nothing here.')}</Text>}
      {shown.slice(start, start + room).map((item, i) => (
        <Text key={`${item.label}-${i}`} wrap="truncate">
          {start + i === sel ? style.accent(`❯ ${item.label}`) : `  ${item.label}`}
          {item.hint ? style.gray(`  ${item.hint}`) : ''}
        </Text>
      ))}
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

