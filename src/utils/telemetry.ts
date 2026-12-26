// Run summary v2: content-free engine telemetry on a launcher-owned fd (#640).
//
// A launcher (e.g. os-santiago/ai-sdlc's executor) passes an open descriptor
// with `--telemetry-fd <n>` / SC_TELEMETRY_FD and reads one JSON line from it
// after the process exits. Unlike the run manifest (`--summary-file`), the
// summary never touches the workspace, so code that the run executes cannot
// overwrite it. The JSON Schema lives in schemas/run-telemetry.v2.schema.json.
//
// Contract:
//   * written exactly once, from the process 'exit' event, on every exit
//     path that runs JavaScript at all (success, budget, livelock,
//     no-changes, provider/auth/usage errors, SIGINT/SIGTERM);
//   * content-free: only counts, durations, closed enums, the engine
//     version/revision and the names of *registered* tools — never paths,
//     arguments, file contents, prompts, model text, env values or secrets;
//   * bounded: the serialized line never exceeds TELEMETRY_MAX_BYTES, which
//     stays below the default Linux pipe capacity so the write cannot block
//     on a launcher that reads only after exit;
//   * never fatal: an unusable descriptor is reported once on stderr and
//     telemetry is skipped — the run and its exit code are unaffected.

import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT_CODES, classifyError } from './exit-codes.js';
import { ProviderFailoverError } from '../core/failover.js';

export const TELEMETRY_SCHEMA_VERSION = 2 as const;
export const TELEMETRY_FD_ENV = 'SC_TELEMETRY_FD';
/** Hard cap on the serialized summary line (bytes, including the newline). */
export const TELEMETRY_MAX_BYTES = 32 * 1024;
/** Per-step records kept (first N model calls); totals still cover every step. */
export const TELEMETRY_MAX_STEPS = 128;
/** Distinct tool names reported individually; the rest fold into `_other`. */
export const TELEMETRY_MAX_TOOLS = 48;
/** Upper bound on the requestBytes samples kept for the p50 computation. */
const MAX_BYTE_SAMPLES = 4096;

/** Tool-name buckets that never carry a model- or user-chosen string. */
export const UNKNOWN_TOOL = '_unknown';
export const OTHER_TOOL = '_other';
/** Every MCP tool (`mcp__<server>__<tool>`): server and tool names come from config and remote servers. */
export const MCP_TOOL = '_mcp';
const TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

export type TelemetryExitKind =
  | 'success'
  | 'no_changes'
  | 'not_actionable'
  | 'budget_exceeded'
  | 'livelock'
  | 'provider_error'
  | 'provider_exhausted'
  | 'auth_error'
  | 'error'
  | 'interrupted';

export type TelemetryBudgetKind = 'steps' | 'seconds' | 'tokens' | 'none';

/**
 * Why a clean zero-mutation run changed nothing. Derived from counters and
 * the explicit verdict markers only — never from model prose.
 */
export type NoChangeCause =
  | 'not_actionable'      // explicit/heuristic NOT_ACTIONABLE (exit 11)
  | 'blocked'             // explicit/heuristic BLOCKED (exit 11)
  | 'review_completed'    // reviewer phase returned an explicit verdict
  | 'explicit_verdict'    // VERDICT: NO_CHANGES / COMPLETED with zero mutations
  | 'writes_refused'      // every attempted write was refused by policy
  | 'writes_failed'       // every attempted write failed
  | 'no_write_attempted'; // the model never attempted a write

export type TelemetryErrorClass =
  | 'timeout'
  | 'transport'
  | 'rate_limit'
  | 'server_error'
  | 'auth'
  | 'client'
  | 'engine_protocol'
  | 'aborted'
  | 'unknown'
  | 'empty_response';

const ERROR_CLASSES: ReadonlySet<string> = new Set<TelemetryErrorClass>([
  'timeout', 'transport', 'rate_limit', 'server_error', 'auth', 'client',
  'engine_protocol', 'aborted', 'unknown', 'empty_response',
]);

export type ToolOutcome = 'ok' | 'error' | 'refused';

/** Closed error class for a run error; null when none applies. */
export function telemetryErrorClass(err: unknown): TelemetryErrorClass | null {
  if (err === undefined || err === null) return null;
  if (err instanceof ProviderFailoverError) {
    return ERROR_CLASSES.has(err.errorClass) ? err.errorClass as TelemetryErrorClass : 'unknown';
  }
  const message = err instanceof Error ? err.message : String(err);
  if (/empty response|No meaningful response generated/i.test(message)) return 'empty_response';
  if (classifyError(err) === EXIT_CODES.AUTH_ERROR) return 'auth';
  return null;
}

/**
 * Derive the no-change cause from the terminal resolution and mutating-call
 * counters. `explicitVerdict` is whether the final answer carried an explicit
 * VERDICT: NO_CHANGES / COMPLETED marker.
 */
export function deriveNoChangeCause(input: {
  resolution?: string | null;
  reviewCompleted?: boolean;
  explicitVerdict?: boolean;
  mutating: ToolCounts;
}): NoChangeCause {
  if (input.resolution === 'not_actionable' || input.resolution === 'blocked') return input.resolution;
  if (input.reviewCompleted) return 'review_completed';
  if (input.explicitVerdict) return 'explicit_verdict';
  if (input.mutating.ok === 0 && input.mutating.refused > 0 && input.mutating.refused >= input.mutating.error) return 'writes_refused';
  if (input.mutating.ok === 0 && input.mutating.error > 0) return 'writes_failed';
  return 'no_write_attempted';
}

export interface TelemetryStep {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  /** true when the provider reported usage; false → chars/4 estimates. */
  usageReported: boolean;
  requestBytes: number;
  modelWaitMs: number;
  toolCalls: number;
  failed: boolean;
}

export interface ToolCounts {
  ok: number;
  error: number;
  refused: number;
}

export interface TelemetrySummary {
  schemaVersion: typeof TELEMETRY_SCHEMA_VERSION;
  engine: { name: 'scc'; version: string | null; revision: string | null };
  exitCode: number;
  exitKind: TelemetryExitKind;
  budgetKind: TelemetryBudgetKind;
  noChangeCause: NoChangeCause | null;
  errorClass: TelemetryErrorClass | null;
  signal: 'SIGINT' | 'SIGTERM' | null;
  runStarted: boolean;
  iterations: number;
  stepCount: number;
  failedSteps: number;
  stepsDropped: number;
  steps: TelemetryStep[];
  tokens: { prompt: number; completion: number; cached: number };
  requestBytes: { max: number; p50: number; total: number };
  timing: { modelWaitMs: number; runMs: number; totalMs: number };
  tools: { calls: number; ok: number; error: number; refused: number; byTool: Record<string, ToolCounts> };
  refusedWrites: number;
  files: { filesWritten: number; rewritesPerFile: Record<string, number> };
  truncated: boolean;
}

