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
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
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
  const lines = r.telemetryRaw.split('\n').filter(Boolean);
  assert.equal(lines.length, 1, `expected one telemetry line\n${describeFdRun(r)}`);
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

  linux('tool child processes cannot write to the descriptor (close-on-exec copy)', async () => {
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
