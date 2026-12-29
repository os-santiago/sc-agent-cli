import { isWorkspaceMutatingToolCall, expectsWorkspaceMutation, declaresNoChangesNeeded } from '../../utils/mutation-detector.js';
import { EXIT_CODES } from '../../utils/exit-codes.js';
import type { ToolUseRecord } from './tool-execution.js';

/**
 * Completion guards for the agent loop. Pure decision logic extracted from
 * the run loop so each guard is unit-testable in isolation — the loop only
 * owns the side effects (message pushes, logging, continue/throw).
 */

// ---------------------------------------------------------------------------
// Empty-response guard — catches providers that return no content and no
// tool calls. MAX_TOTAL_EMPTY catches the oscillation pattern where the
// model alternates between tool calls and empty responses (resetting the
// consecutive counter each time).
// ---------------------------------------------------------------------------

export const MAX_TOTAL_EMPTY_RESPONSES = 5;
export const MAX_CONSECUTIVE_EMPTY_RESPONSES = 3;

export const EMPTY_RESPONSE_REPROMPT =
  `[The assistant returned an empty response. Respond to the user's request: output something helpful or call a tool. Do NOT return an empty message.]`;

export function isEmptyModelResponse(response: { content?: string | null; tool_calls?: readonly unknown[] | null }): boolean {
  return (!response.content || response.content.trim() === '') &&
    (!response.tool_calls || response.tool_calls.length === 0);
}

export function shouldAbortOnEmpty(totalEmptyResponses: number, consecutiveEmpty: number): boolean {
  return totalEmptyResponses >= MAX_TOTAL_EMPTY_RESPONSES || consecutiveEmpty >= MAX_CONSECUTIVE_EMPTY_RESPONSES;
}

export function buildEmptyResponseError(totalEmptyResponses: number, iterations: number): Error {
  return new Error(
    `Model returned empty response ${totalEmptyResponses} times in ${iterations} iterations. ` +
    `This likely indicates a model compatibility issue with the current provider/model. ` +
    `Try: (1) a different model, (2) lower temperature (0.2-0.3), ` +
    `(3) disabling streaming (stream: false).`
  );
}

// ---------------------------------------------------------------------------
// Tool-livelock guard — N consecutive non-empty responses without tool calls
// means the model narrates instead of acting. A single text response is
// fine (legit final answer ends the loop at 1) — only a streak reaching
// the threshold is a livelock.
// ---------------------------------------------------------------------------

export function buildLivelockError(consecutiveNoToolResponses: number, iterations: number, content: string): Error {
  const lastOutput = content.trim().slice(0, 300);
  return new Error(
    `[SC_LIVELOCK] Model produced ${consecutiveNoToolResponses} consecutive responses ` +
    `without tool calls in ${iterations} iterations — aborting run (tool livelock). ` +
    `Last model output: "${lastOutput}"`
  );
}

// ---------------------------------------------------------------------------
// Self-heal guard — when the model reports errors or narrates intentions
// without calling tools, re-prompt it to act instead of ending the turn.
// Skip purely conversational responses (greetings, clarifications, etc.)
// — but NOT when they also include concrete future actions.
// ---------------------------------------------------------------------------

export const MAX_SELF_HEAL = 10;

export interface ProseSignals {
  isConversational: boolean;
  isShortResponse: boolean;
  isDeferring: boolean;
  isFutureIntention: boolean;
  hasErrorIndicators: boolean;
  hasFailurePhrase: boolean;
}

