// E2E — run summary v2 on a launcher-owned descriptor (#640).
//
// Spawns the built bin with an extra pipe as descriptor 3 (the launcher's
// end stays in this process), drives every exit path against the mock
// provider, and asserts that exactly one schema-valid, content-free JSON
// line arrives on the descriptor — while the stdout manifest and
// --summary-file keep working unchanged.
//
// Requires `npm run build` first — tests spawn `node bin/sc.js`.

import { afterEach, beforeAll, describe, test } from 'vitest';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import Ajv from 'ajv';
import {
  CLI_BIN,
  DIST_ENTRY,
  REPO_ROOT,
  chatEnv,
  cleanEnv,
  lastManifest,
  makeWorkspace,
  removeWorkspace,
  stripAnsi,
} from './helpers/run-cli.js';
import { scriptedCompletions, startMockProvider, type MockCompletion, type MockHandler, type MockProvider } from './helpers/mock-provider.js';

const schema = JSON.parse(readFileSync(join(REPO_ROOT, 'schemas', 'run-telemetry.v2.schema.json'), 'utf-8'));
const validate = new Ajv({ allErrors: true }).compile(schema);
const TELEMETRY_MAX_BYTES = 32 * 1024;

interface Telemetry {
  schemaVersion: number;
  exitCode: number;
  exitKind: string;
  budgetKind: string;
  noChangeCause: string | null;
  errorClass: string | null;
  signal: string | null;
  runStarted: boolean;
  iterations: number;
  stepCount: number;
  steps: Array<{ promptTokens: number; completionTokens: number; requestBytes: number; modelWaitMs: number; toolCalls: number; failed: boolean }>;
  tokens: { prompt: number; completion: number; cached: number };
  requestBytes: { max: number; p50: number; total: number };
  timing: { modelWaitMs: number; runMs: number; totalMs: number };
  tools: { calls: number; ok: number; error: number; refused: number; byTool: Record<string, { ok: number; error: number; refused: number }> };
  refusedWrites: number;
  files: { filesWritten: number; rewritesPerFile: Record<string, number> };
  engine: { name: string; version: string | null; revision: string | null };
}

interface FdRun {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  /** Raw bytes received on descriptor 3. */
  telemetryRaw: string;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

beforeAll(() => {
  assert.ok(existsSync(DIST_ENTRY), 'dist/cli.js not found — run `npm run build` before `npm run test:e2e`.');
});

/** Spawn the bin with a pipe on fd 3 (unless `withFd` is false) and collect everything. */
function runWithFd(opts: {
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  withFd?: boolean;
  input?: string;
  onSpawn?: (child: ChildProcess) => void;
  timeoutMs?: number;
}): Promise<FdRun> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [CLI_BIN, ...opts.args], {
      cwd: opts.cwd,
      env: cleanEnv(opts.env),
      stdio: opts.withFd === false ? ['pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let telemetryRaw = '';
    child.stdout!.setEncoding('utf8').on('data', (d: string) => { stdout += d; });
    child.stderr!.setEncoding('utf8').on('data', (d: string) => { stderr += d; });
    const fd3 = child.stdio[3] as NodeJS.ReadableStream | null | undefined;
    fd3?.setEncoding('utf8');
    fd3?.on('data', (d: string) => { telemetryRaw += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs ?? 30_000);
    child.on('error', reject);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ code, signal, stdout: stripAnsi(stdout), stderr: stripAnsi(stderr), telemetryRaw });
    });
    opts.onSpawn?.(child);
    if (opts.input !== undefined) child.stdin!.write(opts.input);
    child.stdin!.end();
  });
}

function describeFdRun(r: FdRun): string {
  return `code=${r.code} signal=${r.signal}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}\n--- fd3 ---\n${r.telemetryRaw}`;
}

/** Exactly one schema-valid, bounded line on the descriptor. */
function telemetryOf(r: FdRun): Telemetry {
  // Exactly one newline-terminated line: nothing before, nothing after.
  assert.match(r.telemetryRaw, /^[^\n]+\n$/, `expected exactly one newline-terminated telemetry line\n${describeFdRun(r)}`);
  const lines = [r.telemetryRaw.slice(0, -1)];
  assert.ok(Buffer.byteLength(r.telemetryRaw) <= TELEMETRY_MAX_BYTES);
  const parsed = JSON.parse(lines[0]) as Telemetry;
  assert.ok(validate(parsed), `schema violations: ${JSON.stringify(validate.errors)}\n${lines[0]}`);
  assert.equal(parsed.exitCode, r.code, 'telemetry carries the real process exit status');
  return parsed;
}

async function fixture(script: MockCompletion[] | MockHandler, prompt = 'Say hello briefly.'): Promise<{ ws: string; provider: MockProvider }> {
  const provider = await startMockProvider(Array.isArray(script) ? scriptedCompletions(script) : script);
  cleanups.push(provider.close);
  const ws = await makeWorkspace({ baseUrl: provider.baseUrl, prompt });
  cleanups.push(() => removeWorkspace(ws));
  return { ws, provider };
}

async function chat(
  script: MockCompletion[] | MockHandler,
  args: string[],
  opts: { prompt?: string; env?: Record<string, string | undefined>; withFd?: boolean; onSpawn?: (c: ChildProcess) => void } = {},
): Promise<FdRun & { ws: string }> {
  const { ws, provider } = await fixture(script, opts.prompt);
  const r = await runWithFd({
    args: ['chat', ...args],
    cwd: ws,
    env: chatEnv(ws, { SC_BASE_URL: provider.baseUrl, ...opts.env }),
    withFd: opts.withFd,
    onSpawn: opts.onSpawn,
  });
  return { ...r, ws };
}

const BATCH = ['-q', '-y', '--prompt-file', 'prompt.md', '--telemetry-fd', '3'];
const posix = test.skipIf(process.platform === 'win32');
const linux = test.skipIf(process.platform !== 'linux');