/** Non-negative safe integer; anything else (NaN, negative, huge) is clamped. */
function count(n: unknown): number {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.round(n), Number.MAX_SAFE_INTEGER);
}

/** Saturating addition for running totals. */
function add(a: number, b: number): number {
  return Math.min(a + b, Number.MAX_SAFE_INTEGER);
}

/**
 * Policy refusals (as opposed to ordinary tool failures). Matched on the
 * engine's own fixed refusal phrasings; the message itself never leaves
 * the process.
 */
const REFUSAL_PATTERNS: readonly RegExp[] = [
  /^Permission denied by user\b/,
  /^Access denied:/,
  /^Command denied by permissions\.denyCommands\b/,
  /^Tool call denied:/,
  / denied\. Git mutations are managed externally\b/,
  / refused\. Git-mutating commands via run_shell are refused\b/,
  /\[SANDBOX_VIOLATION\]/,
  /^Content too large\b/,
];

export function classifyToolFailure(message: string): Exclude<ToolOutcome, 'ok'> {
  return REFUSAL_PATTERNS.some((re) => re.test(message)) ? 'refused' : 'error';
}

export interface ModelCallRecord {
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  usageReported?: boolean;
  requestBytes?: number;
  modelWaitMs?: number;
  toolCalls?: number;
  failed?: boolean;
}

export interface ToolOutcomeRecord {
  /** Registered tool name, or null when the model named an unknown tool. */
  tool: string | null;
  outcome: ToolOutcome;
  /** The call was classified as a workspace mutation (memory_write is not). */
  mutating: boolean;
  /**
   * In-memory identity of the file a successful write_file/edit_file wrote.
   * Used only to count rewrites; never serialized.
   */
  fileKey?: string;
}

/**
 * Per-run telemetry collector owned by the Agent. Holds only counts and
 * durations; the single non-numeric state is the in-memory file-key map
 * used for the rewrite histogram, which is reduced to counts on snapshot.
 */
export class RunTelemetry {
  private readonly tools = new Map<string, ToolCounts>();
  private readonly steps: TelemetryStep[] = [];
  private readonly byteSamples: number[] = [];
  private readonly writes = new Map<string, number>();
  private stepCount = 0;
  private failedSteps = 0;
  private promptTokens = 0;
  private completionTokens = 0;
  private cachedTokens = 0;
  private modelWaitMs = 0;
  private maxRequestBytes = 0;
  private totalRequestBytes = 0;
  private refusedWrites = 0;
  private mutatingOk = 0;
  private mutatingError = 0;
  private runStartedAt: number | null = null;
  private runEndedAt: number | null = null;
  /** A model call that started and has not finished (the process may exit during it). */
  private pending: { promptTokens: number; startedAt: number } | null = null;

  noteRunStart(now = Date.now()): void {
    if (this.runStartedAt === null) this.runStartedAt = now;
    this.runEndedAt = null;
  }

  noteRunEnd(now = Date.now()): void {
    if (this.runStartedAt !== null) this.runEndedAt = now;
  }

  /**
   * A model call is starting. If the process exits before noteModelCall
   * records it (for example on SIGTERM mid-request), the snapshot still
   * counts it, as a failed step with the time waited so far.
   */
  noteModelCallStart(rec: { promptTokens?: number; startedAt?: number } = {}): void {
    this.pending = { promptTokens: count(rec.promptTokens), startedAt: rec.startedAt ?? Date.now() };
  }

  noteModelCall(rec: ModelCallRecord): void {
    this.pending = null;
    const step: TelemetryStep = {
      promptTokens: count(rec.promptTokens),
      completionTokens: count(rec.completionTokens),
      cachedTokens: count(rec.cachedTokens),
      usageReported: rec.usageReported === true,
      requestBytes: count(rec.requestBytes),
      modelWaitMs: count(rec.modelWaitMs),
      toolCalls: count(rec.toolCalls),
      failed: rec.failed === true,
    };
    this.stepCount++;
    if (step.failed) this.failedSteps++;
    this.promptTokens = add(this.promptTokens, step.promptTokens);
    this.completionTokens = add(this.completionTokens, step.completionTokens);
    this.cachedTokens = add(this.cachedTokens, step.cachedTokens);
    this.modelWaitMs = add(this.modelWaitMs, step.modelWaitMs);
    this.totalRequestBytes = add(this.totalRequestBytes, step.requestBytes);
    this.maxRequestBytes = Math.max(this.maxRequestBytes, step.requestBytes);
    if (this.byteSamples.length < MAX_BYTE_SAMPLES) this.byteSamples.push(step.requestBytes);
    if (this.steps.length < TELEMETRY_MAX_STEPS) this.steps.push(step);
  }

  /** Attach the dispatch count to the most recent step (tool calls happen after the model call). */
  noteStepToolCalls(n: number): void {
    const last = this.steps.length === this.stepCount ? this.steps[this.steps.length - 1] : undefined;
    if (last) last.toolCalls = count(n);
  }

  noteToolOutcome(rec: ToolOutcomeRecord): void {
    // MCP first: a registered MCP tool can have a long local name, and its
    // server and tool names are never published.
    let name = rec.tool !== null && rec.tool.startsWith('mcp__') ? MCP_TOOL
      : rec.tool === null || !TOOL_NAME_RE.test(rec.tool) ? UNKNOWN_TOOL
      : rec.tool;
    if (!this.tools.has(name) && name !== UNKNOWN_TOOL && name !== MCP_TOOL && this.namedToolCount() >= TELEMETRY_MAX_TOOLS) {
      name = OTHER_TOOL;
    }
    const counts = this.tools.get(name) ?? { ok: 0, error: 0, refused: 0 };
    counts[rec.outcome]++;
    this.tools.set(name, counts);
    if (rec.mutating) {
      if (rec.outcome === 'refused') this.refusedWrites++;
      else if (rec.outcome === 'error') this.mutatingError++;
      else this.mutatingOk++;
    }
    if (rec.outcome === 'ok' && rec.fileKey) {
      this.writes.set(rec.fileKey, (this.writes.get(rec.fileKey) ?? 0) + 1);
    }
  }