/** Classify a no-tool-call assistant response for the self-heal decision. */
export function analyzeProseResponse(content: string, opts: { autoApprove?: boolean; hasToolRun: boolean }): ProseSignals {
  const hasConversationalGreeting = /\b(hello|hi|hey|how are you|doing well|ready to help|what would you like|how can i help|nice to meet|greetings)\b/i.test(content);
  const hasFutureAction = /\b(i will|i'll|i am going to|let's|let me|i need to|i should|i plan to|first, I|first, let)\b/i.test(content);
  return {
    isConversational: hasConversationalGreeting && !hasFutureAction,
    isShortResponse: content.length < 200 && !opts.hasToolRun && !hasFutureAction,
    isDeferring: /\b(would you like|do you want|shall I|¿quieres|recommend|suggest|you (should|could|need to))\b/i.test(content),
    isFutureIntention: Boolean(opts.autoApprove) && /\b(i will|i'll|i am going to|let's|let me|i need to|i should|i plan to|first, I|first, let|we will|we'll|voy a|comenzaré|primero|debo|tengo que|procederé)\b/i.test(content),
    hasErrorIndicators: /[❌✗⚠]/.test(content) || /\b(error|failed|fall[óo]|fail(ure)?)\b/i.test(content),
    hasFailurePhrase: /\b(does not compile|compilation error|syntax error|cannot find|unable to|not compile|build fail)/i.test(content),
  };
}

/**
 * `completedWork` means the run changed the workspace through a successful
 * mutating call and no tool call has failed since. Prose after that is a final summary: describing error
 * handling ("returns an error"), a check it could not run, or a suggestion is
 * not an unfixed failure, and re-prompting it only loops into a livelock. A
 * stated plan with nothing executed still self-heals.
 */
export function shouldSelfHeal(
  signals: ProseSignals,
  opts: { suppressGuards: boolean; hasToolRun: boolean; selfHealCount: number; maxSelfHeal?: number; completedWork?: boolean },
): boolean {
  const max = opts.maxSelfHeal ?? MAX_SELF_HEAL;
  const unresolved = opts.completedWork
    ? signals.isFutureIntention
    : signals.isDeferring || signals.isFutureIntention || signals.hasFailurePhrase || (signals.hasErrorIndicators && opts.hasToolRun);
  return (
    !opts.suppressGuards &&
    !signals.isConversational &&
    !signals.isShortResponse &&
    unresolved
    && opts.selfHealCount < max
  );
}

/**
 * Strategy-aware self-heal re-prompt: tracks which tools already failed so
 * the model is pushed toward a DIFFERENT approach.
 */
export function buildSelfHealReprompt(opts: {
  selfHealCount: number;
  iteration: number;
  toolsUsed: ToolUseRecord[];
  autoApprove?: boolean;
  isFutureIntention: boolean;
  isDeferring: boolean;
  maxSelfHeal?: number;
}): string {
  const max = opts.maxSelfHeal ?? MAX_SELF_HEAL;
  const triedTools = [...new Set(opts.toolsUsed.filter(t => !t.success).map(t => t.name))].join(', ');
  const errorSummary = opts.toolsUsed.filter(t => !t.success).slice(-5)
    .map(t => `  - ${t.name}: ${(t.error || '').substring(0, 100)}`)
    .join('\n');
  let urgency = opts.selfHealCount > 3
    ? `This is attempt ${opts.selfHealCount}. You MUST resolve these issues now. Do not repeat what you already said.`
    : `You identified issues above but must take action to fix them.`;
  if (triedTools) {
    urgency += `\nTools that have failed: ${triedTools}.\nRecent errors:\n${errorSummary}\nTry a DIFFERENT approach — don't repeat the same failing operations.`;
  }
  if (opts.autoApprove) {
    if (opts.isFutureIntention) {
      urgency = `You described a plan or future intention, but you did not execute any tools in this iteration. You are in non-interactive auto-approve mode, so you have full permission. You MUST NOT just describe your plan. Execute the tools immediately to proceed with your plan.`;
    } else if (opts.isDeferring) {
      urgency = `You proposed or suggested an action, but you did not execute any tools in this iteration. You are in non-interactive auto-approve mode, so you have full permission. Execute the tools immediately to apply your proposal.`;
    } else {
      urgency += ` You are in non-interactive auto-approve mode, so you have full permission. Execute the tools to apply your proposal immediately.`;
    }
  }
  return `[SELF-HEAL ${opts.selfHealCount}/${max} — iteration ${opts.iteration}] ${urgency} Use the available tools to fix ALL problems. Do not ask for permission. Do not summarize again. Fix it now.`;
}

// ---------------------------------------------------------------------------
// Zero-mutation completion guard (#448): an unattended run whose prompt
// requests workspace changes must not end its turn having executed zero
// mutating tools — weak/auto-routed models narrate a plan or paste the fix
// as prose and the run exits SCC_NO_CHANGES with nothing applied (failure
// signature scc:zero-mutations:*). Re-prompt a bounded number of times;
// afterwards the turn ends normally and the caller still gets the
// documented no-changes exit contract. An explicit no-changes verdict is
// honored.
// ---------------------------------------------------------------------------

export const DEFAULT_ZERO_MUTATION_REPROMPTS = 2;

/**
 * Re-prompt budget for the zero-mutation completion guard. Env override
 * follows the SC_MAX_ITERATIONS convention; invalid values fall back to
 * the default, 0 disables the guard.
 */
export function resolveZeroMutationRepromptBudget(env: NodeJS.ProcessEnv = process.env): number {
  const raw = parseInt(env.SC_ZERO_MUTATION_REPROMPTS ?? '', 10);
  return Number.isNaN(raw) ? DEFAULT_ZERO_MUTATION_REPROMPTS : Math.max(0, raw);
}

/** Successful workspace-mutating calls (memory_write doesn't count — it mutates ~/.sc-agent, not the workspace). */
export function countWorkspaceMutations(toolsUsed: ToolUseRecord[]): number {
  return toolsUsed.reduce(
    (n, t) => n + (t.success && isWorkspaceMutatingToolCall(t.name, t.args) ? 1 : 0),
    0
  );
}

/**
 * True when the run made at least one successful workspace mutation and no
 * tool call has failed since the last one: the change stands, unchallenged.
 */
export function workSettledSinceLastMutation(toolsUsed: ToolUseRecord[]): boolean {
  let lastMutation = -1;
  toolsUsed.forEach((t, i) => {
    if (t.success && isWorkspaceMutatingToolCall(t.name, t.args)) lastMutation = i;
  });
  return lastMutation >= 0 && toolsUsed.slice(lastMutation + 1).every(t => t.success);
}

export interface ZeroMutationCheck {
  suppressGuards: boolean;
  unattendedRun: boolean;
  repromptsUsed: number;
  repromptBudget: number;
  mutatingCalls: number;
  userMessage: string;
  content: string;
  /** hasWorktreeChanges(before, after) — computed by the caller. */
  worktreeChanged: boolean;
}

export function shouldRepromptZeroMutation(c: ZeroMutationCheck): boolean {
  return (
    !c.suppressGuards &&
    c.unattendedRun &&
    c.repromptsUsed < c.repromptBudget &&
    c.mutatingCalls === 0 &&
    expectsWorkspaceMutation(c.userMessage) &&
    !declaresNoChangesNeeded(c.content) &&
    !c.worktreeChanged
  );
}

export function buildZeroMutationReprompt(used: number, budget: number, iteration: number): string {
  return (
    `[ZERO-MUTATION ${used}/${budget} — iteration ${iteration}] ` +
    `The turn is about to end, but this run produced ZERO workspace changes — no write_file, edit_file, mutating git operation, or mutating run_shell command was executed. ` +
    `The task requires modifying the workspace. Do NOT describe or paste the fix in prose — apply it now using the tools. ` +
    `If the task is genuinely read-only, or the requested change is already present, state explicitly that no changes are required and explain why.`
  );
}

// ---------------------------------------------------------------------------
// Exploration guard (ai-sdlc#1845), opt-in: an unattended, mutation-scoped
// run that keeps calling read tools without ever attempting a change trips
// neither the livelock guard (it does call tools) nor the zero-mutation guard
// (its turn never ends), so it burns the whole step budget. With
// SC_EXPLORATION_TURNS=K, after K model turns that called tools, with no
// workspace-mutating call and two thirds of the tool calls reads, the run is
// steered once; if `explorationGrace(K)` more tool-calling turns pass still
// without one, it stops with [SC_EXPLORATION_BUDGET] (exit 23). Turns, not
// tool calls, are counted, so a model that batches parallel reads is not
// stopped sooner. Counts only, never model prose. Only exploration before the
// first change counts: once a mutating call was attempted the guard is off.
// ---------------------------------------------------------------------------

/** Off by default until a regression battery shows no loss on delivering models. */
export const DEFAULT_EXPLORATION_TURNS = 0;
export const EXPLORATION_TURNS_ENV = 'SC_EXPLORATION_TURNS';

/**
 * Read-only tools, aligned with the ai-sdlc step trace's read classes
 * (read, list, search, query): repo_probe is not counted as a read.
 */
export const EXPLORATION_READ_TOOLS: ReadonlySet<string> = new Set(['read_file', 'list_dir', 'search_text', 'code_query']);

/**
 * Tool-calling turn threshold of the exploration guard. Only a whole integer
 * string is read; unset, empty or invalid values ("0abc", "0.5", "1e2") keep
 * the guard off (the default), 0 disables it, negatives clamp to 0.
 */
export function resolveExplorationThreshold(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env[EXPLORATION_TURNS_ENV] ?? '').trim();
  if (!/^-?\d+$/.test(raw)) return DEFAULT_EXPLORATION_TURNS;
  return Math.max(0, Number(raw));
}

