// Security workflow regression guard (#535): .github/workflows/security-scan.yml
// used to pass `base: main`/`head: HEAD` to trufflesecurity/trufflehog. Those
// refs resolve to the same commit on `push` (to main) and `schedule` runs, so
// the action exited 1 with "BASE and HEAD commits are the same" on every main
// push and daily cron — a permanently red gate teaches everyone to ignore it.
// These checks fail CI instead:
//
//   * the TruffleHog step must not set `base:`/`head:` inputs — with no
//     explicit range the action derives one per event type (push:
//     before..after, falling back to full history when `before` is the zero
//     SHA; pull_request: base.sha..head.sha; schedule/workflow_dispatch: the
//     full repository)
//   * `workflow_dispatch` stays registered so the scan can be verified on
//     demand without waiting for the daily cron
//   * the secret-scan checkout keeps `fetch-depth: 0` (full history is what
//     makes range and whole-repo scans possible)
//   * the action ref stays pinned to a 40-char commit SHA, not a mutable
//     branch like `@main`
//   * `--only-verified` stays in extra_args — verified-secret findings are
//     what fail the job
//   * pr-security-checks.yml's dependency-review step keeps its per-dependency
//     license exemption for TruffleHog: the pinned action is AGPL-3.0, which
//     the deny-licenses gate rejects even though the scanner is CI-only and
//     never ships. Losing the exemption re-fails Dependency Review on the
//     next PR that touches the workflow.

