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
  DEFAULT_EXPLORATION_TURNS,
  EXPLORATION_TURNS_ENV,
  EXPLORATION_READ_TOOLS,
  resolveExplorationThreshold,
  explorationReadFloor,
  explorationGrace,
  countExplorationReads,
  attemptedWorkspaceMutation,
  decideExploration,
  buildExplorationSteer,
  ExplorationBudgetError,
  requestsReadOnly,
} from './guards.js';
import { readFileSync } from 'node:fs';
import { classifyError, EXIT_CODES } from '../../utils/exit-codes.js';
import { expectsWorkspaceMutation } from '../../utils/mutation-detector.js';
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

test('resolveExplorationThreshold: off by default and on malformed values, whole integers only', () => {
  assert.equal(DEFAULT_EXPLORATION_TURNS, 0);
  assert.equal(EXPLORATION_TURNS_ENV, 'SC_EXPLORATION_TURNS');
  assert.equal(resolveExplorationThreshold({}), 0);
  assert.equal(resolveExplorationThreshold({ SC_EXPLORATION_TURNS: '16' }), 16);
  assert.equal(resolveExplorationThreshold({ SC_EXPLORATION_TURNS: ' 30 ' }), 30);
  assert.equal(resolveExplorationThreshold({ SC_EXPLORATION_TURNS: '0' }), 0);
  assert.equal(resolveExplorationThreshold({ SC_EXPLORATION_TURNS: '-4' }), 0);
  for (const bad of ['many', '0abc', '0.5', '1e2', '24abc', '', ' ']) {
    assert.equal(resolveExplorationThreshold({ SC_EXPLORATION_TURNS: bad }), 0, bad);
  }
});

test('exploration read floor is two thirds of the calls and grace a third (at least 1) of the threshold', () => {
  assert.equal(explorationReadFloor(24), 16);
  assert.equal(explorationReadFloor(10), 7);
  assert.equal(explorationGrace(24), 8);
  assert.equal(explorationGrace(10), 4);
  assert.equal(explorationGrace(1), 1);
});

test('read classes match the ai-sdlc trace read classes (repo_probe is not a read)', () => {
  assert.deepEqual([...EXPLORATION_READ_TOOLS].sort(), ['code_query', 'list_dir', 'read_file', 'search_text']);
  const used: ToolUseRecord[] = [
    { name: 'read_file', success: true }, { name: 'list_dir', success: true }, { name: 'search_text', success: true },
    { name: 'code_query', success: true }, { name: 'repo_probe', success: true }, { name: 'run_shell', success: true, args: { command: 'ls' } },
    { name: 'git', success: true, args: { operation: 'status' } }, { name: 'read_file', success: false },
  ];
  assert.equal(countExplorationReads(used), 5);
});

test('attemptedWorkspaceMutation counts failed and refused writes but not memory_write', () => {
  assert.equal(attemptedWorkspaceMutation(reads(3)), false);
  assert.equal(attemptedWorkspaceMutation([...reads(3), { name: 'edit_file', success: false, error: 'old text not found', args: { path: 'a' } }]), true);
  assert.equal(attemptedWorkspaceMutation([{ name: 'memory_write', success: true, args: { key: 'k' } }]), false);
  assert.equal(attemptedWorkspaceMutation([{ name: 'run_shell', success: true, args: { command: "sed -i 's/a/b/' x.ts" } }]), true);
});

test('decideExploration counts tool-calling turns, not tool calls', () => {
  const base = { enabled: true, threshold: 6, steeredAtTurn: null };
  // 8 parallel reads per turn: 40 calls in 5 turns is still below the threshold.
  assert.equal(decideExploration({ ...base, turns: 5, toolsUsed: reads(40) }), 'none');
  assert.equal(decideExploration({ ...base, turns: 6, toolsUsed: reads(48) }), 'steer');
  // Two thirds of the calls run: 16/24 steers, 15/24 not, 16/46 not, 31/46 steers.
  assert.equal(decideExploration({ ...base, turns: 6, toolsUsed: [...reads(16), ...shells(8)] }), 'steer');
  assert.equal(decideExploration({ ...base, turns: 6, toolsUsed: [...reads(15), ...shells(9)] }), 'none');
  assert.equal(decideExploration({ ...base, turns: 6, toolsUsed: [...reads(16), ...shells(30)] }), 'none');
  assert.equal(decideExploration({ ...base, turns: 6, toolsUsed: [...reads(31), ...shells(15)] }), 'steer');
});