/** Read calls needed among `calls` tool calls before the steer: two thirds of them. */
export function explorationReadFloor(calls: number): number {
  return Math.ceil((calls * 2) / 3);
}

/** Tool-calling turns allowed after the steer before the stop: a third of the threshold, at least one. */
export function explorationGrace(threshold: number): number {
  return Math.max(1, Math.ceil(threshold / 3));
}

/**
 * An explicit read-only request (ai-sdlc#1845): the mutation-intent
 * heuristic matches any "fix" or "modify", so "Explain how to fix X. Do not
 * modify any files." would arm a fatal stop. The guard stays off when the
 * prompt forbids changes or opens by asking for an explanation or analysis.
 *
 * A false positive only leaves the guard off (fail safe); a false negative
 * steers or stops a legitimate read-only task. So any "read-only", "read
 * only" or "solo lectura" is a request except in the two descriptive
 * contexts ai-sdlc's generation prompt needs (#664): the workspace "has the
 * repository's own toolchain, read-only, and no network", and "read only
 * what you need".
 *
 * Linear time on untrusted prompts (issue bodies): context checks run on
 * bounded slices around each mention, and no pattern repeats a class that
 * overlaps the anchor before it.
 */
const NEGATION_ANYWHERE = String.raw`(?:do\s+not|don['’]?t|never|without)`;
// Newer modals only when addressed to the agent: "the CLI must not change
// files when --dry-run is given" is requirement text, not a request.
const NEGATION_TO_AGENT = String.raw`\byou\s+(?:must\s+not|mustn['’]?t|should\s+not|shouldn['’]?t|may\s+not|shall\s+not|cannot|can\s+not|can['’]?t|are\s+not\s+(?:allowed|permitted)\s+to)`;
// "Avoid …", "Leave … unchanged" only as an instruction: at the start of the
// text, a line or a sentence, or after "and", "please" or "just".
const INSTRUCTION_START = String.raw`(?:^|[.!?;:\n])[ \t]*(?:please[ \t]+)?|\b(?:and|please|just)[ \t]+`;
const CHANGE_VERB = String.raw`(?:modify|modifying|change|changing|edit|editing|touch|touching|write|writing|alter|altering|update|updating|delete|deleting|create|creating|rewrite|rewriting)`;
const WORKSPACE_OBJECT = String.raw`(?:files?|code|codebase|workspace|worktree|repo|repository|source)`;
const GLOBAL_OBJECT = String.raw`(?:(?:to|in|into)\s+)?(?:anything|any\s+(?:files?|code)|(?:(?:the|these|those|this)\s+)?${WORKSPACE_OBJECT})\b`;
// The forms new in #664 must cover everything: "you must not modify the code
// in tests/a.ts", "avoid editing files in vendor/" and "without making changes
// to the public API" restrict part of an editing task. main's own forms
// ("do not modify the file …") are kept as they were (fail safe).
const NO_PATH = String.raw`(?!\s+(?:(?:in|under|inside|within|of|from|at|for)\s+)?(?:the\s+)?[\w.-]*(?:\/|\.\w)[\w./-]*)`;
// "… the code in tests", "… files in vendor" name a part; "in this
// repository", "in the files", "in any way" do not.
const NO_SCOPE = String.raw`(?!\s+(?:in|under|inside|within)\s+(?!(?:(?:the|this|any|all|these|those|your)\s+)?(?:repo|repository|files?|code|codebase|workspace|worktree|project|source|tree|way|place)\b))`;
// A target, not a time: "changes to the public API" is partial, "changes
// for now" or "changes in the meantime" is not.
const NO_PARTIAL_TARGET = String.raw`(?!\s+(?:to|in|on)\s+(?!(?:the\s+|this\s+|any\s+)?(?:files?|code|codebase|workspace|worktree|repo|repository|source|anything|project|meantime|moment|time\s+being|now)\b))`;
const WORKSPACE_OBJECT_ES = String.raw`(?:archivos?|ficheros?|c[oó]digo|repositorio|repo|workspace|proyecto)`;
const PROHIBITION_PATTERN = new RegExp([
  // Only a global prohibition: "do not modify any files", "without
  // editing the code", "you must not modify files", "avoid editing files".
  // "do not push commits" or "do not modify the tests" restrict part of an
  // editing task and keep the guard on.
  String.raw`\b${NEGATION_ANYWHERE}\s+(?:\w+\s+)?${CHANGE_VERB}\s+${GLOBAL_OBJECT}`,
  String.raw`${NEGATION_TO_AGENT}\s+(?:\w+\s+)?${CHANGE_VERB}\s+${GLOBAL_OBJECT}${NO_PATH}${NO_SCOPE}`,
  String.raw`(?:${INSTRUCTION_START})(?:avoid|refrain\s+from)\s+${CHANGE_VERB}\s+${GLOBAL_OBJECT}${NO_PATH}${NO_SCOPE}`,
  String.raw`\b(?:do\s+not|don['’]?t|never)\s+make\s+(?:any\s+)?(?:changes|edits|modifications)\b`,
  String.raw`\b(?:without|(?:do\s+not|don['’]?t|never)\s+making)\s+(?:making\s+)?(?:any\s+)?(?:changes|edits|modifications)\b${NO_PARTIAL_TARGET}`,
  String.raw`${NEGATION_TO_AGENT}\s+make\s+(?:any\s+)?(?:changes|edits|modifications)\b${NO_PARTIAL_TARGET}`,
  String.raw`(?:${INSTRUCTION_START})(?:avoid|refrain\s+from)\s+making\s+(?:any\s+)?(?:changes|edits|modifications)\b${NO_PARTIAL_TARGET}`,
  String.raw`(?:${INSTRUCTION_START})leave\s+(?:(?:the|all|these|those|this)\s+)?${WORKSPACE_OBJECT}\s+(?:unchanged|untouched|unmodified|intact|alone|as[-\s]is)\b`,
  String.raw`\bno\s+(?:file\s+|code\s+)?(?:changes|edits|modifications)\b`,
  // Spanish, with the same limit: a global prohibition ("sin modificar
  // archivos", "no modifiques nada"; not "no modifiques los tests").
  String.raw`\b(?:sin|no)\s+(?:modificar|cambiar|editar|tocar|escribir|modifiques|cambies|edites|toques|escribas|modifique|cambie|edite|toque|escriba)\s+(?:en\s+)?(?:nada|ning[uú]n\s+(?:archivo|fichero)|(?:(?:el|los|las|estos|estas|este|esta)\s+)?${WORKSPACE_OBJECT_ES})(?![\wáéíóúñ])(?!\s+(?:(?:en|de|bajo|dentro\s+de)\s+)?(?:el\s+|la\s+)?[\w.-]*(?:\/|\.\w)[\w./-]*)`,
  String.raw`\bno\s+(?:hagas|haga|hacer)\s+(?:ning[uú]n\s+cambio|cambios|modificaciones)\b`,
  String.raw`\bsin\s+(?:ning[uú]n\s+)?(?:cambios?|modificaciones|ediciones)\b(?!\s+(?:en|a|de|sobre)\s+(?!(?:(?:el|la|los|las|este|esta|ning[uú]n)\s+)?(?:repositorio|repo|c[oó]digo|archivos?|ficheros?|proyecto|workspace|nada)(?![\wáéíóúñ])))`,
  String.raw`^\s*(?:explain|describe|summari[sz]e|analy[sz]e|review|investigate|what|why|how|which)\b`,
].join('|'), 'i');

