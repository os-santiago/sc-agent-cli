import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  MAX_TOTAL_EMPTY_RESPONSES,
  MAX_CONSECUTIVE_EMPTY_RESPONSES,
  EMPTY_RESPONSE_REPROMPT,
  isEmptyModelResponse,
  shouldAbortOnEmpty,
  buildEmptyResponseError,
  buildLivelockError,
  MAX_SELF_HEAL,
  analyzeProseResponse,
  shouldSelfHeal,
  workSettledSinceLastMutation,
  buildSelfHealReprompt,
  DEFAULT_ZERO_MUTATION_REPROMPTS,
  resolveZeroMutationRepromptBudget,
  countWorkspaceMutations,
  shouldRepromptZeroMutation,
  buildZeroMutationReprompt,
  HARMONY_CHANNEL_TAG,
  HARMONY_MESSAGE_TAG,
  MAX_HARMONY_REPROMPTS,
  buildHarmonyReprompt,
  buildHarmonyError,
  DEFAULT_EXPLORATION_STEPS,
  EXPLORATION_STEPS_ENV,
  resolveExplorationThreshold,
  explorationReadFloor,
  explorationGrace,
  countExplorationReads,
  attemptedWorkspaceMutation,
  decideExploration,
  buildExplorationSteer,
  ExplorationBudgetError,
} from './guards.js';
import { classifyError, EXIT_CODES } from '../../utils/exit-codes.js';
import type { ToolUseRecord } from './tool-execution.js';

// --- Empty-response guard ---------------------------------------------------

test('isEmptyModelResponse detects missing content and tool calls', () => {
  assert.equal(isEmptyModelResponse({}), true);
  assert.equal(isEmptyModelResponse({ content: '' }), true);
  assert.equal(isEmptyModelResponse({ content: '   ' }), true);
  assert.equal(isEmptyModelResponse({ content: null, tool_calls: [] }), true);
  assert.equal(isEmptyModelResponse({ content: 'answer' }), false);
  assert.equal(isEmptyModelResponse({ content: '', tool_calls: [{ id: 't1' }] }), false);
});

test('shouldAbortOnEmpty enforces both the consecutive and total thresholds', () => {
  assert.equal(shouldAbortOnEmpty(MAX_TOTAL_EMPTY_RESPONSES - 1, MAX_CONSECUTIVE_EMPTY_RESPONSES - 1), false);
  assert.equal(shouldAbortOnEmpty(MAX_TOTAL_EMPTY_RESPONSES, 1), true);
  assert.equal(shouldAbortOnEmpty(1, MAX_CONSECUTIVE_EMPTY_RESPONSES), true);
});

test('buildEmptyResponseError explains the compatibility guidance', () => {
  const err = buildEmptyResponseError(5, 12);
  assert.match(err.message, /empty response 5 times in 12 iterations/);
  assert.match(err.message, /model compatibility issue/);
  assert.match(err.message, /stream: false/);
});

test('EMPTY_RESPONSE_REPROMPT instructs the model to answer or call a tool', () => {
  assert.match(EMPTY_RESPONSE_REPROMPT, /empty response/);
  assert.match(EMPTY_RESPONSE_REPROMPT, /call a tool/i);
});

// --- Livelock guard ---------------------------------------------------------

test('buildLivelockError embeds the streak size and a trimmed output sample', () => {
  const err = buildLivelockError(3, 9, 'x'.repeat(400));
  assert.match(err.message, /SC_LIVELOCK/);
  assert.match(err.message, /3 consecutive responses/);
  assert.match(err.message, /9 iterations/);
  // Output sample is trimmed to 300 chars inside the quotes
  assert.ok(err.message.includes('"' + 'x'.repeat(300) + '"'));
  assert.ok(!err.message.includes('x'.repeat(301)));
});

// --- Self-heal guard --------------------------------------------------------

test('analyzeProseResponse flags conversational replies without future actions', () => {
  const signals = analyzeProseResponse('Hello! How can I help you today?', { autoApprove: false, hasToolRun: false });
  assert.equal(signals.isConversational, true);
  assert.equal(signals.isShortResponse, true);
  assert.equal(signals.isFutureIntention, false);
});

