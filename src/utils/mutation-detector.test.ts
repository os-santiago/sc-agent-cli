import { test } from 'vitest';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync, rmSync, statSync, symlinkSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  isMutatingShellCommand,
  isMutatingToolCall,
  isWorkspaceMutatingToolCall,
  countMutatingToolCalls,
  getWorkspaceGitState,
  getWorkspaceFingerprint,
  ignoredChangedSince,
  ignoredBaseline,
  hasWorktreeChanges,
  detectSessionMutations,
  expectsWorkspaceMutation,
  declaresNoChangesNeeded,
} from './mutation-detector.js';
import type { Message } from '../core/types.js';

test('isMutatingShellCommand detects output redirection', () => {
  assert.equal(isMutatingShellCommand('echo "hello" > file.txt'), true);
  assert.equal(isMutatingShellCommand('echo "hello" >> file.txt'), true);
  assert.equal(isMutatingShellCommand('cat << "EOF" > test.ts\nconst x = 1;\nEOF'), true);
  assert.equal(isMutatingShellCommand('cat << \'EOF\' > test.ts'), true);
  assert.equal(isMutatingShellCommand('printf "data" > out.log'), true);
  assert.equal(isMutatingShellCommand('cat data.txt | tee output.txt'), true);
  assert.equal(isMutatingShellCommand('cat data.txt | tee -a output.txt'), true);
});

test('isMutatingShellCommand ignores harmless descriptor redirects and dev/null', () => {
  assert.equal(isMutatingShellCommand('ls -la > /dev/null'), false);
  assert.equal(isMutatingShellCommand('grep -rn "pattern" . 2>/dev/null'), false);
  assert.equal(isMutatingShellCommand('find . -name "*.ts" > /dev/null 2>&1'), false);
  assert.equal(isMutatingShellCommand('cmd > /dev/null 2>&1'), false);
  assert.equal(isMutatingShellCommand('cmd 2>&1'), false);
  assert.equal(isMutatingShellCommand('echo "hello > world"'), false);
  assert.equal(isMutatingShellCommand('grep ">" file.txt 2>/dev/null'), false);
  assert.equal(isMutatingShellCommand('cat data.txt | tee /dev/null'), false);
});

test('isMutatingShellCommand detects stream editors and patchers', () => {
  assert.equal(isMutatingShellCommand("sed -i 's/foo/bar/g' file.txt"), true);
  assert.equal(isMutatingShellCommand("sed --in-place 's/foo/bar/g' file.txt"), true);
  assert.equal(isMutatingShellCommand("perl -i -pe 's/foo/bar/g' file.txt"), true);
  assert.equal(isMutatingShellCommand('patch -p1 < diff.patch'), true);
});

test('isMutatingShellCommand detects filesystem mutations', () => {
  assert.equal(isMutatingShellCommand('touch file.txt'), true);
  assert.equal(isMutatingShellCommand('rm file.txt'), true);
  assert.equal(isMutatingShellCommand('rm -rf build/'), true);
  assert.equal(isMutatingShellCommand('mv a.txt b.txt'), true);
  assert.equal(isMutatingShellCommand('cp a.txt b.txt'), true);
  assert.equal(isMutatingShellCommand('mkdir -p src/foo'), true);
  assert.equal(isMutatingShellCommand('rmdir empty_dir'), true);
  assert.equal(isMutatingShellCommand('chmod +x script.sh'), true);
  assert.equal(isMutatingShellCommand('ln -s target linkname'), true);
});

test('isMutatingShellCommand detects archive extractions and downloads', () => {
  assert.equal(isMutatingShellCommand('tar -xzf archive.tar.gz'), true);
  assert.equal(isMutatingShellCommand('tar --extract -f archive.tar'), true);
  assert.equal(isMutatingShellCommand('unzip archive.zip'), true);
  assert.equal(isMutatingShellCommand('curl -o file.txt https://example.com'), true);
  assert.equal(isMutatingShellCommand('curl -O https://example.com/file.txt'), true);
  assert.equal(isMutatingShellCommand('wget https://example.com/file.txt'), true);
});