const READ_ONLY_MENTION = /\bread[-\s]only\b|\bs[oó]lo\s+lectura\b/gi;
/** Characters around a mention its context checks may look at. */
const READ_ONLY_CONTEXT = 48;
// The only descriptive contexts, both from ai-sdlc's generation prompt (a
// real consumer): "the repository's own toolchain, read-only," (with the
// comma: "Audit the toolchain\nRead-only" is a label) and "read only what you
// need". Everything else errs toward read-only: a description such as "the
// candidate is mounted read-only" (ai-sdlc's review prompt) or "the
// --read-only flag is ignored" only leaves the guard off.
const TOOLCHAIN_BEFORE = /\btoolchains?[ \t]*,[ \t]*\n?[ \t]*$/i; // same paragraph
// "read only <object>" as a verb: spaced form, same line, followed by an
// object ("what you need", "the files you need"), not a time expression
// ("read only this time", "the whole time").
const VERB_AFTER = /^[ \t]+(?:what|whatever|which|(?:the[ \t]+)?(?:files?|parts?|lines?|sections?|regions?|relevant|necessary|needed)\b)/i;
// ... and in verb position: starting a clause (at the start of the text or
// a line, after . ! ? ; : or "(") or after "and"/"to" ("Spend them on the
// change: read only what you need"). After a copula or "as" it is a state:
// "Treat this as read only what …", "Be read only what …".
function inVerbPosition(prompt: string, index: number): boolean {
  // Skip the spaces and tabs before the mention, without a window: each run
  // is scanned once per mention that follows it, so the total stays linear.
  let j = index - 1;
  while (j >= 0 && (prompt[j] === ' ' || prompt[j] === '\t')) j--;
  if (j < 0 || '.!?;:\n('.includes(prompt[j])) return true;
  return /\b(?:and|to)$/i.test(prompt.slice(Math.max(0, j - 3), j + 1));
}