import { afterAll, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKFLOW_PATH = path.resolve(SRC_DIR, '..', '.github', 'workflows', 'security-scan.yml');
const PR_CHECKS_PATH = path.resolve(SRC_DIR, '..', '.github', 'workflows', 'pr-security-checks.yml');

function workflow(): string {
  return readFileSync(WORKFLOW_PATH, 'utf-8');
}

/** The `on:` mapping — from the `on:` key to the next top-level key. */
function onBlock(yaml: string): string {
  const start = /^on:/m.exec(yaml);
  const end = /^permissions:/m.exec(yaml);
  assert.ok(start && end && end.index > start.index, 'security-scan.yml missing on:/permissions: blocks');
  return yaml.slice(start.index, end.index);
}

/** The `secret-scan` job block — from `  secret-scan:` to the next job key. */
function secretScanJob(yaml: string): string {
  const start = /^ {2}secret-scan:\s*$/m.exec(yaml);
  assert.ok(start, 'security-scan.yml missing the secret-scan job');
  const nextJob = /^ {2}\w[\w-]*:\s*$/gm;
  nextJob.lastIndex = start.index + 1;
  const end = nextJob.exec(yaml);
  return yaml.slice(start.index, end ? end.index : yaml.length);
}

/** Split a block into per-step chunks on `- name:` boundaries. */
function stepChunks(block: string): string[] {
  const matches = [...block.matchAll(/^\s+-\s+name:/gm)];
  return matches.map((m, i) =>
    block.slice(m.index!, i + 1 < matches.length ? matches[i + 1].index! : block.length)
  );
}

function trufflehogStep(yaml: string): string {
  const step = stepChunks(secretScanJob(yaml)).find((chunk) => chunk.includes('trufflesecurity/trufflehog'));
  assert.ok(step, 'security-scan.yml has no trufflesecurity/trufflehog step');
  return step;
}

test('security-scan: workflow exists, is tab-free and keeps push/PR/schedule/dispatch triggers', () => {
  assert.ok(existsSync(WORKFLOW_PATH), 'missing .github/workflows/security-scan.yml');
  const yaml = workflow();
  assert.ok(!yaml.includes('\t'), 'security-scan.yml contains a tab — YAML forbids tab indentation');

  const on = onBlock(yaml);
  for (const trigger of ['push:', 'pull_request:', 'schedule:', 'workflow_dispatch:']) {
    assert.match(
      on,
      new RegExp(`^  ${trigger}\\s*$`, 'm'),
      `security-scan.yml on: missing the "${trigger.slice(0, -1)}" trigger`
    );
  }
});

test('security-scan: TruffleHog step declares no explicit base/head refs', () => {
  const step = trufflehogStep(workflow());
  for (const input of ['base', 'head']) {
    assert.ok(
      !new RegExp(`^\\s+${input}:`, 'm').test(step),
      `TruffleHog step sets \`${input}:\` — fixed refs resolve to the same commit on push/schedule, reintroducing the base==head failure (#535)`
    );
  }
});

test('security-scan: TruffleHog stays SHA-pinned and verified-only', () => {
  const step = trufflehogStep(workflow());
  assert.match(
    step,
    /uses:\s*trufflesecurity\/trufflehog@[0-9a-f]{40}\b/,
    'TruffleHog must be pinned to a full commit SHA — a mutable @main ref can drift back into the broken config'
  );
  assert.match(step, /--only-verified/, 'TruffleHog step must keep --only-verified reporting semantics');
});

test('security-scan: dependency review exempts CI-only TruffleHog without weakening the license gate', () => {
  const yaml = readFileSync(PR_CHECKS_PATH, 'utf-8');
  const step = stepChunks(yaml).find((chunk) => chunk.includes('actions/dependency-review-action'));
  assert.ok(step, 'pr-security-checks.yml has no actions/dependency-review-action step');

  // The policy itself must stay: AGPL remains denied for everything else —
  // the exemption is per-dependency, not a removal of the license gate.
  assert.match(step, /deny-licenses:[^\n]*AGPL-3\.0/, 'dependency-review must keep denying AGPL-3.0');

  // The exemption must name the same action the workflow pins. Matching is
  // version-less in the action, so the purl covers future SHA re-pins.
  assert.match(
    trufflehogStep(workflow()),
    /uses:\s*trufflesecurity\/trufflehog@[0-9a-f]{40}\b/,
    'exemption presumes the SHA-pinned TruffleHog action — re-check it if the scanner changes'
  );
  assert.match(
    step,
    /allow-dependencies-licenses:[^\n]*pkg:githubactions\/trufflesecurity\/trufflehog\b/,
    'dependency-review must exempt pkg:githubactions/trufflesecurity/trufflehog — the AGPL-3.0 CI scanner otherwise fails the license gate'
  );
});

test('security-scan: secret-scan checkout keeps fetch-depth: 0', () => {
  assert.match(
    secretScanJob(workflow()),
    /fetch-depth:\s*0/,
    'secret-scan checkout needs fetch-depth: 0 — push ranges and full-history scans require the full clone'
  );
});

// ---------------------------------------------------------------------------
// Tracking/telemetry rule (malware-scan job). Policy (SECURITY.md "Tracking &
// Telemetry"): telemetry or tracking that sends data off the machine is
// prohibited; a content-free local run summary written to a descriptor the
// launcher provides (`--telemetry-fd`, #643) is not egress and is allowed.
// The fixtures (test/fixtures/security-scan/*.txt) run the workflow's own TRACKING_RE through the real
// `grep -E` (the job's engine), so a rule edit that stops catching egress —
// or starts flagging local summaries — fails here before it reaches CI.


interface TrackingRule {
  tracking: string;
  word: string;
  egress: string;
}

/** The three single-quoted EREs and their composition, read from the workflow. */
function trackingRule(yaml: string): TrackingRule {
  const read = (name: string): string => {
    const m = new RegExp(`^\\s+${name}='([^'\\n]+)'\\s*$`, 'm').exec(yaml);
    assert.ok(m, `security-scan.yml malware-scan must define ${name}='…' (single-quoted ERE)`);
    return m[1];
  };
  // The composition the fixtures emulate must be the one the job runs.
  assert.ok(
    yaml.includes('telemetry_near_egress() { echo "${WINDOW_INPUT}" | grep -E -C3 "$EGRESS_RE" | grep -n -E "$TELEMETRY_WORD_RE"; }'),
    'telemetry_near_egress must be: lines within 3 of an EGRESS_RE match that contain TELEMETRY_WORD_RE',
  );
  assert.match(
    yaml,
    /if scan_grep "\$TRACKING_RE" \|\| telemetry_near_egress; then\s+echo "⚠️  WARNING: Potential tracking code detected"\s+exit 1/,
    'the tracking checks must still fail the job',
  );
  return { tracking: read('TRACKING_RE'), word: read('TELEMETRY_WORD_RE'), egress: read('EGRESS_RE') };
}

// The job runs GNU grep on ubuntu-latest. Patterns go through files (-f) so
// no platform's argv conversion can alter them (Git-for-Windows' MSYS grep
// mangles an ERE passed as an argument).
const grepAvailable = spawnSync('grep', ['--version'], { encoding: 'utf-8' }).status === 0;
const patternDir = mkdtempSync(path.join(tmpdir(), 'sc-scan-re-'));
afterAll(() => rmSync(patternDir, { recursive: true, force: true }));

function patternFile(name: string, pattern: string): string {
  const file = path.join(patternDir, name);
  writeFileSync(file, `${pattern}\n`);
  return file;
}

function grep(args: string[], input: string): string {
  const r = spawnSync('grep', args, { input, encoding: 'utf-8' });
  assert.ok(r.status === 0 || r.status === 1, `grep ${args.join(' ')} failed (status ${r.status}): ${r.stderr}`);
  return r.status === 0 ? r.stdout : '';
}

/** Emulates the job: TRACKING_RE on any line, or telemetry within 3 lines of egress. */
function flagged(rule: TrackingRule, sample: string): boolean {
  const input = `${sample}\n`;
  if (grep(['-E', '-f', patternFile('tracking.re', rule.tracking)], input) !== '') return true;
  const window = grep(['-E', '-C3', '-f', patternFile('egress.re', rule.egress)], input);
  return window !== '' && grep(['-E', '-f', patternFile('word.re', rule.word)], window) !== '';
}

const FIXTURE_DIR = path.resolve(SRC_DIR, '..', 'test', 'fixtures', 'security-scan');

/** One sample per line (blank and '#' lines skipped). */
function fixtureLines(name: string): string[] {
  const lines = readFileSync(path.join(FIXTURE_DIR, name), 'utf-8')
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '' && !l.startsWith('#'));
  assert.ok(lines.length >= 3, `${name} must hold samples`);
  return lines;
}