test('analyzeProseResponse marks future intentions only under autoApprove', () => {
  const content = 'I will now fix the failing test by editing the file.';
  const interactive = analyzeProseResponse(content, { autoApprove: false, hasToolRun: false });
  assert.equal(interactive.isFutureIntention, false);
  const unattended = analyzeProseResponse(content, { autoApprove: true, hasToolRun: false });
  assert.equal(unattended.isFutureIntention, true);
  // Greeting + future action is not "conversational" — the model intends to act
  const mixed = analyzeProseResponse('Hello! I will fix the file now.', { autoApprove: true, hasToolRun: false });
  assert.equal(mixed.isConversational, false);
});

test('analyzeProseResponse detects error indicators and failure phrases', () => {
  const signals = analyzeProseResponse('The build reports: compilation error in main.ts', { autoApprove: false, hasToolRun: true });
  assert.equal(signals.hasErrorIndicators, true);
  assert.equal(signals.hasFailurePhrase, true);
});

test('shouldSelfHeal fires on failure prose but honors suppression and the cap', () => {
  const failing = analyzeProseResponse('The build reports: compilation error in main.ts', { autoApprove: false, hasToolRun: true });
  assert.equal(shouldSelfHeal(failing, { suppressGuards: false, hasToolRun: true, selfHealCount: 0 }), true);
  // Phase-suppressed runs (planner/reviewer) never self-heal
  assert.equal(shouldSelfHeal(failing, { suppressGuards: true, hasToolRun: true, selfHealCount: 0 }), false);
  // Budget cap
  assert.equal(shouldSelfHeal(failing, { suppressGuards: false, hasToolRun: true, selfHealCount: MAX_SELF_HEAL }), false);
  assert.equal(shouldSelfHeal(failing, { suppressGuards: false, hasToolRun: true, selfHealCount: 4, maxSelfHeal: 5 }), true);
  assert.equal(shouldSelfHeal(failing, { suppressGuards: false, hasToolRun: true, selfHealCount: 5, maxSelfHeal: 5 }), false);
});

test('shouldSelfHeal accepts a final summary after completed work', () => {
  const summary = 'Updated kv.Parse so a trailing separator and empty input no longer return an error. '
    + 'A pair without "=" still fails with ErrSyntax. I was unable to run the tests here; I recommend running go test.';
  const signals = analyzeProseResponse(summary, { autoApprove: true, hasToolRun: true });
  assert.equal(shouldSelfHeal(signals, { suppressGuards: false, hasToolRun: true, selfHealCount: 0 }), true);
  assert.equal(shouldSelfHeal(signals, { suppressGuards: false, hasToolRun: true, selfHealCount: 0, completedWork: true }), false);
  const plan = analyzeProseResponse('The parser change is next. I will update kv.go and add the missing error tests now.', { autoApprove: true, hasToolRun: true });
  assert.equal(shouldSelfHeal(plan, { suppressGuards: false, hasToolRun: true, selfHealCount: 0, completedWork: true }), true);
});

test('workSettledSinceLastMutation needs a mutation with no failure after it', () => {
  const edit = { name: 'edit_file', success: true, args: { path: 'kv.go', patch: 'x' } };
  const read = { name: 'read_file', success: true, args: { path: 'kv.go' } };
  const failedShell = { name: 'run_shell', success: false, args: { command: 'go test ./...' } };
  assert.equal(workSettledSinceLastMutation([]), false);
  assert.equal(workSettledSinceLastMutation([read]), false);
  assert.equal(workSettledSinceLastMutation([read, edit, read]), true);
  assert.equal(workSettledSinceLastMutation([edit, failedShell, read]), false);
  assert.equal(workSettledSinceLastMutation([failedShell, edit]), true);
});

test('shouldSelfHeal skips purely conversational/short responses', () => {
  const chat = analyzeProseResponse('Hi! Nice to meet you.', { autoApprove: false, hasToolRun: false });
  assert.equal(shouldSelfHeal(chat, { suppressGuards: false, hasToolRun: false, selfHealCount: 0 }), false);
});