  private namedToolCount(): number {
    let n = 0;
    for (const key of this.tools.keys()) if (key !== UNKNOWN_TOOL && key !== OTHER_TOOL && key !== MCP_TOOL) n++;
    return n;
  }

  /** Outcomes of mutating calls — used to derive the no-change cause. */
  get mutatingOutcomes(): ToolCounts {
    return { ok: this.mutatingOk, error: this.mutatingError, refused: this.refusedWrites };
  }

  snapshot(now = Date.now()): TelemetryRunData {
    const byTool: Record<string, ToolCounts> = {};
    let ok = 0;
    let error = 0;
    let refused = 0;
    for (const [name, c] of [...this.tools.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      byTool[name] = { ...c };
      ok = add(ok, c.ok);
      error = add(error, c.error);
      refused = add(refused, c.refused);
    }
    const rewritesPerFile: Record<string, number> = {};
    for (const writes of this.writes.values()) {
      const rewrites = writes - 1;
      const bucket = rewrites >= 10 ? '10+' : String(rewrites);
      rewritesPerFile[bucket] = (rewritesPerFile[bucket] ?? 0) + 1;
    }
    const sorted = [...this.byteSamples].sort((a, b) => a - b);
    const p50 = sorted.length === 0 ? 0 : sorted[Math.floor((sorted.length - 1) / 2)];
    const runMs = this.runStartedAt === null ? 0 : (this.runEndedAt ?? now) - this.runStartedAt;
    const steps = this.steps.map((s) => ({ ...s }));
    let stepCount = this.stepCount;
    let failedSteps = this.failedSteps;
    let promptTokens = this.promptTokens;
    let modelWaitMs = this.modelWaitMs;
    if (this.pending) {
      // The unfinished call: counted once, as failed, with no response data.
      const waited = count(now - this.pending.startedAt);
      stepCount++;
      failedSteps++;
      promptTokens = add(promptTokens, this.pending.promptTokens);
      modelWaitMs = add(modelWaitMs, waited);
      if (steps.length < TELEMETRY_MAX_STEPS) {
        steps.push({
          promptTokens: this.pending.promptTokens, completionTokens: 0, cachedTokens: 0, usageReported: false,
          requestBytes: 0, modelWaitMs: waited, toolCalls: 0, failed: true,
        });
      }
    }
    return {
      runStarted: this.runStartedAt !== null,
      stepCount,
      failedSteps,
      steps,
      tokens: { prompt: promptTokens, completion: this.completionTokens, cached: this.cachedTokens },
      requestBytes: { max: this.maxRequestBytes, p50, total: this.totalRequestBytes },
      modelWaitMs,
      runMs: count(runMs),
      tools: { calls: add(add(ok, error), refused), ok, error, refused, byTool },
      refusedWrites: this.refusedWrites,
      files: { filesWritten: this.writes.size, rewritesPerFile },
    };
  }
}

/** Numeric run data the collector contributes to a summary. */
export interface TelemetryRunData {
  runStarted: boolean;
  /** Model iterations across all phases (manifest `iterations`). */
  iterations?: number;
  stepCount: number;
  failedSteps: number;
  steps: TelemetryStep[];
  tokens: { prompt: number; completion: number; cached: number };
  requestBytes: { max: number; p50: number; total: number };
  modelWaitMs: number;
  runMs: number;
  tools: TelemetrySummary['tools'];
  refusedWrites: number;
  files: TelemetrySummary['files'];
}

/** Terminal facts the session layer knows; everything optional. */
export interface TelemetryOutcome {
  budgetKind?: TelemetryBudgetKind | string | null;
  noChangeCause?: NoChangeCause | null;
  errorClass?: string | null;
  signal?: 'SIGINT' | 'SIGTERM' | null;
}

/** Exit code → exit kind (docs/exit-codes.md). */
export function exitKindFor(exitCode: number): TelemetryExitKind {
  switch (exitCode) {
    case EXIT_CODES.SUCCESS: return 'success';
    case EXIT_CODES.NO_CHANGES: return 'no_changes';
    case EXIT_CODES.NOT_ACTIONABLE: return 'not_actionable';
    case EXIT_CODES.BUDGET_EXCEEDED: return 'budget_exceeded';
    case EXIT_CODES.LOOP_ABORT: return 'livelock';
    case EXIT_CODES.PROVIDER_ERROR: return 'provider_error';
    case EXIT_CODES.PROVIDER_EXHAUSTED: return 'provider_exhausted';
    case EXIT_CODES.AUTH_ERROR: return 'auth_error';
    case 130:
    case 143: return 'interrupted';
    default: return 'error';
  }
}

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,32})?$/;
const REVISION_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function emptyRunData(): TelemetryRunData {
  return new RunTelemetry().snapshot();
}

export interface BuildTelemetryInput {
  exitCode: number;
  version: string | null;
  revision: string | null;
  run?: TelemetryRunData | null;
  outcome?: TelemetryOutcome;
  totalMs: number;
}

/** Assemble a schema-shaped summary from collector data and the exit code. */
export function buildTelemetrySummary(input: BuildTelemetryInput): TelemetrySummary {
  const exitCode = Number.isInteger(input.exitCode) && input.exitCode >= 0 && input.exitCode <= 255 ? input.exitCode : 1;
  const exitKind = exitKindFor(exitCode);
  const run = input.run ?? emptyRunData();
  const outcome = input.outcome ?? {};
  const budget = outcome.budgetKind;
  const budgetKind: TelemetryBudgetKind = exitKind === 'budget_exceeded'
    // An unrecorded budget is reported as unknown (none), never guessed.
    ? (budget === 'steps' || budget === 'seconds' || budget === 'tokens' ? budget : 'none')
    : 'none';
  const noChangeCause = exitKind === 'no_changes' || exitKind === 'not_actionable'
    ? outcome.noChangeCause ?? null
    : null;
  const errorClass = exitKind !== 'success' && exitKind !== 'no_changes' && exitKind !== 'not_actionable'
    && exitKind !== 'budget_exceeded' && typeof outcome.errorClass === 'string' && ERROR_CLASSES.has(outcome.errorClass)
    ? outcome.errorClass as TelemetryErrorClass
    : null;
  return {
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    engine: {
      name: 'scc',
      version: input.version && SEMVER_RE.test(input.version) ? input.version : null,
      revision: input.revision && REVISION_RE.test(input.revision) ? input.revision : null,
    },
    exitCode,
    exitKind,
    budgetKind,
    noChangeCause,
    errorClass,
    signal: exitKind === 'interrupted' ? (outcome.signal ?? (exitCode === 130 ? 'SIGINT' : 'SIGTERM')) : null,
    runStarted: run.runStarted,
    iterations: count(run.iterations),
    stepCount: run.stepCount,
    failedSteps: run.failedSteps,
    stepsDropped: Math.max(0, run.stepCount - run.steps.length),
    steps: run.steps,
    tokens: run.tokens,
    requestBytes: run.requestBytes,
    timing: { modelWaitMs: run.modelWaitMs, runMs: run.runMs, totalMs: count(input.totalMs) },
    tools: run.tools,
    refusedWrites: run.refusedWrites,
    files: run.files,
    truncated: false,
  };
}