describe('--telemetry-fd: one summary on every exit path', () => {
  test('exit 0 success: per-tool counts, rewrites histogram, manifest + summary file intact', async () => {
    const r = await chat(
      [
        {
          kind: 'message',
          toolCalls: [
            { name: 'write_file', arguments: { path: 'out.txt', content: 'one\n' } },
            { name: 'read_file', arguments: { path: '../outside.txt' } },
          ],
        },
        { kind: 'message', toolCalls: [{ name: 'write_file', arguments: { path: 'out.txt', content: 'two\n' } }] },
        { kind: 'message', content: 'Done.' },
      ],
      [...BATCH, '--summary-file', 'run-manifest.json'],
      { prompt: 'Create out.txt.' },
    );
    assert.equal(r.code, 0, describeFdRun(r));
    const t = telemetryOf(r);
    assert.equal(t.exitKind, 'success');
    assert.equal(t.budgetKind, 'none');
    assert.equal(t.runStarted, true);
    assert.deepEqual(t.tools.byTool.write_file, { ok: 2, error: 0, refused: 0 });
    assert.deepEqual(t.tools.byTool.read_file, { ok: 0, error: 0, refused: 1 });
    assert.equal(t.refusedWrites, 0);
    assert.deepEqual(t.files, { filesWritten: 1, rewritesPerFile: { '1': 1 } });
    assert.equal(t.stepCount, 3);
    assert.equal(t.steps.length, 3);
    assert.deepEqual(t.steps.map((s) => s.toolCalls), [2, 1, 0]);
    assert.ok(t.steps.every((s) => s.requestBytes > 0 && s.promptTokens > 0));
    assert.equal(t.requestBytes.max, Math.max(...t.steps.map((s) => s.requestBytes)));
    assert.ok(t.timing.modelWaitMs <= t.timing.totalMs);
    assert.equal(t.engine.name, 'scc');
    // Backward compatibility: manifest on stdout and in the summary file.
    const manifest = lastManifest(r.stdout);
    assert.equal(manifest.exit_reason, 'success');
    assert.equal(manifest.tool_calls?.write_file, 2);
    const fileManifest = JSON.parse(await readFile(join(r.ws, 'run-manifest.json'), 'utf-8'));
    assert.equal(fileManifest.v, 1);
    assert.equal(fileManifest.exit_reason, 'success');
  });

  test('exit 10 read-only answer → no_write_attempted', async () => {
    const r = await chat([{ kind: 'message', content: '2 + 2 = 4.' }], BATCH, { prompt: 'What is 2 + 2?' });
    assert.equal(r.code, 10, describeFdRun(r));
    const t = telemetryOf(r);
    assert.equal(t.exitKind, 'no_changes');
    assert.equal(t.noChangeCause, 'no_write_attempted');
  });

  test('exit 10 explicit VERDICT: NO_CHANGES → explicit_verdict', async () => {
    const r = await chat(
      [{ kind: 'message', content: 'VERDICT: NO_CHANGES - already present.' }],
      BATCH,
      { prompt: 'Triage this issue and report its actionability.' },
    );
    assert.equal(r.code, 10, describeFdRun(r));
    assert.equal(telemetryOf(r).noChangeCause, 'explicit_verdict');
  });

  test('exit 11 VERDICT: BLOCKED → not_actionable kind, blocked cause', async () => {
    const r = await chat(
      [{ kind: 'message', content: 'VERDICT: BLOCKED - missing registry credentials.' }],
      BATCH,
      { prompt: 'Triage this issue and report its actionability.' },
    );
    assert.equal(r.code, 11, describeFdRun(r));
    const t = telemetryOf(r);
    assert.equal(t.exitKind, 'not_actionable');
    assert.equal(t.noChangeCause, 'blocked');
  });

  test('exit 22 steps budget → budgetKind steps', async () => {
    const r = await chat(
      [{ kind: 'message', toolCalls: [{ name: 'list_dir', arguments: { path: '.' } }] }, { kind: 'message', content: 'x' }],
      [...BATCH, '--max-steps', '1'],
      { prompt: 'List the files.' },
    );
    assert.equal(r.code, 22, describeFdRun(r));
    const t = telemetryOf(r);
    assert.equal(t.exitKind, 'budget_exceeded');
    assert.equal(t.budgetKind, 'steps');
  });

  test('exit 22 seconds budget → budgetKind seconds', async () => {
    const r = await chat(
      [{ kind: 'message', toolCalls: [{ name: 'list_dir', arguments: { path: '.' } }], delayMs: 1_500 }],
      [...BATCH, '--max-seconds', '1'],
      { prompt: 'List the files.' },
    );
    assert.equal(r.code, 22, describeFdRun(r));
    const t = telemetryOf(r);
    assert.equal(t.budgetKind, 'seconds');
    assert.ok(t.timing.modelWaitMs >= 1_000, `modelWaitMs ${t.timing.modelWaitMs}`);
  });

  test('exit 22 token budget → budgetKind tokens', async () => {
    const r = await chat(
      [{ kind: 'message', toolCalls: [{ name: 'list_dir', arguments: { path: '.' } }] }, { kind: 'message', content: 'x' }],
      [...BATCH, '--max-total-tokens', '10'],
      { prompt: 'List the files.' },
    );
    assert.equal(r.code, 22, describeFdRun(r));
    assert.equal(telemetryOf(r).budgetKind, 'tokens');
  });

  test('exit 23 livelock', async () => {
    const r = await chat([{ kind: 'message', content: 'Thinking out loud.' }], [...BATCH, '--livelock-threshold', '1']);
    assert.equal(r.code, 23, describeFdRun(r));
    assert.equal(telemetryOf(r).exitKind, 'livelock');
  });

  test('exit 20 persistent empty responses → errorClass empty_response', async () => {
    const r = await chat([{ kind: 'message' }], BATCH);
    assert.equal(r.code, 20, describeFdRun(r));
    const t = telemetryOf(r);
    assert.equal(t.exitKind, 'provider_error');
    assert.equal(t.errorClass, 'empty_response');
  });

  test('exit 24 provider chain exhausted (HTTP 401) → failed step + errorClass auth', async () => {
    const r = await chat([{ kind: 'http', status: 401, body: { error: { message: 'bad key' } } }], BATCH);
    assert.equal(r.code, 24, describeFdRun(r));
    const t = telemetryOf(r);
    assert.equal(t.exitKind, 'provider_exhausted');
    assert.equal(t.errorClass, 'auth');
    assert.equal(t.stepCount, 1);
    assert.equal(t.steps[0].failed, true);
  });

  test('exit 21 pre-flight auth error → runStarted false', async () => {
    const r = await chat([{ kind: 'message', content: 'unreachable' }], ['-q', '--prompt-file', 'prompt.md', '--telemetry-fd', '3'], {
      env: { SC_BASE_URL: 'https://api.openai.com/v1', SC_API_KEY: undefined },
    });
    assert.equal(r.code, 21, describeFdRun(r));
    const t = telemetryOf(r);
    assert.equal(t.exitKind, 'auth_error');
    assert.equal(t.runStarted, false);
    assert.equal(t.stepCount, 0);
  });

  test('exit 1 usage errors (scc and commander) still write a summary', async () => {
    const r1 = await chat([], ['-q', '--prompt-file', 'prompt.md', '--output-format', 'yaml', '--telemetry-fd', '3']);
    assert.equal(r1.code, 1, describeFdRun(r1));
    assert.equal(telemetryOf(r1).exitKind, 'error');
    const r2 = await chat([], ['--no-such-flag', '--telemetry-fd=3']);
    assert.equal(r2.code, 1, describeFdRun(r2));
    assert.equal(telemetryOf(r2).runStarted, false);
  });

  posix('exit 143 SIGTERM mid-request → interrupted + signal', async () => {
    let child: ChildProcess | undefined;
    const { ws, provider } = await fixture([{ kind: 'message', content: 'late', delayMs: 10_000 }]);
    const pending = runWithFd({
      args: ['chat', ...BATCH],
      cwd: ws,
      env: chatEnv(ws, { SC_BASE_URL: provider.baseUrl }),
      onSpawn: (c) => { child = c; },
    });
    const deadline = Date.now() + 10_000;
    while (!provider.requests.some((q) => q.url.endsWith('/chat/completions'))) {
      if (Date.now() > deadline) throw new Error('mock never saw the chat request');
      await new Promise((res) => setTimeout(res, 25));
    }
    child!.kill('SIGTERM');
    const r = await pending;
    assert.equal(r.code, 143, describeFdRun(r));
    const t = telemetryOf(r);
    assert.equal(t.exitKind, 'interrupted');
    assert.equal(t.signal, 'SIGTERM');
    assert.equal(t.stepCount, 1, 'the in-flight model call is counted');
    assert.equal(t.steps[0]?.failed, true);
  });

  test('SC_TELEMETRY_FD is the env equivalent of the flag', async () => {
    const r = await chat([{ kind: 'message', content: '4.' }], ['-q', '-y', '--prompt-file', 'prompt.md'], {
      env: { SC_TELEMETRY_FD: '3' },
    });
    assert.equal(r.code, 10, describeFdRun(r));
    assert.equal(telemetryOf(r).exitKind, 'no_changes');
  });
});

