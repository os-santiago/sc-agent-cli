// Exploration guard loop tests (ai-sdlc#1845): with SC_EXPLORATION_TURNS set,
// a read-only loop in an unattended, mutation-scoped run is steered once and
// then stopped with [SC_EXPLORATION_BUDGET] (exit 23) instead of burning the
// step budget. Off by default.
import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from './agent.js';
import { ExplorationBudgetError } from './agent/guards.js';
import { phasePolicy, resolveRole } from './roles.js';
import { readFileTool } from '../tools/read-file.js';
import { writeFileTool } from '../tools/write-file.js';
import { classifyError, EXIT_CODES } from '../utils/exit-codes.js';
import { ignoredScan, IGNORED_SCAN_LIMIT } from '../utils/mutation-detector.js';
import type { Message } from './types.js';

const directories: string[] = [];
afterEach(() => {
  ignoredScan.limit = IGNORED_SCAN_LIMIT;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const p of directories.splice(0)) rmSync(p, { recursive: true, force: true });
});

/** A committed git workspace (the guard needs a worktree it can watch). */
function workspace(git = true, commit = true): string {
  const root = mkdtempSync(join(tmpdir(), 'exploration-'));
  directories.push(root);
  writeFileSync(join(root, 'a.ts'), 'export const a = 1;\n');
  if (git) {
    const run = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
    run('init', '-q');
    if (commit) {
      run('-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.');
      run('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base');
    }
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
/** One model turn with n parallel read_file calls. */
const read = (n = 1) => ({ content: '', tool_calls: Array.from({ length: n }, () => ({ id: `r${id++}`, type: 'function' as const, function: { name: 'read_file', arguments: '{"path":"a.ts"}' } })) });
const write = () => ({ content: '', tool_calls: [{ id: `w${id++}`, type: 'function' as const, function: { name: 'write_file', arguments: '{"path":"a.ts","content":"x"}' } }] });

const steers = (messages: Message[]) => messages.filter(m => m.content.includes('[EXPLORATION —'));

/** Reads for `turns` turns, applying `effect(n)` on the n-th read call, then answers `finalText`. */
async function readLoop(a: Agent, turns: number, effect?: (readNumber: number) => void, finalText = 'No changes are required.') {
  vi.restoreAllMocks(); // a second spy would wrap the first and recurse
  const realRead = readFileTool.execute.bind(readFileTool);
  let reads = 0;
  vi.spyOn(readFileTool, 'execute').mockImplementation(async (args, ctx) => {
    effect?.(++reads);
    return realRead(args, ctx);
  });
  let calls = 0;
  vi.spyOn(a.provider, 'chatCompletion').mockImplementation(async () => ++calls <= turns ? read() : { content: finalText });
  const result = await a.run('Fix the bug in a.ts');
  return { result, calls };
}

test('a read-only loop is steered once at the threshold and stopped after the grace, exit 23', async () => {
  vi.stubEnv('SC_EXPLORATION_TURNS', '6'); // grace 2 turns
  const auditLog = join(workspace(false), 'audit.jsonl');
  const a = agent(workspace(), { auditLog });
  const sent: Message[][] = [];
  vi.spyOn(a.provider, 'chatCompletion').mockImplementation(async (options) => {
    sent.push(options.messages.map(m => ({ ...m })));
    return read();
  });
  const err = await a.run('Fix the bug in a.ts').then(() => null, (e: unknown) => e);
  assert.ok(err instanceof ExplorationBudgetError, String(err));
  assert.equal(classifyError(err), EXIT_CODES.LOOP_ABORT);
  assert.match((err as Error).message, /Model used 8 tool turns \(8 reads\)/);
  assert.equal(a.getStats().toolRunCount, 8);
  // Turns 1-6, steer after the 6th: the 7th call is the first to see it, on
  // the last tool message, and it is never repeated.
  assert.equal(sent.length, 8);
  assert.equal(steers(sent[5]).length, 0);
  const seen = steers(sent[6]);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].role, 'tool');
  assert.equal(sent[6].at(-1)!.role, 'tool');
  assert.match(sent[6].at(-1)!.content, /\[EXPLORATION — 6 tool turns, 6 reads, 0 changes\]/);
  assert.equal(steers(sent[7]).length, 1);
  const guard = readFileSync(auditLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(e => e.type === 'guard');
  assert.deepEqual(guard.map(e => [e.guard, e.action, e.turns, e.reads]), [['exploration', 'steer', 6, 6], ['exploration', 'stop', 8, 8]]);
  assert.ok(guard.every(e => !('name' in e)), 'a guard event carries no tool name, so trace parsers skip it');
});

test('parallel reads count as one turn: 8 reads per turn are not stopped sooner', async () => {
  vi.stubEnv('SC_EXPLORATION_TURNS', '6');
  const a = agent(workspace());
  let calls = 0;
  vi.spyOn(a.provider, 'chatCompletion').mockImplementation(async () => ++calls <= 5 ? read(8) : { content: 'No changes are required.' });
  const result = await a.run('Fix the bug in a.ts');
  assert.equal(calls, 6);
  assert.equal(a.getStats().toolRunCount, 40);
  assert.equal(steers(result).length, 0);
});

test('the guard is off by default (SC_EXPLORATION_TURNS unset) and at 0', async () => {
  for (const value of [undefined, '0']) {
    vi.stubEnv('SC_EXPLORATION_TURNS', value); // undefined removes a developer's own setting
    const { result, calls } = await readLoop(agent(workspace()), 30);
    assert.equal(calls, 31, String(value));
    assert.equal(steers(result).length, 0, String(value));
  }
});

test('an edit after the steer ends the guard and the run completes normally', async () => {
  vi.stubEnv('SC_EXPLORATION_TURNS', '6');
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
  vi.stubEnv('SC_EXPLORATION_TURNS', '6');
  const { result, calls } = await readLoop(agent(workspace()), 6, undefined, 'No changes are required: a.ts line 1 already exports the value.');
  assert.equal(calls, 7);
  assert.equal(steers(result).length, 1);
});

test('the guard stays off for read-only prompts, interactive runs and prose phases', async () => {
  vi.stubEnv('SC_EXPLORATION_TURNS', '6');
  const cases: Array<[string, Agent, string]> = [
    ['read-only prompt', agent(workspace()), 'Tell me the exports of a.ts.'], // neither heuristic: no mutation intent
    ['interactive', agent(workspace(), { autoApprove: false }), 'Fix the bug in a.ts'],
  ];
  for (const [name, a, prompt] of cases) {
    let calls = 0;
    vi.spyOn(a.provider, 'chatCompletion').mockImplementation(async () => ++calls <= 12 ? read() : { content: 'No changes are required.' });
    const result = await a.run(prompt);
    assert.equal(calls, 13, name);
    assert.equal(steers(result).length, 0, name);
  }
  const reviewer = agent(workspace());
  let calls = 0;
  vi.spyOn(reviewer.provider, 'chatCompletion').mockImplementation(async () => ++calls <= 12 ? read() : { content: 'Reviewed.\nVERDICT: approve' });
  const reviewed = await reviewer.run('Fix the bug in a.ts', [], undefined, { routing: resolveRole(reviewer.options.config, 'reviewer'), ...phasePolicy('reviewer') });
  assert.equal(steers(reviewed).length, 0);
});

test('fail safe: no git worktree to watch, or one that becomes unreadable, keeps the guard off', async () => {
  vi.stubEnv('SC_EXPLORATION_TURNS', '6');
  const plain = await readLoop(agent(workspace(false)), 12);
  assert.equal(plain.calls, 13);
  assert.equal(steers(plain.result).length, 0);
  vi.restoreAllMocks();
  const root = workspace();
  const broken = await readLoop(agent(root), 12, n => { if (n === 3) rmSync(join(root, '.git'), { recursive: true, force: true }); });
  assert.equal(broken.calls, 13);
  assert.equal(steers(broken.result).length, 0);
});

test('a worktree change the classifier missed disarms the guard for good, even if reverted before the threshold', async () => {
  vi.stubEnv('SC_EXPLORATION_TURNS', '6');
  const root = workspace();
  const { result, calls } = await readLoop(agent(root), 12, n => {
    if (n === 3) writeFileSync(join(root, 'b.ts'), 'export const b = 2;\n');
    if (n === 5) rmSync(join(root, 'b.ts'));
  }, 'No changes are required: the reverted file was a scratch copy.');
  assert.equal(calls, 13);
  assert.equal(steers(result).length, 0);
});

test('a change during the grace disarms the guard: no stop', async () => {
  vi.stubEnv('SC_EXPLORATION_TURNS', '6');
  const root = workspace();
  const { result, calls } = await readLoop(agent(root), 12, n => { if (n === 7) writeFileSync(join(root, 'b.ts'), 'export const b = 2;\n'); }, 'The change is in place.');
  assert.equal(calls, 13);
  assert.equal(steers(result).length, 1);
});

test('a rewrite of an already modified file disarms the guard', async () => {
  vi.stubEnv('SC_EXPLORATION_TURNS', '6');
  const root = workspace();
  writeFileSync(join(root, 'a.ts'), 'export const a = 2;\n'); // modified before the run
  const { result, calls } = await readLoop(agent(root), 12, n => { if (n === 3) writeFileSync(join(root, 'a.ts'), 'export const a = 3;\n'); },
    'No changes are required beyond the rewrite already applied.');
  assert.equal(calls, 13);
  assert.equal(steers(result).length, 0);
});

test('a rewrite of an already untracked file disarms the guard', async () => {
  vi.stubEnv('SC_EXPLORATION_TURNS', '6');
  const root = workspace();
  writeFileSync(join(root, 'notes.txt'), 'draft\n'); // untracked before the run
  const { result, calls } = await readLoop(agent(root), 12, n => { if (n === 3) writeFileSync(join(root, 'notes.txt'), 'draft, longer now\n'); },
    'No changes are required beyond the notes already written.');
  assert.equal(calls, 13);
  assert.equal(steers(result).length, 0);
});

test('a budget exhausted by the same turn as the grace wins over the exploration stop', async () => {
  vi.stubEnv('SC_EXPLORATION_TURNS', '6'); // steer after turn 6, stop after turn 8
  const s = agent(workspace(), { maxSteps: 8 });
  vi.spyOn(s.provider, 'chatCompletion').mockImplementation(async () => read());
  await s.run('Fix the bug in a.ts');
  assert.equal(s.getStats().budgetExceeded, 'steps');
  assert.equal(s.getStats().toolRunCount, 8);
  vi.restoreAllMocks();
  // seconds and tokens: the 8th model call exhausts them.
  for (const dimension of ['seconds', 'tokens'] as const) {
    const a = agent(workspace());
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    if (dimension === 'seconds') a.options.maxSeconds = 600; else a.options.maxTotalTokens = 1_000_000_000;
    let calls = 0;
    vi.spyOn(a.provider, 'chatCompletion').mockImplementation(async () => {
      if (++calls === 8) { if (dimension === 'seconds') now += 601_000; else a.tokenTracker.addInput(1_000_000_001); }
      return read();
    });
    await a.run('Fix the bug in a.ts'); // resolves: no ExplorationBudgetError
    assert.equal(a.getStats().budgetExceeded, dimension, dimension);
    assert.equal(calls, 8, dimension);
    vi.restoreAllMocks();
  }
});

test('an audit log inside the worktree is not progress: the loop is still steered and stopped', async () => {
  vi.stubEnv('SC_EXPLORATION_TURNS', '6');
  const root = workspace();
  const auditLog = join(root, 'audit.jsonl'); // untracked, not ignored
  const a = agent(root, { auditLog });
  vi.spyOn(a.provider, 'chatCompletion').mockImplementation(async () => read());
  const err = await a.run('Fix the bug in a.ts').then(() => null, (e: unknown) => e);
  assert.ok(err instanceof ExplorationBudgetError, String(err));
  const guard = readFileSync(auditLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(e => e.type === 'guard');
  assert.deepEqual(guard.map(e => e.action), ['steer', 'stop']);
});

test('an explicitly read-only request keeps the guard off even when it mentions a fix', async () => {
  vi.stubEnv('SC_EXPLORATION_TURNS', '6');
  for (const prompt of ['Explain how to fix the bug in a.ts.', 'Fix-level analysis only: find the bug in a.ts. Do not modify any files.']) {
    const a = agent(workspace());
    let calls = 0;
    vi.spyOn(a.provider, 'chatCompletion').mockImplementation(async () => ++calls <= 12 ? read() : { content: 'No changes are required: the bug is on line 1.' });
    const result = await a.run(prompt);
    assert.equal(calls, 13, prompt);
    assert.equal(steers(result).length, 0, prompt);
    vi.restoreAllMocks();
  }
});

test('the ai-sdlc generation prompt arms the guard: its read-only toolchain sentence is not a read-only request (#664)', async () => {
  vi.stubEnv('SC_EXPLORATION_TURNS', '6');
  // ai-sdlc toolchainGuidance, rendered verbatim (see guards.test.ts).
  const guidance = readFileSync(new URL('../../test/fixtures/ai-sdlc/toolchain-guidance.txt', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const a = agent(workspace());
  vi.spyOn(a.provider, 'chatCompletion').mockImplementation(async () => read());
  const err = await a.run(`Fix issue #12: the bug in a.ts.\n\n${guidance}`).then(() => null, (e: unknown) => e);
  assert.ok(err instanceof ExplorationBudgetError, String(err));
  assert.equal(classifyError(err), EXIT_CODES.LOOP_ABORT);
});

test('a read-only request in the D4 phrasings keeps the guard off (#664)', async () => {
  vi.stubEnv('SC_EXPLORATION_TURNS', '6');
  for (const prompt of ['Fix-level analysis of a.ts. You must not modify files.', 'Fix-level review of a.ts; leave the code unchanged.']) {
    const a = agent(workspace());
    let calls = 0;
    vi.spyOn(a.provider, 'chatCompletion').mockImplementation(async () => ++calls <= 12 ? read() : { content: 'No changes are required: the bug is on line 1.' });
    const result = await a.run(prompt);
    assert.equal(calls, 13, prompt);
    assert.equal(steers(result).length, 0, prompt);
    vi.restoreAllMocks();
  }
});

test('fail safe: a repository without a commit keeps the guard off', async () => {
  vi.stubEnv('SC_EXPLORATION_TURNS', '6');
  const { result, calls } = await readLoop(agent(workspace(true, false)), 12);
  assert.equal(calls, 13);
  assert.equal(steers(result).length, 0);
});

test('a write to a file git ignores disarms the guard (before the steer, or during the grace)', async () => {
  vi.stubEnv('SC_EXPLORATION_TURNS', '6');
  for (const at of [3, 7]) {
    const root = workspace();
    writeFileSync(join(root, '.gitignore'), 'dist/\n');
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.gitignore'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'ignore'], { cwd: root, stdio: 'ignore' });
    mkdirSync(join(root, 'dist'));
    writeFileSync(join(root, 'dist', 'old.js'), 'old\n');
    const { result, calls } = await readLoop(agent(root), 12, n => { if (n === at) writeFileSync(join(root, 'dist', 'old.js'), 'new\n'); },
      'No changes are required beyond the build output.');
    assert.equal(calls, 13, String(at));
    assert.equal(steers(result).length, at === 3 ? 0 : 1, String(at));
    vi.restoreAllMocks();
  }
});

test('a rewrite of an untracked file with a non-ASCII name disarms the guard', async () => {
  vi.stubEnv('SC_EXPLORATION_TURNS', '6');
  const root = workspace();
  writeFileSync(join(root, 'notas-é.txt'), 'borrador\n');
  const { result, calls } = await readLoop(agent(root), 12, n => { if (n === 3) writeFileSync(join(root, 'notas-é.txt'), 'borrador más largo\n'); },
    'No changes are required beyond the notes already written.');
  assert.equal(calls, 13);
  assert.equal(steers(result).length, 0);
});

test('fail safe: a worktree that is unreadable for one turn stays disarmed after it comes back', async () => {
  vi.stubEnv('SC_EXPLORATION_TURNS', '6');
  const root = workspace();
  let head = '';
  const { result, calls } = await readLoop(agent(root), 12, n => {
    // In place, so the root directory itself does not change.
    if (n === 3) { head = readFileSync(join(root, '.git', 'HEAD'), 'utf8'); writeFileSync(join(root, '.git', 'HEAD'), 'garbage\n'); }
    if (n === 4) writeFileSync(join(root, '.git', 'HEAD'), head);
  });
  assert.equal(calls, 13);
  assert.equal(steers(result).length, 0);
});

test('fail safe: an ignored-path walk that cannot finish disarms the guard', async () => {
  vi.stubEnv('SC_EXPLORATION_TURNS', '6');
  const root = workspace();
  writeFileSync(join(root, '.gitignore'), 'dist/\n');
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.gitignore'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'ignore'], { cwd: root, stdio: 'ignore' });
  mkdirSync(join(root, 'dist'));
  for (const f of ['a.js', 'b.js', 'c.js']) writeFileSync(join(root, 'dist', f), 'old\n');
  ignoredScan.limit = 2; // the walk gives up: unknown
  const { result, calls } = await readLoop(agent(root), 12);
  assert.equal(calls, 13);
  assert.equal(steers(result).length, 0);
});

test('an audit log created inside an ignored directory during the run is not progress', async () => {
  vi.stubEnv('SC_EXPLORATION_TURNS', '6');
  const root = workspace();
  writeFileSync(join(root, '.gitignore'), 'logs/\n');
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.gitignore'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'ignore'], { cwd: root, stdio: 'ignore' });
  mkdirSync(join(root, 'logs'));
  writeFileSync(join(root, 'logs', 'other.txt'), 'x\n'); // logs/ holds an ignored entry
  const auditLog = join(root, 'logs', 'audit.jsonl'); // not created yet
  const a = agent(root, { auditLog });
  vi.spyOn(a.provider, 'chatCompletion').mockImplementation(async () => read());
  const err = await a.run('Fix the bug in a.ts').then(() => null, (e: unknown) => e);
  assert.ok(err instanceof ExplorationBudgetError, String(err));
});

test('removing an ignored file that git then stops listing disarms the guard', async () => {
  vi.stubEnv('SC_EXPLORATION_TURNS', '6');
  const root = workspace();
  writeFileSync(join(root, '.gitignore'), '*.log\n');
  mkdirSync(join(root, 'sub'));
  writeFileSync(join(root, 'sub', 'keep.ts'), 'k\n');
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'more'], { cwd: root, stdio: 'ignore' });
  writeFileSync(join(root, 'sub', 'x.log'), 'x\n');
  const { result, calls } = await readLoop(agent(root), 12, n => { if (n === 3) rmSync(join(root, 'sub', 'x.log')); },
    'No changes are required beyond the cleanup.');
  assert.equal(calls, 13);
  assert.equal(steers(result).length, 0);
});

test('an ignored file created and removed at the root before the threshold disarms the guard', async () => {
  vi.stubEnv('SC_EXPLORATION_TURNS', '6');
  const root = workspace();
  writeFileSync(join(root, '.gitignore'), '*.log\n');
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.gitignore'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'logs'], { cwd: root, stdio: 'ignore' });
  const { result, calls } = await readLoop(agent(root), 12, n => {
    if (n === 3) writeFileSync(join(root, 'tmp.log'), 'x\n');
    if (n === 4) rmSync(join(root, 'tmp.log'));
  }, 'No changes are required beyond the scratch log.');
  assert.equal(calls, 13);
  assert.equal(steers(result).length, 0);
});