/**
 * Serialize to one JSON line no larger than `maxBytes`. Oversized summaries
 * shed per-step records first (halving), then the per-tool breakdown; totals
 * are preserved and `truncated` is set.
 */
export function serializeTelemetry(summary: TelemetrySummary, maxBytes = TELEMETRY_MAX_BYTES): string {
  let current = summary;
  let line = JSON.stringify(current) + '\n';
  while (Buffer.byteLength(line) > maxBytes && current.steps.length > 0) {
    const keep = Math.floor(current.steps.length / 2);
    current = {
      ...current,
      steps: current.steps.slice(0, keep),
      stepsDropped: current.stepCount - keep,
      truncated: true,
    };
    line = JSON.stringify(current) + '\n';
  }
  if (Buffer.byteLength(line) > maxBytes) {
    current = { ...current, tools: { ...current.tools, byTool: {} }, truncated: true };
    line = JSON.stringify(current) + '\n';
  }
  return line;
}

/** Package root (the directory holding package.json) for src/ and dist/ layouts. */
function packageRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
}

/**
 * The engine's git commit when it runs from a source checkout (the ai-sdlc
 * worker builds scc from a detached checkout at the pinned SHA). Returns
 * null when no repository metadata is available, e.g. an npm install.
 */
export function resolveEngineRevision(root = packageRoot()): string | null {
  try {
    let gitDir = join(root, '.git');
    const st = fstatSafe(gitDir);
    if (st === 'file') {
      // Worktree / submodule: `.git` is a "gitdir: <path>" pointer file.
      const pointer = readFileSync(gitDir, 'utf-8').trim();
      const m = /^gitdir:\s*(.+)$/.exec(pointer);
      if (!m) return null;
      gitDir = isAbsolute(m[1]) ? m[1] : resolve(root, m[1]);
    } else if (st !== 'dir') {
      return null;
    }
    const head = readFileSync(join(gitDir, 'HEAD'), 'utf-8').trim();
    if (REVISION_RE.test(head)) return head;
    const ref = /^ref:\s*(refs\/[A-Za-z0-9._/-]+)$/.exec(head)?.[1];
    if (!ref || ref.includes('..')) return null;
    const commonDir = (() => {
      try {
        const c = readFileSync(join(gitDir, 'commondir'), 'utf-8').trim();
        return isAbsolute(c) ? c : resolve(gitDir, c);
      } catch {
        return gitDir;
      }
    })();
    for (const dir of [gitDir, commonDir]) {
      try {
        const sha = readFileSync(join(dir, ref), 'utf-8').trim();
        if (REVISION_RE.test(sha)) return sha;
      } catch { /* try packed-refs */ }
    }
    const packed = readFileSync(join(commonDir, 'packed-refs'), 'utf-8');
    for (const line of packed.split('\n')) {
      const [sha, name] = line.trim().split(' ');
      if (name === ref && REVISION_RE.test(sha)) return sha;
    }
    return null;
  } catch {
    return null;
  }
}

function fstatSafe(p: string): 'file' | 'dir' | null {
  try {
    const fd = openSync(p, 'r');
    try {
      const st = fstatSync(fd);
      return st.isDirectory() ? 'dir' : st.isFile() ? 'file' : null;
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    // Windows cannot open a directory for reading.
    return (err as NodeJS.ErrnoException)?.code === 'EISDIR' || (err as NodeJS.ErrnoException)?.code === 'EPERM'
      ? 'dir'
      : null;
  }
}

/** Parse a --telemetry-fd / SC_TELEMETRY_FD value: integers ≥ 3 only (0–2 are stdio). */
export function parseTelemetryFd(raw: string | undefined): { fd: number | null; problem?: string } {
  if (raw === undefined) return { fd: null };
  const text = raw.trim();
  if (text === '') return { fd: null };
  if (!/^\d{1,6}$/.test(text)) return { fd: null, problem: 'is not a descriptor number' };
  const fd = Number(text);
  if (fd < 3) return { fd: null, problem: 'is a standard stream (descriptors 0-2 are reserved)' };
  return { fd };
}

/**
 * The raw `--telemetry-fd` value from argv, scanned before commander parses
 * so that usage errors commander itself reports still produce a summary.
 * Scanning stops at the `--` terminator. Returns undefined when absent.
 *
 * `valueOptions` lists the other options that take a value, as commander
 * would read them. A token they consume (for example
 * `--prompt-file --telemetry-fd=3`) is a value, not a telemetry request.
 * `required` options always consume the next token; `optional` ones consume
 * it only when it does not start with '-'.
 */
export function telemetryFdFromArgv(
  argv: readonly string[],
  valueOptions: ReadonlyMap<string, 'required' | 'optional'> = new Map(),
): string | undefined {
  let value: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') break;
    if (arg === '--telemetry-fd') {
      value = argv[i + 1] ?? '';
      i++;
    } else if (arg.startsWith('--telemetry-fd=')) {
      value = arg.slice('--telemetry-fd='.length);
    } else {
      const kind = valueOptions.get(arg);
      const next = argv[i + 1];
      if (kind === 'required' || (kind === 'optional' && next !== undefined && !next.startsWith('-'))) i++;
    }
  }
  return value;
}

/** Options (long and short flags) that take a value, from commander commands. */
export function commanderValueOptions(
  commands: ReadonlyArray<{ options: ReadonlyArray<{ long?: string; short?: string; required?: boolean; optional?: boolean }> }>,
): Map<string, 'required' | 'optional'> {
  const map = new Map<string, 'required' | 'optional'>();
  for (const cmd of commands) {
    for (const o of cmd.options) {
      const kind = o.required ? 'required' : o.optional ? 'optional' : null;
      if (!kind) continue;
      if (o.long && o.long !== '--telemetry-fd') map.set(o.long, kind);
      if (o.short) map.set(o.short, kind);
    }
  }
  return map;
}