test('decideExploration stops only after the grace in turns following the steer', () => {
  const base = { enabled: true, threshold: 6, steeredAtTurn: 6 };
  assert.equal(decideExploration({ ...base, turns: 7, toolsUsed: reads(60) }), 'none');
  assert.equal(decideExploration({ ...base, turns: 8, toolsUsed: reads(60) }), 'stop');
  // After the steer, the read share no longer matters: no change is what counts.
  assert.equal(decideExploration({ ...base, turns: 8, toolsUsed: [...reads(6), ...shells(8)] }), 'stop');
});

test('decideExploration is off when disabled, at threshold 0, or after any mutating attempt', () => {
  assert.equal(decideExploration({ enabled: false, threshold: 6, turns: 40, steeredAtTurn: null, toolsUsed: reads(40) }), 'none');
  assert.equal(decideExploration({ enabled: true, threshold: 0, turns: 40, steeredAtTurn: null, toolsUsed: reads(40) }), 'none');
  const edited: ToolUseRecord[] = [{ name: 'write_file', success: true, args: { path: 'a', content: 'x' } }, ...reads(40)];
  assert.equal(decideExploration({ enabled: true, threshold: 6, turns: 40, steeredAtTurn: null, toolsUsed: edited }), 'none');
  assert.equal(decideExploration({ enabled: true, threshold: 6, turns: 40, steeredAtTurn: 6, toolsUsed: edited }), 'none');
});

test('buildExplorationSteer asks for the change and a targeted re-read only, never forbids reading', () => {
  const steer = buildExplorationSteer(6, 20, 2);
  assert.match(steer, /^\n\n\[EXPLORATION — 6 tool turns, 20 reads, 0 changes\]/);
  assert.match(steer, /Make the change now with edit_file or write_file/);
  assert.match(steer, /re-read only the region you will change \(read_file with offset\/limit\)/);
  assert.doesNotMatch(steer, /Do not re-read/);
  assert.match(steer, /no changes are required/);
  assert.match(steer, /next 2 tool turns/);
  assert.match(steer, /exploration budget/);
});

test('ExplorationBudgetError is a loop abort (exit 23) by declaration and by marker', () => {
  const err = new ExplorationBudgetError(8, 28);
  assert.match(err.message, /^\[SC_EXPLORATION_BUDGET\] Model used 8 tool turns \(28 reads\)/);
  assert.equal(err.exitCode, EXIT_CODES.LOOP_ABORT);
  assert.equal(classifyError(err), EXIT_CODES.LOOP_ABORT);
  assert.equal(classifyError(new Error(err.message)), EXIT_CODES.LOOP_ABORT);
});

test('requestsReadOnly: explicit read-only requests and explanation openers, not imperative fixes', () => {
  for (const p of [
    'Explain how to fix the bug in a.ts.',
    'Find the bug. Do not modify any files.',
    "Fix plan only; don't change anything.",
    'Review the fix without editing the code.',
    'Audit this module in read-only mode.',
    'Investigate the failure; no code changes.',
    'how would you fix the parser?',
    'Find the bug and report how to fix it; do not alter any files.',
    "Fix nothing yet: don't make any changes, just list the failing cases.",
  ]) assert.equal(requestsReadOnly(p), true, p);
  for (const p of [
    'Fix the bug in a.ts',
    'Implement the retry and update the docs.',
    'Modify the parser so it accepts tabs. Explain the change in the commit message.',
    'Add the field; changes must keep the schema stable.',
    'Fix the bug in a.ts; do not push commits.',
    'Fix the parser; do not modify the tests.',
    'Fix it without touching any tests.',
  ]) assert.equal(requestsReadOnly(p), false, p);
});

// ai-sdlc's toolchainGuidance paragraph (runtime/k8s/internal/executor/prompt.go
// at os-santiago/ai-sdlc@62fa91f2), rendered verbatim for `npm test` at the
// repository root. Every offline-tests generation carries it.
const AI_SDLC_TOOLCHAIN_GUIDANCE = readFileSync(new URL('../../../test/fixtures/ai-sdlc/toolchain-guidance.txt', import.meta.url), 'utf8')
  .replace(/\r\n/g, '\n'); // a Windows checkout may convert line endings

