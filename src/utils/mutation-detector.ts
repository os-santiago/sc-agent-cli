import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Message } from '../core/types.js';

export interface WorkspaceGitState {
  status: string;
  head: string;
  /** Repo top-level from `git rev-parse --show-toplevel` — porcelain status
   *  paths are repo-root-relative and resolve against this. Undefined when the
   *  repo root cannot be determined. */
  root?: string;
}

export interface MutationDetectionResult {
  hasMutations: boolean;
  mutatingToolCalls: number;
  worktreeChanged: boolean;
}

/**
 * Capture the git worktree status and HEAD revision of the workspace.
 * Returns null if the workspace is not a git repository or git fails.
 */
export function getWorkspaceGitState(workspaceRoot: string): WorkspaceGitState | null {
  try {
    const statusRes = spawnSync('git', ['status', '--porcelain=v1', '-uall'], {
      cwd: workspaceRoot,
      encoding: 'utf-8',
      timeout: 5000,
      // spawnSync's 1 MiB default fails on large untracked trees (ai-sdlc#1845).
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (statusRes.error || statusRes.status !== 0) {
      return null;
    }

    const headRes = spawnSync('git', ['rev-parse', 'HEAD'], {
      cwd: workspaceRoot,
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });

    const rootRes = spawnSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: workspaceRoot,
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const root = rootRes.status === 0 ? (rootRes.stdout || '').trim() : '';

    return {
      status: (statusRes.stdout || '').trim(),
      head: headRes.status === 0 ? (headRes.stdout || '').trim() : '',
      ...(root ? { root } : {}),
    };
  } catch {
    return null;
  }
}

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';

/** Run git in the workspace; null on a spawn error or a nonzero exit. */
function gitBytes(workspaceRoot: string, args: string[]): Buffer | null {
  const res = spawnSync('git', args, {
    cwd: workspaceRoot,
    timeout: 5000,
    // spawnSync's 1 MiB default fails on large trees (ai-sdlc#1845).
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (res.error || res.status !== 0 || !Buffer.isBuffer(res.stdout)) return null;
  return res.stdout;
}

/**
 * Canonical form of a path, so it compares equal to what git reports: macOS
 * temp dirs sit under a symlink (/var -> /private/var) and Windows may hand
 * out 8.3 short names or a different case. A path that does not exist yet
 * is resolved through its parent.
 */
function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync.native(absolute);
  } catch {
    try {
      return join(realpathSync.native(dirname(absolute)), basename(absolute));
    } catch {
      return absolute;
    }
  }
}

/** Canonical repo top-level reported by git, or null. */
function gitTopLevel(workspaceRoot: string): string | null {
  const out = gitBytes(workspaceRoot, ['rev-parse', '--show-toplevel']);
  return out ? canonicalPath(out.toString('utf-8').trim()) : null;
}

/** Repo-root-relative paths of `exclude` that lie inside `top` (canonical). */
function relativeInside(top: string, exclude: readonly string[]): string[] {
  const out: string[] = [];
  for (const path of exclude) {
    const rel = relative(top, canonicalPath(path));
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) out.push(rel.split(sep).join('/'));
  }
  return out;
}

/**
 * Content fingerprint of the workspace (ai-sdlc#1845): a digest over HEAD,
 * the porcelain status, the tracked diff against HEAD and each untracked
 * file's size and modification time. Unlike {@link getWorkspaceGitState} it
 * changes when an already modified file is written again. Paths in
 * `exclude` (absolute; the agent's own outputs such as the audit log) are
 * left out. Returns null when the workspace is not a git repository, has no
 * commit, git fails, or an output exceeds the buffer — callers treat null as
 * unknown, never as "unchanged". Files ignored by git are not covered here;
 * see {@link ignoredChangedSince}.
 */
export function getWorkspaceFingerprint(workspaceRoot: string, exclude: readonly string[] = []): string | null {
  try {
    const top = gitTopLevel(workspaceRoot);
    const head = gitBytes(workspaceRoot, ['rev-parse', '--verify', 'HEAD']);
    if (!top || !head) return null;
    const pathspec = ['--', ':(top)', ...relativeInside(top, exclude).map(rel => `:(exclude,top,literal)${rel}`)];
    const status = gitBytes(workspaceRoot, ['status', '--porcelain=v1', '-z', '-uall', ...pathspec]);
    const diff = gitBytes(workspaceRoot, ['diff', 'HEAD', '--binary', '--no-ext-diff', '--no-textconv', ...pathspec]);
    if (!status || !diff) return null;
    const hash = createHash('sha256').update(head).update('\0').update(status).update('\0').update(diff);
    // -z keeps paths verbatim (no quoting of non-ASCII names); a rename or
    // copy entry is followed by its source path.
    const entries = status.toString('utf-8').split('\0');
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (entry[0] === 'R' || entry[0] === 'C') { i++; continue; }
      if (!entry.startsWith('?? ')) continue;
      const rel = entry.slice(3);
      let st;
      try {
        // lstat: a symlink's own target change counts, even to a missing path.
        st = lstatSync(join(top, rel));
      } catch (err) {
        if (!isMissing(err)) return null;
        hash.update(`\0${rel}\0gone`);
        continue;
      }
      // ctime too: a rewrite that restores size and mtime still moves ctime.
      hash.update(`\0${rel}\0${st.size}\0${st.mtimeMs}\0${st.ctimeMs}`);
    }
    return hash.digest('hex');
  } catch {
    return null;
  }
}