test('isMutatingShellCommand detects git write commands and ignores read-only git', () => {
  assert.equal(isMutatingShellCommand('git status'), false);
  assert.equal(isMutatingShellCommand('git status --porcelain'), false);
  assert.equal(isMutatingShellCommand('git diff'), false);
  assert.equal(isMutatingShellCommand('git diff HEAD~1'), false);
  assert.equal(isMutatingShellCommand('git log -n 5'), false);
  assert.equal(isMutatingShellCommand('git show HEAD'), false);
  assert.equal(isMutatingShellCommand('git branch'), false);
  assert.equal(isMutatingShellCommand('git branch -a'), false);

  assert.equal(isMutatingShellCommand('git add .'), true);
  assert.equal(isMutatingShellCommand('git commit -m "fix bug"'), true);
  assert.equal(isMutatingShellCommand('git checkout -b feature-branch'), true);
  assert.equal(isMutatingShellCommand('git merge main'), true);
  assert.equal(isMutatingShellCommand('git rebase main'), true);
  assert.equal(isMutatingShellCommand('git stash'), true);
  assert.equal(isMutatingShellCommand('git reset --hard'), true);
  assert.equal(isMutatingShellCommand('git clean -fd'), true);
  assert.equal(isMutatingShellCommand('git restore src/index.ts'), true);
});

test('isMutatingShellCommand distinguishes build/package commands vs test commands', () => {
  assert.equal(isMutatingShellCommand('npm test'), false);
  assert.equal(isMutatingShellCommand('npx vitest run'), false);
  assert.equal(isMutatingShellCommand('npx eslint .'), false);
  assert.equal(isMutatingShellCommand('pytest'), false);
  assert.equal(isMutatingShellCommand('tsc --noEmit'), false);

  assert.equal(isMutatingShellCommand('npm run build'), true);
  assert.equal(isMutatingShellCommand('npm install chalk'), true);
  assert.equal(isMutatingShellCommand('npm i chalk'), true);
  assert.equal(isMutatingShellCommand('pnpm add chalk'), true);
  assert.equal(isMutatingShellCommand('cargo build'), true);
  assert.equal(isMutatingShellCommand('pip install requests'), true);
  assert.equal(isMutatingShellCommand('tsc'), true);
  assert.equal(isMutatingShellCommand('npx eslint --fix .'), true);
  assert.equal(isMutatingShellCommand('npx prettier --write .'), true);
});

test('isMutatingShellCommand handles Windows commands', () => {
  assert.equal(isMutatingShellCommand('del file.txt'), true);
  assert.equal(isMutatingShellCommand('move a.txt b.txt'), true);
  assert.equal(isMutatingShellCommand('copy a.txt b.txt'), true);
  assert.equal(isMutatingShellCommand('Out-File -FilePath file.txt'), true);
  assert.equal(isMutatingShellCommand('Set-Content -Path file.txt -Value "foo"'), true);
});

test('isMutatingToolCall correctly classifies standard tools', () => {
  assert.equal(isMutatingToolCall('write_file', { path: 'a.txt', content: 'x' }), true);
  assert.equal(isMutatingToolCall('edit_file', { path: 'a.txt', patch: 'diff' }), true);
  assert.equal(isMutatingToolCall('memory_write', { key: 'k', content: 'v' }), true);

  assert.equal(isMutatingToolCall('read_file', { path: 'a.txt' }), false);
  assert.equal(isMutatingToolCall('list_dir', { path: '.' }), false);
  assert.equal(isMutatingToolCall('search_text', { pattern: 'foo' }), false);
  assert.equal(isMutatingToolCall('web_fetch', { url: 'https://example.com' }), false);
  assert.equal(isMutatingToolCall('code_query', { path: 'a.ts' }), false);
  assert.equal(isMutatingToolCall('repo_probe', {}), false);
  assert.equal(isMutatingToolCall('mcp_validate', { command: 'node x.js' }), false);
  assert.equal(isMutatingToolCall('memory_read', { key: 'k' }), false);
});

test('isMutatingToolCall distinguishes read-only git operations from mutating ones', () => {
  assert.equal(isMutatingToolCall('git', { operation: 'status' }), false);
  assert.equal(isMutatingToolCall('git', JSON.stringify({ operation: 'status' })), false);
  assert.equal(isMutatingToolCall('git', { operation: 'diff' }), false);
  assert.equal(isMutatingToolCall('git', { operation: 'log' }), false);
  assert.equal(isMutatingToolCall('git', { operation: 'show' }), false);
  assert.equal(isMutatingToolCall('git', { operation: 'branch' }), false);

  assert.equal(isMutatingToolCall('git', { operation: 'add' }), true);
  assert.equal(isMutatingToolCall('git', { operation: 'commit' }), true);
  assert.equal(isMutatingToolCall('git', { operation: 'format' }), true);
});