test('buildSelfHealReprompt lists failed tools and pushes a different approach', () => {
  const toolsUsed: ToolUseRecord[] = [
    { name: 'run_shell', success: false, error: 'exit 127: command not found' },
    { name: 'read_file', success: true },
  ];
  const prompt = buildSelfHealReprompt({
    selfHealCount: 2,
    iteration: 7,
    toolsUsed,
    autoApprove: false,
    isFutureIntention: false,
    isDeferring: false,
  });
  assert.match(prompt, /\[SELF-HEAL 2\/10 — iteration 7\]/);
  assert.match(prompt, /run_shell/);
  assert.match(prompt, /DIFFERENT approach/);
});

test('buildSelfHealReprompt under autoApprove demands execution, not narration', () => {
  const prompt = buildSelfHealReprompt({
    selfHealCount: 1,
    iteration: 3,
    toolsUsed: [],
    autoApprove: true,
    isFutureIntention: true,
    isDeferring: false,
  });
  assert.match(prompt, /did not execute any tools/);
  assert.match(prompt, /auto-approve mode/);
});

// --- Zero-mutation completion guard -----------------------------------------

test('resolveZeroMutationRepromptBudget parses env or falls back to the default', () => {
  assert.equal(resolveZeroMutationRepromptBudget({}), DEFAULT_ZERO_MUTATION_REPROMPTS);
  assert.equal(resolveZeroMutationRepromptBudget({ SC_ZERO_MUTATION_REPROMPTS: '7' }), 7);
  assert.equal(resolveZeroMutationRepromptBudget({ SC_ZERO_MUTATION_REPROMPTS: 'abc' }), DEFAULT_ZERO_MUTATION_REPROMPTS);
  assert.equal(resolveZeroMutationRepromptBudget({ SC_ZERO_MUTATION_REPROMPTS: '0' }), 0);
  assert.equal(resolveZeroMutationRepromptBudget({ SC_ZERO_MUTATION_REPROMPTS: '-3' }), 0);
});

test('countWorkspaceMutations counts successful workspace-mutating calls only', () => {
  const toolsUsed: ToolUseRecord[] = [
    { name: 'write_file', success: true, args: { path: 'a.ts', content: 'x' } },
    { name: 'write_file', success: false, args: { path: 'b.ts' }, error: 'denied' },
    { name: 'memory_write', success: true, args: { key: 'k', content: 'v' } },
    { name: 'read_file', success: true, args: { path: 'a.ts' } },
    { name: 'run_shell', success: true, args: { command: 'mkdir out' } },
  ];
  // write_file (ok) + run_shell mkdir (ok) = 2; failed write, memory_write
  // and read-only calls do not count.
  assert.equal(countWorkspaceMutations(toolsUsed), 2);
});

test('shouldRepromptZeroMutation requires unattended run, mutation intent, and no mutations', () => {
  const base = {
    suppressGuards: false,
    unattendedRun: true,
    repromptsUsed: 0,
    repromptBudget: 2,
    mutatingCalls: 0,
    userMessage: 'fix the bug in src/main.ts',
    content: 'I would fix it by editing the file.',
    worktreeChanged: false,
  };
  assert.equal(shouldRepromptZeroMutation(base), true);
  // Interactive sessions never hit this guard
  assert.equal(shouldRepromptZeroMutation({ ...base, unattendedRun: false }), false);
  // Phase-suppressed
  assert.equal(shouldRepromptZeroMutation({ ...base, suppressGuards: true }), false);
  // Budget exhausted
  assert.equal(shouldRepromptZeroMutation({ ...base, repromptsUsed: 2 }), false);
  // A mutating tool already ran
  assert.equal(shouldRepromptZeroMutation({ ...base, mutatingCalls: 1 }), false);
  // Read-only prompt
  assert.equal(shouldRepromptZeroMutation({ ...base, userMessage: 'explain what src/main.ts does' }), false);
  // Explicit no-changes verdict honored
  assert.equal(shouldRepromptZeroMutation({ ...base, content: 'No changes are required — the fix is already applied.' }), false);
  // Worktree changed through an unclassified path (e.g. shell heredoc write)
  assert.equal(shouldRepromptZeroMutation({ ...base, worktreeChanged: true }), false);
});