test('requestsReadOnly: the ai-sdlc toolchain paragraph is an editing task, not a read-only request (#664)', () => {
  assert.match(AI_SDLC_TOOLCHAIN_GUIDANCE, /toolchain, read-only, and no network/);
  assert.match(AI_SDLC_TOOLCHAIN_GUIDANCE, /read only what\nyou need/);
  for (const p of [
    AI_SDLC_TOOLCHAIN_GUIDANCE,
    `Fix issue #12: the parser drops tabs.\n\n${AI_SDLC_TOOLCHAIN_GUIDANCE}`,
    AI_SDLC_TOOLCHAIN_GUIDANCE.replace(/\n/g, ' '),
    AI_SDLC_TOOLCHAIN_GUIDANCE.replace(/\n/g, '\r\n'),
    AI_SDLC_TOOLCHAIN_GUIDANCE.toUpperCase(),
  ]) {
    assert.equal(expectsWorkspaceMutation(p), true);
    assert.equal(requestsReadOnly(p), false, p.slice(0, 80));
  }
});

test('requestsReadOnly: descriptive mentions of read-only are not requests (#664)', () => {
  for (const p of [
    'Fix the bug in a.ts with the repository toolchain, read-only and offline.',
    'Implement the retry. Read only what you need.',
    'Read only the files you need, then fix the bug in a.ts.',
    'Fix the bug in a.ts.\nRead only what you need and run the tests.',
    'Fix the bug; it must stay fast. Read only what you need.',
    'Fix the bug and read only what you need.',
    'Fix the bug; you need to read only the files you change.',
    'Fix the bug in a.ts (read only what you need).',
    `${' '.repeat(10)}Read only what you need, then fix the bug in a.ts.`,
    `${' '.repeat(49)}Read only what you need, then fix the bug.`,
    `Fix the bug in a.ts.\n${'\t'.repeat(60)}Read only what you need.`,
    'Update the README-only section.',
    'Add a readonly modifier to the config fields.',
    'Corrige el issue #12; no modifiques los tests.',
    'Corrige el issue #12 sin modificar los tests.',
    'Corrige el issue #12 sin cambiar la API pública.',
    'Corrige el issue #12 sin modificar archivos_generados.',
  ]) assert.equal(requestsReadOnly(p), false, p);
});

test('requestsReadOnly: other descriptions of read-only things stay read-only (fail safe, guard off) (#664 re-audit)', () => {
  for (const p of [
    'Fix the bug in a.ts. The toolchain is mounted read-only.',
    'Fix the bug in a.ts. The candidate is mounted read-only.',
    'Fix the bug in a.ts; the dependency cache directory is read-only.',
    'Fix the bug: a read-only file system error is raised when the cache is full.',
    'Fix issue #12: the --read-only flag is ignored.',
    'Fix issue #12: --read-only is ignored by the CLI.',
    'Fix issue #12: make the config a read-only property.',
    'Corrige el issue #12: el modo solo lectura no se respeta.',
    'Corrige el issue #12. El toolchain es de solo lectura.',
    'Corrige el issue #12. El toolchain es de sólo lectura.',
    'Corrige el issue #12; la caché, montada de solo lectura, falla al arrancar.',
  ]) assert.equal(requestsReadOnly(p), true, p);
});

// ai-sdlc's BuildReviewPrompt (runtime/k8s/internal/executor/prompt.go at
// os-santiago/ai-sdlc@58c5b6a1), rendered verbatim by Go with neutral
// assignment data (example/app, issue 12, profile "profile: standard", 12 turns).
const AI_SDLC_REVIEW_PROMPT = readFileSync(new URL('../../../test/fixtures/ai-sdlc/review-prompt.txt', import.meta.url), 'utf8')
  .replace(/\r\n/g, '\n');

test('requestsReadOnly: the ai-sdlc review prompt is read-only ("The candidate is mounted read-only.") (#664 re-audit P1)', () => {
  assert.match(AI_SDLC_REVIEW_PROMPT, /^Independently review this candidate/);
  assert.match(AI_SDLC_REVIEW_PROMPT, /The candidate is mounted read-only\./);
  assert.equal(expectsWorkspaceMutation(AI_SDLC_REVIEW_PROMPT), true, 'the issue data says "Fix …"');
  for (const p of [AI_SDLC_REVIEW_PROMPT, AI_SDLC_REVIEW_PROMPT.replace(/\n/g, ' '), AI_SDLC_REVIEW_PROMPT.replace(/\n/g, '\r\n')]) {
    assert.equal(requestsReadOnly(p), true);
  }
});

