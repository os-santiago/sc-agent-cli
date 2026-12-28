// Exploration guard loop tests (ai-sdlc#1845): a read-only loop in an
// unattended, mutation-scoped run is steered once and then stopped with
// [SC_EXPLORATION_BUDGET] (exit 23) instead of burning the step budget.
import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from './agent.js';
import { ExplorationBudgetError } from './agent/guards.js';
import { phasePolicy, resolveRole } from './roles.js';
import { readFileTool } from '../tools/read-file.js';
import { writeFileTool } from '../tools/write-file.js';
import { classifyError, EXIT_CODES } from '../utils/exit-codes.js';
import type { Message } from './types.js';

const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const p of directories.splice(0)) rmSync(p, { recursive: true, force: true });
});

function workspace(git = false): string {
  const root = mkdtempSync(join(tmpdir(), 'exploration-'));
  directories.push(root);
  writeFileSync(join(root, 'a.ts'), 'export const a = 1;\n');
  if (git) {
    const run = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
    run('init', '-q');
    run('-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.');
    run('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base');
  }
  return root;
}

function agent(workspaceRoot: string, extra: Record<string, unknown> = {}): Agent {
  return new Agent({
    workspaceRoot, quiet: true, autoApprove: true, livelockThreshold: 0,
    config: { model: { provider: 'openai-compatible', baseUrl: 'http://test.api/v1', model: 'fixture', stream: false } },
    ...extra,
  });
}

let id = 0;
const read = () => ({ content: '', tool_calls: [{ id: `r${id++}`, type: 'function' as const, function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }] });
const write = () => ({ content: '', tool_calls: [{ id: `w${id++}`, type: 'function' as const, function: { name: 'write_file', arguments: '{"path":"a.ts","content":"x"}' } }] });

const steers = (messages: Message[]) => messages.filter(m => m.content.includes('[EXPLORATION —'));

test('a read-only loop is steered once at the threshold and stopped after the grace, exit 23', async () => {
  vi.stubEnv('SC_EXPLORATION_STEPS', '6'); // floor 4 reads, grace 2 steps
  const auditLog = join(workspace(), 'audit.jsonl');
  const a = agent(workspace(), { auditLog });
  const sent: Message[][] = [];
  vi.spyOn(a.provider, 'chatCompletion').mockImplementation(async (options) => {
    sent.push(options.messages.map(m => ({ ...m })));
    return read();
  });
  const err = await a.run('Fix the bug in a.ts').then(() => null, (e: unknown) => e);
  assert.ok(err instanceof ExplorationBudgetError, String(err));
  assert.equal(classifyError(err), EXIT_CODES.LOOP_ABORT);
  assert.match((err as Error).message, /Model used 8 tool steps \(8 reads\)/);
  assert.equal(a.getStats().toolRunCount, 8);
  // Steps 1-6, steer after the 6th: the 7th call is the first to see it,
  // on the last tool message, and it is never repeated.
  assert.equal(sent.length, 8);
  assert.equal(steers(sent[5]).length, 0);
  const seen = steers(sent[6]);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].role, 'tool');
  assert.equal(sent[6].at(-1)!.role, 'tool');
  assert.match(sent[6].at(-1)!.content, /\[EXPLORATION — 6 tool steps, 6 reads, 0 changes\]/);
  assert.equal(steers(sent[7]).length, 1);
  const guard = readFileSync(auditLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(e => e.type === 'guard');
  assert.deepEqual(guard.map(e => [e.guard, e.action, e.steps, e.reads]), [['exploration', 'steer', 6, 6], ['exploration', 'stop', 8, 8]]);
  assert.ok(guard.every(e => !('name' in e)), 'a guard event carries no tool name, so trace parsers skip it');
});

test('an edit after the steer ends the guard and the run completes normally', async () => {
  vi.stubEnv('SC_EXPLORATION_STEPS', '6');
  const a = agent(workspace());
  const writeSpy = vi.spyOn(writeFileTool, 'execute').mockResolvedValue('ok');
  let calls = 0;
  vi.spyOn(a.provider, 'chatCompletion').mockImplementation(async () => {
    calls++;
    if (calls <= 7) return read();
    if (calls === 8) return write();
    if (calls <= 20) return read(); // reading after a change is never stopped
    return { content: 'The fix has been applied.' };
  });
  await a.run('Fix the bug in a.ts');
  assert.equal(calls, 21);
  assert.equal(writeSpy.mock.calls.length, 1);
});

test('a no-change verdict after the steer ends the turn normally', async () => {
  vi.stubEnv('SC_EXPLORATION_STEPS', '6');
  const a = agent(workspace());
  let calls = 0;
  vi.spyOn(a.provider, 'chatCompletion').mockImplementation(async () =>
    ++calls <= 6 ? read() : { content: 'No changes are required: a.ts line 1 already exports the value.' });
  const result = await a.run('Fix the bug in a.ts');
  assert.equal(calls, 7);
  assert.equal(steers(result).length, 1);
});