/** Multi-line samples separated by a line holding only `----`. */
function fixtureBlocks(name: string): string[] {
  const blocks = readFileSync(path.join(FIXTURE_DIR, name), 'utf-8')
    .split(/\r?\n/)
    .filter((l) => !l.startsWith('#'))
    .join('\n')
    .split(/^----$/m)
    .map((b) => b.trim())
    .filter((b) => b !== '');
  assert.ok(blocks.length >= 3, `${name} must hold samples`);
  return blocks;
}

test.skipIf(!grepAvailable)('security-scan: tracking rule flags every data-egress fixture', () => {
  const rule = trackingRule(workflow());
  const samples = [...fixtureLines('tracking-egress.txt'), ...fixtureBlocks('tracking-egress-multiline.txt')];
  const missed = samples.filter((sample) => !flagged(rule, sample));
  assert.deepEqual(missed, [], 'egress samples the tracking rule no longer catches');
});

test.skipIf(!grepAvailable)('security-scan: tracking rule allows a local launcher-fd run summary', () => {
  const rule = trackingRule(workflow());
  const samples = [...fixtureLines('tracking-local.txt'), ...fixtureBlocks('tracking-local-multiline.txt')];
  const wrongly = samples.filter((sample) => flagged(rule, sample));
  assert.deepEqual(wrongly, [], 'local (non-egress) samples the tracking rule wrongly flags');
});

// The real step, run in pull_request mode against a temporary git repo. The
// window must see the unchanged lines around a change: a one-line edit that
// adds a telemetry field next to an existing egress call is egress, while a local
// summary write is not. Needs bash and git; the job itself runs on
// ubuntu-latest, so Windows (MSYS argv handling) is not exercised here.
const bashAndGit = process.platform !== 'win32'
  && spawnSync('bash', ['--version']).status === 0
  && spawnSync('git', ['--version']).status === 0;

/** The malware-scan step from scan-input selection through the tracking check, for one event. */
function trackingStepScript(yaml: string, event: string): string {
  const start = yaml.indexOf('if [ "${{ github.event_name }}" = "pull_request" ]; then');
  const marker = 'echo "⚠️  WARNING: Potential tracking code detected"';
  const end = yaml.indexOf('fi', yaml.indexOf(marker));
  assert.ok(start > 0 && end > start, 'malware-scan step layout changed');
  return yaml.slice(start, end + 2)
    .split('\n')
    .map((l) => l.replace(/^ {10}/, ''))
    .join('\n')
    .replaceAll('${{ github.event_name }}', event)
    .replaceAll('${{ github.base_ref }}', 'main');
}