/** Upper bound on entries {@link ignoredChangedSince} inspects. */
export const IGNORED_SCAN_LIMIT = 200_000;
/** Default walk bound, adjustable by tests. */
export const ignoredScan = { limit: IGNORED_SCAN_LIMIT };

/**
 * Canonical absolute paths git ignores in the workspace (`git ls-files
 * --others --ignored --directory --full-name`; wholly ignored directories
 * come collapsed to one entry), or null when git fails.
 */
function listIgnoredPaths(workspaceRoot: string): { top: string; paths: string[] } | null {
  const top = gitTopLevel(workspaceRoot);
  if (!top) return null;
  // --full-name: root-relative even when scc runs from a subdirectory.
  const listed = gitBytes(workspaceRoot, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory', '--full-name', '--', ':(top)']);
  if (!listed) return null;
  return { top, paths: listed.toString('utf-8').split('\0').filter(Boolean).map(rel => join(top, rel.replace(/\/$/, ''))) };
}

/**
 * Directories that hold ignored entries (ai-sdlc#1845). Taken at the start
 * of a run and passed to {@link ignoredChangedSince}: once an ignored file
 * is removed git no longer lists it, but its directory's mtime records the
 * removal. Null when git fails.
 */
export function ignoredParentDirs(workspaceRoot: string): string[] | null {
  try {
    const listed = listIgnoredPaths(workspaceRoot);
    return listed ? [...new Set(listed.paths.map(p => dirname(p)))] : null;
  } catch {
    return null;
  }
}

/**
 * Whether anything under the paths git ignores was created, written or
 * removed at or after `sinceMs` (ai-sdlc#1845): neither the status nor the
 * diff shows ignored files, so a shell write to `dist/` would otherwise go
 * unseen. Compares the mtime and ctime of the repository root and of the
 * directories holding ignored entries (now, and `watchDirs` from the start
 * of the run, so removals count), then walks the ignored entries. Skips paths in `exclude`. Returns
 * null (unknown) when git fails, a path cannot be inspected for a reason
 * other than being gone, or the walk exceeds `limit` entries
 * ({@link IGNORED_SCAN_LIMIT} by default).
 */
export function ignoredChangedSince(
  workspaceRoot: string,
  sinceMs: number,
  exclude: readonly string[] = [],
  limit: number = ignoredScan.limit,
  watchDirs: readonly string[] = [],
): boolean | null {
  try {
    const listed = listIgnoredPaths(workspaceRoot);
    if (!listed) return null;
    const { top, paths } = listed;
    const changed = (st: { mtimeMs: number; ctimeMs: number }) => st.mtimeMs >= sinceMs || st.ctimeMs >= sinceMs;
    // The root is always watched: an ignored file created and removed there
    // leaves no entry to list (the agent's audit log exists before the start).
    for (const dir of new Set([top, ...watchDirs, ...paths.map(p => dirname(p))])) {
      let st;
      try {
        st = lstatSync(dir);
      } catch (err) {
        if (isMissing(err)) return true; // the directory itself was removed
        return null;
      }
      if (changed(st)) return true;
    }
    const skip = new Set(exclude.map(canonicalPath));
    const stack = [...paths];
    let seen = 0;
    while (stack.length > 0) {
      const path = stack.pop()!;
      if (skip.has(path)) continue;
      if (++seen > limit) return null;
      let st;
      try {
        st = lstatSync(path);
      } catch (err) {
        if (isMissing(err)) continue; // removed: its directory's mtime records that
        return null;
      }
      if (changed(st)) return true;
      if (st.isDirectory()) {
        let names: string[];
        try {
          names = readdirSync(path);
        } catch (err) {
          if (isMissing(err)) continue;
          return null;
        }
        for (const name of names) stack.push(join(path, name));
      }
    }
    return false;
  } catch {
    return null;
  }
}

/**
 * Compare two workspace git states. Returns true if files or commits changed.
 */
export function hasWorktreeChanges(
  before: WorkspaceGitState | null,
  after: WorkspaceGitState | null,
): boolean {
  if (!before || !after) {
    return false;
  }
  return before.status !== after.status || before.head !== after.head;
}

/**
 * Known read-only git operations.
 */
const GIT_READ_ONLY_OPERATIONS = new Set(['status', 'diff', 'log', 'show', 'branch']);

/**
 * Known non-mutating / read-only tools.
 */
const READ_ONLY_TOOLS = new Set([
  'read_file',
  'list_dir',
  'search_text',
  'code_query',
  'repo_probe',
  'mcp_validate',
  'web_fetch',
  'memory_read',
]);

/**
 * Test whether a shell command contains redirection or commands that mutate the workspace.
 */
export function isMutatingShellCommand(cmd: string): boolean {
  if (!cmd || typeof cmd !== 'string') return false;

  const trimmed = cmd.trim();
  if (!trimmed) return false;

  // 1. Check for file redirection (ignoring strings and harmless /dev/null or descriptor redirects)
  // Strip string literals to avoid matching '>' inside quotes like grep ">"
  const strippedStrings = trimmed.replace(/'[^']*'/g, ' ').replace(/"[^"]*"/g, ' ');

  // Strip harmless redirects: /dev/null, /dev/zero, /dev/stdout, /dev/stderr, NUL, and fd duplicates (2>&1, 1>&2)
  const strippedHarmless = strippedStrings
    .replace(/[0-9]?&?>\s*\/dev\/(null|zero|stdout|stderr)\b/g, ' ')
    .replace(/[0-9]?&?>\s*NUL\b/gi, ' ')
    .replace(/[0-9]>&[0-9]/g, ' ')
    .replace(/[0-9]>&-[0-9]?/g, ' ');

  // Any remaining '>' or '>>' indicates output redirection to a file
  if (/[0-9]?&?>{1,2}/.test(strippedHarmless)) {
    return true;
  }

  // Pipe to tee (except tee to /dev/null or NUL)
  if (/\|\s*tee(\s+-[a-zA-Z]+)*\s+(?!\/dev\/null|NUL)\S+/i.test(strippedStrings)) {
    return true;
  }

  // 2. In-place stream editors and patchers
  if (/\bsed\s+.*(-i|--in-place)\b/.test(trimmed)) return true;
  if (/\bperl\s+.*-i\b/.test(trimmed)) return true;
  if (/\bawk\s+.*-i\b/.test(trimmed)) return true;
  if (/\bpatch\b/.test(trimmed)) return true;

  // 3. Filesystem mutating commands
  if (/\b(touch|rm|mv|cp|mkdir|rmdir|unlink|truncate|install)\b/.test(trimmed)) return true;
  if (/\bln\s+(-[a-zA-Z]*s[a-zA-Z]*\s+)?/.test(trimmed)) return true;
  if (/\b(chmod|chown|chgrp)\b/.test(trimmed)) return true;

  // 4. Archive extraction
  if (/\btar\s+.*(-[a-zA-Z]*[xX]|--extract)/.test(trimmed)) return true;
  if (/\b(unzip|gunzip|7z\s+x|unrar)\b/.test(trimmed)) return true;

  // 5. File download commands that write to disk
  if (/\bcurl\s+.*(-[a-zA-Z]*[oO]|--output)\b/.test(trimmed)) return true;
  if (/\bwget\b/.test(trimmed)) return true;

  // 6. Mutating git commands in shell
  if (/\bgit\s+(add|commit|apply|merge|rebase|cherry-pick|revert|reset|clean|pull|stash|init|clone)\b/.test(trimmed)) return true;
  if (/\bgit\s+(checkout|switch)\s+(-b|-c|--orphan)\b/.test(trimmed)) return true;
  if (/\bgit\s+branch\s+(-[dDmM]|--delete)\b/.test(trimmed)) return true;
  if (/\bgit\s+restore\b/.test(trimmed)) return true;

  // 7. Package managers and build mutations
  if (/\b(npm|pnpm|yarn|bun)\s+(install|i|add|remove|uninstall|update|run\s+build|build)\b/.test(trimmed)) return true;
  if (/\b(pip|pip3|poetry|uv)\s+(install|uninstall|add|remove)\b/.test(trimmed)) return true;
  if (/\bcargo\s+(add|remove|build|install)\b/.test(trimmed)) return true;
  if (/\bgo\s+(get|install|build)\b/.test(trimmed)) return true;
  if (/\bcomposer\s+(require|install|update|remove)\b/.test(trimmed)) return true;
  if (/\b(mvn|gradle)\b/.test(trimmed)) return true;
  if (/\bdotnet\s+(add|build|publish|new)\b/.test(trimmed)) return true;
  if (/\b(make|cmake|gcc|g\+\+|clang|clang\+\+|rustc)\b/.test(trimmed)) return true;
  if (/\btsc\b/.test(trimmed) && !/--noEmit\b/.test(trimmed)) return true;
  if (/\beslint\s+.*--fix\b/.test(trimmed)) return true;
  if (/\bprettier\s+.*--write\b/.test(trimmed)) return true;

  // 8. Windows / PowerShell mutating commands
  if (/\b(copy|move|del|erase|ren|rename|md|rd)\b/i.test(trimmed)) return true;
  if (/\b(Out-File|Set-Content|Add-Content|New-Item|Remove-Item|Copy-Item|Move-Item|Rename-Item)\b/i.test(trimmed)) return true;

  return false;
}

/**
 * Check whether a tool invocation is mutating.
 */
export function isMutatingToolCall(toolName: string, args?: unknown): boolean {
  if (toolName === 'write_file' || toolName === 'edit_file' || toolName === 'memory_write') {
    return true;
  }

  if (READ_ONLY_TOOLS.has(toolName)) {
    return false;
  }

  let parsedArgs: Record<string, unknown> | null = null;
  if (typeof args === 'string') {
    try {
      parsedArgs = JSON.parse(args);
    } catch {
      parsedArgs = null;
    }
  } else if (args && typeof args === 'object') {
    parsedArgs = args as Record<string, unknown>;
  }

  if (toolName === 'git') {
    const op = typeof parsedArgs?.operation === 'string' ? parsedArgs.operation.toLowerCase() : '';
    if (GIT_READ_ONLY_OPERATIONS.has(op)) {
      return false;
    }
    return true;
  }

  if (toolName === 'run_shell') {
    const cmd = typeof parsedArgs?.command === 'string' ? parsedArgs.command : '';
    return isMutatingShellCommand(cmd);
  }

  // Unknown tool - if tool name suggests mutation, treat as mutating
  if (/write|edit|delete|remove|create|patch|update|mutate|modify/i.test(toolName)) {
    return true;
  }

  return false;
}

/**
 * Workspace-scoped variant of {@link isMutatingToolCall}: `memory_write`
 * mutates the persistent memory store (~/.sc-agent), not the workspace,
 * so it does not count as a workspace mutation for the zero-mutation
 * completion guard (#448).
 */
export function isWorkspaceMutatingToolCall(toolName: string, args?: unknown): boolean {
  if (toolName === 'memory_write') return false;
  return isMutatingToolCall(toolName, args);
}

/**
 * Tool-result prefix marking a mutating call denied by a read-only
 * orchestration phase (#424). A denied attempt produces no mutation.
 */
export const READ_ONLY_PHASE_DENIAL_PREFIX = 'Error: Tool call denied:';

/**
 * Count mutating tool calls in a message history. Calls rejected by the
 * read-only phase gate are excluded — a denied attempt is not a mutation.
 */
export function countMutatingToolCalls(history: Message[]): number {
  const deniedCallIds = new Set<string>();
  for (const m of history) {
    if (m.role === 'tool' && m.tool_call_id &&
        typeof m.content === 'string' &&
        m.content.startsWith(READ_ONLY_PHASE_DENIAL_PREFIX)) {
      deniedCallIds.add(m.tool_call_id);
    }
  }
  let count = 0;
  for (const m of history) {
    if (m.role !== 'assistant' || !m.tool_calls) continue;
    for (const tc of m.tool_calls) {
      if (deniedCallIds.has(tc.id)) continue;
      if (isMutatingToolCall(tc.function.name, tc.function.arguments)) {
        count++;
      }
    }
  }
  return count;
}

/**
 * Heuristic: does the user prompt request workspace changes? (#448)
 *
 * Used by the agent loop to decide whether a turn may legitimately
 * complete with zero mutating tool calls. Recall beats precision — a
 * false positive costs at most a bounded re-prompt, while a false
 * negative re-opens the zero-mutation failure signature.
 */
const MUTATION_INTENT_PATTERN = new RegExp(
  `\\b(${[
    'fix',
    'implement',
    'add',
    'creat',
    'writ',
    'edit',
    'updat',
    'refactor',
    'patch',
    'delet',
    'remov',
    'renam',
    'mov',
    'modif',
    'chang',
    'resolv',
    'migrat',
    'install',
    'uninstall',
    'commit',
    'apply',
    'insert',
    'append',
    'replac',
    'revert',
    'configur',
    'scaffold',
    'generat',
    'upgrad',
    'downgrad',
    'bump',
    'repair',
    'correct',
    'adjust',
    'rewrit',
    'extend',
    'introduc',
    'merg',
    'restor',
    'rework',
    'address',
    'handle',
    'deploy',
    'improv',
    'optimi',
    'set\\s+up',
    'clean\\s*up',
    'issue\\s*#?\\d+',
    'pr\\s*#?\\d+',
  ].join('|')})`,
  'i',
);

export function expectsWorkspaceMutation(prompt: string): boolean {
  if (!prompt || typeof prompt !== 'string') return false;
  return MUTATION_INTENT_PATTERN.test(prompt);
}

/**
 * Detect an explicit "no changes needed" verdict in an assistant
 * response (#448). When the model states the task is complete without
 * requiring file changes, the zero-mutation completion guard honors
 * the verdict instead of re-prompting pointlessly.
 */
const NO_CHANGES_VERDICT_PATTERN =
  /\b(?:no\s+(?:file\s+|code\s+|workspace\s+)?changes?\s+(?:is|are|was|were)?\s*(?:required|needed|necessary)|nothing\s+to\s+(?:change|modify|fix|commit|push|add|update|do)|already\s+(?:fixed|implemented|applied|present|done|resolved|covered|in\s+place|up\s+to\s+date|passes|works|exists|committed)|no\s+(?:modifications?|updates?|edits?)\s+(?:is|are|was|were)?\s*(?:required|needed|necessary|made)|does\s+not\s+require\s+(?:any\s+)?(?:changes?|modifications?|edits?)|no\s+files?\s+(?:were|was|needs?|required)\s+(?:to\s+be\s+)?(?:changed|modified|created|updated|edited))/i;

export function declaresNoChangesNeeded(content: string): boolean {
  if (!content || typeof content !== 'string') return false;
  return NO_CHANGES_VERDICT_PATTERN.test(content);
}

/**
 * Evaluate session mutations considering both git worktree state and tool call history.
 */
export function detectSessionMutations(
  history: Message[],
  beforeState: WorkspaceGitState | null,
  afterState: WorkspaceGitState | null,
): MutationDetectionResult {
  const mutatingToolCalls = countMutatingToolCalls(history);
  const worktreeChanged = hasWorktreeChanges(beforeState, afterState);
  const hasMutations = worktreeChanged || mutatingToolCalls > 0;
  return {
    hasMutations,
    mutatingToolCalls,
    worktreeChanged,
  };
}