test('requestsReadOnly: read-only request phrasings, including the probe D4 misses (#664)', () => {
  for (const p of [
    // probe D4
    'Find the bug in a.ts. You must not modify files.',
    'Find the bug in a.ts; do not modify these files.',
    'Find the bug in a.ts and leave the code unchanged.',
    'Find the bug in a.ts. Avoid editing files.',
    // read-only as a request
    'Fix-level audit of a.ts in read-only mode.',
    'Fix-level audit of a.ts, in a read only mode.',
    'This is a read-only task: find the bug in a.ts.',
    'Find the bug in a.ts. This task is read-only.',
    'Find the bug in a.ts. Stay read-only.',
    'Find the bug in a.ts and remain strictly read-only.',
    'Read-only: find the bug in a.ts.',
    'Find the bug in a.ts (read-only).',
    'Find the bug in a.ts.\nRead only.',
    'Find the bug in issue #12. Read-only.',
    'Find the bug in issue #12; read-only!',
    // case, punctuation and newline variants
    'FIND THE BUG. DO NOT MODIFY ANY FILES.',
    'Find the bug. Do not\nmodify any\nfiles.',
    'Find the bug. Don’t change anything.',
    'Find the bug. You mustn’t edit the code.',
    'Find the bug. You should not touch the repository.',
    'Find the bug. You cannot write to the workspace.',
    'Find the bug. Refrain from editing the codebase.',
    'Find the bug without making any changes.',
    'Find the bug; leave the repository untouched.',
    'Find the bug; leave all files as-is.',
    // Spanish
    'Encuentra el bug del issue #12 sin modificar archivos.',
    'Revisa el issue #12; no modifiques nada.',
    'Analiza el issue #12 en modo solo lectura.',
    'Analiza el issue #12 en modo sólo lectura.',
    'Revisa el issue #12. Solo lectura.',
    'Revisa el issue #12; no hagas cambios.',
    'Revisa el issue #12 sin tocar el código.',
  ]) assert.equal(requestsReadOnly(p), true, p);
});

// Read-only requests the independent audit of #666 found the narrow allowlist
// missed; main's classifier caught every one. They must stay read-only.
const AUDIT_READ_ONLY_REQUESTS = [
  'Audit the fix in PR #5. Strictly read-only.',
  'Please review PR #5 read-only.',
  'Audit the fix in PR #5. You have read-only access.',
  'Audit the fix in PR #5. Read-only, please.',
  'Audit the fix in PR #5. This is a read-only code review.',
  'Audit the fix in PR #5. You are a read-only reviewer.',
  'Audit the fix in PR #5. Treat the repository as read-only.',
  'Audit the fix in PR #5. Keep the repo read-only.',
  'Audit the fix in PR #5.\nConstraints:\n- read-only\n- no network',
  'Audit the fix in PR #5.\n- Read-only\n- Report findings',
  'Audit the fix in PR #5. `read-only`',
  'Audit the fix in PR #5. **Read-only.**',
  'Audit the fix in PR #5 — read-only.',
  'Audit the fix in PR #5. It’s read-only.',
  // a hyphenated form before "the" is not the verb; a descriptive word earlier
  // in the context does not hide a later request; any request mention counts
  'Audit the fix in PR #5; read-only the whole way.',
  'Audit the toolchain fix in PR #5. Read-only.',
  'Find the bug in a.ts. The cache directory is read-only. This review is read-only.',
  // review round on 9deb665: explicit instructions, a label before a blank
  // line, a line break after "toolchain"; main's own "do not" forms unchanged
  'Encuentra el bug del issue #12. Usa el modo solo lectura.',
  'Find the bug in issue #12. Stay read only this time.',
  'Find the bug in issue #12. Read-only\n\nOptions: report findings only.',
  'Find the bug in a.ts. Read only\nThe findings go in the PR comment.',
  'Audit the toolchain\nRead-only',
  'Find the bug. Do not modify the file tests/a.ts.',
  'Find the bug. Do not make changes to the parser.',
  'Find the bug without making any changes to the code.',
  'Find the bug. You must not modify files in this repository.',
  // delta re-audit on 7dc2f65: copulas before the spaced form, mounted and
  // "<noun> is read-only" descriptions, dash forms, "reference", Spanish
  'Treat this as read only the whole time.',
  'This session is read only this time.',
  'You are read only this time.',
  'Be read only what this audit needs: no edits.',
  'Treat this as read only what a reviewer would see.',
  'Find the bug in a.ts. Read only this time.',
  'Audit PR #5: read only the whole time.',
  'Find the bug in a.ts. Read only\nwhat you find goes in the report.',
  'Audit PR #5. Read-only what you find goes in the report.',
  'Implement nothing yet: read only what you need. This review is read-only.',
  'This session is read only what the files show, no edits.',
  `Audit the fix in PR #5 and the related changes in the parser module${' '.repeat(60)}read only the files.`,
  'The repository is mounted read-only; just review.',
  'The workspace is mounted read-only, so only report findings.',
  'The directory is read-only for you; report findings.',
  'The filesystem is read-only, report only.',
  'Audit the fix in PR #5.\n-Read-only\n-No network',
  'Treat it as -read-only.',
  '/review PR #5 --read-only',
  'Run a review of PR #5 with --read-only.',
  'A read-only reference check is enough.',
  'Revisa el PR #5 en el modo solo lectura.',
  'Trabaja en el modo solo lectura y revisa el PR #5.',
  'En el modo de solo lectura, revisa el PR #5.',
  'Revisa el PR #5 en un modo solo lectura.',
  'El repositorio está montado en solo lectura; revisa el PR #5.',
  'Revisa el PR #5 sin cambios.',
  'Sin cambios, solo reporta.',
  'Use the veto read only what the policy allows.',
  'Find the bug in issue #12 without making any changes for now.',
  'Find the bug in issue #12 without making any changes for this review.',
  'Find the bug in issue #12 without making any changes in the meantime.',
  'Find the bug in issue #12. Audit the toolchain,\n\nRead-only.',
  'Find the bug. You must not modify files in any way.',
  'Revisa el issue #12 sin cambios en el código.',
  // X1, X2: a label with no punctuation after it
  'Find the bug in issue #12. Read-only',
  'Find the bug in a.ts\nRead-only',
  // X15: the request after a long issue body
  `Fix-level review of issue #12.\n\n${'The parser drops tabs when the input has mixed indentation. '.repeat(90)}\n\nRead-only.`,
];