describe('--telemetry-fd: launcher-owned descriptor tolerance', () => {
  test('a descriptor that is not open is noted on stderr and never changes the run', async () => {
    const r = await chat([{ kind: 'message', content: '4.' }], ['-q', '-y', '--prompt-file', 'prompt.md', '--telemetry-fd', '987'], {
      withFd: false,
    });
    assert.equal(r.code, 10, describeFdRun(r));
    assert.match(r.stderr, /telemetry descriptor 987 \(--telemetry-fd\) is not open; telemetry skipped/);
    assert.equal(lastManifest(r.stdout).exit_reason, 'no_changes');
  });

  test('an invalid value is noted on stderr and never changes the run', async () => {
    const r = await chat([{ kind: 'message', content: '4.' }], ['-q', '-y', '--prompt-file', 'prompt.md', '--telemetry-fd', '1']);
    assert.equal(r.code, 10, describeFdRun(r));
    assert.match(r.stderr, /--telemetry-fd value is a standard stream/);
    assert.equal(r.telemetryRaw, '');
  });

  // Tool children do not inherit descriptor 3. This holds even without scc's
  // reopen: at startup libuv marks descriptors 0-15 close-on-exec (higher
  // numbers only in a contiguous run after them), and a stdio 'pipe' is a
  // socketpair, which the reopen keeps as is. A high number after a gap is
  // covered by the #652 tests below, and the reopen by the real-FIFO tests. Same-uid code can still
  // reach the descriptor through /proc (see the trust model in
  // docs/non-interactive-mode.md); this only checks inheritance.
  linux('tool children do not inherit descriptor 3', async () => {
    const r = await chat(
      [
        { kind: 'message', toolCalls: [{ name: 'run_shell', arguments: { command: 'echo FORGED_TELEMETRY >&3; echo done' } }] },
        { kind: 'message', toolCalls: [{ name: 'write_file', arguments: { path: 'a.txt', content: 'a' } }] },
        { kind: 'message', content: 'Done.' },
      ],
      BATCH,
      { prompt: 'Create a.txt.' },
    );
    assert.equal(r.code, 0, describeFdRun(r));
    assert.doesNotMatch(r.telemetryRaw, /FORGED_TELEMETRY/);
    telemetryOf(r);
  });
});

// A real FIFO as descriptor 3: the shape a launcher gets from os.pipe() or
// mkfifo, and the one the Linux non-blocking reopen applies to. (A stdio
// 'pipe' is a socketpair and is kept as is.)
interface Fifo { path: string; readFd: number; writeFd: number; dispose: () => void }