test('isMutatingToolCall inspects run_shell command content', () => {
  assert.equal(isMutatingToolCall('run_shell', { command: 'cat src/cli.ts' }), false);
  assert.equal(isMutatingToolCall('run_shell', JSON.stringify({ command: 'cat src/cli.ts' })), false);
  assert.equal(isMutatingToolCall('run_shell', { command: 'cat << "EOF" > test.txt\nhi\nEOF' }), true);
  assert.equal(isMutatingToolCall('run_shell', { command: 'sed -i "s/a/b/g" test.txt' }), true);
  assert.equal(isMutatingToolCall('run_shell', { command: 'npm run build' }), true);
});

test('countMutatingToolCalls counts mutating tool calls across history', () => {
  const history: Message[] = [
    { role: 'user', content: 'hello' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: '1',
          type: 'function',
          function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.txt' }) },
        },
        {
          id: '2',
          type: 'function',
          function: { name: 'run_shell', arguments: JSON.stringify({ command: 'ls -la' }) },
        },
        {
          id: '3',
          type: 'function',
          function: { name: 'run_shell', arguments: JSON.stringify({ command: 'echo "a" > out.txt' }) },
        },
        {
          id: '4',
          type: 'function',
          function: { name: 'git', arguments: JSON.stringify({ operation: 'status' }) },
        },
        {
          id: '5',
          type: 'function',
          function: { name: 'git', arguments: JSON.stringify({ operation: 'commit' }) },
        },
      ],
    },
  ];

  assert.equal(countMutatingToolCalls(history), 2); // 'echo "a" > out.txt' and git commit
});

test('countMutatingToolCalls excludes calls denied by the read-only phase gate (#424)', () => {
  const history: Message[] = [
    { role: 'user', content: 'plan the fix' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'd1',
          type: 'function',
          function: { name: 'write_file', arguments: JSON.stringify({ path: 'x.ts', content: 'y' }) },
        },
        {
          id: 'r1',
          type: 'function',
          function: { name: 'read_file', arguments: JSON.stringify({ path: 'x.ts' }) },
        },
      ],
    },
    {
      role: 'tool',
      tool_call_id: 'd1',
      content: 'Error: Tool call denied: write_file is mutating and this phase is read-only (planner/reviewer phases may inspect but never modify the workspace).',
    },
    { role: 'tool', tool_call_id: 'r1', content: 'file contents' },
    // A mutating call that ran in a later (executor) phase still counts.
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'e1',
          type: 'function',
          function: { name: 'edit_file', arguments: JSON.stringify({ path: 'x.ts', patch: 'p' }) },
        },
      ],
    },
    { role: 'tool', tool_call_id: 'e1', content: 'applied' },
  ];

  assert.equal(countMutatingToolCalls(history), 1);
});

test('hasWorktreeChanges detects status and head differences', () => {
  assert.equal(hasWorktreeChanges(null, null), false);
  assert.equal(hasWorktreeChanges({ status: '', head: 'abc' }, null), false);
  assert.equal(
    hasWorktreeChanges({ status: '', head: 'abc' }, { status: '', head: 'abc' }),
    false,
  );
  assert.equal(
    hasWorktreeChanges({ status: '', head: 'abc' }, { status: ' M file.ts', head: 'abc' }),
    true,
  );
  assert.equal(
    hasWorktreeChanges({ status: '', head: 'abc' }, { status: '', head: 'def' }),
    true,
  );
});