test('requestsReadOnly: every read-only request from the audit corpus stays read-only (#664 P2-1, LOW-1)', () => {
  assert.ok(AUDIT_READ_ONLY_REQUESTS.at(-1)!.length > 5_000);
  for (const p of AUDIT_READ_ONLY_REQUESTS) assert.equal(requestsReadOnly(p), true, p.slice(-80));
});

test('requestsReadOnly: requirement text in an issue body is not a request (#664 LOW-2)', () => {
  for (const p of [
    'Fix issue #12: the CLI must not change files when --dry-run is given.',
    'Fix issue #12: on error, leave the files unchanged.',
    'Fix issue #12: the migration must not delete any files.',
    'Fix issue #12. The editor says: cannot modify the file.',
    'Fix issue #12: users should not modify the workspace by hand.',
    'Fix issue #12. You must not modify the code in tests/a.ts.',
    'Fix issue #12. Avoid editing files in vendor/.',
    'Corrige el issue #12 sin modificar el archivo tests/a.ts.',
    'Fix issue #12 without making changes to the public API.',
    'Corrige el issue #12 sin cambios en la API pública.',
    'Fix issue #12. You must not modify the code in tests.',
    'Fix issue #12. Avoid editing files in vendor.',
    'Fix issue #12. You must not modify the file tests/a.ts.',
    'Fix issue #12. Avoid editing the file src/b.ts.',
  ]) assert.equal(requestsReadOnly(p), false, p);
});

// main's classifier (os-santiago/sc-agent-cli@c531e3c), verbatim.
const MAIN_READ_ONLY_PATTERN = new RegExp([
  String.raw`\b(?:do\s+not|don'?t|never|without)\s+(?:\w+\s+)?(?:modify|modifying|change|changing|edit|editing|touch|touching|write|writing|alter|altering|update|updating|delete|deleting|create|creating|rewrite|rewriting)\s+(?:anything|any\s+(?:files?|code)|(?:the\s+)?(?:files?|code|codebase|workspace|worktree|repo|repository|source))\b`,
  String.raw`\b(?:do\s+not|don'?t|never)\s+make\s+(?:any\s+)?(?:changes|edits|modifications)\b`,
  String.raw`\bread[-\s]only\b`,
  String.raw`\bno\s+(?:file\s+|code\s+)?(?:changes|edits|modifications)\b`,
  String.raw`^\s*(?:explain|describe|summari[sz]e|analy[sz]e|review|investigate|what|why|how|which)\b`,
].join('|'), 'i');