/** Outcome of the Linux descriptor swap. */
type PrivatizeResult =
  | { fd: number; skip?: undefined }
  | { fd: null; skip: string };

/** Where descriptor access modes are read from; tests point it at a missing directory. */
let linuxFdinfoDir = '/proc/self/fdinfo';

/** Test hook: read access modes from another directory (null restores the default). */
export function setFdinfoDirForTests(dir: string | null): void {
  linuxFdinfoDir = dir ?? '/proc/self/fdinfo';
}

/** Access mode of an open descriptor from /proc/self/fdinfo (Linux), or null. */
function linuxAccessMode(fd: number, fdinfoDir = linuxFdinfoDir): 'read' | 'write' | 'readwrite' | null {
  try {
    const info = readFileSync(`${fdinfoDir}/${fd}`, 'utf-8');
    const m = /^flags:\s*([0-7]+)$/m.exec(info);
    if (!m) return null;
    const mode = parseInt(m[1], 8) & 0o3;
    return mode === 0 ? 'read' : mode === 1 ? 'write' : 'readwrite';
  } catch {
    return null;
  }
}

/**
 * Whether a descriptor is close-on-exec, from the O_CLOEXEC bit of its
 * /proc/self/fdinfo flags (Linux), or null when that cannot be read.
 */
export function linuxCloseOnExec(fd: number, fdinfoDir = linuxFdinfoDir): boolean | null {
  try {
    const info = readFileSync(`${fdinfoDir}/${fd}`, 'utf-8');
    const m = /^flags:\s*([0-7]+)$/m.exec(info);
    if (!m) return null;
    return (parseInt(m[1], 8) & 0o2000000) !== 0;
  } catch {
    return null;
  }
}

/** This process's ids under /proc: its pid and every thread id (Linux). */
function ownProcIds(): Set<string> {
  const ids = new Set([String(process.pid)]);
  try {
    for (const tid of readdirSync('/proc/self/task')) ids.add(tid);
  } catch { /* no procfs: only the pid */ }
  return ids;
}

/** Whether a canonical directory is this process's fd directory. */
function isOwnFdDir(dir: string): boolean {
  if (isDarwinFdesc(dir)) return true;
  const m = /^\/proc\/(\d+)(?:\/task\/(\d+))?\/fd$/.exec(dir);
  if (!m) return false;
  const ids = ownProcIds();
  return ids.has(m[1]!) && (m[2] === undefined || ids.has(m[2]));
}

/**
 * Whether a directory entry name selects descriptor `fd`. Linux procfs
 * rejects leading zeros (`/proc/self/fd/04` is ENOENT); macOS fdesc
 * (`/dev/fd`) parses any run of digits, so `/dev/fd/04` is fd 4 there.
 */
function namesFdNumber(name: string, fd: number, dir: string): boolean {
  if (name === String(fd)) return true;
  return isDarwinFdesc(dir) && /^\d+$/.test(name) && Number(name) === fd;
}

/**
 * macOS fdesc (`/dev/fd`). realpath.native normally returns the canonical
 * case; compare without case anyway, as the root volume usually ignores it.
 */
function isDarwinFdesc(dir: string): boolean {
  return process.platform === 'darwin' && dir.toLowerCase() === '/dev/fd';
}

/**
 * Whether `path` names descriptor `fd` of this process (#654), the way the
 * kernel would resolve it: `/dev/fd/<fd>`, `/proc/self/fd/<fd>`,
 * `/proc/<own pid or thread id>[/task/<tid>]/fd/<fd>`, through any
 * symlinks and `..` (resolved after each symlink, as the kernel does), and
 * through a chain of symlinks whose target names one. Relative paths are
 * taken from `cwd`.
 *
 * Only the last component is compared lexically: once scc has closed the
 * telemetry number, `/proc/self/fd/<fd>` no longer exists (or is a different
 * descriptor), so resolving the full path would miss exactly the case it
 * guards. The directory part is resolved with the native realpath, which
 * applies `..` after each symlink and returns the canonical case on
 * case-insensitive volumes. Linux rejects leading zeros in fd names, so
 * `/dev/fd/04` is not fd 4 there; macOS accepts them (see namesFdNumber).
 * On Windows there is no such path.
 *
 * The verdict holds at check time. A symlink swapped in afterwards by a
 * same-user writer is not covered (the descriptor is not a security
 * boundary; see the trust model in docs/non-interactive-mode.md).
 */
export function pathNamesDescriptor(path: string, fd: number, cwd: string = process.cwd()): boolean {
  if (process.platform === 'win32') return false;
  // Absolute, but NOT normalized: `..` must be applied after symlinks.
  let raw = path.startsWith('/') ? path : `${cwd}/${path}`;
  // Bounded like the kernel's own symlink limit.
  for (let hop = 0; hop < 40; hop++) {
    // A trailing slash demands a directory, so the open fails (ENOTDIR) and
    // nothing reaches the descriptor.
    if (raw.endsWith('/')) return false;
    const slash = raw.lastIndexOf('/');
    const last = raw.slice(slash + 1);
    const rawDir = raw.slice(0, slash) || '/';
    if (last === '.' || last === '..') return false; // a directory, not a descriptor entry
    let dir: string;
    try {
      dir = realpathSync.native(rawDir);
    } catch {
      return false; // no such directory: the open fails too
    }
    if (namesFdNumber(last, fd, dir) && isOwnFdDir(dir)) return true;
    const full = dir === '/' ? `/${last}` : `${dir}/${last}`;
    let target: string;
    try {
      if (!lstatSync(full).isSymbolicLink()) return false;
      target = readlinkSync(full);
    } catch {
      return false;
    }
    // A relative target is taken from the directory that really holds the link.
    raw = target.startsWith('/') ? target : `${dir === '/' ? '' : dir}/${target}`;
  }
  return false;
}

/**
 * The kind of value option `arg` ends with, as commander parses it. A short
 * group such as `-qm` is `-q` plus `-m`; when a value-taking letter is last,
 * it consumes the next token, and when letters follow it they are its value.
 */