/** The whole malware-scan step body from scan-input selection to its last line, for one event. */
function fullStepScript(yaml: string, event: string): string {
  const start = yaml.indexOf('if [ "${{ github.event_name }}" = "pull_request" ]; then');
  const last = 'echo "✅ No suspicious patterns detected"';
  const end = yaml.indexOf(last, start);
  assert.ok(start > 0 && end > start, 'malware-scan step layout changed');
  return yaml.slice(start, end + last.length)
    .split('\n')
    .map((l) => l.replace(/^ {10}/, ''))
    .join('\n')
    .replaceAll('${{ github.event_name }}', event)
    .replaceAll('${{ github.base_ref }}', 'main');
}

const PR_CONTEXT = path.join(FIXTURE_DIR, 'pr-context');

// Git exports GIT_DIR, GIT_INDEX_FILE and friends to hooks. This test runs
// from the pre-commit hook (vitest --changed), and inherited GIT_* variables
// would point the scratch repo's commands at the real repository's index.
// Every git and bash call below therefore runs without them.
function scratchEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
}

interface StepRun { status: number | null; output: string }

/**
 * Commit `base` files on main, then `change` files on a branch, and run the
 * real step for `event`. `baseRef: false` leaves origin/main undefined, as on
 * a checkout without the base branch.
 */