function makeFifo(): Fifo {
  const dir = mkdtempSync(join(tmpdir(), 'sc-telemetry-fifo-'));
  const path = join(dir, 'telemetry.fifo');
  const made = spawnSync('mkfifo', [path]);
  assert.equal(made.status, 0, `mkfifo failed: ${made.stderr}`);
  // Open the path once (inside a private mkdtemp dir, no symlink follow),
  // check what was opened, and derive the write end from that descriptor
  // rather than reopening the path.
  const readFd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW);
  assert.ok(fstatSync(readFd).isFIFO(), 'the opened path is the FIFO just created');
  const writeFd = openSync(`/proc/self/fd/${readFd}`, fsConstants.O_WRONLY);
  let open = [readFd, writeFd];
  return {
    path,
    readFd,
    writeFd,
    dispose: () => {
      for (const fd of open) { try { closeSync(fd); } catch { /* already closed */ } }
      open = [];
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Read whatever is available without blocking; '' when the FIFO is empty. */
function drainFifo(fd: number): { data: Buffer; eof: boolean } {
  const chunks: Buffer[] = [];
  const buf = Buffer.alloc(65536);
  for (;;) {
    let n: number;
    try {
      n = readSync(fd, buf, 0, buf.length, null);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EAGAIN') return { data: Buffer.concat(chunks), eof: false };
      throw err;
    }
    if (n === 0) return { data: Buffer.concat(chunks), eof: true };
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
}

/** Fill the FIFO until a non-blocking write fails with EAGAIN; returns the bytes written. */
function fillFifo(fifo: Fifo): number {
  // Derived from the read end, like makeFifo: the path is never reopened.
  const fd = openSync(`/proc/self/fd/${fifo.readFd}`, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK);
  let total = 0;
  try {
    for (const size of [65536, 4096, 1]) {
      const chunk = Buffer.alloc(size, 0x2e);
      for (;;) {
        try {
          total += writeSync(fd, chunk);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'EAGAIN') break;
          throw err;
        }
      }
    }
  } finally {
    closeSync(fd);
  }
  return total;
}

/**
 * The stdio array that puts `entry` at descriptor `fd` (default 3). The
 * descriptors between 3 and `fd` are left closed, so a high number sits
 * after a gap: libuv marks only 0-15 and the contiguous run after them
 * close-on-exec at startup, so such a number is inheritable unless scc
 * closes it (#652).
 */
function stdioWith(entry: 'pipe' | number, fd = 3): Array<'pipe' | 'ignore' | number> {
  const stdio: Array<'pipe' | 'ignore' | number> = ['pipe', 'pipe', 'pipe'];
  while (stdio.length < fd) stdio.push('ignore');
  stdio.push(entry);
  return stdio;
}

/**
 * Spawn the bin with the FIFO's write end as descriptor `fd` (default 3). The test keeps
 * the read end; `startReadingAt` delays reading until the given promise
 * settles (used to keep the FIFO full while scc writes).
 */
function runWithFifo(opts: {
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  fifo: Fifo;
  fd?: number;
  onSpawn?: (child: ChildProcess, out: { stdout: () => string }) => void;
  startReadingAt?: (out: { stdout: () => string }) => Promise<void>;
}): Promise<FdRun & { raw: Buffer }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [CLI_BIN, ...opts.args], {
      cwd: opts.cwd,
      env: cleanEnv(opts.env),
      stdio: stdioWith(opts.fifo.writeFd, opts.fd),
    });
    // Only the child holds a write end now, so EOF follows its exit.
    closeSync(opts.fifo.writeFd);
    let stdout = '';
    let stderr = '';
    const out = { stdout: () => stdout };
    child.stdout!.setEncoding('utf8').on('data', (d: string) => { stdout += d; });
    child.stderr!.setEncoding('utf8').on('data', (d: string) => { stderr += d; });
    const chunks: Buffer[] = [];
    let reading = opts.startReadingAt === undefined;
    void opts.startReadingAt?.(out).then(() => { reading = true; });
    let closed: { code: number | null; signal: string | null } | null = null;
    const poll = setInterval(() => {
      if (!reading) return;
      const { data, eof } = drainFifo(opts.fifo.readFd);
      if (data.length > 0) chunks.push(data);
      if (eof && closed) finish();
    }, 20);
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    const finish = (): void => {
      clearInterval(poll);
      clearTimeout(timer);
      const raw = Buffer.concat(chunks);
      resolvePromise({ ...closed!, stdout: stripAnsi(stdout), stderr: stripAnsi(stderr), telemetryRaw: raw.toString('utf8'), raw });
    };
    child.on('error', reject);
    child.on('close', (code, signal) => { closed = { code, signal }; reading = true; });
    opts.onSpawn?.(child, out);
    child.stdin!.end();
  });
}

/** Descriptors of `pid` that refer to `path`, with their fdinfo flags. */
function descriptorsOn(pid: number, path: string): Array<{ fd: number; flags: number }> {
  const found: Array<{ fd: number; flags: number }> = [];
  for (const name of readdirSync(`/proc/${pid}/fd`)) {
    let target: string;
    try { target = readlinkSync(`/proc/${pid}/fd/${name}`); } catch { continue; }
    if (target !== path) continue;
    const info = readFileSync(`/proc/${pid}/fdinfo/${name}`, 'utf-8');
    const m = /^flags:\s*([0-7]+)$/m.exec(info);
    found.push({ fd: Number(name), flags: m ? parseInt(m[1], 8) : 0 });
  }
  return found;
}