function consumingOptionKind(
  arg: string,
  valueOptions: ReadonlyMap<string, 'required' | 'optional'>,
): 'required' | 'optional' | undefined {
  if (!/^-[^-]/.test(arg)) return valueOptions.get(arg);
  for (let i = 1; i < arg.length; i++) {
    const kind = valueOptions.get(`-${arg[i]}`);
    if (kind === undefined) continue;
    return i === arg.length - 1 ? kind : undefined;
  }
  return undefined;
}

/**
 * Drop refused artifact options from an argv that is handed on, such as the
 * inner `chat` invocation of a devcontainer run (#654). Every occurrence of
 * a refused flag is removed, in both `--flag value` and `--flag=value`
 * forms, so a repeated option cannot leave an earlier value behind: the
 * outer run kept none, and neither does the inner one. Tokens other options
 * consume as their value, and everything after `--`, are kept.
 */
export function argvWithoutRefusedArtifacts(
  argv: readonly string[],
  refusedFlags: readonly string[],
  valueOptions: ReadonlyMap<string, 'required' | 'optional'> = new Map(),
): string[] {
  if (refusedFlags.length === 0) return argv.slice();
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      out.push(...argv.slice(i));
      break;
    }
    const next = argv[i + 1];
    if (refusedFlags.includes(arg)) {
      if (next !== undefined) i++;
      continue;
    }
    if (refusedFlags.some((flag) => arg.startsWith(`${flag}=`))) continue;
    out.push(arg);
    const kind = consumingOptionKind(arg, valueOptions);
    if (next !== undefined && (kind === 'required' || (kind === 'optional' && !next.startsWith('-')))) {
      out.push(next);
      i++;
    }
  }
  return out;
}

/** Targets of every descriptor this process holds, from /proc/self/fd (Linux), or null. */
function linuxDescriptorTargets(): Map<number, string> | null {
  try {
    const targets = new Map<number, string>();
    for (const name of readdirSync('/proc/self/fd')) {
      try {
        targets.set(Number(name), readlinkSync(`/proc/self/fd/${name}`));
      } catch { /* closed while listing */ }
    }
    return targets;
  } catch {
    return null;
  }
}

/**
 * Why `fd` must not be used for telemetry, or null when it may be. It runs
 * before anything is written or reopened.
 *
 * - **Config collision.** The descriptor is the config file: SC_CONFIG_PATH
 *   names `/proc/self/fd/<fd>` or `/dev/fd/<fd>`, or resolves to the same
 *   device and inode. Writing the summary there would corrupt the config.
 * - **Not inherited (Linux).** A number the launcher did not pass can name
 *   one of the runtime's own descriptors, and writing there can crash the
 *   process. The runtime's descriptors are anonymous inodes (epoll,
 *   io_uring, eventfd), pipe read ends, and pipes whose read end this
 *   process also holds. All are refused. A launcher pipe has its read end in
 *   the launcher, not here; another write end of it here is fine. Pipes, regular files and memfds, sockets and character devices are
 *   accepted.
 *
 * On other platforms scc cannot tell an inherited pipe from a
 * runtime-internal one, so the launcher must pass a descriptor it really
 * opened.
 */
export function telemetryDescriptorProblem(fd: number, configPath?: string): string | null {
  let st;
  try {
    st = fstatSync(fd);
  } catch {
    return null; // "not open" is reported by the caller
  }
  if (configPath) {
    const m = /^\/(?:proc\/self|dev)\/fd\/(\d+)$/.exec(configPath.trim());
    let same = m !== null && Number(m[1]) === fd;
    if (!same) {
      try {
        const cfg = statSync(configPath);
        same = cfg.dev === st.dev && cfg.ino === st.ino;
      } catch { /* no config file there: no collision */ }
    }
    if (same) return 'is the config file (SC_CONFIG_PATH)';
  }
  // On other platforms (Windows pipes report no file type) this cannot be
  // checked; see the comment above.
  if (process.platform === 'linux' && !st.isFIFO() && !st.isFile() && !st.isSocket() && !st.isCharacterDevice()) {
    return 'is not a pipe, file, socket or character device (a runtime-internal descriptor?)';
  }
  if (process.platform === 'linux' && st.isFIFO()) {
    // Another write-only descriptor on the same pipe is fine (for example
    // `--telemetry-fd 3 3>&1` with stdout on the launcher's pipe). A
    // readable one means this process holds the read end, as the runtime's
    // internal pipes do. An unknown mode is treated as readable.
    if (linuxAccessMode(fd) !== 'write') return 'is not the write end of a pipe';
    const targets = linuxDescriptorTargets();
    const mine = targets?.get(fd);
    if (targets && mine) {
      for (const [other, target] of targets) {
        if (other !== fd && target === mine && linuxAccessMode(other) !== 'write') {
          return 'is a pipe whose read end this process also holds (a runtime-internal descriptor?)';
        }
      }
    }
  }
  return null;
}

/**
 * On Linux, open a private copy of the inherited descriptor that refers to
 * the same pipe or file (reopened through /proc/self/fd), then close the
 * inherited number (#652).
 *
 * What this buys:
 * - Pipes are reopened O_NONBLOCK, so the final write can never block exit.
 * - The copy is close-on-exec (Node opens every file with O_CLOEXEC), and
 *   the inherited number no longer exists, so tool and MCP children inherit
 *   neither. Node has no fcntl() binding, so it cannot set FD_CLOEXEC on the
 *   inherited number itself. At startup libuv marks descriptors 0-15, and
 *   any contiguous run of open descriptors after them, close-on-exec; a
 *   higher number after a gap (for example `--telemetry-fd 40`) stays
 *   inheritable. Closing it is the only mechanism Node offers.
 *
 * Closing is safe here: the descriptor was already checked by
 * telemetryDescriptorProblem (not the config file, not a runtime-internal
 * descriptor), nothing else in scc uses the number, and the copy refers to
 * the same open pipe or file.
 *
 * What it does NOT buy:
 * - Sockets, such as the socketpair a Node launcher gets from
 *   stdio: 'pipe', cannot be reopened and keep their number and flags. So do
 *   character devices and descriptors on non-Linux platforms. A write to
 *   them can block until the launcher reads, which is why the consumer
 *   contract asks for a concurrent read. If such a descriptor is still
 *   inheritable, the sink says so on stderr (see linuxCloseOnExec).
 * - Trust model: code running as the same uid, such as tool children in the
 *   sandbox, can still open `/proc/<scc pid>/fd/<n>` for reading or writing
 *   whatever the original mode. It can read, replace or append to the line,
 *   or hold the pipe open and delay the launcher's EOF (for example after
 *   setsid, once scc has exited). The line is an unauthenticated self-report
 *   for evaluation only. Consumers must follow the contract in
 *   docs/non-interactive-mode.md and never use it for gating.
 *
 * Edge cases:
 * - A read-only descriptor is never upgraded to a writable one: it is kept
 *   as is, so the write fails and is reported.
 * - A pipe that cannot be reopened non-blocking is skipped: its original
 *   flags may block the final write, and telemetry must never hold up exit.
 * - Any other failure keeps the original descriptor.
 */