function runStep(opts: {
  base: Record<string, string>;
  change: Record<string, string>;
  event: 'pull_request' | 'push';
  baseRef?: boolean;
  /** Start the PR branch as an orphan, so it shares no history with main. */
  unrelatedBase?: boolean;
  /** .gitattributes content the PR adds. */
  attributes?: string;
  /** Repository git config set before the step runs, e.g. ['diff.suppressBlankEmpty', 'true']. */
  config?: Array<[string, string]>;
  /** Run the whole step (every rule), not only through the tracking check. */
  allRules?: boolean;
}): StepRun {
  const repo = mkdtempSync(path.join(tmpdir(), 'sc-scan-pr-'));
  try {
    const git = (...args: string[]): void => {
      const r = spawnSync('git', ['-c', 'user.name=scan-test', '-c', 'user.email=scan-test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, env: scratchEnv(), encoding: 'utf-8' });
      assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    };
    const put = (files: Record<string, string>): void => {
      for (const [target, fixture] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(repo, target)), { recursive: true });
        copyFileSync(path.join(PR_CONTEXT, fixture), path.join(repo, target));
      }
    };
    git('init', '-q', '-b', 'main');
    put(opts.base);
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    if (opts.baseRef !== false) git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('checkout', '-q', ...(opts.unrelatedBase ? ['--orphan', 'pr'] : ['-b', 'pr']));
    put(opts.change);
    if (opts.attributes !== undefined) writeFileSync(path.join(repo, '.gitattributes'), opts.attributes);
    git('add', '-A');
    git('commit', '-q', '-m', 'change');
    for (const [key, value] of opts.config ?? []) git('config', key, value);
    // Actions runs a `run:` step as `bash -e {0}`.
    const script = opts.allRules ? fullStepScript(workflow(), opts.event) : trackingStepScript(workflow(), opts.event);
    const r = spawnSync('bash', ['-e', '-c', script], { cwd: repo, env: scratchEnv(), encoding: 'utf-8' });
    assert.ok(r.status === 0 || r.status === 1, `step script failed to run (status ${r.status}): ${r.stderr}`);
    return { status: r.status, output: `${r.stdout}${r.stderr}` };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

/** Run the PR-mode step; true when it fails the job. */
function prStepFlags(base: Record<string, string>, change: Record<string, string>): boolean {
  return runStep({ base, change, event: 'pull_request' }).status === 1;
}

test.skipIf(!bashAndGit)('security-scan: on PRs, telemetry added next to an existing egress call is flagged', () => {
  assert.equal(
    prStepFlags({ 'src/provider.ts': 'provider.base.txt' }, { 'src/provider.ts': 'provider.adds-telemetry.txt' }),
    true,
    'a one-line edit adding a telemetry field 3 lines below an unchanged egress call must fail the job',
  );
});

test.skipIf(!bashAndGit)('security-scan: the scratch-repo helper ignores inherited GIT_* variables', () => {
  // Simulate the hook environment: a GIT_INDEX_FILE that must stay untouched.
  const guard = mkdtempSync(path.join(tmpdir(), 'sc-scan-guard-'));
  const index = path.join(guard, 'index');
  writeFileSync(index, 'sentinel');
  const saved = process.env.GIT_INDEX_FILE;
  process.env.GIT_INDEX_FILE = index;
  try {
    assert.equal(scratchEnv().GIT_INDEX_FILE, undefined);
    assert.equal(prStepFlags({ 'src/provider.ts': 'provider.base.txt' }, { 'src/provider.ts': 'provider.adds-field.txt' }), false);
    assert.equal(readFileSync(index, 'utf-8'), 'sentinel', 'the inherited index file must not be written');
  } finally {
    if (saved === undefined) delete process.env.GIT_INDEX_FILE; else process.env.GIT_INDEX_FILE = saved;
    rmSync(guard, { recursive: true, force: true });
  }
});

test.skipIf(!bashAndGit)('security-scan: on PRs, unrelated edits near egress and a local summary write pass', () => {
  assert.equal(
    prStepFlags({ 'src/provider.ts': 'provider.base.txt' }, { 'src/provider.ts': 'provider.adds-field.txt' }),
    false,
    'an edit next to an egress call that carries no telemetry must pass',
  );
  assert.equal(
    prStepFlags({ 'src/provider.ts': 'provider.base.txt' }, { 'src/sink.ts': 'local-summary.txt' }),
    false,
    'a local launcher-fd summary write must pass',
  );
});

// #647 follow-ups from the #644 re-audit.

test.skipIf(!bashAndGit)('security-scan: a PR scan fails closed when the base ref is missing', () => {
  const r = runStep({
    base: { 'src/provider.ts': 'provider.base.txt' },
    change: { 'src/provider.ts': 'provider.adds-telemetry.txt' },
    event: 'pull_request',
    baseRef: false,
  });
  assert.equal(r.status, 1, `a missing base must fail the job, not scan nothing\n${r.output}`);
  assert.match(r.output, /base ref origin\/main not found/);
});

test.skipIf(!bashAndGit)('security-scan: push mode runs the window check over the full tree', () => {
  const r = runStep({
    base: { 'src/provider.ts': 'provider.base.txt' },
    change: { 'src/provider.ts': 'provider.adds-telemetry.txt' },
    event: 'push',
  });
  assert.equal(r.status, 1, `push mode must flag telemetry 3 lines from an egress call\n${r.output}`);
  assert.match(r.output, /Scan scope: full tree/);
});

test.skipIf(!bashAndGit)('security-scan: windows never join lines from different hunks', () => {
  // The egress call ends one hunk's context and the telemetry line starts the
  // next hunk's context; in the file they are 8 lines apart.
  const r = runStep({
    base: { 'src/report.ts': 'separated.base.txt' },
    change: { 'src/report.ts': 'separated.changed.txt' },
    event: 'pull_request',
  });
  assert.equal(r.status, 0, `lines 8 apart in the file must not share a window\n${r.output}`);
});

for (const [name, fixture] of [
  ['starts with ++ (looks like a +++ header in the diff)', 'counter.adds-plusplus.txt'],
  ['starts with an inline /**/ comment', 'counter.adds-inline-comment.txt'],
] as const) {
  test.skipIf(!bashAndGit)(`security-scan: an added line that ${name} is still scanned`, () => {
    const r = runStep({
      base: { 'src/counter.ts': 'counter.base.txt' },
      change: { 'src/counter.ts': fixture },
      event: 'pull_request',
    });
    assert.equal(r.status, 1, `the added line must reach the scan\n${r.output}`);
  });
}

// #649 follow-ups from the #648 audit.

for (const attributes of ['*.ts binary\n', '*.ts -diff\n']) {
  test.skipIf(!bashAndGit)(`security-scan: a PR-added .gitattributes (${attributes.trim()}) cannot hide the diff`, () => {
    const r = runStep({
      base: { 'src/provider.ts': 'provider.base.txt' },
      change: { 'src/provider.ts': 'provider.adds-telemetry.txt' },
      event: 'pull_request',
      attributes,
    });
    assert.equal(r.status, 1, r.output);
    assert.match(r.output, /Potential tracking code detected/);
  });
}

test.skipIf(!bashAndGit)('security-scan: diff.suppressBlankEmpty cannot desync the parser and hide a later file', () => {
  const r = runStep({
    // Two blank context lines in a.ts; z.ts then has context before its
    // added line, so a parser that skipped the blanks would run past it.
    base: { 'src/a.ts': 'blank.base.txt', 'src/z.ts': 'tail.base.txt' },
    change: { 'src/a.ts': 'blank.changed.txt', 'src/z.ts': 'tail.adds-eval.txt' },
    event: 'pull_request',
    config: [['diff.suppressBlankEmpty', 'true']],
    allRules: true,
  });
  assert.equal(r.status, 1, r.output);
  assert.match(r.output, /eval\(\) usage detected/);
  assert.match(r.output, /^\d+:\+.*\beval\b/m, 'scan-input lines keep their + prefix');
});

test.skipIf(!bashAndGit)('security-scan: a PR with no merge base fails closed', () => {
  const r = runStep({
    base: { 'src/provider.ts': 'provider.base.txt' },
    change: { 'src/provider.ts': 'provider.adds-telemetry.txt' },
    event: 'pull_request',
    unrelatedBase: true,
  });
  assert.equal(r.status, 1, r.output);
  assert.match(r.output, /git diff against origin\/main failed/);
});

test.skipIf(!bashAndGit)('security-scan: an added ++ line reaches the scan input (not only the window)', () => {
  // Only a SCAN_INPUT rule can catch this line; the window check ignores it.
  const r = runStep({
    base: { 'src/counter.ts': 'counter.base.txt' },
    change: { 'src/counter.ts': 'counter.adds-plusplus-eval.txt' },
    event: 'pull_request',
    allRules: true,
  });
  assert.equal(r.status, 1, r.output);
  assert.match(r.output, /eval\(\) usage detected/);
  assert.match(r.output, /^\d+:\+\+\+.*\beval\b/m);
});

test.skipIf(!bashAndGit)('security-scan: "\\ No newline" markers are not counted and the last added line is kept', () => {
  // The added line is the last body line of its hunk, between two
  // "\\ No newline at end of file" markers, and another file follows.
  const r = runStep({
    base: { 'src/a.ts': 'nonl.base.txt' },
    change: { 'src/a.ts': 'nonl.adds-eval.txt', 'src/b.ts': 'counter.base.txt' },
    event: 'pull_request',
    allRules: true,
  });
  assert.equal(r.status, 1, r.output);
  assert.match(r.output, /eval\(\) usage detected/);
  assert.doesNotMatch(r.output, /could not parse the diff/);
});

/** The DIFF_AWK program from the workflow. */
function diffAwk(yaml: string): string {
  const m = /DIFF_AWK='\n([\s\S]*?)\n\s*'\n/.exec(yaml);
  assert.ok(m, 'DIFF_AWK program not found');
  return m[1];
}

const awkAvailable = process.platform !== 'win32' && spawnSync('awk', ['BEGIN{}']).status === 0;

test.skipIf(!awkAvailable)('security-scan: the diff parser fails on a line it cannot place inside a hunk', () => {
  const program = diffAwk(workflow());
  const run = (diff: string) => spawnSync('awk', ['-v', 'mode=added', program], { input: diff, env: scratchEnv(), encoding: 'utf-8' }).status;
  const header = 'diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n';
  assert.equal(run(`${header}@@ -1,2 +1,2 @@\n-a\n+b\n c\n`), 0, 'a well-formed hunk parses');
  assert.equal(run(`${header}@@ -1,1 +1,1 @@\n-a\n+b\n\\ No newline at end of file\n`), 0, 'a no-newline marker is not a body line');
  assert.equal(run(`${header}@@ -1,3 +1,3 @@\n-a\n+b\n\n c\n`), 0, 'an empty body line counts as context');
  assert.equal(run(`${header}@@ -1,1 +1,1 @@\n-a\n?b\n`), 2, 'an unknown body line fails');
  assert.equal(run(`${header}@@ -1,3 +1,3 @@\n-a\n+b\n c\n${header}@@ -1 +1 @@\n-x\n+y\n`), 2, 'a header inside an unfinished hunk fails');
  assert.equal(run(`${header}@@ -1,3 +1,3 @@\n-a\n+b\n`), 2, 'counts left over at the end fail');
});