describe('--telemetry-fd: a real FIFO (Linux)', () => {
  linux('scc replaces fd 3 with a non-blocking close-on-exec copy of the FIFO', async () => {
    const fifo = makeFifo();
    cleanups.push(fifo.dispose);
    const { ws, provider } = await fixture([{ kind: 'message', content: '4.', delayMs: 1500 }]);
    let seen: Array<{ fd: number; flags: number }> = [];
    const r = await runWithFifo({
      args: ['chat', ...BATCH],
      cwd: ws,
      env: chatEnv(ws, { SC_BASE_URL: provider.baseUrl }),
      fifo,
      onSpawn: (child) => {
        void (async () => {
          const deadline = Date.now() + 10_000;
          while (!provider.requests.some((q) => q.url.endsWith('/chat/completions'))) {
            if (Date.now() > deadline) return;
            await new Promise((res) => setTimeout(res, 25));
          }
          // The request is in flight (the reply is delayed): inspect scc's table.
          seen = descriptorsOn(child.pid!, fifo.path);
        })();
      },
    });
    assert.equal(r.code, 10, describeFdRun(r));
    assert.equal(seen.length, 1, `expected only the private copy on the FIFO, saw ${JSON.stringify(seen)}`);
    const [copy] = seen;
    assert.notEqual(copy.fd, 3, 'the inherited number is closed (#652)');
    assert.ok(copy.flags & fsConstants.O_NONBLOCK, `copy must be O_NONBLOCK (flags ${copy.flags.toString(8)})`);
    assert.ok(copy.flags & 0o2000000, `copy must be O_CLOEXEC (flags ${copy.flags.toString(8)})`);
    assert.equal(telemetryOf(r).exitKind, 'no_changes');
  });

  // #652: a descriptor above 15 after a gap is not marked close-on-exec by
  // libuv at startup, so before the fix tool children inherited the write
  // end and could hold the launcher's pipe open. The tool child lists its own
  // /proc/self/fd into the workspace; neither the inherited number nor the
  // private copy may appear there.
  linux('tool children do not see a high telemetry descriptor (/proc/self/fd)', async () => {
    const fifo = makeFifo();
    cleanups.push(fifo.dispose);
    const { ws, provider } = await fixture(
      [
        // Delayed so scc is still alive (request in flight) when its table is read.
        { kind: 'message', delayMs: 1500, toolCalls: [{ name: 'run_shell', arguments: { command: 'ls -l /proc/self/fd > fds.txt; echo FORGED_TELEMETRY >&40; echo done' } }] },
        { kind: 'message', toolCalls: [{ name: 'write_file', arguments: { path: 'a.txt', content: 'a' } }] },
        { kind: 'message', content: 'Done.' },
      ],
      'Create a.txt.',
    );
    let seen: Array<{ fd: number; flags: number }> = [];
    let watch: Promise<void> = Promise.resolve();
    const r = await runWithFifo({
      args: ['chat', '-q', '-y', '--prompt-file', 'prompt.md', '--telemetry-fd', '40'],
      cwd: ws,
      env: chatEnv(ws, { SC_BASE_URL: provider.baseUrl }),
      fifo,
      fd: 40,
      onSpawn: (child) => {
        // Kept and awaited below, so no assertion on `seen` races the watcher.
        watch = (async () => {
          const deadline = Date.now() + 10_000;
          while (!provider.requests.some((q) => q.url.endsWith('/chat/completions'))) {
            if (Date.now() > deadline) return;
            await new Promise((res) => setTimeout(res, 25));
          }
          seen = descriptorsOn(child.pid!, fifo.path);
        })().catch(() => { /* scc already gone: `seen` stays empty and the assertion reports it */ });
      },
    });
    await watch;
    assert.equal(r.code, 0, describeFdRun(r));
    const listing = await readFile(join(ws, 'fds.txt'), 'utf-8');
    assert.match(listing, / 0 -> /, `the child listed its descriptors\n${listing}`);
    assert.doesNotMatch(listing, / 40 -> /, `the child inherited descriptor 40\n${listing}`);
    assert.ok(!listing.includes(fifo.path), `the child holds a descriptor on the telemetry FIFO\n${listing}`);
    assert.equal(seen.length, 1, `scc holds only its private copy, saw ${JSON.stringify(seen)}`);
    assert.notEqual(seen[0].fd, 40);
    assert.doesNotMatch(r.telemetryRaw, /FORGED_TELEMETRY/);
    assert.doesNotMatch(r.stderr, /inheritable by tool children/);
    assert.equal(telemetryOf(r).exitKind, 'success');
  });

  // A socket cannot be reopened, so a high socket descriptor keeps its number
  // and stays inheritable (Node has no fcntl). scc says so on stderr and
  // still writes the line.
  linux('a high socket descriptor still works and is reported as inheritable', async () => {
    const { ws, provider } = await fixture([{ kind: 'message', content: '4.' }]);
    const r = await new Promise<FdRun>((resolvePromise, reject) => {
      const child = spawn(process.execPath, [CLI_BIN, 'chat', '-q', '-y', '--prompt-file', 'prompt.md', '--telemetry-fd', '40'], {
        cwd: ws,
        env: cleanEnv(chatEnv(ws, { SC_BASE_URL: provider.baseUrl })),
        stdio: stdioWith('pipe', 40),
      });
      let stdout = '';
      let stderr = '';
      let telemetryRaw = '';
      child.stdout!.setEncoding('utf8').on('data', (d: string) => { stdout += d; });
      child.stderr!.setEncoding('utf8').on('data', (d: string) => { stderr += d; });
      const sock = (child.stdio as ReadonlyArray<unknown>)[40] as NodeJS.ReadableStream;
      sock.setEncoding('utf8');
      sock.on('data', (d: string) => { telemetryRaw += d; });
      const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
      child.on('error', reject);
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        resolvePromise({ code, signal, stdout: stripAnsi(stdout), stderr: stripAnsi(stderr), telemetryRaw });
      });
      child.stdin!.end();
    });
    assert.equal(r.code, 10, describeFdRun(r));
    assert.match(r.stderr, /telemetry descriptor 40 \(--telemetry-fd\) is inheritable by tool children/);
    assert.equal(telemetryOf(r).exitKind, 'no_changes');
  });

  // #654 audit finding 1: a character device cannot be reopened either, so
  // it keeps its number; on a high number after a gap it stays inheritable
  // and scc says so.
  linux('a high character device descriptor keeps its number and is reported as inheritable', async () => {
    const { ws, provider } = await fixture([
      { kind: 'message', toolCalls: [{ name: 'run_shell', arguments: { command: 'ls -l /proc/self/fd > fds.txt; echo done' } }] },
      { kind: 'message', toolCalls: [{ name: 'write_file', arguments: { path: 'a.txt', content: 'a' } }] },
      { kind: 'message', content: 'Done.' },
    ], 'Create a.txt.');
    const devNull = openSync('/dev/null', 'w');
    cleanups.push(() => closeSync(devNull));
    const r = await new Promise<FdRun>((resolvePromise, reject) => {
      const child = spawn(process.execPath, [CLI_BIN, 'chat', '-q', '-y', '--prompt-file', 'prompt.md', '--telemetry-fd', '40'], {
        cwd: ws,
        env: cleanEnv(chatEnv(ws, { SC_BASE_URL: provider.baseUrl })),
        stdio: stdioWith(devNull, 40),
      });
      let stdout = '';
      let stderr = '';
      child.stdout!.setEncoding('utf8').on('data', (d: string) => { stdout += d; });
      child.stderr!.setEncoding('utf8').on('data', (d: string) => { stderr += d; });
      const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
      child.on('error', reject);
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        resolvePromise({ code, signal, stdout: stripAnsi(stdout), stderr: stripAnsi(stderr), telemetryRaw: '' });
      });
      child.stdin!.end();
    });
    assert.equal(r.code, 0, describeFdRun(r));
    assert.match(r.stderr, /telemetry descriptor 40 \(--telemetry-fd\) is inheritable by tool children \(it keeps its number/);
    assert.doesNotMatch(r.stderr, /telemetry (?:skipped|write)/, 'the line was written to the device');
    // Kept, not reopened and closed: the child inherits the very number.
    const listing = await readFile(join(ws, 'fds.txt'), 'utf-8');
    assert.match(listing, / 40 -> \/dev\/null/, `the kept number reaches the child\n${listing}`);
  });

  // #654 audit finding 2: with the telemetry number closed at startup, an
  // artifact path naming it used to lose the manifest silently (exit 0,
  // nothing on stderr), or land in whatever scc-internal descriptor reused
  // the number. scc now refuses such paths with a stderr note; the other
  // artifacts and the line are unaffected.
  linux('artifact paths naming the telemetry descriptor are refused with a stderr note', async () => {
    const fifo = makeFifo();
    cleanups.push(fifo.dispose);
    const { ws, provider } = await fixture([
      { kind: 'message', toolCalls: [{ name: 'write_file', arguments: { path: 'a.txt', content: 'a' } }] },
      { kind: 'message', content: 'Done.' },
    ], 'Create a.txt.');
    const r = await runWithFifo({
      args: ['chat', '-q', '-y', '--prompt-file', 'prompt.md', '--telemetry-fd', '4',
        '--summary-file', '/dev/fd/4', '--audit-log', '/proc/self/fd/4', '--output-file', 'run-manifest.json'],
      cwd: ws,
      env: chatEnv(ws, { SC_BASE_URL: provider.baseUrl }),
      fifo,
      fd: 4,
    });
    assert.equal(r.code, 0, describeFdRun(r));
    assert.match(r.stderr, /scc: --summary-file \/dev\/fd\/4 names the telemetry descriptor 4 \(--telemetry-fd\); refused, nothing is written there/);
    assert.match(r.stderr, /scc: --audit-log \/proc\/self\/fd\/4 names the telemetry descriptor 4 \(--telemetry-fd\); refused, nothing is written there/);
    assert.doesNotMatch(r.stderr, /--output-file/);
    const manifest = JSON.parse(await readFile(join(ws, 'run-manifest.json'), 'utf-8'));
    assert.equal(manifest.exit_reason, lastManifest(r.stdout).exit_reason, 'a path that does not name the descriptor is still written');
    assert.equal(telemetryOf(r).exitKind, 'success');
  });

  // CodeRabbit on #655: a descriptor telemetry refuses (here the config
  // file) stays open, so an artifact path naming it would overwrite the
  // config. The veto applies to the requested number regardless.
  linux('an artifact path naming a refused telemetry descriptor (the config file) is refused too', async () => {
    const { ws, provider } = await fixture([{ kind: 'message', content: '4.' }]);
    // One descriptor for create, write and read-back: the path is never
    // reopened, so the check below reads exactly the file scc was handed.
    const cfgText = '{\n  "permissions": {}\n}\n';
    const cfgFd = openSync(join(ws, 'launcher-config.json'), 'wx+');
    cleanups.push(() => closeSync(cfgFd));
    writeSync(cfgFd, cfgText);
    const r = await new Promise<FdRun>((resolvePromise, reject) => {
      const child = spawn(process.execPath, [CLI_BIN, 'chat', '-q', '-y', '--prompt-file', 'prompt.md', '--telemetry-fd', '3', '--summary-file', '/dev/fd/3',
        // The writers open resolve(path): these reach fd 3 there (CodeRabbit on #655).
        '--output-file', '/dev/fd/missing/../3', '--audit-log', '/dev/fd/3/'], {
        cwd: ws,
        env: cleanEnv(chatEnv(ws, { SC_BASE_URL: provider.baseUrl, SC_CONFIG_PATH: '/proc/self/fd/3' })),
        stdio: stdioWith(cfgFd, 3),
      });
      let stdout = '';
      let stderr = '';
      child.stdout!.setEncoding('utf8').on('data', (d: string) => { stdout += d; });
      child.stderr!.setEncoding('utf8').on('data', (d: string) => { stderr += d; });
      const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
      child.on('error', reject);
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        resolvePromise({ code, signal, stdout: stripAnsi(stdout), stderr: stripAnsi(stderr), telemetryRaw: '' });
      });
      child.stdin!.end();
    });
    assert.equal(r.code, 10, describeFdRun(r));
    assert.match(r.stderr, /telemetry descriptor 3 \(--telemetry-fd\) is the config file/);
    assert.match(r.stderr, /scc: --summary-file \/dev\/fd\/3 names the telemetry descriptor 3 \(--telemetry-fd\); refused, nothing is written there/);
    assert.match(r.stderr, /scc: --output-file \/dev\/fd\/missing\/\.\.\/3 names the telemetry descriptor 3/);
    assert.match(r.stderr, /scc: --audit-log \/dev\/fd\/3\/ names the telemetry descriptor 3/);
    const after = Buffer.alloc(fstatSync(cfgFd).size);
    readSync(cfgFd, after, 0, after.length, 0);
    assert.equal(after.toString('utf-8'), cfgText, 'the config file is untouched');
    assert.equal(lastManifest(r.stdout).exit_reason, 'no_changes');
  });

  // Audit of #655: the CLI call site must hand the inner devcontainer run the
  // filtered argv, not process.argv. Stub `devcontainer` and `docker` CLIs on
  // PATH record the inner invocation.
  linux('a --devcontainer run does not pass refused artifact paths to the inner run', async () => {
    const { ws, provider } = await fixture([{ kind: 'message', content: '4.' }]);
    const bin = join(ws, 'stub-bin');
    await mkdir(bin);
    const record = join(ws, 'inner-argv.txt');
    await writeFile(join(bin, 'devcontainer'), `#!/bin/sh\nif [ "$1" = exec ]; then printf '%s\\n' "$@" > '${record}'; fi\nexit 0\n`, { mode: 0o755 });
    await writeFile(join(bin, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(join(ws, '.devcontainer.json'), '{"image":"stub"}\n');
    const r = await runWithFd({
      args: ['chat', '--devcontainer', '-q', '-y', '--prompt-file', 'prompt.md', '--telemetry-fd', '3',
        '--summary-file', '/tmp/kept-earlier.json', '--summary-file', '/dev/fd/3', '--audit-log=/proc/self/fd/3', '--output-file', 'run.json'],
      cwd: ws,
      env: chatEnv(ws, { SC_BASE_URL: provider.baseUrl, PATH: `${bin}:${process.env.PATH ?? ''}` }),
    });
    assert.equal(r.code, 0, describeFdRun(r));
    assert.match(r.stderr, /--summary-file \/dev\/fd\/3 names the telemetry descriptor 3/);
    assert.match(r.stderr, /--audit-log \/proc\/self\/fd\/3 names the telemetry descriptor 3/);
    const inner = (await readFile(record, 'utf-8')).split('\n');
    const chatAt = inner.indexOf('chat');
    assert.ok(chatAt > 0, `the stub recorded the inner chat invocation\n${inner.join('\n')}`);
    const innerChat = inner.slice(chatAt).filter(Boolean);
    assert.ok(!innerChat.some((a) => a.includes('/dev/fd/3') || a.includes('/proc/self/fd/3')), `refused paths reached the inner run\n${innerChat.join('\n')}`);
    assert.ok(!innerChat.includes('--summary-file') && !innerChat.some((a) => a.startsWith('--audit-log')), 'every occurrence of a refused flag is dropped');
    assert.deepEqual(innerChat.slice(innerChat.indexOf('--output-file'), innerChat.indexOf('--output-file') + 2), ['--output-file', 'run.json']);
    assert.ok(innerChat.includes('--devcontainer') && innerChat.includes('--telemetry-fd'));
  });

  linux('a full FIFO is retried until the reader drains it (EAGAIN), and the line arrives whole', async () => {
    const fifo = makeFifo();
    cleanups.push(fifo.dispose);
    const filled = fillFifo(fifo);
    const { ws, provider } = await fixture([{ kind: 'message', content: '4.' }]);
    const r = await runWithFifo({
      args: ['chat', ...BATCH],
      cwd: ws,
      env: chatEnv(ws, { SC_BASE_URL: provider.baseUrl }),
      fifo,
      // The manifest is printed just before exit; scc's write then meets a
      // full FIFO. Start draining shortly after, inside the ~1 s retry window.
      startReadingAt: async (out) => {
        const deadline = Date.now() + 20_000;
        while (!out.stdout().includes('exit_reason') && Date.now() < deadline) {
          await new Promise((res) => setTimeout(res, 10));
        }
        await new Promise((res) => setTimeout(res, 250));
      },
    });
    assert.equal(r.code, 10, describeFdRun(r));
    assert.doesNotMatch(r.stderr, /telemetry write .* failed/, describeFdRun(r));
    // scc reports when it had to wait for a full reader, so this proves the
    // EAGAIN retry ran (not just that draining started early).
    assert.match(r.stderr, /telemetry write to descriptor \d+ waited for the reader \(\d+ retries\)/, describeFdRun(r));
    assert.ok(r.raw.length > filled, 'the summary followed the filler');
    const line = r.raw.subarray(filled).toString('utf8');
    assert.ok(line.endsWith('\n'), 'the line is newline-terminated');
    const t = telemetryOf({ ...r, telemetryRaw: line });
    assert.equal(t.exitKind, 'no_changes');
  });
});

