// Unit coverage for the code_query tool (#543). The filesystem read and the
// permission layer are mocked: happy paths assert the analyzer's documented
// output shape per language, the denial test proves the file is never read,
// and error paths cover the tool's argument/read-failure contract.

import { test, describe, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import type { ToolContext } from './tool.js';

const mocks = vi.hoisted(() => ({
  requestPermission: vi.fn(),
  readFile: vi.fn(),
}));

vi.mock('../utils/permissions.js', () => ({ requestPermission: mocks.requestPermission }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const mod = await importOriginal<typeof import('node:fs/promises')>();
  return { ...mod, readFile: mocks.readFile };
});

import { codeQueryTool, analyzeCode } from './code-query.js';

function makeCtx(): ToolContext {
  return {
    workspaceRoot: '/ws',
    config: {
      model: { provider: 'openai-compatible', baseUrl: 'http://provider.test/v1', model: 'test-model' },
    },
  };
}

const exec = (args: Record<string, unknown>, ctx: ToolContext = makeCtx()) =>
  codeQueryTool.execute(args, ctx);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requestPermission.mockResolvedValue(true);
});

describe('code_query — analysis output', () => {
  test('a Python file reports its class and methods', async () => {
    const src = [
      'class Greeter:',
      '    def greet(self, name):',
      '        return f"hi {name}"',
      '',
      '    def helper(self):',
      '        pass',
    ].join('\n');
    mocks.readFile.mockResolvedValue(src);

    const out = await exec({ path: 'greeter.py' });
    assert.match(out, /📄 greeter\.py \(6 lines, \.py\)/);
    assert.match(out, /📋 1 class\(s\):/);
    assert.match(out, /📦 Greeter \(line 1\)/);
    assert.match(out, /• public greet\(self, name\)/);
    assert.match(out, /• public helper\(self\)/);
  });

  test('a JavaScript file reports its class and methods', async () => {
    const src = [
      'class Repo {',
      '  fetch(id) {',
      '    return id;',
      '  }',
      '}',
    ].join('\n');
    mocks.readFile.mockResolvedValue(src);

    const out = await exec({ path: 'repo.js' });
    assert.match(out, /📄 repo\.js \(5 lines, \.js\)/);
    assert.match(out, /📦 Repo \(line 1\)/);
    assert.match(out, /• public fetch\(id\)/);
  });

  test('a TypeScript file enumerates classes and interfaces', async () => {
    const src = [
      'export class UserService {',
      '  public getUser(id: string): string {',
      '    return id;',
      '  }',
      '}',
      '',
      'interface Shape {',
      '  area(): number',
      '  perimeter(): number;',
      '}',
    ].join('\n');
    mocks.readFile.mockResolvedValue(src);

    const out = await exec({ path: 'models.ts' });
    assert.match(out, /📄 models\.ts \(10 lines, \.ts\)/);
    assert.match(out, /📋 2 class\(s\):/);
    assert.match(out, /📦 UserService \(line 1\)/);
    assert.match(out, /📐 Shape \(line 7\)/);
    assert.match(out, /• public getUser\(id: string\): string\n/);
    // Signature-only interface members are detected like any other method.
    // The return type stops at the line end (area has no ';') and at ';', so
    // neither member swallows what follows it.
    assert.match(out, /• public area\(\): number\n/);
    assert.match(out, /• public perimeter\(\): number$/);
  });

  test('a Go file reports struct types and methods', async () => {
    const src = [
      'package main',
      '',
      'type Greeter struct {',
      '\tName string',
      '}',
      '',
      'func (g Greeter) Greet(name string) string {',
      '\treturn name',
      '}',
    ].join('\n');
    mocks.readFile.mockResolvedValue(src);

    const out = await exec({ path: 'main.go' });
    assert.match(out, /📄 main\.go \(9 lines, \.go\)/);
    assert.match(out, /🧱 Greeter \(line 3\)/);
    assert.match(out, /• public \(g Greeter\) Greet\(name string\): string/);
  });

  test('bare functions outside a class are listed under Functions', async () => {
    mocks.readFile.mockResolvedValue('def helper():\n    pass');
    const out = await exec({ path: 'utils.py' });
    assert.match(out, /🔧 Functions \(1\):/);
    assert.match(out, /• helper\(\)/);
  });

  test('a file with no symbols reports that explicitly', async () => {
    mocks.readFile.mockResolvedValue('x = 1\ny = 2');
    const out = await exec({ path: 'vars.py' });
    assert.match(out, /No classes or functions detected\./);
  });

  test('a TypeScript file reports real method names, params, and return types', async () => {
    const src = [
      'class Repo {',
      '  private async load(id: string): Promise<string> {',
      '    return id;',
      '  }',
      '  getName(): string { return "x"; }',
      '  constructor(): void {}',
      '}',
      '',
      'export class Empty {',
      '}',
    ].join('\n');
    mocks.readFile.mockResolvedValue(src);

    const out = await exec({ path: 'repo.ts' });
    // #481: pins the fixed group indexing — before the fix the params group was
    // reported as the method name ("• private id: string(Promise<string> )").
    assert.match(out, /• private load\(id: string\): Promise<string>/);
    assert.match(out, /• public getName\(\): string/);
    // Constructors are filtered like Python's __init__ and Rust's new.
    assert.ok(!out.includes('constructor('));
    // A memberless class still hits the "(no methods detected)" branch.
    assert.match(out, /📦 Empty \(line 9\)/);
    assert.match(out, /\(no methods detected\)/);
  });

  test('a Java file reports classes, interfaces, and typed methods', async () => {
    const src = [
      'public class Repo {',
      '    public String getName(int idx) {',
      '        return "x";',
      '    }',
      '    static int count() {',
      '        return 0;',
      '    }',
      '}',
      '',
      'interface Shape {',
      '    double area();',
      '}',
    ].join('\n');
    mocks.readFile.mockResolvedValue(src);

    const out = await exec({ path: 'Repo.java' });
    assert.match(out, /📄 Repo\.java \(12 lines, \.java\)/);
    assert.match(out, /📋 2 class\(s\):/);
    assert.match(out, /📦 Repo \(line 1\)/);
    assert.match(out, /• public getName\(int idx\): String/);
    assert.match(out, /• package count\(\): int/);
    assert.match(out, /📐 Shape \(line 10\)/);
    assert.match(out, /• package area\(\): double/);
  });

  test('a Rust file reports traits, structs, impls, and fn signatures', async () => {
    const src = [
      'pub trait Shape {',
      '    fn area(&self) -> f64;',
      '    fn scale(&mut self, k: f64);',
      '    fn boxed(self) -> Box<Self>',
      '        where Self: Sized;',
      '}',
      '',
      'struct Point {',
      '    x: f64,',
      '}',
      '',
      'impl Point {',
      '    pub fn new(x: f64) -> Point {',
      '        Point { x }',
      '    }',
      '    fn norm(&self) -> f64 {',
      '        self.x',
      '    }',
      '    fn bytes(&self) -> [u8; 4] {',
      '        [0; 4]',
      '    }',
      '}',
    ].join('\n');
    mocks.readFile.mockResolvedValue(src);

    const out = await exec({ path: 'point.rs' });
    assert.match(out, /📄 point\.rs \(22 lines, \.rs\)/);
    assert.match(out, /⭐ Shape \(line 1\)/);
    // #481: pins the bounded return-type capture — trait decls have no body,
    // so without the fix the first bullet swallowed the following lines and
    // the second signature-only member was never reported.
    assert.match(out, /• private area\(&self\): f64\n/);
    assert.match(out, /• private scale\(&mut self, k: f64\): \(\)\n/);
    // A where clause on the next line is not part of the return type.
    assert.match(out, /• private boxed\(self\): Box<Self>\n/);
    assert.ok(!out.includes('where'));
    assert.match(out, /🧱 Point \(line 8\)/);
    assert.match(out, /📦 Point \(line 12\)/);
    // `new` is the Rust constructor convention — filtered like __init__.
    assert.ok(!out.includes('new(x: f64)'));
    assert.match(out, /• private norm\(&self\): f64/);
    // The ';' bound does not cut an array return type.
    assert.match(out, /• private bytes\(&self\): \[u8; 4\]$/);
  });

  test('a Go file detects interface types', async () => {
    const src = [
      'package main',
      '',
      'type Reader interface {',
      '    Read(p []byte) (n int, err error)',
      '}',
    ].join('\n');
    mocks.readFile.mockResolvedValue(src);

    const out = await exec({ path: 'reader.go' });
    assert.match(out, /📋 1 interface\(s\):/);
    assert.match(out, /📐 Reader \(line 3\)/);
  });

  test('comments are stripped and __init__ is filtered for Python', async () => {
    const src = [
      '# def ghost(): pass',
      'class Real:',
      '    def __init__(self):',
      '        pass',
      '    async def fetch(self, url):',
      '        pass',
    ].join('\n');
    mocks.readFile.mockResolvedValue(src);

    const out = await exec({ path: 'real.py' });
    assert.match(out, /📦 Real \(line 2\)/);
    assert.match(out, /• public fetch\(self, url\)/);
    assert.ok(!out.includes('__init__'));
    assert.ok(!out.includes('ghost'));
  });
});