// The only contexts in which a prompt main called read-only may become an
// editing task: descriptions, never requests.
// Only the two exclusions ai-sdlc's generation prompt needs: "toolchain,
// read-only" and "read only <what/the files> …" as a verb.
const LISTED_DESCRIPTIVE = [
  AI_SDLC_TOOLCHAIN_GUIDANCE,
  'Fix the bug in a.ts with the repository toolchain, read-only and offline.',
  'Implement the retry. Read only what you need.',
  'Read only the files you need, then fix the bug in a.ts.',
  'Fix the bug in a.ts.\nRead only what you need and run the tests.',
  'Fix the bug; it must stay fast. Read only what you need.',
  'Fix the bug and read only what you need.',
  'Fix the bug; you need to read only the files you change.',
  'Fix the bug in a.ts (read only what you need).',
];

const CORPUS_TASKS = ['Audit the fix in PR #5.', 'Fix-level review of issue #12.', 'Find the bug in a.ts.', 'Fix plan for the parser bug:', 'Check issue #7'];
const CORPUS_REQUESTS = [
  ...AUDIT_READ_ONLY_REQUESTS.map(p => p.replace(/^Audit the fix in PR #5\.?\s*/, '').replace(/^Find the bug in (?:issue #12|a\.ts)\.?\s*/, '')).filter(p => p.length < 200),
  'read-only', 'READ-ONLY', 'Read only.', '(read only)', '[read-only]', 'in read-only mode', 'read-only task', 'Strictly read-only, please',
  'Work read-only.', 'Operate in read only mode.', 'Read-only: report findings.', 'Mode: read-only', 'read-only!', 'read-only;',
  'Do not modify any files.', "Don't change anything.", 'Never edit the code.', 'Without touching the repo.', 'No code changes.',
  "don't make any changes", 'DO NOT MODIFY ANY FILES', 'Do not\nmodify the\nrepository.', 'no edits', 'never make changes',
];
const CORPUS_JOINS = [' ', '\n', '\n\n', ' — '];
const CORPUS = [...LISTED_DESCRIPTIVE, ...AUDIT_READ_ONLY_REQUESTS];
for (const task of CORPUS_TASKS) for (const request of CORPUS_REQUESTS) for (const join of CORPUS_JOINS) CORPUS.push(`${task}${join}${request}`);

test('requestsReadOnly: no prompt main called read-only becomes an editing task, except the listed descriptive contexts (#664 P2-1)', () => {
  const listed = new Set(LISTED_DESCRIPTIVE);
  const regressions = CORPUS.filter(p => MAIN_READ_ONLY_PATTERN.test(p) && !requestsReadOnly(p) && !listed.has(p));
  assert.deepEqual(regressions, []);
  for (const p of LISTED_DESCRIPTIVE) {
    assert.equal(MAIN_READ_ONLY_PATTERN.test(p), true, `main called it read-only: ${p.slice(0, 60)}`);
    assert.equal(requestsReadOnly(p), false, p.slice(0, 60));
  }
  assert.ok(CORPUS.length > 500, String(CORPUS.length));
});

test('requestsReadOnly: linear on long adversarial whitespace and repeats (#664 P2-2)', () => {
  for (const [name, input] of [
    ['200k newlines', '\n'.repeat(200_000)],
    ['100k CRLF', '\r\n'.repeat(100_000)],
    ['100k \\n\\t', '\n\t'.repeat(100_000)],
    ['100k ". "', '. '.repeat(100_000)],
    ['200k spaces', ' '.repeat(200_000)],
    ['tabs after a period', `.${'\t'.repeat(200_000)}x`],
    ['repeated "do not "', 'do not '.repeat(30_000)],
    ['repeated "you must not "', 'you must not '.repeat(20_000)],
    ['repeated "read only "', 'read only '.repeat(20_000)],
    ['repeated "and please "', 'and please '.repeat(20_000)],
    ['repeated "sin "', 'sin '.repeat(50_000)],
    ['a long word', `don't ${'a'.repeat(200_000)}`],
    ['200k spaces then the verb form', `${' '.repeat(200_000)}read only what`],
    ['repeated indented verb forms', `x${' '.repeat(50)}read only what `.repeat(3_000)],
    ['repeated "you must not modify files in "', 'you must not modify files in '.repeat(6_000)],
    ['repeated "sin cambios en "', 'sin cambios en '.repeat(15_000)],
  ] as const) {
    const start = performance.now();
    requestsReadOnly(`Fix the bug in a.ts.${input}`);
    const ms = performance.now() - start;
    assert.ok(ms < 200, `${name}: ${ms.toFixed(1)} ms`);
  }
});
