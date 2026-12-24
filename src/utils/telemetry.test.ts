// Run summary v2 telemetry (#640): exit-path coverage, bounds, schema
// validation, content-freedom (property test) and descriptor tolerance.

import { afterEach, describe, test } from 'vitest';
import assert from 'node:assert/strict';
import { closeSync, copyFileSync, constants as fsConstants, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import {
  OTHER_TOOL,
  RunTelemetry,
  TELEMETRY_FD_ENV,
  TELEMETRY_MAX_BYTES,
  TELEMETRY_MAX_STEPS,
  TELEMETRY_MAX_TOOLS,
  MCP_TOOL,
  TelemetrySink,
  UNKNOWN_TOOL,
  buildTelemetrySummary,
  classifyToolFailure,
  deriveNoChangeCause,
  exitKindFor,
  installTelemetrySink,
  parseTelemetryFd,
  resetTelemetrySinkForTests,
  resolveEngineRevision,
  serializeTelemetry,
  telemetryErrorClass,
  telemetryFdFromArgv,
  type TelemetryOutcome,
  type TelemetrySummary,
  telemetryDescriptorProblem,
  setFdinfoDirForTests,
  commanderValueOptions,
  writeAll,
  TELEMETRY_WRITE_DEADLINE_MS,
  linuxCloseOnExec,
  pathNamesDescriptor,
  argvWithoutRefusedArtifacts,
  vetArtifactPathForFd,
  vetTelemetryArtifactPath,
} from './telemetry.js';
import { ProviderFailoverError } from '../core/failover.js';

const SCHEMA_PATH = fileURLToPath(new URL('../../schemas/run-telemetry.v2.schema.json', import.meta.url));
const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf-8'));
const validate = new Ajv({ allErrors: true }).compile(schema);
const SHA = 'e3d15621e47f0aa48af23ef6144692241f282652';

function assertValid(summary: unknown): void {
  const ok = validate(summary);
  assert.ok(ok, `schema violations: ${JSON.stringify(validate.errors, null, 2)}\n${JSON.stringify(summary)}`);
}

function sampleRun(): RunTelemetry {
  const t = new RunTelemetry();
  t.noteRunStart(1_000);
  t.noteModelCall({ promptTokens: 1200, completionTokens: 80, cachedTokens: 512, usageReported: true, requestBytes: 4096, modelWaitMs: 900, toolCalls: 2 });
  t.noteToolOutcome({ tool: 'write_file', outcome: 'ok', mutating: true, fileKey: '/ws/a.ts' });
  t.noteToolOutcome({ tool: 'read_file', outcome: 'error', mutating: false });
  t.noteModelCall({ promptTokens: 1500, completionTokens: 40, requestBytes: 5000, modelWaitMs: 700 });
  t.noteToolOutcome({ tool: 'write_file', outcome: 'ok', mutating: true, fileKey: '/ws/a.ts' });
  t.noteToolOutcome({ tool: 'run_shell', outcome: 'refused', mutating: true });
  t.noteRunEnd(4_000);
  return t;
}

function summaryFor(exitCode: number, outcome: TelemetryOutcome = {}, run: RunTelemetry | null = sampleRun()): TelemetrySummary {
  return buildTelemetrySummary({
    exitCode,
    version: '0.4.2',
    revision: SHA,
    run: run ? { ...run.snapshot(5_000), iterations: 2 } : null,
    outcome,
    totalMs: 4_200,
  });
}

describe('exit paths — every documented exit writes a schema-valid summary', () => {
  const cases: Array<[string, number, TelemetryOutcome, Partial<TelemetrySummary>]> = [
    ['success', 0, {}, { exitKind: 'success', budgetKind: 'none', noChangeCause: null, errorClass: null }],
    ['budget steps', 22, { budgetKind: 'steps' }, { exitKind: 'budget_exceeded', budgetKind: 'steps' }],
    ['budget seconds', 22, { budgetKind: 'seconds' }, { exitKind: 'budget_exceeded', budgetKind: 'seconds' }],
    ['budget tokens', 22, { budgetKind: 'tokens' }, { exitKind: 'budget_exceeded', budgetKind: 'tokens' }],
    ['livelock', 23, {}, { exitKind: 'livelock', budgetKind: 'none' }],
    ['no-change', 10, { noChangeCause: 'no_write_attempted' }, { exitKind: 'no_changes', noChangeCause: 'no_write_attempted' }],
    ['not actionable', 11, { noChangeCause: 'not_actionable' }, { exitKind: 'not_actionable', noChangeCause: 'not_actionable' }],
    ['blocked', 11, { noChangeCause: 'blocked' }, { exitKind: 'not_actionable', noChangeCause: 'blocked' }],
    ['generic error', 1, {}, { exitKind: 'error', errorClass: null }],
    ['empty-response provider error', 20, { errorClass: 'empty_response' }, { exitKind: 'provider_error', errorClass: 'empty_response' }],
    ['auth', 21, { errorClass: 'auth' }, { exitKind: 'auth_error', errorClass: 'auth' }],
    ['provider exhausted', 24, { errorClass: 'rate_limit' }, { exitKind: 'provider_exhausted', errorClass: 'rate_limit' }],
    ['engine protocol', 24, { errorClass: 'engine_protocol' }, { exitKind: 'provider_exhausted', errorClass: 'engine_protocol' }],
    ['SIGINT', 130, { signal: 'SIGINT' }, { exitKind: 'interrupted', signal: 'SIGINT' }],
    ['SIGTERM', 143, { signal: 'SIGTERM' }, { exitKind: 'interrupted', signal: 'SIGTERM' }],
  ];

  for (const [name, code, outcome, expected] of cases) {
    test(`${name} (exit ${code})`, () => {
      const summary = summaryFor(code, outcome);
      assertValid(summary);
      assert.equal(summary.exitCode, code);
      for (const [key, value] of Object.entries(expected)) {
        assert.deepEqual(summary[key as keyof TelemetrySummary], value, key);
      }
      assertValid(JSON.parse(serializeTelemetry(summary)));
    });
  }

  test('pre-run usage error: runStarted false, zero counters, still valid', () => {
    const summary = summaryFor(1, {}, null);
    assertValid(summary);
    assert.equal(summary.runStarted, false);
    assert.equal(summary.stepCount, 0);
    assert.deepEqual(summary.steps, []);
    assert.deepEqual(summary.tools.byTool, {});
  });

  test('outcome hints never leak across exit kinds', () => {
    const summary = summaryFor(0, { budgetKind: 'tokens', noChangeCause: 'blocked', errorClass: 'timeout', signal: 'SIGINT' });
    assert.equal(summary.budgetKind, 'none');
    assert.equal(summary.noChangeCause, null);
    assert.equal(summary.errorClass, null);
    assert.equal(summary.signal, null);
  });

  test('unknown error class strings are dropped; signal defaults from the code', () => {
    assert.equal(summaryFor(1, { errorClass: '/home/user/secret path' }).errorClass, null);
    assert.equal(summaryFor(130).signal, 'SIGINT');
    assert.equal(summaryFor(143).signal, 'SIGTERM');
    // An unrecorded budget is unknown, never guessed as steps.
    assert.equal(summaryFor(22).budgetKind, 'none');
  });

  test('exit code mapping follows docs/exit-codes.md', () => {
    assert.deepEqual(
      [0, 1, 10, 11, 20, 21, 22, 23, 24, 130, 143, 2, 99].map(exitKindFor),
      ['success', 'error', 'no_changes', 'not_actionable', 'provider_error', 'auth_error', 'budget_exceeded',
        'livelock', 'provider_exhausted', 'interrupted', 'interrupted', 'error', 'error'],
    );
  });

  test('engine version/revision are validated, never free text', () => {
    const s = buildTelemetrySummary({ exitCode: 0, version: 'not a version', revision: 'main', totalMs: 1 });
    assert.equal(s.engine.version, null);
    assert.equal(s.engine.revision, null);
    assertValid(s);
  });
});

describe('collector', () => {
  test('per-tool ok/error/refused, refused writes, totals and timing', () => {
    const s = summaryFor(0);
    assert.deepEqual(s.tools.byTool, {
      read_file: { ok: 0, error: 1, refused: 0 },
      run_shell: { ok: 0, error: 0, refused: 1 },
      write_file: { ok: 2, error: 0, refused: 0 },
    });
    assert.equal(s.tools.calls, 4);
    assert.equal(s.refusedWrites, 1);
    assert.deepEqual(s.tokens, { prompt: 2700, completion: 120, cached: 512 });
    assert.deepEqual(s.requestBytes, { max: 5000, p50: 4096, total: 9096 });
    assert.equal(s.timing.modelWaitMs, 1600);
    assert.equal(s.timing.runMs, 3000);
    assert.equal(s.timing.totalMs, 4200);
    assert.equal(s.iterations, 2);
    assert.equal(s.steps[0].usageReported, true);
    assert.equal(s.steps[1].usageReported, false);
  });

  test('files: distinct count and a rewrite histogram with no paths', () => {
    const t = new RunTelemetry();
    for (let i = 0; i < 3; i++) t.noteToolOutcome({ tool: 'edit_file', outcome: 'ok', mutating: true, fileKey: 'k1' });
    t.noteToolOutcome({ tool: 'write_file', outcome: 'ok', mutating: true, fileKey: 'k2' });
    for (let i = 0; i < 14; i++) t.noteToolOutcome({ tool: 'edit_file', outcome: 'ok', mutating: true, fileKey: 'k3' });
    t.noteToolOutcome({ tool: 'edit_file', outcome: 'error', mutating: true, fileKey: 'k4' });
    const { files } = t.snapshot();
    assert.equal(files.filesWritten, 3);
    assert.deepEqual(files.rewritesPerFile, { '2': 1, '0': 1, '10+': 1 });
  });

  test('per-step array is bounded; totals still cover every step', () => {
    const t = new RunTelemetry();
    for (let i = 0; i < 1000; i++) t.noteModelCall({ promptTokens: 10, completionTokens: 1, requestBytes: i, modelWaitMs: 2 });
    const s = buildTelemetrySummary({ exitCode: 22, version: '0.4.2', revision: null, run: t.snapshot(), outcome: { budgetKind: 'steps' }, totalMs: 1 });
    assert.equal(s.steps.length, TELEMETRY_MAX_STEPS);
    assert.equal(s.stepCount, 1000);
    assert.equal(s.stepsDropped, 1000 - TELEMETRY_MAX_STEPS);
    assert.equal(s.tokens.prompt, 10_000);
    assert.equal(s.timing.modelWaitMs, 2000);
    assert.equal(s.requestBytes.max, 999);
    assertValid(s);
  });

  test('unregistered or path-like tool names fold into _unknown; overflow into _other', () => {
    const t = new RunTelemetry();
    t.noteToolOutcome({ tool: null, outcome: 'error', mutating: false });
    t.noteToolOutcome({ tool: '../../etc/passwd', outcome: 'error', mutating: false });
    t.noteToolOutcome({ tool: 'x'.repeat(80), outcome: 'error', mutating: false });
    for (let i = 0; i < TELEMETRY_MAX_TOOLS + 5; i++) t.noteToolOutcome({ tool: `plugin_t${i}`, outcome: 'ok', mutating: false });
    const { byTool } = t.snapshot().tools;
    assert.equal(byTool[UNKNOWN_TOOL].error, 3);
    assert.equal(byTool[OTHER_TOOL].ok, 5);
    assert.equal(Object.keys(byTool).length, TELEMETRY_MAX_TOOLS + 2);
  });

  test('every MCP tool folds into _mcp, without its server or tool name', () => {
    const t = new RunTelemetry();
    for (let i = 0; i < TELEMETRY_MAX_TOOLS + 5; i++) t.noteToolOutcome({ tool: `mcp__privatesrv__t${i}`, outcome: 'ok', mutating: false });
    t.noteToolOutcome({ tool: 'mcp__privatesrv__write', outcome: 'refused', mutating: true });
    t.noteToolOutcome({ tool: 'read_file', outcome: 'ok', mutating: false });
    const { byTool } = t.snapshot().tools;
    assert.deepEqual(byTool[MCP_TOOL], { ok: TELEMETRY_MAX_TOOLS + 5, error: 0, refused: 1 });
    assert.deepEqual(Object.keys(byTool).sort(), [MCP_TOOL, 'read_file']);
    assert.doesNotMatch(JSON.stringify(byTool), /privatesrv/);
  });

  test('step tool-call count can be amended for recovered calls', () => {
    const t = new RunTelemetry();
    t.noteModelCall({ toolCalls: 0 });
    t.noteStepToolCalls(3);
    assert.equal(t.snapshot().steps[0].toolCalls, 3);
  });

  test('hostile numbers are clamped to non-negative safe integers', () => {
    const t = new RunTelemetry();
    t.noteModelCall({ promptTokens: -5, completionTokens: Number.NaN, requestBytes: Infinity, modelWaitMs: 1e30 });
    const s = t.snapshot();
    assert.deepEqual([s.steps[0].promptTokens, s.steps[0].completionTokens, s.steps[0].requestBytes], [0, 0, 0]);
    assert.equal(s.steps[0].modelWaitMs, Number.MAX_SAFE_INTEGER);
  });
});

describe('classification', () => {
  test('policy refusals vs ordinary failures', () => {
    for (const msg of [
      'Permission denied by user',
      'Access denied: "x" is outside the workspace.',
      'Command denied by permissions.denyCommands rule "rm": rm -rf',
      'Tool call denied: write_file is mutating and this phase is read-only',
      'git commit denied. Git mutations are managed externally (--no-commit / permissions.denyGitMutation).',
      'git checkout refused. Git-mutating commands via run_shell are refused in unattended mode',
      '[SANDBOX_VIOLATION] {"rule":"net","target":"x"}',
      'Content too large (12.0 MB).',
    ]) assert.equal(classifyToolFailure(msg), 'refused', msg);
    for (const msg of ['ENOENT: no such file', 'Patch does not match file content', 'Command failed with exit code 1']) {
      assert.equal(classifyToolFailure(msg), 'error', msg);
    }
  });

  test('no-change cause derivation', () => {
    const none = { ok: 0, error: 0, refused: 0 };
    assert.equal(deriveNoChangeCause({ resolution: 'blocked', mutating: none }), 'blocked');
    assert.equal(deriveNoChangeCause({ resolution: 'not_actionable', mutating: none }), 'not_actionable');
    assert.equal(deriveNoChangeCause({ reviewCompleted: true, mutating: none }), 'review_completed');
    assert.equal(deriveNoChangeCause({ explicitVerdict: true, mutating: none }), 'explicit_verdict');
    assert.equal(deriveNoChangeCause({ mutating: { ok: 0, error: 0, refused: 2 } }), 'writes_refused');
    assert.equal(deriveNoChangeCause({ mutating: { ok: 0, error: 3, refused: 1 } }), 'writes_failed');
    assert.equal(deriveNoChangeCause({ mutating: none }), 'no_write_attempted');
  });

  test('error class mapping', () => {
    assert.equal(telemetryErrorClass(undefined), null);
    assert.equal(telemetryErrorClass(new ProviderFailoverError([], 'rate_limit')), 'rate_limit');
    assert.equal(telemetryErrorClass(new Error('Model returned empty response 3 times')), 'empty_response');
    assert.equal(telemetryErrorClass(new Error('SC_API_KEY requires an API key for api.openai.com')), 'auth');
    assert.equal(telemetryErrorClass(new Error('something else')), null);
  });
});

describe('size bound', () => {
  function hugeSummary(): TelemetrySummary {
    const t = new RunTelemetry();
    for (let i = 0; i < 5000; i++) {
      t.noteModelCall({ promptTokens: 9e15, completionTokens: 9e15, cachedTokens: 9e15, usageReported: true, requestBytes: 9e15, modelWaitMs: 9e15, toolCalls: 9e15, failed: true });
    }
    for (let i = 0; i < 500; i++) t.noteToolOutcome({ tool: `mcp__server_name_long__tool_${'n'.repeat(30)}_${i}`, outcome: 'refused', mutating: true });
    for (let i = 0; i < 10_000; i++) t.noteToolOutcome({ tool: 'edit_file', outcome: 'ok', mutating: true, fileKey: `f${i % 3000}` });
    return buildTelemetrySummary({ exitCode: 22, version: '0.4.2-rc.1', revision: SHA, run: t.snapshot(), outcome: { budgetKind: 'tokens' }, totalMs: 9e15 });
  }

  test('the default bound holds for the largest possible collector state', () => {
    const line = serializeTelemetry(hugeSummary());
    assert.ok(Buffer.byteLength(line) <= TELEMETRY_MAX_BYTES, `line is ${Buffer.byteLength(line)} bytes`);
    assert.ok(line.endsWith('\n'));
    assertValid(JSON.parse(line));
  });

  test('a tight bound sheds steps, then the per-tool breakdown, keeping totals', () => {
    const summary = hugeSummary();
    for (const max of [8192, 2048, 1200]) {
      const line = serializeTelemetry(summary, max);
      const parsed = JSON.parse(line) as TelemetrySummary;
      assert.ok(Buffer.byteLength(line) <= max, `${max}: ${Buffer.byteLength(line)}`);
      assert.equal(parsed.truncated, true);
      assert.equal(parsed.stepCount, 5000);
      assert.equal(parsed.stepsDropped, 5000 - parsed.steps.length);
      assert.equal(parsed.tools.refused, 500);
      assertValid(parsed);
    }
  });

  test('the bound stays below the default pipe capacity (64 KiB)', () => {
    assert.ok(TELEMETRY_MAX_BYTES < 65536);
  });
});

// Deterministic PRNG so failures reproduce.
function mulberry32(seed: number): () => number {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('content-freedom property', () => {
  test('no canary from tool names, file keys, messages or env ever appears in the output', () => {
    const rnd = mulberry32(640);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
    const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/._-:\\ "\'{}';
    const canary = () => {
      let s = 'CANARY';
      const n = 8 + Math.floor(rnd() * 24);
      for (let i = 0; i < n; i++) s += alphabet[Math.floor(rnd() * alphabet.length)];
      return s;
    };
    for (let round = 0; round < 300; round++) {
      const canaries: string[] = [];
      const t = new RunTelemetry();
      const steps = Math.floor(rnd() * 20);
      for (let i = 0; i < steps; i++) {
        t.noteModelCall({ promptTokens: rnd() * 1e6, completionTokens: rnd() * 1e4, requestBytes: rnd() * 1e7, modelWaitMs: rnd() * 1e5, failed: rnd() < 0.1 });
        const calls = Math.floor(rnd() * 6);
        for (let j = 0; j < calls; j++) {
          const path = `/ws/${canary()}/${canary()}.ts`;
          // Model-chosen names that resolve to no registered tool reach the
          // collector as null (tool-execution passes only registry names);
          // a raw hostile string that is not a plain identifier is dropped
          // by the name filter too. Both paths are exercised here.
          const unknownName = `${canary()}/${canary()}`;
          canaries.push(path, unknownName);
          const registered = pick(['write_file', 'edit_file', 'read_file', 'run_shell', 'git', 'list_dir']);
          const useUnknown = rnd() < 0.3;
          const outcome = pick(['ok', 'error', 'refused'] as const);
          t.noteToolOutcome({
            tool: useUnknown ? (rnd() < 0.5 ? null : unknownName) : registered,
            outcome,
            mutating: rnd() < 0.5,
            fileKey: outcome === 'ok' ? path : undefined,
          });
          const message = `${canary()} ${path}`;
          canaries.push(message);
          classifyToolFailure(message);
        }
      }
      const envCanary = canary();
      canaries.push(envCanary);
      const summary = buildTelemetrySummary({
        exitCode: pick([0, 1, 10, 11, 20, 21, 22, 23, 24, 130, 143]),
        version: rnd() < 0.5 ? '0.4.2' : envCanary,
        revision: rnd() < 0.5 ? SHA : envCanary,
        run: { ...t.snapshot(), iterations: steps },
        outcome: {
          budgetKind: pick(['steps', 'seconds', 'tokens', envCanary]),
          errorClass: pick(['timeout', envCanary, null]),
          noChangeCause: pick(['blocked', null] as const),
        },
        totalMs: rnd() * 1e6,
      });
      const line = serializeTelemetry(summary);
      for (const c of canaries) {
        assert.ok(!line.includes('CANARY'), `round ${round}: canary leaked (${c.slice(0, 40)}): ${line.slice(0, 400)}`);
      }
      assertValid(JSON.parse(line));
    }
  });
});

/** Whole contents of an open file descriptor, read from offset 0. */
function readFd(fd: number): string {
  const buf = Buffer.alloc(fstatSync(fd).size);
  readSync(fd, buf, 0, buf.length, 0);
  return buf.toString('utf-8');
}

describe('descriptor handling', () => {
  let dir: string;
  const opened: number[] = [];
  afterEach(() => {
    for (const fd of opened.splice(0)) {
      try { closeSync(fd); } catch { /* already closed by privatize */ }
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
    resetTelemetrySinkForTests();
  });

  function unusedFd(): number {
    for (let fd = 900; fd < 1000; fd++) {
      try { fstatSync(fd); } catch { return fd; }
    }
    throw new Error('no unused descriptor found');
  }

  test('parse: integers >= 3 only', () => {
    assert.deepEqual(parseTelemetryFd(undefined), { fd: null });
    assert.deepEqual(parseTelemetryFd(' '), { fd: null });
    assert.equal(parseTelemetryFd('4').fd, 4);
    assert.equal(parseTelemetryFd('1').fd, null);
    assert.match(parseTelemetryFd('1').problem ?? '', /standard stream/);
    assert.match(parseTelemetryFd('/tmp/x').problem ?? '', /not a descriptor/);
    assert.match(parseTelemetryFd('-3').problem ?? '', /not a descriptor/);
  });

  test('argv scan: separate and = forms, stops at --', () => {
    assert.equal(telemetryFdFromArgv(['chat', '--telemetry-fd', '4', 'x']), '4');
    assert.equal(telemetryFdFromArgv(['chat', '--telemetry-fd=5']), '5');
    assert.equal(telemetryFdFromArgv(['chat', '--', '--telemetry-fd', '4']), undefined);
    assert.equal(telemetryFdFromArgv(['chat', '--telemetry-fd']), '');
    assert.equal(telemetryFdFromArgv(['chat', 'prompt']), undefined);
  });

  test('a closed descriptor is tolerated: stderr note, no throw, nothing written', () => {
    const notes: string[] = [];
    const fd = unusedFd();
    const sink = new TelemetrySink({ fd, stderr: (l) => notes.push(l) });
    assert.equal(sink.enabled, false);
    assert.equal(sink.flush(0), false);
    assert.equal(notes.length, 1);
    assert.match(notes[0], new RegExp(`descriptor ${fd} .*not open; telemetry skipped`));
  });

  test('installTelemetrySink: invalid values and closed fds never fail', () => {
    const notes: string[] = [];
    const stderr = (l: string) => notes.push(l);
    assert.equal(installTelemetrySink(undefined, {}, { stderr }), null);
    assert.equal(installTelemetrySink('abc', {}, { stderr }), null);
    assert.equal(installTelemetrySink(undefined, { [TELEMETRY_FD_ENV]: '2' }, { stderr }), null);
    assert.equal(installTelemetrySink(String(unusedFd()), {}, { stderr }), null);
    assert.equal(notes.length, 3);
    assert.match(notes[1], new RegExp(TELEMETRY_FD_ENV));
  });

  test('writes exactly one schema-valid line to an open descriptor', () => {
    dir = mkdtempSync(join(tmpdir(), 'scc-telemetry-'));
    const fd = openSync(join(dir, 'telemetry.jsonl'), 'w+');
    opened.push(fd);
    const run = sampleRun();
    const sink = new TelemetrySink({ fd, version: '0.4.2', revision: () => SHA, privatize: false });
    sink.setSource(() => ({ ...run.snapshot(), iterations: 2 }));
    sink.setOutcome({ budgetKind: 'seconds' });
    sink.setOutcome({ budgetKind: null });
    assert.equal(sink.flush(22), true);
    assert.equal(sink.flush(22), false, 'second flush is a no-op');
    const lines = readFd(fd).split('\n').filter(Boolean);
    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]) as TelemetrySummary;
    assertValid(parsed);
    assert.equal(parsed.budgetKind, 'seconds', 'null outcome values never erase earlier facts');
    assert.equal(parsed.engine.revision, SHA);
  });

  /** A read-only descriptor on a temporary copy, never on a tracked file (#654). */
  function readOnlyCopy(): number {
    dir = mkdtempSync(join(tmpdir(), 'scc-telemetry-'));
    const copy = join(dir, 'read-only.json');
    copyFileSync(SCHEMA_PATH, copy);
    return openSync(copy, 'r');
  }

  test('a write failure is a stderr note, not an exception', () => {
    // Any descriptor opened read-only refuses the write (EBADF).
    const fd = readOnlyCopy();
    opened.push(fd);
    const notes: string[] = [];
    const sink = new TelemetrySink({ fd, stderr: (l) => notes.push(l), privatize: false });
    assert.equal(sink.flush(0), false);
    assert.match(notes.join('\n'), /telemetry write to descriptor \d+ failed/);
  });

  test('discard: a delegated run writes nothing and says so', () => {
    dir = mkdtempSync(join(tmpdir(), 'scc-telemetry-'));
    const fd = openSync(join(dir, 'telemetry.jsonl'), 'w+');
    opened.push(fd);
    const notes: string[] = [];
    const sink = new TelemetrySink({ fd, stderr: (l) => notes.push(l), privatize: false });
    sink.discard('the run was delegated to a devcontainer');
    assert.equal(sink.flush(0), false);
    assert.equal(readFd(fd), '');
    assert.match(notes.join('\n'), /telemetry not written \(the run was delegated/);
  });

  test.skipIf(process.platform !== 'linux')('linux: a read-only descriptor is never upgraded to writable', () => {
    // A temporary copy: with the read-only guard broken, the sink would
    // append its line to whatever file this is (#654).
    const fd = readOnlyCopy();
    opened.push(fd);
    const sizeBefore = fstatSync(fd).size;
    const notes: string[] = [];
    const sink = new TelemetrySink({ fd, stderr: (l) => notes.push(l) });
    assert.equal(sink.flush(0), false);
    assert.equal(fstatSync(fd).size, sizeBefore, 'the file is unchanged');
    assert.doesNotThrow(() => fstatSync(fd), 'a descriptor that is not reopened is never closed');
    assert.match(notes.join('\n'), /telemetry write to descriptor \d+ failed/);
  });

  test.skipIf(process.platform !== 'linux')('linux: an O_RDWR FIFO is refused and left open (pipes must be write-only)', () => {
    dir = mkdtempSync(join(tmpdir(), 'scc-telemetry-'));
    const path = join(dir, 'telemetry.fifo');
    assert.equal(spawnSync('mkfifo', [path]).status, 0);
    // The `exec 5<>fifo` idiom: one descriptor that can read and write.
    const fd = openSync(path, fsConstants.O_RDWR | fsConstants.O_NONBLOCK);
    opened.push(fd);
    const notes: string[] = [];
    const sink = new TelemetrySink({ fd, stderr: (l) => notes.push(l) });
    assert.equal(sink.enabled, false);
    assert.match(notes.join('\n'), /is not the write end of a pipe; telemetry skipped/);
    assert.doesNotThrow(() => fstatSync(fd), 'a refused descriptor is never closed');
  });

  test.skipIf(process.platform !== 'linux')('linux: linuxCloseOnExec reads the O_CLOEXEC bit', () => {
    const fd = openSync(SCHEMA_PATH, 'r'); // Node opens every file O_CLOEXEC
    opened.push(fd);
    assert.equal(linuxCloseOnExec(fd), true);
    assert.equal(linuxCloseOnExec(fd, join(tmpdir(), 'scc-no-fdinfo-dir')), null);
  });

  /** A fake /proc/self/fdinfo entry saying `fd` has these octal flags. */
  function fakeFdinfo(fd: number, flags: string): void {
    const info = join(dir, 'fdinfo');
    mkdirSync(info, { recursive: true });
    writeFileSync(join(info, String(fd)), `pos:\t0\nflags:\t${flags}\nmnt_id:\t1\n`);
    setFdinfoDirForTests(info);
  }

  // #654 audit finding 1: the character-device keep path.
  test.skipIf(process.platform !== 'linux')('linux: a character device keeps its number, is written, and an inheritable one is noted', () => {
    dir = mkdtempSync(join(tmpdir(), 'scc-telemetry-'));
    const fd = openSync('/dev/null', 'w');
    opened.push(fd);
    // O_WRONLY without O_CLOEXEC: what a launcher's `40>/dev/null` looks like.
    fakeFdinfo(fd, '0100001');
    const notes: string[] = [];
    try {
      const sink = new TelemetrySink({ fd, stderr: (l) => notes.push(l) });
      assert.equal(sink.enabled, true, notes.join('\n'));
      assert.doesNotThrow(() => fstatSync(fd), 'a character device is never reopened, so its number is never closed');
      assert.equal(sink.flush(0), true);
    } finally {
      setFdinfoDirForTests(null);
    }
    assert.deepEqual(notes, [
      `scc: telemetry descriptor ${fd} (--telemetry-fd) is inheritable by tool children (it keeps its number: a socket, character device or read-only file); pass a write-only pipe or a writable file, or a number below 16`,
    ]);
  });

  test.skipIf(process.platform !== 'linux')('linux: a close-on-exec character device is kept without a note', () => {
    const fd = openSync('/dev/null', 'w'); // Node opens every file O_CLOEXEC
    opened.push(fd);
    const notes: string[] = [];
    const sink = new TelemetrySink({ fd, stderr: (l) => notes.push(l) });
    assert.equal(sink.enabled, true);
    assert.doesNotThrow(() => fstatSync(fd));
    assert.deepEqual(notes, []);
  });

  // #654 audit finding 5: the note for a kept read-only file must not tell
  // the launcher to "pass a file" when it already did.
  test.skipIf(process.platform !== 'linux')('linux: an inheritable read-only file is noted with advice that fits it', () => {
    const fd = readOnlyCopy();
    opened.push(fd);
    fakeFdinfo(fd, '0100000'); // O_RDONLY without O_CLOEXEC
    const notes: string[] = [];
    try {
      const sink = new TelemetrySink({ fd, stderr: (l) => notes.push(l) });
      assert.equal(sink.flush(0), false);
    } finally {
      setFdinfoDirForTests(null);
    }
    assert.match(notes[0] ?? '', /is inheritable by tool children \(it keeps its number: a socket, character device or read-only file\); pass a write-only pipe or a writable file/);
    assert.match(notes[1] ?? '', /telemetry write to descriptor \d+ failed/);
  });

  test('a throwing source still yields a valid (empty-run) summary', () => {
    const sink = new TelemetrySink({ fd: null });
    sink.setSource(() => { throw new Error('boom'); });
    const s = sink.build(1);
    assertValid(s);
    assert.equal(s.runStarted, false);
  });

  test.skipIf(process.platform !== 'linux')('linux: the sink writes through a private copy and closes the inherited number', () => {
    dir = mkdtempSync(join(tmpdir(), 'scc-telemetry-'));
    // The test keeps its own read descriptor; the launcher-side descriptor
    // handed to the sink is a second open of the same file.
    const reader = openSync(join(dir, 'telemetry.jsonl'), 'w+');
    opened.push(reader);
    const fd = openSync(`/proc/self/fd/${reader}`, 'w');
    opened.push(fd);
    writeSync(fd, 'launcher-header\n');
    const sink = new TelemetrySink({ fd });
    // The sink closed it: forget it so afterEach never closes a reused number.
    opened.splice(opened.indexOf(fd), 1);
    assert.throws(() => fstatSync(fd), /EBADF/, 'the inherited number is closed so children cannot inherit it (#652)');
    assert.equal(sink.flush(0), true);
    const [header, line] = readFd(reader).split('\n');
    assert.equal(header, 'launcher-header', 'a file descriptor is appended to, never overwritten');
    assertValid(JSON.parse(line));
  });
});

describe('engine revision', () => {
  let dir: string;
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  test('detached HEAD, symbolic ref, packed ref, worktree pointer, none', () => {
    dir = mkdtempSync(join(tmpdir(), 'scc-rev-'));
    const git = join(dir, '.git');
    mkdirSync(join(git, 'refs', 'heads'), { recursive: true });
    writeFileSync(join(git, 'HEAD'), `${SHA}\n`);
    assert.equal(resolveEngineRevision(dir), SHA);

    const other = 'a'.repeat(40);
    writeFileSync(join(git, 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(git, 'refs', 'heads', 'main'), `${other}\n`);
    assert.equal(resolveEngineRevision(dir), other);

    rmSync(join(git, 'refs', 'heads', 'main'));
    writeFileSync(join(git, 'packed-refs'), `# pack-refs with: peeled\n${SHA} refs/heads/main\n`);
    assert.equal(resolveEngineRevision(dir), SHA);

    writeFileSync(join(git, 'HEAD'), 'ref: refs/heads/../../escape\n');
    assert.equal(resolveEngineRevision(dir), null);

    const wt = join(dir, 'wt');
    mkdirSync(wt);
    writeFileSync(join(git, 'HEAD'), `${SHA}\n`);
    writeFileSync(join(wt, '.git'), `gitdir: ${git}\n`);
    assert.equal(resolveEngineRevision(wt), SHA);

    assert.equal(resolveEngineRevision(join(dir, 'missing')), null);
  });
});

describe('schema file', () => {
  test('is a valid draft-07 schema whose bounds mirror the code', () => {
    assert.ok(new Ajv().validateSchema(schema), 'schema must be valid draft-07');
    assert.equal(schema.properties.steps.maxItems, TELEMETRY_MAX_STEPS);
    // 48 named tools plus _unknown, _other and _mcp.
    assert.equal(schema.properties.tools.properties.byTool.maxProperties, TELEMETRY_MAX_TOOLS + 3);
    assert.equal(schema.properties.schemaVersion.const, 2);
  });

  test('rejects content-bearing extras (additionalProperties: false)', () => {
    const s = { ...summaryFor(0), prompt: 'secret' } as unknown;
    assert.equal(validate(s), false);
    const t = summaryFor(0);
    (t.tools.byTool as Record<string, unknown>)['../etc/passwd'] = { ok: 1, error: 0, refused: 0 };
    assert.equal(validate(t), false);
  });

  test('byTool accepts the _mcp bucket and rejects raw MCP tool names', () => {
    const ok = summaryFor(0);
    (ok.tools.byTool as Record<string, unknown>)[MCP_TOOL] = { ok: 1, error: 0, refused: 0 };
    assert.equal(validate(ok), true, JSON.stringify(validate.errors));
    const raw = summaryFor(0);
    (raw.tools.byTool as Record<string, unknown>)['mcp__srv__tool'] = { ok: 1, error: 0, refused: 0 };
    assert.equal(validate(raw), false);
  });
});

describe('descriptor checks (review round 3)', () => {
  const opened: number[] = [];
  let dir = '';
  afterEach(() => {
    for (const fd of opened.splice(0)) { try { closeSync(fd); } catch { /* closed */ } }
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  test('the config file is refused: /proc/self/fd/N, /dev/fd/N and the same inode', () => {
    dir = mkdtempSync(join(tmpdir(), 'scc-telemetry-cfg-'));
    const cfg = join(dir, 'config.json');
    writeFileSync(cfg, '{"model":{}}\n');
    const fd = openSync(cfg, 'r+');
    opened.push(fd);
    assert.match(telemetryDescriptorProblem(fd, `/proc/self/fd/${fd}`) ?? '', /config file/);
    assert.match(telemetryDescriptorProblem(fd, `/dev/fd/${fd}`) ?? '', /config file/);
    assert.match(telemetryDescriptorProblem(fd, cfg) ?? '', /config file/);
    assert.equal(telemetryDescriptorProblem(fd, join(dir, 'other.json')), null, 'a different (missing) path is no collision');
    assert.equal(telemetryDescriptorProblem(fd, undefined), null);
  });

  test('a sink on the config descriptor writes nothing and says why', () => {
    dir = mkdtempSync(join(tmpdir(), 'scc-telemetry-cfg-'));
    const cfg = join(dir, 'config.json');
    const content = '{"model":{}}\n';
    // One open creates and fills the file; it is read back through the fd.
    const fd = openSync(cfg, fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
    opened.push(fd);
    writeSync(fd, content);
    const notes: string[] = [];
    const sink = new TelemetrySink({ fd, configPath: cfg, stderr: (l) => notes.push(l) });
    assert.equal(sink.enabled, false);
    assert.equal(sink.flush(0), false);
    const back = Buffer.alloc(256);
    const n = readSync(fd, back, 0, back.length, 0);
    assert.equal(back.subarray(0, n).toString('utf-8'), content, 'the config is byte-identical');
    assert.match(notes.join('\n'), /is the config file \(SC_CONFIG_PATH\); telemetry skipped/);
  });

  const linux = test.skipIf(process.platform !== 'linux');

  /** A descriptor of this (Node) process whose /proc target matches, if any. */
  function ownDescriptor(match: (target: string, all: string[]) => boolean): number | null {
    const entries = readdirSync('/proc/self/fd').map((n) => {
      try { return [Number(n), readlinkSync(`/proc/self/fd/${n}`)] as const; } catch { return null; }
    }).filter((e): e is readonly [number, string] => e !== null && e[0] > 2);
    const targets = entries.map(([, t]) => t);
    return entries.find(([, t]) => match(t, targets))?.[0] ?? null;
  }

  linux('runtime-internal descriptors are refused: anonymous inodes and self-held pipes', () => {
    const anon = ownDescriptor((t) => t.startsWith('anon_inode:'));
    assert.ok(anon !== null, 'Node holds an epoll/eventfd descriptor');
    assert.match(telemetryDescriptorProblem(anon) ?? '', /not a pipe, file, socket or character device/);
    const writeOnly = (fd: number): boolean =>
      (parseInt(/^flags:\s*([0-7]+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, 'utf-8'))![1], 8) & 3) === 1;
    const paired = (t: string, all: string[]) => t.startsWith('pipe:') && all.filter((x) => x === t).length > 1;
    let writeEnd: number | null = null;
    let readEnd: number | null = null;
    for (const n of readdirSync('/proc/self/fd').map(Number).filter((n) => n > 2)) {
      let t: string;
      try { t = readlinkSync(`/proc/self/fd/${n}`); } catch { continue; }
      const all = readdirSync('/proc/self/fd').map((x) => { try { return readlinkSync(`/proc/self/fd/${x}`); } catch { return ''; } });
      if (!paired(t, all)) continue;
      if (writeOnly(n)) writeEnd ??= n; else readEnd ??= n;
    }
    assert.ok(writeEnd !== null && readEnd !== null, 'Node holds both ends of an internal pipe');
    assert.match(telemetryDescriptorProblem(writeEnd) ?? '', /read end this process also holds/);
    assert.match(telemetryDescriptorProblem(readEnd) ?? '', /not the write end of a pipe/);
  });

  test('a regular file is accepted', () => {
    dir = mkdtempSync(join(tmpdir(), 'scc-telemetry-ok-'));
    const fd = openSync(join(dir, 't.jsonl'), 'w');
    opened.push(fd);
    assert.equal(telemetryDescriptorProblem(fd), null);
  });
});

describe('writeAll (injectable writer)', () => {
  const eagain = (): never => { throw Object.assign(new Error('EAGAIN'), { code: 'EAGAIN' }); };
  const fakeClock = () => {
    let t = 0;
    return { now: () => t, sleep: (ms: number) => { t += ms; } };
  };

  test('EAGAIN k times, then partial writes: the whole line arrives and the waits are counted', () => {
    const clock = fakeClock();
    const out: number[] = [];
    let calls = 0;
    const data = Buffer.from('0123456789\n');
    const waits = writeAll(7, data, {
      ...clock,
      write: (_fd, d, offset, length) => {
        calls++;
        if (calls <= 3) eagain();
        const n = Math.min(4, length);
        for (let i = 0; i < n; i++) out.push(d[offset + i]);
        return n;
      },
    });
    assert.equal(waits, 3);
    assert.equal(Buffer.from(out).toString(), '0123456789\n');
  });

  test('a reader that stays full fails once the time deadline passes', () => {
    const clock = fakeClock();
    let calls = 0;
    assert.throws(
      () => writeAll(7, Buffer.from('x\n'), { ...clock, write: () => { calls++; return eagain(); } }),
      /EAGAIN/,
    );
    assert.equal(clock.now() >= TELEMETRY_WRITE_DEADLINE_MS, true, 'it waited the whole deadline');
    assert.equal(calls, TELEMETRY_WRITE_DEADLINE_MS / 5 + 1, 'one attempt per 5 ms slot, then the final one');
  });

  test('errors other than EAGAIN are not retried', () => {
    let calls = 0;
    assert.throws(() => writeAll(7, Buffer.from('x'), {
      write: () => { calls++; throw Object.assign(new Error('EPIPE'), { code: 'EPIPE' }); },
    }), /EPIPE/);
    assert.equal(calls, 1);
  });
});

describe('review round 3 follow-ups', () => {
  test('a value consumed by another option is not a telemetry request', () => {
    const opts = commanderValueOptions([{ options: [
      { long: '--prompt-file', required: true },
      { long: '--resume', optional: true },
      { short: '-p', long: '--permissions', required: true },
      { long: '--yes' },
      { long: '--telemetry-fd', required: true },
    ] }]);
    assert.equal(telemetryFdFromArgv(['chat', '--prompt-file', '--telemetry-fd=3'], opts), undefined);
    assert.equal(telemetryFdFromArgv(['chat', '-p', '--telemetry-fd', '3'], opts), undefined);
    assert.equal(telemetryFdFromArgv(['chat', '--prompt-file', 'task.md', '--telemetry-fd', '3'], opts), '3');
    assert.equal(telemetryFdFromArgv(['chat', '--prompt-file', 'task.md', '--telemetry-fd=4'], opts), '4');
    // An optional value never swallows a following option.
    assert.equal(telemetryFdFromArgv(['chat', '--resume', '--telemetry-fd', '5'], opts), '5');
    assert.equal(telemetryFdFromArgv(['chat', '--resume', 'id', '--telemetry-fd', '5'], opts), '5');
    assert.equal(telemetryFdFromArgv(['chat', '--yes', '--telemetry-fd', '6'], opts), '6');
  });

  test('a model call that never finishes is still counted once, as failed', () => {
    const t = new RunTelemetry();
    t.noteModelCallStart({ promptTokens: 120, startedAt: 1_000 });
    const pending = t.snapshot(1_500);
    assert.equal(pending.stepCount, 1);
    assert.equal(pending.failedSteps, 1);
    assert.equal(pending.tokens.prompt, 120);
    assert.equal(pending.modelWaitMs, 500);
    assert.deepEqual(pending.steps[0], { promptTokens: 120, completionTokens: 0, cachedTokens: 0, usageReported: false, requestBytes: 0, modelWaitMs: 500, toolCalls: 0, failed: true });
    t.noteModelCall({ promptTokens: 130, completionTokens: 7, modelWaitMs: 600 });
    const done = t.snapshot(2_000);
    assert.equal(done.stepCount, 1, 'a finished call replaces the pending one, never doubles it');
    assert.equal(done.failedSteps, 0);
    assert.equal(done.tokens.prompt, 130);
  });

  test('an MCP tool with a long local name still folds into _mcp', () => {
    const t = new RunTelemetry();
    t.noteToolOutcome({ tool: `mcp__srv__${'x'.repeat(70)}`, outcome: 'ok', mutating: false });
    assert.deepEqual(Object.keys(t.snapshot().tools.byTool), [MCP_TOOL]);
  });

  test.skipIf(process.platform !== 'linux')('linux: an unreadable access mode skips telemetry instead of reopening for write', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scc-telemetry-mode-'));
    const fd = openSync(join(dir, 't.jsonl'), 'w');
    setFdinfoDirForTests(join(dir, 'missing'));
    try {
      const notes: string[] = [];
      const sink = new TelemetrySink({ fd, stderr: (l) => notes.push(l) });
      assert.equal(sink.enabled, false);
      assert.match(notes.join('\n'), /has an access mode that cannot be read; telemetry skipped/);
    } finally {
      setFdinfoDirForTests(null);
      closeSync(fd);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('artifact paths naming the telemetry descriptor (#654)', () => {
  let dir = '';
  const opened: number[] = [];
  afterEach(() => {
    for (const fd of opened.splice(0)) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  /** Whether the kernel, opening `path`, reaches the open file behind `fd`. */
  function kernelReaches(path: string, fd: number): boolean {
    let k: number;
    try {
      k = openSync(path, 'a');
    } catch {
      return false;
    }
    try {
      const a = fstatSync(k);
      const b = fstatSync(fd);
      return a.dev === b.dev && a.ino === b.ino;
    } finally {
      closeSync(k);
    }
  }

  function threadIds(): string[] {
    try { return readdirSync('/proc/self/task'); } catch { return [String(process.pid)]; }
  }

  // Audit of #655: the verdict must match what the kernel opens, including
  // `..` after a symlink (/dev/fd is itself a symlink to /proc/self/fd) and
  // any thread id of this process.
  test.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')('pathNamesDescriptor agrees with the kernel on every spelling', () => {
    dir = mkdtempSync(join(tmpdir(), 'scc-telemetry-art-'));
    const fd = openSync(join(dir, 'target.txt'), 'w');
    opened.push(fd);
    writeFileSync(join(dir, String(fd)), 'a regular file named like the descriptor');
    const pid = process.pid;
    const spellings: string[] = [`/dev/fd/${fd}`, `//dev/fd/${fd}`, `/dev/./fd/${fd}`, `/dev/fd/${fd}/`, `/dev/fd/0${fd}`, join(dir, String(fd))];
    if (process.platform === 'linux') {
      symlinkSync('/proc/self/fd', join(dir, 'L1'));
      symlinkSync('/dev/fd', join(dir, 'L2'));
      symlinkSync(`/dev/fd/../../self/fd/${fd}`, join(dir, 'dotted-link'));
      mkdirSync(join(dir, 'sub'));
      symlinkSync(`../L1/../fd/${fd}`, join(dir, 'sub', 'rel-link'));
      const others = threadIds().filter((t) => t !== String(pid));
      assert.ok(others.length > 0, 'node always runs helper threads');
      spellings.push(
        `/proc/self/fd/${fd}`, `/proc/thread-self/fd/${fd}`, `/proc/${pid}/fd/${fd}`, `/proc/${pid}/task/${pid}/fd/${fd}`,
        `/dev/fd/../fd/${fd}`, `/proc/self/root/dev/fd/${fd}`, `/proc/0${pid}/fd/${fd}`,
        // The audit's bypasses: `..` applied after the /dev/fd symlink...
        `/dev/fd/../../self/fd/${fd}`, `/dev/fd/../task/${pid}/fd/${fd}`, `/dev/fd/../../${pid}/fd/${fd}`,
        // ...after a user symlink...
        `${dir}/L1/../fd/${fd}`, `${dir}/L2/../fd/${fd}`,
        // ...inside link targets...
        join(dir, 'dotted-link'), join(dir, 'sub', 'rel-link'),
        // ...and any thread of this process, not only the main one.
        ...others.flatMap((t) => [`/proc/${t}/fd/${fd}`, `/proc/self/task/${t}/fd/${fd}`, `/proc/${t}/task/${t}/fd/${fd}`]),
      );
    } else {
      // macOS: the root volume is usually case-insensitive.
      // fdesc also accepts leading zeros (CI caught `/dev/fd/0N` on macOS).
      spellings.push(`/DEV/fd/${fd}`, `/dev/FD/${fd}`, `/Dev/Fd/${fd}`, `/dev/fd/00${fd}`, `/DEV/fd/0${fd}`);
    }
    let reached = 0;
    for (const path of spellings) {
      const kernel = kernelReaches(path, fd);
      if (kernel) reached++;
      assert.equal(pathNamesDescriptor(path, fd), kernel, `${path}: the kernel ${kernel ? 'reaches' : 'does not reach'} descriptor ${fd}`);
    }
    assert.ok(reached >= 4, 'the probe really reached the descriptor');
    assert.equal(kernelReaches(join(dir, String(fd)), fd), false, 'control: a regular file is not the descriptor');
  });

  test.skipIf(process.platform !== 'linux')('pathNamesDescriptor: relative paths, other numbers and other processes', () => {
    assert.equal(pathNamesDescriptor('fd/4', 4, '/dev'), true, 'relative to cwd');
    assert.equal(pathNamesDescriptor('../dev/fd/4', 4, '/tmp'), true, 'relative with ..');
    assert.equal(pathNamesDescriptor('fd/4', 4, '/tmp'), false);
    const otherPid = process.pid === 1 ? 2 : 1;
    for (const path of ['/dev/fd/40', '/dev/fd/04', '/dev/fd/3', `/proc/${otherPid}/fd/4`, `/proc/${otherPid}/task/${otherPid}/fd/4`, '/dev/fd', '/dev/fd/4/..', '/dev/fd/.', '/', '']) {
      assert.equal(pathNamesDescriptor(path, 4, '/tmp'), false, JSON.stringify(path));
    }
  });

  test.skipIf(process.platform !== 'linux')('pathNamesDescriptor: through a symlinked directory or a symlink chain, and loops end', () => {
    dir = mkdtempSync(join(tmpdir(), 'scc-telemetry-art-'));
    symlinkSync('/dev/fd', join(dir, 'fds'));
    symlinkSync('/proc/self/fd/7', join(dir, 'direct'));
    symlinkSync(join(dir, 'direct'), join(dir, 'chained'));
    symlinkSync(join(dir, 'chained'), join(dir, 'loop-a'));
    symlinkSync(join(dir, 'loop-b'), join(dir, 'loop-b-target'));
    symlinkSync(join(dir, 'loop-b-target'), join(dir, 'loop-b'));
    assert.equal(pathNamesDescriptor(join(dir, 'fds', '7'), 7), true, 'directory symlink to /dev/fd');
    assert.equal(pathNamesDescriptor(join(dir, 'direct'), 7), true, 'file symlink to /proc/self/fd/7 (closed or not)');
    assert.equal(pathNamesDescriptor(join(dir, 'loop-a'), 7), true, 'a chain of symlinks');
    assert.equal(pathNamesDescriptor(join(dir, 'direct'), 8), false);
    assert.equal(pathNamesDescriptor(join(dir, 'loop-b'), 7), false, 'a symlink loop terminates');
  });

  test.skipIf(process.platform !== 'linux')('pathNamesDescriptor: a relative link target behind a directory symlink', () => {
    dir = mkdtempSync(join(tmpdir(), 'scc-telemetry-art-'));
    mkdirSync(join(dir, 'actual', 'deep'), { recursive: true });
    symlinkSync(join(dir, 'actual', 'deep'), join(dir, 'alias'));
    symlinkSync('../fds/7', join(dir, 'actual', 'deep', 'artifact'));
    // The lexical sibling `fds` is the fd directory, the real one is a plain
    // directory holding a regular file `7`: not a descriptor.
    symlinkSync('/dev/fd', join(dir, 'fds'));
    mkdirSync(join(dir, 'actual', 'fds'));
    writeFileSync(join(dir, 'actual', 'fds', '7'), 'plain');
    assert.equal(pathNamesDescriptor(join(dir, 'alias', 'artifact'), 7), false);
    // The real sibling is the fd directory, the lexical one is absent.
    rmSync(join(dir, 'fds'));
    rmSync(join(dir, 'actual', 'fds'), { recursive: true });
    symlinkSync('/dev/fd', join(dir, 'actual', 'fds'));
    assert.equal(pathNamesDescriptor(join(dir, 'alias', 'artifact'), 7), true);
  });

  test('vetArtifactPathForFd refuses a path naming the number with one stderr note', () => {
    const notes: string[] = [];
    const stderr = (l: string) => notes.push(l);
    assert.equal(vetArtifactPathForFd(20, '--telemetry-fd', stderr, '--summary-file', 'run-manifest.json'), 'run-manifest.json');
    assert.equal(vetArtifactPathForFd(20, '--telemetry-fd', stderr, '--audit-log', undefined), undefined);
    assert.equal(vetArtifactPathForFd(20, '--telemetry-fd', stderr, '--output-file', '/dev/fd/21'), '/dev/fd/21');
    assert.equal(vetArtifactPathForFd(null, '--telemetry-fd', stderr, '--summary-file', '/dev/fd/20'), '/dev/fd/20', 'nothing requested');
    assert.deepEqual(notes, []);
    if (process.platform !== 'linux') return;
    assert.equal(vetArtifactPathForFd(20, '--telemetry-fd', stderr, '--summary-file', '/dev/fd/20'), undefined);
    assert.equal(vetArtifactPathForFd(20, TELEMETRY_FD_ENV, stderr, '--audit-log', 'self/fd/20', '/proc'), undefined);
    assert.deepEqual(notes, [
      'scc: --summary-file /dev/fd/20 names the telemetry descriptor 20 (--telemetry-fd); refused, nothing is written there',
      `scc: --audit-log self/fd/20 names the telemetry descriptor 20 (${TELEMETRY_FD_ENV}); refused, nothing is written there`,
    ]);
  });

  // CodeRabbit on #655: the veto applies to the requested number even when
  // the sink refused it, for example because it is the config file.
  test.skipIf(process.platform !== 'linux')('vetTelemetryArtifactPath: a refused descriptor (the config file) is still protected', () => {
    dir = mkdtempSync(join(tmpdir(), 'scc-telemetry-art-'));
    const cfg = join(dir, 'config.json');
    writeFileSync(cfg, '{}');
    const fd = openSync(cfg, 'r');
    opened.push(fd);
    const notes: string[] = [];
    const stderr = (l: string) => notes.push(l);
    try {
      assert.equal(installTelemetrySink(String(fd), {}, { stderr, configPath: `/proc/self/fd/${fd}` }), null);
      assert.match(notes.join('\n'), /is the config file/);
      assert.equal(vetTelemetryArtifactPath('--summary-file', `/dev/fd/${fd}`), undefined);
      assert.equal(vetTelemetryArtifactPath('--audit-log', 'audit.jsonl'), 'audit.jsonl');
      assert.match(notes.at(-1) ?? '', new RegExp(`scc: --summary-file /dev/fd/${fd} names the telemetry descriptor ${fd} \\(--telemetry-fd\\); refused`));
      assert.doesNotThrow(() => fstatSync(fd), 'a refused descriptor is never closed');
      // The writers open resolve(path): a trailing slash and `..` over a
      // missing directory reach the descriptor there (CodeRabbit on #655).
      assert.equal(vetTelemetryArtifactPath('--summary-file', `/dev/fd/${fd}/`), undefined);
      assert.equal(vetTelemetryArtifactPath('--output-file', `/dev/fd/missing/../${fd}`), undefined);
      assert.equal(vetTelemetryArtifactPath('--audit-log', `fd/missing/../${fd}`, '/dev'), undefined);
    } finally {
      resetTelemetrySinkForTests();
    }
    assert.equal(vetTelemetryArtifactPath('--summary-file', `/dev/fd/${fd}`), `/dev/fd/${fd}`, 'nothing requested, nothing refused');
  });

  test('argvWithoutRefusedArtifacts: drops every occurrence in both spellings, keeps values and the -- tail', () => {
    const refused = ['--summary-file', '--audit-log'];
    const values = new Map<string, 'required' | 'optional'>([['--prompt-file', 'required'], ['--summary-file', 'required'], ['--output-file', 'required']]);
    assert.deepEqual(
      argvWithoutRefusedArtifacts(
        ['chat', '--devcontainer', '--telemetry-fd', '4', '--summary-file', '/tmp/ok', '--summary-file', '/dev/fd/4', '--audit-log=/proc/self/fd/4', '--output-file', 'run.json', '-q'],
        refused, values),
      ['chat', '--devcontainer', '--telemetry-fd', '4', '--output-file', 'run.json', '-q'],
      'a repeated refused option leaves no earlier value behind',
    );
    // A token another option consumes is its value, not a refused option.
    assert.deepEqual(argvWithoutRefusedArtifacts(['chat', '--prompt-file', '--summary-file', '/dev/fd/4'], refused, values),
      ['chat', '--prompt-file', '--summary-file', '/dev/fd/4']);
    assert.deepEqual(argvWithoutRefusedArtifacts(['chat', '--output-file', 'm.json'], refused, values), ['chat', '--output-file', 'm.json']);
    // A short group ending in a value-taking letter consumes the next token,
    // as commander does (`-qm X` is -q plus -m X); a letter followed by more
    // letters takes them as its value.
    const short = new Map(values).set('-m', 'required');
    assert.deepEqual(argvWithoutRefusedArtifacts(['chat', '-qm', '--summary-file', '/tmp/x'], refused, short),
      ['chat', '-qm', '--summary-file', '/tmp/x']);
    assert.deepEqual(argvWithoutRefusedArtifacts(['chat', '-mq', '--summary-file', '/tmp/x'], refused, short), ['chat', '-mq']);
    assert.deepEqual(argvWithoutRefusedArtifacts(['chat', '-m', '--summary-file'], refused, short), ['chat', '-m', '--summary-file']);
    assert.deepEqual(argvWithoutRefusedArtifacts(['chat', '--', '--summary-file', '/dev/fd/4'], refused, values),
      ['chat', '--', '--summary-file', '/dev/fd/4']);
    assert.deepEqual(argvWithoutRefusedArtifacts(['chat', '--summary-file', '/dev/fd/4'], [], values), ['chat', '--summary-file', '/dev/fd/4']);
  });
});