test('detectSessionMutations accurately detects mutations from tool history and worktree', () => {
  const readOnlyHistory: Message[] = [
    {
      role: 'assistant',
      content: 'I will inspect files.',
      tool_calls: [
        {
          id: '1',
          type: 'function',
          function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.txt' }) },
        },
        {
          id: '2',
          type: 'function',
          function: { name: 'git', arguments: JSON.stringify({ operation: 'status' }) },
        },
      ],
    },
  ];

  const res1 = detectSessionMutations(
    readOnlyHistory,
    { status: '', head: 'abc' },
    { status: '', head: 'abc' },
  );
  assert.equal(res1.hasMutations, false);
  assert.equal(res1.mutatingToolCalls, 0);
  assert.equal(res1.worktreeChanged, false);

  // Even if tool calls were read-only, if worktree changed (e.g. background process or unclassified tool), detected!
  const res2 = detectSessionMutations(
    readOnlyHistory,
    { status: '', head: 'abc' },
    { status: '?? new.txt', head: 'abc' },
  );
  assert.equal(res2.hasMutations, true);
  assert.equal(res2.mutatingToolCalls, 0);
  assert.equal(res2.worktreeChanged, true);

  // If run_shell wrote via redirection (Hermes issue #444 reproduction scenario)
  const shellWriteHistory: Message[] = [
    {
      role: 'assistant',
      content: 'Writing file via shell',
      tool_calls: [
        {
          id: '1',
          type: 'function',
          function: { name: 'run_shell', arguments: JSON.stringify({ command: 'cat << "EOF" > fix.js\nconsole.log(1);\nEOF' }) },
        },
      ],
    },
  ];

  const res3 = detectSessionMutations(
    shellWriteHistory,
    { status: '', head: 'abc' },
    { status: '?? fix.js', head: 'abc' },
  );
  assert.equal(res3.hasMutations, true);
  assert.equal(res3.mutatingToolCalls, 1);
  assert.equal(res3.worktreeChanged, true);
});

test('isWorkspaceMutatingToolCall excludes memory_write from workspace mutations (#448)', () => {
  assert.equal(isWorkspaceMutatingToolCall('write_file', { path: 'a.txt', content: 'x' }), true);
  assert.equal(isWorkspaceMutatingToolCall('edit_file', { path: 'a.txt', patch: 'x' }), true);
  assert.equal(isWorkspaceMutatingToolCall('git', { operation: 'commit' }), true);
  assert.equal(isWorkspaceMutatingToolCall('run_shell', { command: 'echo x > f.txt' }), true);

  // memory_write mutates ~/.sc-agent, not the workspace
  assert.equal(isWorkspaceMutatingToolCall('memory_write', { key: 'k', content: 'v' }), false);

  assert.equal(isWorkspaceMutatingToolCall('read_file', { path: 'a.txt' }), false);
  assert.equal(isWorkspaceMutatingToolCall('git', { operation: 'status' }), false);
});

test('expectsWorkspaceMutation detects mutation-scoped prompts (#448)', () => {
  assert.equal(expectsWorkspaceMutation('fix(engine): zero-mutation turn completion on auto/best-coding'), true);
  assert.equal(expectsWorkspaceMutation('Autonomous implementation for issue #446'), true);
  assert.equal(expectsWorkspaceMutation('Add input validation to the endpoint'), true);
  assert.equal(expectsWorkspaceMutation('Update the README with the new flag'), true);
  assert.equal(expectsWorkspaceMutation('refactor the agent loop'), true);
  assert.equal(expectsWorkspaceMutation('resolve the failing CI checks'), true);

  assert.equal(expectsWorkspaceMutation('summarize the contents of README.md'), false);
  assert.equal(expectsWorkspaceMutation('what is the current date'), false);
  assert.equal(expectsWorkspaceMutation('explain how the agent loop works'), false);
  assert.equal(expectsWorkspaceMutation('list all exported functions in cli.ts'), false);
  assert.equal(expectsWorkspaceMutation(''), false);
});

test('declaresNoChangesNeeded detects explicit no-change verdicts (#448)', () => {
  assert.equal(declaresNoChangesNeeded('No changes are required — the feature is already implemented.'), true);
  assert.equal(declaresNoChangesNeeded('nothing to commit, working tree clean'), true);
  assert.equal(declaresNoChangesNeeded('The requested option is already present in the config.'), true);
  assert.equal(declaresNoChangesNeeded('This was a read-only question; no modifications were necessary.'), true);
  assert.equal(declaresNoChangesNeeded('No files were changed.'), true);
  assert.equal(declaresNoChangesNeeded('The task does not require any edits.'), true);

  assert.equal(declaresNoChangesNeeded('I will now apply the fix to parser.ts.'), false);
  assert.equal(declaresNoChangesNeeded('Updated parser.ts with the guard clause.'), false);
  assert.equal(declaresNoChangesNeeded('Here is the plan for the refactor.'), false);
  assert.equal(declaresNoChangesNeeded(''), false);
});