describe('code_query — signature edge cases', () => {
  test('Rust array return types keep nested brackets and stop at the body', async () => {
    const src = [
      'impl Grid {',
      '    fn cells(&self) -> [[u8; 4]; 2] {',
      '        [[0; 4]; 2]',
      '    }',
      '    fn row(&self) -> [u8; 4] { [0; 4] }',
      '    fn cube(&self) -> [[[u8; 2]; 2]; 2];',
      '}',
    ].join('\n');
    mocks.readFile.mockResolvedValue(src);

    const out = await exec({ path: 'grid.rs' });
    // A ';' inside nested brackets is part of the type, not its end.
    assert.match(out, /• private cells\(&self\): \[\[u8; 4\]; 2\]\n/);
    // A one-line body is not part of the return type: the bracket scan stops
    // at the matching ']', not at the last ']' on the line.
    assert.match(out, /• private row\(&self\): \[u8; 4\]\n/);
    assert.match(out, /• private cube\(&self\): \[\[\[u8; 2\]; 2\]; 2\]$/);
  });

  test('a Rust array nested deeper than the pattern balances is not misreported as unit', async () => {
    mocks.readFile.mockResolvedValue(
      ['trait Deep {', '    fn deep(&self) -> [[[[u8; 1]; 1]; 1]; 1];', '    fn unit(&self);', '}'].join('\n'),
    );
    const out = await exec({ path: 'deep.rs' });
    assert.match(out, /• private deep\(&self\)\n/);
    assert.match(out, /• private unit\(&self\): \(\)$/);
  });

  test('an unclosed Rust bracket does not swallow the following members', async () => {
    const src = [
      'trait Broken {',
      '    fn bad(&self) -> [u8;',
      '    fn next(&self) -> u8;',
      '    fn arr(&self) -> [u8; 2];',
      '}',
    ].join('\n');
    mocks.readFile.mockResolvedValue(src);

    const out = await exec({ path: 'broken.rs' });
    assert.match(out, /• private next\(&self\): u8\n/);
    assert.match(out, /• private arr\(&self\): \[u8; 2\]$/);
  });

  test('a /* inside a string does not hide the code after it', async () => {
    mocks.readFile.mockResolvedValue(
      [
        '/* class Ghost {} */',
        "const glob = 'src/*';",
        "const api = '/api/*';",
        "const accept = '*/*';",
        'class First {}',
        'class Second {}',
      ].join('\n'),
    );
    const ts = await exec({ path: 'globs.ts' });
    // A closed block comment is still stripped...
    assert.ok(!ts.includes('Ghost'));
    // ...but an opener after the last `*/` is code, as on main.
    assert.match(ts, /📦 First \(line 5\)/);
    assert.match(ts, /📦 Second \(line 6\)/);

    mocks.readFile.mockResolvedValue(
      ['package main', '', 'var g = "a/*"', '', 'type A struct {', '}', 'type B struct {', '}'].join('\n'),
    );
    const go = await exec({ path: 'globs.go' });
    assert.match(go, /🧱 A \(line 5\)/);
    assert.match(go, /🧱 B \(line 7\)/);
  });

  test('a /* or // inside a string before a real comment does not hide code', async () => {
    mocks.readFile.mockResolvedValue(
      [
        "const g = 'src/*';",
        'class A {',
        '  foo(): string {',
        "    return 'x';",
        '  }',
        '}',
        '/** doc */',
        'class B {',
        '  bar(): number {',
        '    return 1;',
        '  }',
        '}',
        "const u = 'http://x'; /* start",
        'class Ghost {}',
        '*/',
      ].join('\n'),
    );
    const out = await exec({ path: 'strings.ts' });
    assert.match(out, /📦 A \(line 2\)\n {4}• public foo\(\): string\n/);
    assert.match(out, /📦 B \(line 8\)\n {4}• public bar\(\): number/);
    // The `//` inside the URL is not a line comment, so the real block comment
    // after it is still stripped.
    assert.ok(!out.includes('Ghost'), out);
  });

  test('parentheses inside quoted parameter defaults do not end the list', async () => {
    mocks.readFile.mockResolvedValue(['class Splitter:', '    def split(self, marker="(", end=\')\'):', '        pass'].join('\n'));
    const py = await exec({ path: 'split.py' });
    assert.match(py, /• public split\(self, marker="\(", end='\)'\)$/);

    mocks.readFile.mockResolvedValue(['class Splitter {', '  split(marker = "(", esc = "\\"("): string { return marker; }', '}'].join('\n'));
    const ts = await exec({ path: 'split.ts' });
    assert.match(ts, /• public split\(marker = "\(", esc = "\\"\("\): string$/);

    // A lone quote (a Rust lifetime) is a plain character, not a literal.
    mocks.readFile.mockResolvedValue(['impl Holder {', "    fn first(&self, s: &'a str) -> &'a str {", '        s', '    }', '}'].join('\n'));
    const rs = await exec({ path: 'holder.rs' });
    assert.match(rs, /• private first\(&self, s: &'a str\): &'a str$/);
  });

  test('a TypeScript return type must start on a non-space character', async () => {
    mocks.readFile.mockResolvedValue(
      ['class Dto {', '  toJSON(): { id: string } {', '    return { id: "1" };', '  }', '  id(): string { return "1"; }', '}'].join('\n'),
    );
    const out = await exec({ path: 'dto.ts' });
    // The capture must not start on the blank before `{` and report an
    // untyped `toJSON()`; the anchored first character keeps it disjoint from
    // the `[ \t]*` before it (#659).
    assert.ok(!out.includes('toJSON'), out);
    assert.match(out, /• public id\(\): string$/);
  });

  test('parameter lists keep nested parentheses whole', async () => {
    mocks.readFile.mockResolvedValue(
      ['class Jobs {', '  run(cb: () => void, n = max(a, (b))): void {}', '}'].join('\n'),
    );
    const ts = await exec({ path: 'jobs.ts' });
    // The params scan balances parens two levels deep (#659 keeps it linear).
    assert.match(ts, /• public run\(cb: \(\) => void, n = max\(a, \(b\)\)\): void$/);

    mocks.readFile.mockResolvedValue(['class Jobs:', '    def run(self, at=now()):', '        pass'].join('\n'));
    const py = await exec({ path: 'jobs.py' });
    assert.match(py, /• public run\(self, at=now\(\)\)$/);
  });

  test('TypeScript control flow and un-annotated methods are not reported as methods', async () => {
    const src = [
      'class Flow {',
      '  greet(name) {',
      '    if (name) return name;',
      '    if (name) {',
      '      while (name) count++;',
      '    }',
      '  }',
      '  typed(): number { return 1; }',
      '}',
    ].join('\n');
    mocks.readFile.mockResolvedValue(src);

    const out = await exec({ path: 'flow.ts' });
    assert.match(out, /• public typed\(\): number$/);
    assert.ok(!/• \w+ (if|while|greet)\(/.test(out), out);
  });
});

// #659 — code_query runs synchronously in the agent process on untrusted repo
// files. Every pattern must stay linear on long whitespace runs; the old
// `^\s*(…|\s)*` .ts prefix took tens of seconds on 100 KB of blank lines.
describe('code_query — adversarial input stays linear (#659)', () => {
  const SIZE = 100_000;
  const fill = (unit: string) => unit.repeat(Math.ceil(SIZE / unit.length));
  // Per-language openers whose parameter list (or type) is never closed.
  const opener: Record<string, string> = {
    '.ts': 'a(\n', '.js': 'a(\n', '.java': 'int a(\n', '.py': 'def a(\n', '.go': 'func a(\n', '.rs': 'fn a(\n',
  };
  for (const ext of ['.ts', '.js', '.java', '.py', '.go', '.rs']) {
    const inputs: Record<string, string> = {
      spaces: fill(' '),
      'blank lines': fill('\n'),
      'mixed whitespace': fill(' \t\n'),
      'CRLF blank lines': fill('\r\n'),
      'glued modifiers': fill('public'),
      'quote runs': fill(`"'\``),
      'lone quotes per line': fill(`a"b'\n`),
      'escaped quote runs': fill('"\\'),
      'escaped single-quote runs': fill("'\\"),
      'escaped backtick runs': fill('`\\'),
      'escaped quotes in unclosed parameter lists': fill(`${opener[ext].trimEnd()}"\\'\\`),
      'quoted parens in unclosed parameter lists': fill(`${opener[ext].trimEnd()}"(" `),
      'lone quotes in unclosed parameter lists': fill(`${opener[ext].trimEnd()}'a `),
      'glued modifier mix': fill('publicstaticasync'),
      'unclosed block comments': fill('/*a'),
      'unclosed block comments after a closed one': `/* x */${fill('/*a')}`,
      'unclosed parameter lists': fill(opener[ext]),
      'unclosed nested parens': fill(`${opener[ext].trimEnd()}(`),
      'unclosed generics': fill('public List<'),
      'unclosed array return types': fill('fn f() -> [['),
      'modifier runs': fill('public static '),
    };
    for (const [label, body] of Object.entries(inputs)) {
      test(`${ext}: 100 KB of ${label} is analyzed in under 1 s`, async () => {
        mocks.readFile.mockResolvedValue(body);
        const start = performance.now();
        await analyzeCode(`adversarial${ext}`);
        const elapsed = performance.now() - start;
        assert.ok(elapsed < 1000, `${ext} ${label}: ${elapsed.toFixed(0)} ms`);
      });
    }
  }
});

describe('code_query — argument and error contract', () => {
  test('an unsupported extension returns the documented message without reading the file', async () => {
    const out = await exec({ path: 'README.md' });
    assert.match(out, /Unsupported file type\. Supported: \.ts, \.js, \.java, \.py, \.go, \.rs/);
    assert.equal(mocks.readFile.mock.calls.length, 0);
  });

  test('analyzeCode short-circuits unsupported types before any I/O', async () => {
    const out = await analyzeCode('notes.txt');
    assert.match(out, /Unsupported file type/);
    assert.equal(mocks.readFile.mock.calls.length, 0);
  });

  test('a missing/empty path rejects before the permission layer runs', async () => {
    await assert.rejects(exec({}), /path is required/);
    await assert.rejects(exec({ path: '' }), /path is required/);
    assert.equal(mocks.requestPermission.mock.calls.length, 0);
    assert.equal(mocks.readFile.mock.calls.length, 0);
  });

  test('an unreadable file rejects with the wrapped analyzer error', async () => {
    mocks.readFile.mockRejectedValue(new Error("ENOENT: no such file or directory, open 'gone.py'"));
    await assert.rejects(
      exec({ path: 'gone.py' }),
      /Failed to analyze code: ENOENT/,
    );
  });

  test('a non-Error read failure is stringified into the wrapped error', async () => {
    mocks.readFile.mockRejectedValue('raw-string-failure');
    await assert.rejects(
      exec({ path: 'gone.py' }),
      /Failed to analyze code: raw-string-failure/,
    );
  });

  test('a non-string path reaches the analyzer and surfaces its failure', async () => {
    // detectLang → path.extname(123) throws TypeError; execute wraps it.
    await assert.rejects(exec({ path: 123 }), /Failed to analyze code:/);
  });

  test('denied permission rejects and the file is never read', async () => {
    mocks.requestPermission.mockResolvedValue(false);
    await assert.rejects(
      exec({ path: 'secrets.py' }),
      /Permission denied by user/,
    );
    assert.equal(mocks.requestPermission.mock.calls.length, 1);
    assert.equal(mocks.readFile.mock.calls.length, 0);
  });

  test('the tool self-gates as "code_query" with the caller args', async () => {
    mocks.readFile.mockResolvedValue('x = 1');
    const ctx = makeCtx();
    await exec({ path: 'a.py' }, ctx);
    const perm = mocks.requestPermission.mock.calls[0][0];
    assert.equal(perm.toolName, 'code_query');
    assert.deepEqual(perm.args, { path: 'a.py' });
    assert.equal(perm.config, ctx.config);
  });
});
