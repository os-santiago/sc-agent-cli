// getWorkspaceFingerprint with an untracked entry lstat cannot inspect for a
// reason other than being gone (ai-sdlc#1845, #664 N17): the fingerprint is
// unknown (null), never a "gone" entry that would compare as unchanged.
// node:fs is mocked here so the failure does not depend on POSIX modes or uid.
import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const failing = vi.hoisted(() => ({ name: '', code: '' }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const lstatSync = ((path: Parameters<typeof fs.lstatSync>[0], options?: Parameters<typeof fs.lstatSync>[1]) => {
    if (failing.name && String(path).endsWith(failing.name)) {
      throw Object.assign(new Error(`${failing.code}: ${String(path)}`), { code: failing.code });
    }
    return fs.lstatSync(path, options);
  }) as typeof fs.lstatSync;
  return { ...fs, default: { ...fs, lstatSync }, lstatSync };
});

import { getWorkspaceFingerprint } from './mutation-detector.js';

const roots: string[] = [];
afterEach(() => {
  failing.name = '';
  failing.code = '';
  for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true });
});

function repoWithUntracked(): string {
  const root = mkdtempSync(join(tmpdir(), 'fingerprint-lstat-'));
  roots.push(root);
  const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root });
  writeFileSync(join(root, 'a.ts'), 'a\n');
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'base');
  writeFileSync(join(root, 'locked.txt'), 'x\n');
  return root;
}

test('getWorkspaceFingerprint: an untracked entry lstat cannot inspect (not ENOENT) makes it unknown', () => {
  const root = repoWithUntracked();
  assert.ok(getWorkspaceFingerprint(root));
  for (const code of ['EACCES', 'EPERM', 'ELOOP', 'EIO']) {
    failing.name = 'locked.txt';
    failing.code = code;
    assert.equal(getWorkspaceFingerprint(root), null, code);
  }
});

test('getWorkspaceFingerprint: an untracked entry gone by lstat time (ENOENT) still fingerprints', () => {
  const root = repoWithUntracked();
  const present = getWorkspaceFingerprint(root);
  failing.name = 'locked.txt';
  failing.code = 'ENOENT';
  const gone = getWorkspaceFingerprint(root);
  assert.ok(gone);
  assert.notEqual(gone, present);
});