test('getWorkspaceGitState and hasWorktreeChanges work on actual git repo', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sc-git-test-'));
  try {
    spawnSync('git', ['init', '-b', 'main'], { cwd: tmp });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: tmp });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmp });

    const before = getWorkspaceGitState(tmp);
    assert.ok(before !== null);
    // repo top-level is captured for repo-relative path resolution (#464)
    assert.equal(typeof before.root, 'string');
    assert.ok((before.root ?? '').length > 0);

    writeFileSync(join(tmp, 'file.txt'), 'hello');
    const after = getWorkspaceGitState(tmp);
    assert.ok(after !== null);

    assert.equal(hasWorktreeChanges(before, after), true);

    // Commit changes
    spawnSync('git', ['add', '.'], { cwd: tmp });
    spawnSync('git', ['commit', '-m', 'initial'], { cwd: tmp });

    const afterCommit = getWorkspaceGitState(tmp);
    assert.ok(afterCommit !== null);
    assert.equal(hasWorktreeChanges(after, afterCommit), true);
    assert.equal(hasWorktreeChanges(afterCommit, afterCommit), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

function committedRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'fingerprint-'));
  const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root });
  writeFileSync(join(root, 'a.ts'), 'a\n');
  writeFileSync(join(root, '.gitignore'), 'dist/\n');
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'base');
  return root;
}