describe('--telemetry-fd: bounds and early signals', () => {
  test('more than 128 model calls: per-step records are capped and the line stays within 32 KiB', async () => {
    const calls = 140;
    const r = await chat(
      (_req, i) => i < calls - 1
        ? { kind: 'message', toolCalls: [{ name: 'read_file', arguments: { path: 'prompt.md' } }] }
        : { kind: 'message', content: 'Done.' },
      BATCH,
      { prompt: 'Read prompt.md repeatedly.', env: { SC_MAX_ITERATIONS: String(calls + 10) } },
    );
    const t = telemetryOf(r);
    assert.ok(t.stepCount > 128, `expected more than 128 model calls, got ${t.stepCount}\n${describeFdRun(r)}`);
    assert.equal(t.steps.length, 128);
    assert.equal((t as unknown as { stepsDropped: number }).stepsDropped, t.stepCount - 128);
    assert.ok(Buffer.byteLength(r.telemetryRaw) <= TELEMETRY_MAX_BYTES);
  });

  posix('SIGTERM while an MCP server is still starting → exit 143 and one summary (runStarted false)', async () => {
    const { ws, provider } = await fixture([{ kind: 'message', content: 'never reached' }]);
    const confDir = mkdtempSync(join(tmpdir(), 'sc-telemetry-mcp-'));
    cleanups.push(() => rmSync(confDir, { recursive: true, force: true }));
    const marker = join(confDir, 'mcp-started');
    // A server that never answers initialize, and exits when scc goes away.
    const server = `require('fs').writeFileSync(${JSON.stringify(marker)}, '1'); process.stdin.on('end', () => process.exit(0)); process.stdin.resume();`;
    const configPath = join(confDir, 'config.json');
    await writeFile(configPath, JSON.stringify({ mcp: { servers: { slow: { command: process.execPath, args: ['-e', server] } } } }));
    let child: ChildProcess | undefined;
    const pending = runWithFd({
      args: ['chat', ...BATCH],
      cwd: ws,
      env: chatEnv(ws, { SC_BASE_URL: provider.baseUrl, SC_CONFIG_PATH: configPath }),
      onSpawn: (c) => { child = c; },
    });
    const deadline = Date.now() + 15_000;
    while (!existsSync(marker)) {
      if (Date.now() > deadline) throw new Error('the MCP server never started');
      await new Promise((res) => setTimeout(res, 25));
    }
    child!.kill('SIGTERM');
    const r = await pending;
    assert.equal(r.code, 143, describeFdRun(r));
    assert.equal(r.signal, null, 'scc exits 143 instead of dying by the signal');
    const t = telemetryOf(r);
    assert.equal(t.exitKind, 'interrupted');
    assert.equal(t.signal, 'SIGTERM');
    assert.equal(t.runStarted, false);
    assert.equal(provider.requests.filter((q) => q.url.endsWith('/chat/completions')).length, 0);
  });
});