/** Whether one "read-only" / "solo lectura" mention reads as a request, not a description. */
function readOnlyMentionIsRequest(prompt: string, index: number, mention: string): boolean {
  const before = prompt.slice(Math.max(0, index - READ_ONLY_CONTEXT), index);
  const after = prompt.slice(index + mention.length, index + mention.length + READ_ONLY_CONTEXT);
  if (TOOLCHAIN_BEFORE.test(before)) return false;
  if (!/^read\s/i.test(mention) || !VERB_AFTER.test(after)) return true;
  return !inVerbPosition(prompt, index);
}

export function requestsReadOnly(prompt: string): boolean {
  if (typeof prompt !== 'string') return false;
  if (PROHIBITION_PATTERN.test(prompt)) return true;
  for (const m of prompt.matchAll(READ_ONLY_MENTION)) {
    if (readOnlyMentionIsRequest(prompt, m.index ?? 0, m[0])) return true;
  }
  return false;
}

export function countExplorationReads(toolsUsed: ToolUseRecord[]): number {
  return toolsUsed.reduce((n, t) => n + (EXPLORATION_READ_TOOLS.has(t.name) ? 1 : 0), 0);
}

/** True once any workspace-mutating call was attempted, whatever its outcome. */
export function attemptedWorkspaceMutation(toolsUsed: ToolUseRecord[]): boolean {
  return toolsUsed.some(t => isWorkspaceMutatingToolCall(t.name, t.args));
}