test('getWorkspaceFingerprint: null without a commit; excluded paths do not change it', () => {
  const empty = mkdtempSync(join(tmpdir(), 'fingerprint-'));
  spawnSync('git', ['init', '-q'], { cwd: empty });
  try {
    assert.equal(getWorkspaceFingerprint(empty), null);
  } finally { rmSync(empty, { recursive: true, force: true }); }
  const root = committedRepo();
  try {
    const audit = join(root, 'audit.jsonl');
    writeFileSync(audit, '{}\n');
    const base = getWorkspaceFingerprint(root, [audit]);
    assert.ok(base);
    writeFileSync(audit, '{}\n{}\n');
    assert.equal(getWorkspaceFingerprint(root, [audit]), base);
    assert.notEqual(getWorkspaceFingerprint(root), base);
    writeFileSync(join(root, 'a.ts'), 'b\n');
    assert.notEqual(getWorkspaceFingerprint(root, [audit]), base);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ignoredChangedSince: sees writes, creations and removals under ignored paths; null past the limit', async () => {
  const root = committedRepo();
  try {
    mkdirSync(join(root, 'dist', 'deep'), { recursive: true });
    writeFileSync(join(root, 'dist/a.js'), 'x\n');
    writeFileSync(join(root, 'dist/deep/b.js'), 'x\n');
    const bBase = ignoredBaseline(root, [join(root, 'dist/deep/b.js')])!;
    const since = Date.now() + 20;
    while (Date.now() < since + 10) await new Promise(r => setTimeout(r, 5));
    assert.equal(ignoredChangedSince(root, since), false);
    assert.equal(ignoredChangedSince(root, since, [], 2), null);
    writeFileSync(join(root, 'dist/deep/b.js'), 'y\n'); // in-place write: the directory mtime stays
    assert.equal(ignoredChangedSince(root, since), true);
    assert.equal(ignoredChangedSince(root, since, [join(root, 'dist/deep/b.js')], undefined, bBase), false, 'an excluded path is skipped');
    rmSync(join(root, 'dist/a.js'));
    assert.equal(ignoredChangedSince(root, since, [join(root, 'dist/deep/b.js')], undefined, bBase), true, 'a removal moves the directory mtime');
    assert.equal(ignoredChangedSince(join(tmpdir()), since), null, 'not a repository');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('exclusions match when the workspace is reached through a symlink (macOS /var -> /private/var)', async () => {
  const real = committedRepo();
  const holder = mkdtempSync(join(tmpdir(), 'fingerprint-link-'));
  const link = join(holder, 'repo');
  try {
    symlinkSync(real, link, 'junction'); // a junction needs no privilege on Windows
    const audit = join(link, 'audit.jsonl');
    writeFileSync(audit, '{}\n');
    const base = getWorkspaceFingerprint(link, [audit]);
    assert.ok(base);
    writeFileSync(audit, '{}\n{}\n');
    assert.equal(getWorkspaceFingerprint(link, [audit]), base);
    mkdirSync(join(link, 'dist'));
    writeFileSync(join(link, 'dist', 'audit.jsonl'), '{}\n');
    const linkBase = ignoredBaseline(link, [join(link, 'dist', 'audit.jsonl')])!;
    const since = Date.now() + 20;
    while (Date.now() < since + 10) await new Promise(r => setTimeout(r, 5));
    writeFileSync(join(link, 'dist', 'audit.jsonl'), '{}\n{}\n');
    assert.equal(ignoredChangedSince(link, since, [join(link, 'dist', 'audit.jsonl')], undefined, linkBase), false);
    assert.equal(ignoredChangedSince(link, since), true);
  } finally {
    rmSync(holder, { recursive: true, force: true });
    rmSync(real, { recursive: true, force: true });
  }
});

const tick = async (ms = 20) => {
  const until = Date.now() + ms;
  while (Date.now() < until) await new Promise(r => setTimeout(r, 5));
};

test('ignoredChangedSince: a removed ignored file at the root or in a partly ignored directory is seen through the start-of-run directories', async () => {
  const root = committedRepo();
  try {
    writeFileSync(join(root, '.gitignore'), 'dist/\n*.log\n');
    mkdirSync(join(root, 'sub'));
    writeFileSync(join(root, 'sub', 'keep.ts'), 'k\n');
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], { cwd: root });
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'more'], { cwd: root });
    writeFileSync(join(root, 'top.log'), 'x\n');
    writeFileSync(join(root, 'sub', 'x.log'), 'x\n');
    const base = ignoredBaseline(root);
    assert.ok(base && base.dirs.length === 2, String(base?.dirs));
    await tick();
    const since = Date.now();
    await tick();
    assert.equal(ignoredChangedSince(root, since, [], undefined, base!), false);
    rmSync(join(root, 'sub', 'x.log'));
    assert.equal(ignoredChangedSince(root, since), false, 'git no longer lists it: invisible without the start-of-run dirs');
    assert.equal(ignoredChangedSince(root, since, [], undefined, base!), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ignoredChangedSince: works from a subdirectory of the repository', async () => {
  const root = committedRepo();
  try {
    mkdirSync(join(root, 'src'));
    mkdirSync(join(root, 'dist'));
    writeFileSync(join(root, 'dist', 'old.js'), 'old\n');
    await tick();
    const since = Date.now();
    await tick();
    const sub = join(root, 'src');
    assert.equal(ignoredChangedSince(sub, since), false);
    writeFileSync(join(root, 'dist', 'old.js'), 'new\n');
    assert.equal(ignoredChangedSince(sub, since), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ignoredChangedSince: an entry that cannot be inspected is unknown, not unchanged', async (ctx) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) ctx.skip(); // no POSIX modes / root bypasses them
  const root = committedRepo();
  try {
    mkdirSync(join(root, 'dist'));
    writeFileSync(join(root, 'dist', 'a.js'), 'a\n');
    chmodSync(join(root, 'dist'), 0o600); // readable listing, entries cannot be stat'ed
    await tick();
    const since = Date.now();
    await tick();
    assert.equal(ignoredChangedSince(root, since), null);
  } finally {
    chmodSync(join(root, 'dist'), 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

test('getWorkspaceFingerprint: a same-size rewrite of an untracked file with its mtime restored still changes it', async () => {
  const root = committedRepo();
  try {
    const file = join(root, 'notes.txt');
    writeFileSync(file, 'aaaa\n');
    utimesSync(file, 1_700_000_000, 1_700_000_000); // a whole second, restorable exactly
    const base = getWorkspaceFingerprint(root);
    await tick();
    writeFileSync(file, 'bbbb\n');
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    assert.equal(statSync(file).mtimeMs, 1_700_000_000_000);
    assert.notEqual(getWorkspaceFingerprint(root), base);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ignoredChangedSince: the root is watched even with no ignored entries (an ignored file created and removed there)', async () => {
  const root = committedRepo();
  try {
    writeFileSync(join(root, '.gitignore'), '*.log\n');
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'logs'], { cwd: root });
    const base = ignoredBaseline(root);
    assert.deepEqual(base?.dirs, []);
    await tick();
    const since = Date.now();
    await tick();
    assert.equal(ignoredChangedSince(root, since, [], undefined, base!), false);
    writeFileSync(join(root, 'tmp.log'), 'x\n');
    rmSync(join(root, 'tmp.log'));
    assert.equal(ignoredChangedSince(root, since, [], undefined, base!), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('getWorkspaceFingerprint: an untracked symlink retargeted to another missing path changes it', async (ctx) => {
  const root = committedRepo();
  try {
    try {
      symlinkSync('missing-a', join(root, 'link'));
    } catch {
      ctx.skip(); // symlinks need a privilege on some Windows hosts
    }
    const base = getWorkspaceFingerprint(root);
    assert.ok(base);
    await tick();
    rmSync(join(root, 'link'));
    symlinkSync('missing-b', join(root, 'link'));
    assert.notEqual(getWorkspaceFingerprint(root), base);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ignoredChangedSince: a directory holding an excluded file is compared by its names, not its times', async () => {
  const root = committedRepo();
  try {
    mkdirSync(join(root, 'dist'));
    const own = join(root, 'dist', 'audit.jsonl');
    writeFileSync(own, '{}\n');
    writeFileSync(join(root, 'dist', 'other.js'), 'x\n');
    const base = ignoredBaseline(root, [own]);
    assert.ok(base);
    await tick();
    const since = Date.now();
    await tick();
    writeFileSync(own, '{}\n{}\n');
    const later = new Date(Date.now() + 5_000);
    utimesSync(join(root, 'dist'), later, later); // some filesystems move the directory's times on such writes
    assert.equal(ignoredChangedSince(root, since, [own], undefined, base!), false);
    assert.equal(ignoredChangedSince(root, since, [], undefined, base!), true, 'without the exclusion the times count');
    writeFileSync(join(root, 'dist', 'zz.js'), 'n\n'); // sorts last: only the count differs
    assert.equal(ignoredChangedSince(root, since, [own], undefined, base!), true, 'a new name is a change');
    rmSync(join(root, 'dist', 'zz.js'));
    rmSync(join(root, 'dist', 'other.js'));
    assert.equal(ignoredChangedSince(root, since, [own], undefined, base!), true, 'a removed name is a change');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ignoredChangedSince: an in-place rewrite of an ignored file with its mtime restored is seen through ctime', async () => {
  const root = committedRepo();
  try {
    mkdirSync(join(root, 'dist'));
    const file = join(root, 'dist', 'a.js');
    writeFileSync(file, 'aaaa\n');
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    await tick();
    const since = Date.now();
    await tick();
    assert.equal(ignoredChangedSince(root, since), false);
    writeFileSync(file, 'bbbb\n'); // in place: the directory times stay
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    assert.ok(statSync(file).mtimeMs < since && statSync(join(root, 'dist')).mtimeMs < since);
    assert.equal(ignoredChangedSince(root, since), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('getWorkspaceFingerprint: from a subdirectory it covers the whole repository and honours exclusions', () => {
  const root = committedRepo();
  try {
    const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root });
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'b.ts'), 'b\n');
    git('add', '.'); git('commit', '-qm', 'src');
    const sub = join(root, 'src');
    const subAudit = join(sub, 'audit.jsonl');
    const rootAudit = join(root, 'audit.jsonl');
    writeFileSync(subAudit, '{}\n');
    writeFileSync(rootAudit, '{}\n');
    const base = getWorkspaceFingerprint(sub, [subAudit, rootAudit]);
    assert.ok(base);
    writeFileSync(subAudit, '{}\n{}\n');
    writeFileSync(rootAudit, '{}\n{}\n');
    assert.equal(getWorkspaceFingerprint(sub, [subAudit, rootAudit]), base, 'excluded paths in and outside the subdirectory');
    const changed = (label: string) => {
      const now = getWorkspaceFingerprint(sub, [subAudit, rootAudit]);
      assert.ok(now !== null && now !== base, label); // a null fingerprint is unknown, not a detected change
    };
    writeFileSync(join(root, 'notes.txt'), 'n\n');
    changed('an untracked file outside the subdirectory');
    rmSync(join(root, 'notes.txt'));
    assert.equal(getWorkspaceFingerprint(sub, [subAudit, rootAudit]), base);
    writeFileSync(join(root, 'a.ts'), 'changed\n');
    changed('a tracked file outside the subdirectory');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