describe('--telemetry-fd: descriptors the launcher did not mean (review round 3)', () => {
  test('a --telemetry-fd token consumed as another option\'s value requests nothing', async () => {
    const r = await chat([{ kind: 'message', content: '4.' }], ['-q', '-y', '--prompt-file', '--telemetry-fd=3']);
    assert.equal(r.telemetryRaw, '', describeFdRun(r));
  });

  linux('telemetry on the config descriptor is refused; the config still loads and stays byte-identical', async () => {
    const { ws, provider } = await fixture([{ kind: 'message', content: '4.' }]);
    // The config arrives only on fd 3, as with ai-sdlc's memfd config.
    const project = JSON.parse(await readFile(join(ws, '.sc-agent.json'), 'utf-8')) as { model: Record<string, unknown> };
    await rm(join(ws, '.sc-agent.json'));
    const confDir = mkdtempSync(join(tmpdir(), 'sc-telemetry-cfgfd-'));
    cleanups.push(() => rmSync(confDir, { recursive: true, force: true }));
    const confPath = join(confDir, 'config.json');
    const config = `${JSON.stringify({ model: { ...project.model, model: 'config-on-fd-3' } })}\n`;
    // One open creates and fills the file; the path is not reopened.
    const confFd = openSync(confPath, fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
    writeSync(confFd, config);
    cleanups.push(() => { try { closeSync(confFd); } catch { /* closed */ } });
    const r = await new Promise<FdRun>((resolvePromise, reject) => {
      const child = spawn(process.execPath, [CLI_BIN, 'chat', '-q', '-y', '--prompt-file', 'prompt.md'], {
        cwd: ws,
        env: cleanEnv(chatEnv(ws, { SC_BASE_URL: provider.baseUrl, SC_CONFIG_PATH: '/proc/self/fd/3', SC_TELEMETRY_FD: '3' })),
        stdio: ['pipe', 'pipe', 'pipe', confFd],
      });
      let stdout = '';
      let stderr = '';
      child.stdout!.setEncoding('utf8').on('data', (d: string) => { stdout += d; });
      child.stderr!.setEncoding('utf8').on('data', (d: string) => { stderr += d; });
      child.on('error', reject);
      child.on('close', (code, signal) => resolvePromise({ code, signal, stdout: stripAnsi(stdout), stderr: stripAnsi(stderr), telemetryRaw: '' }));
      child.stdin!.end();
    });
    assert.equal(r.code, 10, describeFdRun(r));
    assert.match(r.stderr, /telemetry descriptor 3 \(SC_TELEMETRY_FD\) is the config file \(SC_CONFIG_PATH\); telemetry skipped/);
    const models = provider.requests.map((q) => (q.json as { model?: string } | null)?.model);
    assert.ok(models.includes('config-on-fd-3'), `the fd-3 config was loaded (models seen: ${models.join(', ')})`);
    const back = Buffer.alloc(4096);
    const n = readSync(confFd, back, 0, back.length, 0);
    assert.equal(back.subarray(0, n).toString('utf-8'), config, 'the config file is byte-identical');
  });

  linux('a second write end of the same pipe is accepted (--telemetry-fd 3 3>&1)', async () => {
    const fifo = makeFifo();
    cleanups.push(fifo.dispose);
    const { ws, provider } = await fixture([{ kind: 'message', content: '4.' }]);
    const chunks: Buffer[] = [];
    const r = await new Promise<FdRun>((resolvePromise, reject) => {
      const child = spawn(process.execPath, [CLI_BIN, 'chat', ...BATCH], {
        cwd: ws,
        env: cleanEnv(chatEnv(ws, { SC_BASE_URL: provider.baseUrl })),
        stdio: ['pipe', fifo.writeFd, 'pipe', fifo.writeFd],
      });
      closeSync(fifo.writeFd);
      let stderr = '';
      child.stderr!.setEncoding('utf8').on('data', (d: string) => { stderr += d; });
      const poll = setInterval(() => { const { data } = drainFifo(fifo.readFd); if (data.length) chunks.push(data); }, 20);
      child.on('error', reject);
      child.on('close', (code, signal) => {
        clearInterval(poll);
        const { data } = drainFifo(fifo.readFd);
        if (data.length) chunks.push(data);
        resolvePromise({ code, signal, stdout: '', stderr: stripAnsi(stderr), telemetryRaw: Buffer.concat(chunks).toString('utf8') });
      });
      child.stdin!.end();
    });
    assert.equal(r.code, 10, describeFdRun(r));
    assert.doesNotMatch(r.stderr, /telemetry skipped/, describeFdRun(r));
    const summary = r.telemetryRaw.split('\n').find((l) => l.startsWith('{"schemaVersion":2'));
    assert.ok(summary, `the summary reached the shared pipe\n${describeFdRun(r)}`);
    assert.ok(validate(JSON.parse(summary)), JSON.stringify(validate.errors));
  });

  // Numbers above 2 that the launcher did not pass name Node's own epoll,
  // io_uring, eventfd and internal-pipe descriptors. None may be written,
  // closed or crash the process.
  linux('a --telemetry-fd number that was not passed never crashes scc (fds 3-24)', () => {
    const crashed: string[] = [];
    for (let n = 3; n <= 24; n++) {
      const r = spawnSync(process.execPath, [CLI_BIN, '--version', '--telemetry-fd', String(n)], {
        env: cleanEnv({}),
        encoding: 'utf-8',
        timeout: 20_000,
      });
      if (r.status !== 0 || r.signal !== null) crashed.push(`fd ${n}: status=${r.status} signal=${r.signal} stderr=${r.stderr}`);
    }
    assert.deepEqual(crashed, []);
  });
});

describe('--telemetry-fd: content-free', () => {
  test('no canary from prompt, file names, file contents, tool args, unknown tool names or env appears', async () => {
    const canaries = {
      prompt: 'CANARYPROMPT7f3a',
      dir: 'CANARYDIR91bc',
      file: 'CANARYFILE55de.txt',
      content: 'CANARYCONTENT0a1b',
      written: 'CANARYWRITTEN8c2d',
      tool: 'CANARYTOOL3e4f',
      key: 'CANARYKEY6a7b',
      env: 'CANARYENV9c0d',
    };
    const { ws, provider } = await fixture(
      [
        {
          kind: 'message',
          toolCalls: [
            { name: 'read_file', arguments: { path: `${canaries.dir}/${canaries.file}` } },
            { name: canaries.tool, arguments: { secret: canaries.content } },
            { name: 'write_file', arguments: { path: `${canaries.dir}/new-${canaries.file}`, content: canaries.written } },
            { name: 'run_shell', arguments: { command: `cat ${canaries.dir}/${canaries.file}` } },
          ],
        },
        { kind: 'message', content: `Done. ${canaries.content}` },
      ],
      `Edit files. ${canaries.prompt}`,
    );
    await mkdir(join(ws, canaries.dir), { recursive: true });
    await writeFile(join(ws, canaries.dir, canaries.file), `${canaries.content}\n`);
    const r = await runWithFd({
      args: ['chat', ...BATCH],
      cwd: ws,
      env: chatEnv(ws, { SC_BASE_URL: provider.baseUrl, SC_API_KEY: canaries.key, CANARY_EXTRA_ENV: canaries.env }),
    });
    assert.equal(r.code, 0, describeFdRun(r));
    const t = telemetryOf(r);
    assert.ok(t.tools.byTool._unknown, 'the unknown tool is counted without its name');
    assert.doesNotMatch(r.telemetryRaw, /CANARY/i);
    assert.ok(!r.telemetryRaw.includes(ws), 'workspace path never appears');
  });
});