test('buildZeroMutationReprompt embeds the counter and the execute-dont-narrate rule', () => {
  const prompt = buildZeroMutationReprompt(1, 2, 8);
  assert.match(prompt, /\[ZERO-MUTATION 1\/2 — iteration 8\]/);
  assert.match(prompt, /ZERO workspace changes/);
  assert.match(prompt, /Do NOT describe or paste the fix in prose/);
});

// --- Harmony-format recovery ------------------------------------------------

test('harmony tag constants resolve to the real markup tokens', () => {
  // Tags are spelled via concatenation so the literal markup never appears
  // in source (it gets stripped by some toolchains).
  assert.equal(HARMONY_CHANNEL_TAG, '<' + '|channel|>');
  assert.equal(HARMONY_MESSAGE_TAG, '<' + '|message|>');
});

test('buildHarmonyReprompt names the malformed markup and the retry counter', () => {
  const prompt = buildHarmonyReprompt(2);
  assert.match(prompt, new RegExp(`\\[MALFORMED TOOL CALL 2/${MAX_HARMONY_REPROMPTS}\\]`));
  assert.ok(prompt.includes(HARMONY_CHANNEL_TAG));
  assert.ok(prompt.includes(HARMONY_MESSAGE_TAG));
});

test('buildHarmonyError explains the provider format incompatibility', () => {
  const err = buildHarmonyError(3);
  assert.match(err.message, /Harmony markup tool calls inside content 3 times/);
  assert.match(err.message, /format incompatibility/);
  assert.match(err.message, /stream: false/);
});
// --- Exploration guard (ai-sdlc#1845) ---------------------------------------


const reads = (n: number): ToolUseRecord[] => Array.from({ length: n }, (_, i) => ({ name: 'read_file', success: true, args: { path: `f${i}.ts` } }));
const shells = (n: number): ToolUseRecord[] => Array.from({ length: n }, () => ({ name: 'run_shell', success: true, args: { command: 'ls' } }));

test('resolveExplorationThreshold: default, override, 0 disables, invalid falls back, negative clamps', () => {
  assert.equal(DEFAULT_EXPLORATION_STEPS, 24);
  assert.equal(EXPLORATION_STEPS_ENV, 'SC_EXPLORATION_STEPS');
  assert.equal(resolveExplorationThreshold({}), 24);
  assert.equal(resolveExplorationThreshold({ SC_EXPLORATION_STEPS: '30' }), 30);
  assert.equal(resolveExplorationThreshold({ SC_EXPLORATION_STEPS: '0' }), 0);
  assert.equal(resolveExplorationThreshold({ SC_EXPLORATION_STEPS: 'many' }), 24);
  assert.equal(resolveExplorationThreshold({ SC_EXPLORATION_STEPS: '-4' }), 0);
  // Only a whole integer is read: a numeric prefix never disables or shifts the guard.
  for (const bad of ['0abc', '0.5', '1e2', '24abc', '', ' ']) {
    assert.equal(resolveExplorationThreshold({ SC_EXPLORATION_STEPS: bad }), 24, bad);
  }
  assert.equal(resolveExplorationThreshold({ SC_EXPLORATION_STEPS: ' 30 ' }), 30);
});

test('exploration read floor is two thirds of the steps and grace a third (at least 1) of the threshold', () => {
  assert.equal(explorationReadFloor(24), 16);
  assert.equal(explorationReadFloor(10), 7);
  assert.equal(explorationGrace(24), 8);
  assert.equal(explorationGrace(10), 4);
  assert.equal(explorationGrace(1), 1);
});

test('countExplorationReads counts only read-class tools', () => {
  const used: ToolUseRecord[] = [
    { name: 'read_file', success: true }, { name: 'list_dir', success: true }, { name: 'search_text', success: true },
    { name: 'code_query', success: true }, { name: 'repo_probe', success: true }, { name: 'run_shell', success: true, args: { command: 'ls' } },
    { name: 'git', success: true, args: { operation: 'status' } }, { name: 'read_file', success: false },
  ];
  assert.equal(countExplorationReads(used), 6);
});