export type ExplorationAction = 'none' | 'steer' | 'stop';

export interface ExplorationCheck {
  /** unattended run, guards not suppressed, mutation-scoped prompt, usable worktree baseline. */
  enabled: boolean;
  threshold: number;
  toolsUsed: ToolUseRecord[];
  /** Model turns that called tools so far. */
  turns: number;
  /** `turns` when the steer was sent, null before. */
  steeredAtTurn: number | null;
}

export function decideExploration(c: ExplorationCheck): ExplorationAction {
  if (!c.enabled || c.threshold <= 0 || attemptedWorkspaceMutation(c.toolsUsed)) return 'none';
  if (c.steeredAtTurn === null) {
    return c.turns >= c.threshold && countExplorationReads(c.toolsUsed) >= explorationReadFloor(c.toolsUsed.length) ? 'steer' : 'none';
  }
  return c.turns - c.steeredAtTurn >= explorationGrace(c.threshold) ? 'stop' : 'none';
}

export function buildExplorationSteer(turns: number, reads: number, grace: number): string {
  return (
    `\n\n[EXPLORATION — ${turns} tool turns, ${reads} reads, 0 changes] ` +
    `You have explored enough to act. Make the change now with edit_file or write_file. ` +
    `Earlier tool results may have been shortened to save context: if you need the exact current text for an edit, ` +
    `re-read only the region you will change (read_file with offset/limit), not whole files. ` +
    `If no change is needed, end your turn stating that no changes are required and cite the file and line that show it. ` +
    `If neither happens within the next ${grace} tool turns, the run stops (exploration budget).`
  );
}