function privatizeDescriptor(fd: number): PrivatizeResult {
  if (process.platform !== 'linux') return { fd };
  let before;
  try {
    before = fstatSync(fd);
  } catch {
    return { fd };
  }
  if (!before.isFIFO() && !before.isFile()) return { fd };
  const access = linuxAccessMode(fd);
  if (access === 'read') return { fd };
  // Never risk making a read-only descriptor writable.
  if (access === null) return { fd: null, skip: 'has an access mode that cannot be read' };
  try {
    // Pipes: non-blocking, so opening never waits for a reader and the
    // write cannot block. Files and memfds: append, so a reopen never
    // overwrites what the launcher wrote.
    const mode = before.isFile() ? fsConstants.O_APPEND : fsConstants.O_NONBLOCK;
    const dup = openSync(`/proc/self/fd/${fd}`, fsConstants.O_WRONLY | mode);
    const after = fstatSync(dup);
    if (after.ino !== before.ino || after.dev !== before.dev) {
      closeSync(dup);
      throw new Error('descriptor identity changed');
    }
    // The copy now holds the open pipe or file; drop the inherited number so
    // spawned children cannot inherit it (#652).
    try {
      closeSync(fd);
    } catch { /* already gone: nothing left to inherit */ }
    return { fd: dup };
  } catch {
    return before.isFIFO()
      ? { fd: null, skip: 'is a pipe that could not be reopened non-blocking' }
      : { fd };
  }
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** How long a full reader may hold up the final write. */
export const TELEMETRY_WRITE_DEADLINE_MS = 1000;

export interface WriteAllDeps {
  write?: (fd: number, data: Buffer, offset: number, length: number) => number;
  sleep?: (ms: number) => void;
  now?: () => number;
}

/**
 * Synchronous bounded write. It tolerates partial writes, and retries EAGAIN
 * every 5 ms until a time deadline (TELEMETRY_WRITE_DEADLINE_MS), so the
 * window holds under load. Returns how many times it had to wait. If the
 * reader stays full past the deadline, or the process is killed mid-write, a
 * partial line can reach the descriptor. Consumers must therefore require
 * the trailing newline.
 */
export function writeAll(fd: number, data: Buffer, deps: WriteAllDeps = {}): number {
  const write = deps.write ?? ((f, d, o, l) => writeSync(f, d, o, l));
  const sleep = deps.sleep ?? sleepMs;
  const now = deps.now ?? Date.now;
  let offset = 0;
  let waits = 0;
  let deadline: number | null = null;
  while (offset < data.length) {
    try {
      offset += write(fd, data, offset, data.length - offset);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EAGAIN') throw err;
      deadline ??= now() + TELEMETRY_WRITE_DEADLINE_MS;
      if (now() >= deadline) throw err;
      waits++;
      sleep(5);
    }
  }
  return waits;
}

export interface TelemetrySinkOptions {
  fd: number | null;
  /** Source label for diagnostics ("--telemetry-fd" or SC_TELEMETRY_FD). */
  source?: string;
  version?: string | null;
  /** Engine revision, or a resolver called only when telemetry is enabled. */
  revision?: string | null | (() => string | null);
  stderr?: (line: string) => void;
  now?: () => number;
  maxBytes?: number;
  /** Open a private non-blocking close-on-exec copy of the inherited fd and close the original (Linux). Default true. */
  privatize?: boolean;
  /** The config file path (SC_CONFIG_PATH); telemetry is skipped when the fd is that file. */
  configPath?: string;
}

/**
 * The once-only writer for a launcher-owned descriptor. The session layer
 * registers a data source and terminal outcome; `flush(exitCode)` runs from
 * the process 'exit' event (see installTelemetrySink) so the summary carries
 * the real exit status on every path.
 */
export class TelemetrySink {
  private fd: number | null;
  private written = false;
  private readonly startedAt: number;
  private readonly now: () => number;
  private readonly stderr: (line: string) => void;
  private readonly label: string;
  private source: (() => TelemetryRunData | null) | null = null;
  private outcome: TelemetryOutcome = {};
  private revision: string | null = null;

  constructor(private readonly options: TelemetrySinkOptions) {
    this.now = options.now ?? Date.now;
    this.startedAt = this.now();
    this.stderr = options.stderr ?? ((line) => { try { process.stderr.write(line + '\n'); } catch { /* stderr gone */ } });
    this.label = options.source ?? '--telemetry-fd';
    this.fd = options.fd;
    if (this.fd !== null) {
      try {
        fstatSync(this.fd);
      } catch {
        this.stderr(`scc: telemetry descriptor ${this.fd} (${this.label}) is not open; telemetry skipped`);
        this.fd = null;
      }
    }
    if (this.fd !== null) {
      const problem = telemetryDescriptorProblem(this.fd, options.configPath);
      if (problem) {
        this.stderr(`scc: telemetry descriptor ${this.fd} (${this.label}) ${problem}; telemetry skipped`);
        this.fd = null;
      }
    }
    if (this.fd !== null && options.privatize !== false) {
      const result = privatizeDescriptor(this.fd);
      if (result.fd === null) {
        this.stderr(`scc: telemetry descriptor ${this.fd} (${this.label}) ${result.skip}; telemetry skipped`);
      }
      if (result.fd !== null && result.fd === this.fd && process.platform === 'linux' && linuxCloseOnExec(result.fd) === false) {
        // A descriptor kept at its inherited number: a socket, a character
        // device or a read-only file (which is never reopened, so the write
        // fails and is reported). Node cannot mark it close-on-exec, so
        // spawned children inherit it.
        this.stderr(`scc: telemetry descriptor ${this.fd} (${this.label}) is inheritable by tool children (it keeps its number: a socket, character device or read-only file); pass a write-only pipe or a writable file, or a number below 16`);
      }
      this.fd = result.fd;
    }
    if (this.fd !== null) {
      try {
        this.revision = typeof options.revision === 'function' ? options.revision() : options.revision ?? null;
      } catch {
        this.revision = null;
      }
    }
  }

  get enabled(): boolean {
    return this.fd !== null && !this.written;
  }

  setSource(source: () => TelemetryRunData | null): void {
    this.source = source;
  }

  /** Merge terminal facts; null/undefined values never erase earlier ones. */
  setOutcome(outcome: TelemetryOutcome): void {
    const next: TelemetryOutcome = { ...this.outcome };
    for (const [key, value] of Object.entries(outcome) as Array<[keyof TelemetryOutcome, unknown]>) {
      if (value !== null && value !== undefined) (next as Record<string, unknown>)[key] = value;
    }
    this.outcome = next;
  }

  /** Build the summary for `exitCode` without writing it. */
  build(exitCode: number): TelemetrySummary {
    let run: TelemetryRunData | null = null;
    try {
      run = this.source?.() ?? null;
    } catch {
      run = null;
    }
    return buildTelemetrySummary({
      exitCode,
      version: this.options.version ?? null,
      revision: this.revision,
      run,
      outcome: this.outcome,
      totalMs: this.now() - this.startedAt,
    });
  }

  /**
   * Never write: the run was handed to another process (devcontainer) that
   * owns the outcome. A consumer then records telemetry as unavailable.
   */
  discard(reason: string): void {
    if (this.fd === null || this.written) return;
    this.written = true;
    this.stderr(`scc: telemetry not written (${reason})`);
  }

  /** Write the summary once. Returns true when bytes reached the descriptor. */
  flush(exitCode: number): boolean {
    if (this.fd === null || this.written) return false;
    this.written = true;
    const fd = this.fd;
    try {
      const line = serializeTelemetry(this.build(exitCode), this.options.maxBytes ?? TELEMETRY_MAX_BYTES);
      const waits = writeAll(fd, Buffer.from(line, 'utf-8'));
      if (waits > 0) this.stderr(`scc: telemetry write to descriptor ${fd} waited for the reader (${waits} retries)`);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? 'error';
      this.stderr(`scc: telemetry write to descriptor ${fd} failed (${code}); telemetry skipped`);
      return false;
    }
  }
}

/**
 * Vet an artifact path (`--summary-file`, `--output-file`, `--audit-log`)
 * against the telemetry number `fd` (#654). A path naming it
 * (`/dev/fd/<n>`, `/proc/self/fd/<n>`, ...) is refused with a stderr note and
 * undefined is returned, so nothing is written there. Any other path is
 * returned unchanged. This holds whatever became of the descriptor:
 * - privatized: the number is closed at startup and can be reused for one of
 *   scc's own descriptors;
 * - kept: the artifact would interleave with the line;
 * - refused (for example the config file): it is left open, and the artifact
 *   would overwrite or append to it;
 * - not open: a later scc-internal descriptor can take the number.
 */
export function vetArtifactPathForFd(
  fd: number | null,
  label: string,
  stderr: (line: string) => void,
  flag: string,
  path: string | undefined,
  cwd: string = process.cwd(),
): string | undefined {
  if (path === undefined || path === '' || fd === null) return path;
  // The writers open `resolve(path)` (the manifest writer and AuditLogger),
  // which drops a trailing slash and folds `..` lexically, so check that
  // spelling as well as the one the user gave.
  if (!pathNamesDescriptor(path, fd, cwd) && !pathNamesDescriptor(resolve(cwd, path), fd, cwd)) return path;
  stderr(`scc: ${flag} ${path} names the telemetry descriptor ${fd} (${label}); refused, nothing is written there`);
  return undefined;
}

let activeSink: TelemetrySink | null = null;
let requestedTelemetry: { fd: number; label: string; stderr: (line: string) => void } | null = null;

/**
 * Vet an artifact path against the telemetry number requested at install
 * time (#654), even when the sink was disabled. See vetArtifactPathForFd.
 */
export function vetTelemetryArtifactPath(flag: string, path: string | undefined, cwd: string = process.cwd()): string | undefined {
  if (!requestedTelemetry) return path;
  return vetArtifactPathForFd(requestedTelemetry.fd, requestedTelemetry.label, requestedTelemetry.stderr, flag, path, cwd);
}

/** The process-wide sink installed by the CLI, if any. */
export function getTelemetrySink(): TelemetrySink | null {
  return activeSink;
}

/**
 * Resolve the descriptor (flag wins over SC_TELEMETRY_FD), create the sink
 * and flush it from the process 'exit' event. A missing/invalid descriptor
 * is a stderr note, never an error. Returns null when telemetry is off.
 */
export function installTelemetrySink(
  flag: string | undefined,
  env: NodeJS.ProcessEnv,
  options: Omit<TelemetrySinkOptions, 'fd' | 'source'> = {},
): TelemetrySink | null {
  const fromFlag = flag !== undefined;
  const raw = fromFlag ? flag : env[TELEMETRY_FD_ENV];
  const source = fromFlag ? '--telemetry-fd' : TELEMETRY_FD_ENV;
  const parsed = parseTelemetryFd(raw);
  const stderr = options.stderr ?? ((line: string) => { try { process.stderr.write(line + '\n'); } catch { /* stderr gone */ } });
  if (parsed.problem) {
    stderr(`scc: ${source} value ${parsed.problem}; telemetry skipped`);
    return null;
  }
  if (parsed.fd === null) return null;
  requestedTelemetry = { fd: parsed.fd, label: source, stderr };
  const sink = new TelemetrySink({ ...options, stderr, fd: parsed.fd, source });
  if (!sink.enabled) return null;
  activeSink = sink;
  process.once('exit', (code) => {
    sink.flush(typeof code === 'number' ? code : Number(process.exitCode ?? 0));
  });
  // A signal that arrives before the session installs its own handlers
  // (config load, MCP startup) would otherwise kill the process with no exit
  // event and no summary. Exit 130/143 instead, so the 'exit' flush runs.
  // Once another listener exists, the session owns the signal and this
  // handler stands aside.
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
    const onEarlySignal = (): void => {
      if (process.listenerCount(signal) > 1) return;
      sink.setOutcome({ signal });
      process.exit(code);
    };
    process.on(signal, onEarlySignal);
  }
  return sink;
}

/** Test hook: forget the process-wide sink. */
export function resetTelemetrySinkForTests(): void {
  activeSink = null;
  requestedTelemetry = null;
}