test('the guard stays off for read-only prompts, interactive runs, prose phases and SC_EXPLORATION_STEPS=0', async () => {
  vi.stubEnv('SC_EXPLORATION_STEPS', '6');
  const cases: Array<[string, Agent, string]> = [
    ['read-only prompt', agent(workspace()), 'What does a.ts export?'],
    ['interactive', agent(workspace(), { autoApprove: false }), 'Fix the bug in a.ts'],
  ];
  for (const [name, a, prompt] of cases) {
    let calls = 0;
    vi.spyOn(a.provider, 'chatCompletion').mockImplementation(async () => ++calls <= 12 ? read() : { content: 'No changes are required.' });
    const result = await a.run(prompt);
    assert.equal(calls, 13, name);
    assert.equal(steers(result).length, 0, name);
  }
  // A prose phase (planner/reviewer) suppresses completion guards.
  const reviewer = agent(workspace());
  let calls = 0;
  vi.spyOn(reviewer.provider, 'chatCompletion').mockImplementation(async () => ++calls <= 12 ? read() : { content: 'Reviewed.\nVERDICT: approve' });
  const reviewed = await reviewer.run('Fix the bug in a.ts', [], undefined, { routing: resolveRole(reviewer.options.config, 'reviewer'), ...phasePolicy('reviewer') });
  assert.equal(steers(reviewed).length, 0);
  // 0 disables the guard.
  vi.stubEnv('SC_EXPLORATION_STEPS', '0');
  const off = agent(workspace());
  let offCalls = 0;
  vi.spyOn(off.provider, 'chatCompletion').mockImplementation(async () => ++offCalls <= 30 ? read() : { content: 'No changes are required.' });
  assert.equal(steers(await off.run('Fix the bug in a.ts')).length, 0);
  assert.equal(offCalls, 31);
});

test('a worktree change the classifier missed disarms the guard for the rest of the run', async () => {
  vi.stubEnv('SC_EXPLORATION_STEPS', '6');
  const root = workspace(true);
  const a = agent(root);
  const realRead = readFileTool.execute.bind(readFileTool);
  let reads = 0;
  vi.spyOn(readFileTool, 'execute').mockImplementation(async (args, ctx) => {
    // The 3rd read stands in for a shell heredoc write no tool classifier sees.
    // The 5th read reverts it, before the threshold: the change was still
    // observed, and the guard stays off, as after any first change.
    if (++reads === 3) writeFileSync(join(root, 'b.ts'), 'export const b = 2;\n');
    if (reads === 5) rmSync(join(root, 'b.ts'));
    return realRead(args, ctx);
  });
  let calls = 0;
  vi.spyOn(a.provider, 'chatCompletion').mockImplementation(async () => ++calls <= 12 ? read() : { content: 'No changes are required: the reverted file was a scratch copy.' });
  const result = await a.run('Fix the bug in a.ts');
  assert.equal(calls, 13);
  assert.equal(steers(result).length, 0);
});

test('the step budget still ends the run first when it is smaller than the guard', async () => {
  vi.stubEnv('SC_EXPLORATION_STEPS', '6');
  const a = agent(workspace(), { maxSteps: 4 });
  vi.spyOn(a.provider, 'chatCompletion').mockImplementation(async () => read());
  await a.run('Fix the bug in a.ts');
  assert.equal(a.getStats().budgetExceeded, 'steps');
  assert.equal(a.getStats().toolRunCount, 4);
});

test('a rewrite of an already modified file disarms the guard', async () => {
  vi.stubEnv('SC_EXPLORATION_STEPS', '6');
  const root = workspace(true);
  writeFileSync(join(root, 'a.ts'), 'export const a = 2;\n'); // modified before the run
  const a = agent(root);
  const realRead = readFileTool.execute.bind(readFileTool);
  let reads = 0;
  vi.spyOn(readFileTool, 'execute').mockImplementation(async (args, ctx) => {
    // Same porcelain status and HEAD before and after: only the content differs.
    if (++reads === 3) writeFileSync(join(root, 'a.ts'), 'export const a = 3;\n');
    return realRead(args, ctx);
  });
  let calls = 0;
  vi.spyOn(a.provider, 'chatCompletion').mockImplementation(async () => ++calls <= 12 ? read() : { content: 'No changes are required beyond the rewrite already applied.' });
  const result = await a.run('Fix the bug in a.ts');
  assert.equal(calls, 13);
  assert.equal(steers(result).length, 0);
});

test('a step budget exhausted by the same batch as the grace wins over the exploration stop', async () => {
  vi.stubEnv('SC_EXPLORATION_STEPS', '6'); // steer at 6, stop at 8
  const a = agent(workspace(), { maxSteps: 8 });
  vi.spyOn(a.provider, 'chatCompletion').mockImplementation(async () => read());
  await a.run('Fix the bug in a.ts'); // resolves: no ExplorationBudgetError
  assert.equal(a.getStats().budgetExceeded, 'steps');
  assert.equal(a.getStats().toolRunCount, 8);
});