/** The exploration stop: a loop abort (exit 23) with its own marker. */
export class ExplorationBudgetError extends Error {
  readonly exitCode = EXIT_CODES.LOOP_ABORT;
  constructor(readonly turns: number, readonly reads: number) {
    super(
      `[SC_EXPLORATION_BUDGET] Model used ${turns} tool turns (${reads} reads) without changing the workspace, ` +
      `including the turns after it was told to act — stopping run (exploration budget).`
    );
    this.name = 'ExplorationBudgetError';
  }
}

// ---------------------------------------------------------------------------
// Harmony-format recovery (#417): some providers emit Harmony
// markup ("<CHANNEL>commentary to=functions.X<MESSAGE>{args}" — with
// "|" wrappers) as plain text instead of structured tool_calls, which
// would otherwise end the turn silently with zero changes.
// The tag literals below are built via concatenation so the exact
// markup tokens never appear verbatim in source.
// ---------------------------------------------------------------------------

/** Harmony channel tag ("<" + "|channel|>") — the marker checked in content. */
export const HARMONY_CHANNEL_TAG = '<' + '|channel|>';
/** Harmony message tag ("<" + "|message|>"). */
export const HARMONY_MESSAGE_TAG = '<' + '|message|>';

export const MAX_HARMONY_REPROMPTS = 2;

export function buildHarmonyReprompt(count: number): string {
  return `[MALFORMED TOOL CALL ${count}/${MAX_HARMONY_REPROMPTS}] Your previous message embedded a tool call as Harmony markup ("${HARMONY_CHANNEL_TAG}...${HARMONY_MESSAGE_TAG}") inside content instead of a structured tool call. Re-emit the intended action using the proper tool_calls field. Do NOT output ${HARMONY_CHANNEL_TAG} markup.`;
}

export function buildHarmonyError(count: number): Error {
  return new Error(
    `Model emitted Harmony markup tool calls inside content ${count} times instead of structured tool_calls. ` +
    'This indicates a provider/model format incompatibility — try a different model, ' +
    'lower temperature (0.2-0.3), or disabling streaming (stream: false).'
  );
}