test('attemptedWorkspaceMutation counts failed and refused writes but not memory_write', () => {
  assert.equal(attemptedWorkspaceMutation(reads(3)), false);
  assert.equal(attemptedWorkspaceMutation([...reads(3), { name: 'edit_file', success: false, error: 'old text not found', args: { path: 'a' } }]), true);
  assert.equal(attemptedWorkspaceMutation([{ name: 'memory_write', success: true, args: { key: 'k' } }]), false);
  assert.equal(attemptedWorkspaceMutation([{ name: 'run_shell', success: true, args: { command: "sed -i 's/a/b/' x.ts" } }]), true);
});

test('decideExploration steers exactly at the threshold with enough reads', () => {
  const base = { enabled: true, threshold: 24, steeredAtStep: null };
  assert.equal(decideExploration({ ...base, toolsUsed: reads(23) }), 'none');
  assert.equal(decideExploration({ ...base, toolsUsed: reads(24) }), 'steer');
  // 16 reads + 8 shell steps: the floor holds; 15 reads + 9 shell steps: not exploration.
  assert.equal(decideExploration({ ...base, toolsUsed: [...reads(16), ...shells(8)] }), 'steer');
  assert.equal(decideExploration({ ...base, toolsUsed: [...reads(15), ...shells(9)] }), 'none');
  // Two thirds of the steps actually run, not of the threshold.
  assert.equal(decideExploration({ ...base, toolsUsed: [...reads(16), ...shells(30)] }), 'none');
  assert.equal(decideExploration({ ...base, toolsUsed: [...reads(30), ...shells(16)] }), 'none');
  assert.equal(decideExploration({ ...base, toolsUsed: [...reads(31), ...shells(15)] }), 'steer');
});

test('decideExploration stops only after the grace following the steer', () => {
  const base = { enabled: true, threshold: 24, steeredAtStep: 24 };
  assert.equal(decideExploration({ ...base, toolsUsed: reads(31) }), 'none');
  assert.equal(decideExploration({ ...base, toolsUsed: reads(32) }), 'stop');
  // After the steer, the read floor no longer matters: no change is what counts.
  assert.equal(decideExploration({ ...base, toolsUsed: [...reads(24), ...shells(8)] }), 'stop');
});

test('decideExploration is off when disabled, at threshold 0, or after any mutating attempt', () => {
  assert.equal(decideExploration({ enabled: false, threshold: 24, steeredAtStep: null, toolsUsed: reads(40) }), 'none');
  assert.equal(decideExploration({ enabled: true, threshold: 0, steeredAtStep: null, toolsUsed: reads(40) }), 'none');
  const edited: ToolUseRecord[] = [{ name: 'write_file', success: true, args: { path: 'a', content: 'x' } }, ...reads(40)];
  assert.equal(decideExploration({ enabled: true, threshold: 24, steeredAtStep: null, toolsUsed: edited }), 'none');
  assert.equal(decideExploration({ enabled: true, threshold: 24, steeredAtStep: 24, toolsUsed: edited }), 'none');
});

test('buildExplorationSteer names the counts, the two ways out and the stop', () => {
  const steer = buildExplorationSteer(24, 20, 8);
  assert.match(steer, /^\n\n\[EXPLORATION — 24 tool steps, 20 reads, 0 changes\]/);
  assert.match(steer, /Make the change now with edit_file or write_file/);
  assert.match(steer, /no changes are required/);
  assert.match(steer, /next 8 tool steps/);
  assert.match(steer, /exploration budget/);
});

test('ExplorationBudgetError is a loop abort (exit 23) by declaration and by marker', () => {
  const err = new ExplorationBudgetError(32, 28);
  assert.match(err.message, /^\[SC_EXPLORATION_BUDGET\] Model used 32 tool steps \(28 reads\)/);
  assert.equal(err.exitCode, EXIT_CODES.LOOP_ABORT);
  assert.equal(classifyError(err), EXIT_CODES.LOOP_ABORT);
  // A wrapper that keeps only the message still maps to 23.
  assert.equal(classifyError(new Error(err.message)), EXIT_CODES.LOOP_ABORT);
});
