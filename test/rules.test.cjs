'use strict';
/**
 * Every spelling a rule must see through, and every look-alike it must leave
 * alone. The samples are text handed to the checker; none of them is run.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { audit } = require('./helpers.cjs');

/** The tests the last check() could not judge. */
let notJudged = [];

/** All rules on, over sample files. */
function check(files) {
  const { status, findings, unclear } = audit(files, '--coupling', ...Object.keys(files));
  notJudged = unclear.map((f) => [f.file, f.line]);
  return { status, findings: findings.map(({ rule, file, line }) => ({ rule, file, line })) };
}

// One failing sample per rule.
const FIXTURES = {
  'zero-assertion': `
it('saves the order', async () => {
  await service.save(order);
});
`,
  'placeholder-assertion': `
it('saves the order', async () => {
  await service.save(order);
  expect(true).toBe(true);
});
`,
  'mock-echo': `
it('loads the user', async () => {
  http.get.mockResolvedValue(user);
  const result = await client.loadUser('u1');
  expect(result).toEqual(user);
});
`,
  'source-text': `
const SOURCE = resolve(__dirname, '../src/index.ts');
it('wires the token', () => {
  expect(readFileSync(SOURCE, 'utf8')).toMatch(/token/);
});
`,
  'private-access': `
it('computes the total', () => {
  expect((cart as any).sumLines()).toBe(3);
});
`,
};

const GOOD = `
it('loads the user by id', async () => {
  http.get.mockResolvedValue(user);
  const result = await client.loadUser('u1');
  expect(http.get).toHaveBeenCalledWith('/users/u1');
  expect(result).toEqual(user);
});

it('resolves the loaded user and requests it by id', async () => {
  http.get.mockResolvedValue(user);
  await expect(client.loadUser('u1')).resolves.toEqual(user);
  expect(http.get).toHaveBeenCalledWith('/users/u1');
});

it('rejects an unknown id', async () => {
  await expectNotFound('missing');
});

it('disconnects a revoked token', async () => {
  auth.isActive.mockReturnValue(false);
  await gateway.connect(socket);
  expect(socket.connected).toBe(false);
});

async function expectNotFound(id) {
  await expect(client.loadUser(id)).rejects.toThrow(/not found/);
}
`;

for (const [category, body] of Object.entries(FIXTURES)) {
  test(`detects ${category}`, () => {
    const { status, findings } = check({ 'bad.spec.ts': body });
    assert.equal(status, 1);
    assert.deepEqual(findings.map((f) => f.rule), [category]);
  });
}

// Parameterized tests are tests: an assertion-free `it.each` or
// `test.each` template block is the same defect as a plain `it`.
for (const [form, body] of [
  [
    'it.each table',
    "it.each([1, 2])('saves %s', async (n) => {\n  await service.save(n);\n});\n",
  ],
  [
    'test.each template',
    "test.each`\n  n\n  ${1}\n`('saves $n', async ({ n }) => {\n  await service.save(n);\n});\n",
  ],
  [
    'it.concurrent.each table',
    "it.concurrent.each([[1]])('saves %s', async (n) => {\n  await service.save(n);\n});\n",
  ],
  [
    'it.each<T> table',
    "it.each<[string, Array<number>, () => void]>([['a', [1], noop]])('saves %s', async (n) => {\n  await service.save(n);\n});\n",
  ],
  [
    'test.each<T> template',
    "test.each<{ n: number }>`\n  n\n  ${1}\n`('saves $n', async ({ n }) => {\n  await service.save(n);\n});\n",
  ],
  // Vitest's conditional modifiers return the test function: the test
  // runs whenever the condition allows, so it is audited like any other.
  [
    'it.runIf test',
    "it.runIf(process.platform !== 'win32')('saves', async () => {\n  await service.save(1);\n});\n",
  ],
  [
    'test.skipIf test',
    "test.skipIf(isCi())('saves', async () => {\n  await service.save(1);\n});\n",
  ],
  [
    'it.sequential.fails test',
    "it.sequential.fails('saves', async () => {\n  await service.save(1);\n});\n",
  ],
  [
    'it.failing test',
    "it.failing('saves', async () => {\n  await service.save(1);\n});\n",
  ],
  [
    'test.for table',
    "test.for([1, 2])('saves %i', async (n) => {\n  await service.save(n);\n});\n",
  ],
  [
    'it.only.runIf(...).each table',
    "it.only.runIf(true).each([1])('saves %s', async (n) => {\n  await service.save(n);\n});\n",
  ],
]) {
  test(`detects zero-assertion in an ${form}`, () => {
    const { status, findings } = check({ 'each.spec.ts': body });
    assert.equal(status, 1);
    assert.deepEqual(findings.map((f) => [f.rule, f.line]), [
      ['zero-assertion', 1],
    ]);
  });
}

// `expect(x);` performs no assertion: Jest only asserts when a matcher runs.
for (const [form, body] of [
  [
    'a bare expect',
    "it('saves', async () => {\n  const r = await service.save(1);\n  expect(r);\n});\n",
  ],
  [
    'expect.assertions alone',
    "it('saves', async () => {\n  expect.assertions(1);\n  await service.save(1);\n});\n",
  ],
  [
    'a .resolves modifier with no matcher',
    "it('saves', () => {\n  return expect(Promise.resolve(1)).resolves;\n});\n",
  ],
  [
    'a .not.to modifier chain with no matcher',
    "it('saves', async () => {\n  expect(await service.save(1)).not.to;\n});\n",
  ],
]) {
  test(`detects zero-assertion with ${form}`, () => {
    const { status, findings } = check({ 'bare.spec.ts': body });
    assert.equal(status, 1);
    assert.deepEqual(findings.map((f) => [f.rule, f.line]), [
      ['zero-assertion', 1],
    ]);
  });
}

// The mocked value echoed without an intermediate variable is the same echo.
for (const [form, assertion] of [
  [
    'a .resolves chain',
    "await expect(client.loadUser('u1')).resolves.toEqual(user);",
  ],
  ['an inline await', "expect(await client.loadUser('u1')).toEqual(user);"],
]) {
  test(`detects mock-echo through ${form}`, () => {
    const body = `it('loads the user', async () => {\n  http.get.mockResolvedValue(user);\n  ${assertion}\n});\n`;
    const { status, findings } = check({ 'echo.spec.ts': body });
    assert.equal(status, 1);
    assert.deepEqual(findings.map((f) => [f.rule, f.line]), [
      ['mock-echo', 3],
    ]);
  });
}

// A regex scanner misses each of these.
// They are one question — what does this callee evaluate to, what does
// this call hand back — which the syntax-tree audit answers in one place.
for (const [form, body, expected] of [
  [
    'a conditionally selected test',
    "(onPosix ? it : it.skip)('saves', async () => {\n  await service.save(1);\n});\n",
    [['zero-assertion', 1]],
  ],
  [
    'a test alias bound to a conditional',
    "const maybeIt = onPosix ? it : it.skip;\nmaybeIt('saves', async () => {\n  await service.save(1);\n});\n",
    [['zero-assertion', 2]],
  ],
  [
    'a named callback',
    "async function caseBody() {\n  await service.save(1);\n}\nit('saves', caseBody);\n",
    [['zero-assertion', 4]],
  ],
  [
    'a throw that is only a stub’s behaviour',
    "it('fails', async () => {\n  svc.load.mockImplementation(() => {\n    throw new Error('down');\n  });\n  await run();\n});\n",
    [['zero-assertion', 1]],
  ],
  [
    'a mocked value wrapped onto its own line',
    "it('loads', async () => {\n  http.get.mockResolvedValue(\n    user,\n  );\n  const result = await client.load();\n  expect(result).toEqual(user);\n});\n",
    [['mock-echo', 6]],
  ],
  [
    'a literal mocked and asserted back',
    "it('loads', async () => {\n  http.get.mockResolvedValue({ id: 1 });\n  const result = await client.load();\n  expect(result).toEqual({ id: 1 });\n});\n",
    [['mock-echo', 4]],
  ],
  [
    'a module-mock factory value asserted back',
    "vi.mock('./client', () => ({ load: () => user }));\nit('loads', async () => {\n  const result = await load();\n  expect(result).toEqual(user);\n});\n",
    [['mock-echo', 4]],
  ],
  [
    'a nested module-mock factory method asserted back',
    "jest.mock('./client', () => ({\n  default: { load() { return { id: 1 }; } },\n}));\nit('loads', async () => {\n  expect(await client.load()).toEqual({ id: 1 });\n});\n",
    [['mock-echo', 5]],
  ],
]) {
  test(`detects ${form}`, () => {
    const { status, findings } = check({ 'tree.spec.ts': body });
    assert.equal(status, 1);
    assert.deepEqual(findings.map((f) => [f.rule, f.line]), expected);
  });
}

test('passes a named callback that asserts, and a hand-rolled throw', () => {
  const body = [
    'async function caseBody() {',
    '  expect(await service.save(1)).toBe(true);',
    '}',
    "it('saves', caseBody);",
    "it('rejects a bad id', () => {",
    "  if (parse('x') !== undefined) throw new Error('parsed garbage');",
    '});',
    '',
  ].join('\n');
  assert.deepEqual(check({ 'named.spec.ts': body }), {
    status: 0,
    findings: [],
  });
});

// A fixture path is usually built from components. The exemption has to
// see the whole path, not only its last component.
test('passes fixture files read through path builders, and still flags joined source paths', () => {
  const body = [
    "const SAMPLE = join(__dirname, 'fixtures', 'sample.ts');",
    "it('parses the fixture', () => {",
    "  expect(parse(readFileSync(SAMPLE, 'utf8'))).toHaveLength(2);",
    "  expect(parse(readFileSync(path.resolve(__dirname, '__fixtures__/b.ts'), 'utf8'))).toHaveLength(1);",
    "  expect(parse(readFileSync(__dirname + '/testdata/' + 'c.ts', 'utf8'))).toHaveLength(0);",
    '});',
    "it('reads the entity', () => {",
    "  expect(readFileSync(join(__dirname, '..', 'src', 'entity.ts'), 'utf8')).toContain('x');",
    '});',
    '',
  ].join('\n');
  const { status, findings } = check({ 'paths.spec.ts': body });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.rule, f.line]), [
    ['source-text', 8],
  ]);
});

// An assertion is a matcher that runs: a modifier chain alone is not one,
// and a chai terminal property is.
test('passes matcher chains, chai terminal properties and modifier-led matchers', () => {
  const body = [
    "it('asserts', async () => {",
    '  expect(await service.save(1)).to.be.true;',
    '  await expect(service.load()).resolves.not.toBeNull();',
    '  expect(service.ok()).not.to.be.empty;',
    '});',
    '',
  ].join('\n');
  assert.deepEqual(check({ 'matchers.spec.ts': body }), {
    status: 0,
    findings: [],
  });
});

// An assertion counts only if it can run when the test runs. A nested
// function that is defined and dropped never runs; one that escapes — into
// forEach, waitFor, expect(() => …).toThrow, a stub handed to the code
// under test, or a call by name — may, so it still counts.
test('ignores assertions in nested functions that can never run', () => {
  const body = [
    "it('drops a callback', async () => {",
    "  const neverCalled = () => expect(doOtherWork()).toBe('ok');",
    '  await doWork();',
    '});',
    "it('drops a declaration', async () => {",
    '  function unused() {',
    "    expect(doOtherWork()).toBe('ok');",
    '  }',
    '  await doWork();',
    '});',
    '',
  ].join('\n');
  const { status, findings } = check({ 'dead.spec.ts': body });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.rule, f.line]), [
    ['zero-assertion', 1],
    ['zero-assertion', 5],
  ]);
});

test('counts assertions in nested functions that escape', () => {
  const body = [
    "it('iterates', () => {",
    '  items().forEach((i) => expect(i).toBeDefined());',
    '});',
    "it('waits', async () => {",
    '  await waitFor(() => expect(screen.ok()).toBe(true));',
    '});',
    "it('hands a checking stub to the code under test', async () => {",
    "  const client = { send: (msg) => expect(msg).toBe('x') };",
    '  await service.run(client);',
    '});',
    "it('calls a local helper', () => {",
    '  const verify = (v) => expect(v).toBe(1);',
    '  verify(service.one());',
    '});',
    '',
  ].join('\n');
  assert.deepEqual(check({ 'escape.spec.ts': body }), {
    status: 0,
    findings: [],
  });
});

test('ignores assertions in nested Python definitions that can never run', () => {
  const body = [
    'def test_dead_def():',
    '    def never_called():',
    "        assert do_other_work() == 'ok'",
    '    do_work()',
    '',
    'def test_dead_lambda():',
    '    check = lambda: self.assertTrue(do_other_work())',
    '    do_work()',
    '',
    'def test_escaping_def():',
    '    def verify(v):',
    '        assert v == 1',
    '    verify(svc.one())',
    '',
    'def test_escaping_lambda():',
    '    run(lambda r: self.assertEqual(r, 1))',
    '',
  ].join('\n');
  const { status, findings } = check({ 'test_nested.py': body });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.rule, f.line]), [
    ['zero-assertion', 1],
    ['zero-assertion', 6],
  ]);
});

// One reachability model for every category: code that cannot run neither
// satisfies zero-assertion nor trips mock-echo, a helper that only calls
// itself is still never called, and `console.assert` logs instead of
// failing, so it is no assertion at all.
test('reads assertions and echoes only from code that can run and fail', () => {
  const body = [
    "it('logs instead of asserting', () => {",
    '  console.assert(service.ok());',
    '});',
    "it('defines a recursive helper it never calls', async () => {",
    '  function retry() {',
    '    retry();',
    "    expect(doOtherWork()).toBe('ok');",
    '  }',
    '  await doWork();',
    '});',
    "it('checks the request', async () => {",
    '  http.get.mockResolvedValue(user);',
    "  const result = await client.loadUser('u1');",
    "  expect(http.get).toHaveBeenCalledWith('/users/u1');",
    '  const neverCalled = () => expect(result).toEqual(user);',
    '});',
    '',
  ].join('\n');
  const { status, findings } = check({ 'reach.spec.ts': body });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.rule, f.line]), [
    ['zero-assertion', 1],
    ['zero-assertion', 4],
  ]);
});

test('reads Python assertions and echoes only from code that can run', () => {
  const body = [
    'def test_recursive_dead():',
    '    def retry():',
    '        retry()',
    "        assert do_other_work() == 'ok'",
    '    do_work()',
    '',
    'def test_checks_request(client):',
    "    client.get.return_value = {'id': 1}",
    '    result = svc.load(1)',
    "    client.get.assert_called_once_with('/u/1')",
    '    def never():',
    "        assert result == {'id': 1}",
    '',
  ].join('\n');
  const { status, findings } = check({ 'test_reach.py': body });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.rule, f.line]), [
    ['zero-assertion', 1],
  ]);
});

// E2E reviews run the checker too, so the runners' own assertion forms
// count: Cypress chainers retry and fail the test, and Playwright's Python
// `expect(...).to_*` matcher is the assertion. Navigation alone is not.
test('counts Cypress and Playwright assertions, not navigation', () => {
  const js = [
    "it('shows the menu', () => {",
    "  cy.visit('/');",
    "  cy.get('h1').should('exist').and('contain', 'Hi');",
    '});',
    "test('only navigates', async ({ page }) => {",
    "  await page.goto('/');",
    "  await page.click('text=Go');",
    '});',
    '',
  ].join('\n');
  const py = [
    'def test_title(page):',
    "    page.goto('/')",
    "    expect(page).to_have_title('x')",
    '',
    'def test_only_navigates(page):',
    "    page.goto('/')",
    '',
  ].join('\n');
  const { status, findings } = check({
    'flow.spec.ts': js,
    'test_flow.py': py,
  });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.file, f.rule, f.line]), [
    ['flow.spec.ts', 'zero-assertion', 5],
    ['test_flow.py', 'zero-assertion', 5],
  ]);
});

// A test registered through `test.extend` or an import alias is still a
// test, and a body the checker cannot see — imported, or produced by a
// call with no inline body — is reported rather than skipped as a todo.
test('audits extended and aliased registrars, and says which bodies it cannot see', () => {
  const js = [
    "import { test as base } from '@playwright/test';",
    "import { savesBody } from './bodies';",
    'const scenario = base.extend({});',
    "scenario('saves', () => {});",
    "scenario('asserts', async () => { expect(await load()).toBe(1); });",
    "it('imported body', savesBody);",
    "it('wrapped empty', withDb(async () => {}));",
    "it('wrapped asserting', withDb(async () => { expect(await load()).toBe(1); }));",
    "it('todo');",
    "it('with options', { timeout: 5 }, async () => { expect(await load()).toBe(1); });",
    "it('made body', makeBody('x'));",
    '',
  ].join('\n');
  const { status, findings } = check({ 'registrars.spec.ts': js });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.rule, f.line]), [
    ['zero-assertion', 4],
    ['zero-assertion', 7],
  ]);
  assert.deepEqual(notJudged, [['registrars.spec.ts', 6], ['registrars.spec.ts', 11]]);
});

// A name means the declaration it is bound to where it is used. Keyed by
// name file-wide, a sibling suite's asserting `caseBody` or `verify`
// vouched for an empty one, and a production `test` imported under an
// alias turned every call to it into a test registration.
test('resolves bodies, helpers and runner aliases by lexical binding', () => {
  const js = [
    "import { test as matchesPolicy } from './policy';",
    "describe('first', () => {",
    '  const caseBody = () => { expect(load()).toBe(1); };',
    "  it('asserts', caseBody);",
    '});',
    "describe('second', () => {",
    '  const caseBody = () => { load(); };',
    "  it('silent', caseBody);",
    '});',
    "it('calls a production test()', () => {",
    '  expect(matchesPolicy(input)).toBe(true);',
    '});',
    "describe('a', () => { const verify = () => { expect(load()).toBe(1); }; it('a1', () => { verify(); }); });",
    "describe('b', () => { const verify = () => { load(); }; it('b1', () => { verify(); }); });",
    '',
  ].join('\n');
  const { status, findings } = check({ 'binding.spec.ts': js });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.rule, f.line]), [
    ['zero-assertion', 8],
    ['zero-assertion', 14],
  ]);
});

// Python's scopes, the same invariant: `self.verify()` is TestB's verify,
// and a test's nested `check` is that test's own.
test('resolves Python helpers by scope, not by name', () => {
  const py = [
    'class TestA:',
    '    def verify(self):',
    '        assert load() == 1',
    '    def test_a(self):',
    '        self.verify()',
    'class TestB:',
    '    def verify(self):',
    '        load()',
    '    def test_b(self):',
    '        self.verify()',
    'def test_c():',
    '    def check():',
    '        assert load() == 1',
    '    check()',
    'def test_d():',
    '    def check():',
    '        load()',
    '    check()',
    '',
  ].join('\n');
  const { findings } = check({ 'test_scopes.py': py });
  assert.deepEqual(findings.map((f) => [f.rule, f.line]), [
    ['zero-assertion', 9],
    ['zero-assertion', 15],
  ]);
});

// node:test and ava export the runner as the module's default.
test('recognises a runner bound by default import or require', () => {
  const { findings: imported } = check({
    'a.test.mjs':
      "import test from 'node:test';\ntest('silent', () => { run(); });\n",
  });
  const { findings: required } = check({
    'b.test.cjs':
      "const test = require('node:test');\ntest('silent', () => { run(); });\n",
  });
  assert.deepEqual([...imported, ...required].map((f) => [f.file, f.rule, f.line]), [
    ['a.test.mjs', 'zero-assertion', 2],
    ['b.test.cjs', 'zero-assertion', 2],
  ]);
});

// A method called through an interface or an unresolved receiver is
// dynamic dispatch: any same-file implementation of that name may run.
test('counts an assertion reached through an interface method', () => {
  const js = [
    'interface Unreachable { proof(): void }',
    'const callers: Unreachable[] = [{ proof: () => { expect(load()).toBe(1); } }];',
    "it.each(callers)('proves', (caller) => { (caller as Unreachable).proof(); });",
    "it('silent', (caller) => { (caller as Unreachable).other(); });",
    '',
  ].join('\n');
  const { findings } = check({ 'dispatch.spec.ts': js });
  assert.deepEqual(findings.map((f) => [f.rule, f.line]), [
    ['zero-assertion', 4],
  ]);
});

// A receiver the file cannot resolve at all — an import, a fixture — is not
// dispatch to whatever same-file member shares the method's name: an
// unrelated class's asserting `verify` must not prove `service.verify()`.
test('does not credit an unresolved receiver with a same-named member', () => {
  const js = [
    "import { service } from './service';",
    'class OtherThing { verify() { expect(load()).toBe(1); } }',
    "it('silent', () => { service.verify(); });",
    '',
  ].join('\n');
  const py = [
    'class Other:',
    '    def verify(self):',
    '        assert load() == 1',
    'def test_injected(service):',
    '    service.verify()',
    'class Lone:',
    '    def test_lone(self):',
    '        self.verify()',
    'class Base:',
    '    def test_template(self):',
    '        self.check()',
    'class TestImpl(Base):',
    '    def check(self):',
    '        assert load() == 1',
    '',
  ].join('\n');
  const { findings } = check({
    'unresolved.spec.ts': js,
    'test_unresolved.py': py,
  });
  assert.deepEqual(findings, []);
  assert.deepEqual(notJudged, [['test_unresolved.py', 4], ['test_unresolved.py', 7], ['unresolved.spec.ts', 3]]);
});

// An overloaded helper's first declaration is a bodyless signature; the
// assertion lives in the implementation the overloads share.
test('resolves an overloaded helper to its implementation', () => {
  const js = [
    'function verify(x: number): void;',
    'function verify(x: string): void;',
    'function verify(x: unknown) { expect(x).toBeTruthy(); }',
    'class Page {',
    '  check(a: number): void;',
    '  check(a: string): void;',
    '  check(a: unknown) { expect(a).toBeTruthy(); }',
    '}',
    "it('overloaded function', () => { verify(1); });",
    "it('overloaded method', () => { new Page().check('a'); });",
    "it('silent', () => { load(); });",
    '',
  ].join('\n');
  const { findings } = check({ 'overload.spec.ts': js });
  assert.deepEqual(findings.map((f) => [f.rule, f.line]), [
    ['zero-assertion', 11],
  ]);
});

// `.should(callback)` is an assertion only when the callback asserts: an
// empty callback retries nothing and passes on any page.
test('counts a Cypress should-callback only when the callback asserts', () => {
  const js = [
    "it('empty callback', () => {",
    "  cy.get('h1').should(() => {});",
    '});',
    "it('asserting callback', () => {",
    "  cy.get('h1').should(($h) => { expect($h.text()).toBe('Hi'); });",
    '});',
    'function hasTitle($h: unknown) { expect($h).toBeTruthy(); }',
    'function noop() {}',
    "it('named asserting callback', () => {",
    "  cy.get('h1').should(hasTitle);",
    '});',
    "it('named empty callback', () => {",
    "  cy.get('h1').and(noop);",
    '});',
    '',
  ].join('\n');
  const { status, findings } = check({ 'callbacks.cy.ts': js });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.rule, f.line]), [
    ['zero-assertion', 1],
    ['zero-assertion', 12],
  ]);
});

// A Testing Library query throws when nothing matches, so the query is the
// check — but only a query bound to Testing Library. `apiClient.getById`
// and Playwright's non-throwing `page.getByRole` share the name shape and
// check nothing.
test('counts a throwing query only when it is bound to Testing Library', () => {
  const js = [
    "import { render, screen, within } from '@testing-library/react';",
    "it('screen', () => { render(<A />); screen.getByText('Hi'); });",
    "it('destructured', async () => { const { findByRole } = render(<A />); await findByRole('button'); });",
    "it('within', () => { within(document.body).getAllByTestId('row'); });",
    'function setup() { return render(<A />); }',
    "it('same-file setup', () => { setup().getByLabelText('Name'); });",
    "it('api client', async () => { await apiClient.getById('artifact-1'); });",
    "it('playwright locator', async ({ page }) => { page.getByRole('button'); });",
    "it('repository', async () => { await repo.findByTitle('t'); });",
    '',
  ].join('\n');
  const { findings } = check({ 'queries.spec.tsx': js });
  assert.deepEqual(findings.map((f) => [f.rule, f.line]), [
    ['zero-assertion', 7],
    ['zero-assertion', 8],
    ['zero-assertion', 9],
  ]);
});

// A callback handed to a mock runs only if the code under test calls the
// mock, so an expect inside it proves nothing on its own. `expect.assertions`
// / `expect.hasAssertions` make the runner fail when it never ran.
test('does not count assertions inside a mock implementation', () => {
  const js = [
    "it('inline', () => { dependency.mockImplementation(() => expect(false).toBe(true)); doWork(); });",
    'const impl = () => { expect(1).toBe(2); };',
    "it('named', () => { jest.fn(impl); doWork(); });",
    "it('planned', () => { expect.assertions(1); dependency.mockImplementation((x) => expect(x).toBe(1)); doWork(); });",
    "it('guarded', () => { expect.hasAssertions(); stub.callsFake((x) => expect(x).toBe(1)); doWork(); });",
    "it('escapes elsewhere', () => { dependency.mockImplementation(impl); impl(); });",
    "it('done callback', (done) => { const onEvent = jest.fn((e) => { expect(e).toBe(1); done(); }); subscribe(onEvent); });",
    "it('zero plan', () => { expect.assertions(0); dependency.mockImplementation((x) => expect(x).toBe(1)); doWork(); });",
    "it('unknown plan', () => { expect.assertions(count); dependency.mockImplementation((x) => expect(x).toBe(1)); doWork(); });",
    '',
  ].join('\n');
  const py = [
    'def fake(x):',
    '    assert x == 1',
    '',
    'def test_inline(dep):',
    '    dep.side_effect = lambda x: fake(x)',
    '    do_work()',
    '',
    'def test_named():',
    '    m = Mock(side_effect=fake)',
    '    do_work(m)',
    '',
    'def test_runs_it():',
    '    fake(1)',
    '',
  ].join('\n');
  const { findings } = check({ 'impl.spec.ts': js, 'test_impl.py': py });
  assert.deepEqual(findings.map((f) => [f.file, f.rule, f.line]), [
    ['impl.spec.ts', 'zero-assertion', 1],
    ['impl.spec.ts', 'zero-assertion', 3],
    ['impl.spec.ts', 'zero-assertion', 8],
    ['impl.spec.ts', 'zero-assertion', 9],
    ['test_impl.py', 'zero-assertion', 4],
    ['test_impl.py', 'zero-assertion', 8],
  ]);
});

// `toMatchObject(user)` after `mockResolvedValue(user)` asserts only the
// value the mock supplied, exactly as `toEqual(user)` does.
test('treats a partial equality matcher on a mocked value as a mock echo', () => {
  const js = [
    "it('echo', async () => {",
    "  const user = { id: 'u1', name: 'Ada' };",
    '  repo.findOne.mockResolvedValue(user);',
    '  expect(await loadUser()).toMatchObject(user);',
    '});',
    '',
  ].join('\n');
  const { findings } = check({ 'echo.spec.ts': js });
  assert.deepEqual(findings.map((f) => [f.rule, f.line]), [
    ['mock-echo', 4],
  ]);
});

// A read helper is resolved by its binding, not its terminal name: a
// behavioural `compiler.read(...)` is not the file's `read` helper, while
// a helper reached through its own object or `self` still is.
test('resolves read helpers by binding, not by name', () => {
  const js = [
    "function read(p: string) { return readFileSync(p, 'utf8'); }",
    'const fsHelpers = { load: (p: string) => readFileSync(p) };',
    "it('uses the compiler', () => {",
    "  expect(compiler.read('src/main.ts')).toBe(1);",
    "  expect(fsHelpers.load('src/a.ts')).toBe(1);",
    "  expect(read('src/b.ts')).toBe(1);",
    '});',
    '',
  ].join('\n');
  const py = [
    'class TestThing:',
    '    def load(self, p):',
    '        return open(p).read()',
    '',
    '    def test_it(self):',
    "        assert compiler.load('src/main.py') == 1",
    "        assert self.load('src/c.py') == 1",
    '',
  ].join('\n');
  const { status, findings } = check({
    'binding.spec.ts': js,
    'test_binding.py': py,
  });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.file, f.rule, f.line]), [
    ['binding.spec.ts', 'source-text', 5],
    ['binding.spec.ts', 'source-text', 6],
    ['test_binding.py', 'source-text', 7],
  ]);
});

// A reader renamed on import is still that reader: the binding decides,
// not the local spelling. Only a name that resolves to a reader counts.
test('resolves aliased and imported readers to the reader they bind', () => {
  const js = [
    "import { readFileSync as load } from 'node:fs';",
    "import * as files from 'fs';",
    "import { load as parse } from './yaml';",
    "const { readFile: slurp } = require('fs/promises');",
    'const grab = files.readFileSync;',
    "it('reads aliased', async () => {",
    "  expect(load('src/a.ts', 'utf8')).toMatch(/x/);",
    "  expect(files.readFileSync('src/b.ts', 'utf8')).toMatch(/x/);",
    "  expect(await slurp('src/c.ts', 'utf8')).toMatch(/x/);",
    "  expect(grab('src/d.ts', 'utf8')).toMatch(/x/);",
    "  expect(parse('src/e.ts')).toEqual({});",
    '});',
    '',
  ].join('\n');
  const py = [
    'import io as streams',
    'from io import open as load',
    'from builtins import open as raw',
    'from yaml import load as parse',
    '',
    'def test_aliased():',
    "    assert 'x' in load('src/a.py').read()",
    "    assert 'x' in streams.open('src/b.py').read()",
    "    assert 'x' in raw('src/c.py').read()",
    "    assert parse('src/d.py') == {}",
    "    assert store.open('src/e.py') == 1",
    '',
  ].join('\n');
  const { status, findings } = check({
    'aliased.spec.ts': js,
    'test_aliased.py': py,
  });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.file, f.rule, f.line]), [
    ['aliased.spec.ts', 'source-text', 7],
    ['aliased.spec.ts', 'source-text', 8],
    ['aliased.spec.ts', 'source-text', 9],
    ['aliased.spec.ts', 'source-text', 10],
    ['test_aliased.py', 'source-text', 7],
    ['test_aliased.py', 'source-text', 8],
    ['test_aliased.py', 'source-text', 9],
  ]);
});

// Every way a binding can take another's value: destructuring any object
// (nested too), element access, and plain reassignment, chained. Each
// alias form left out of the resolver was a way past the gate.
test('resolves readers through every aliasing form', () => {
  const js = [
    "import * as fs from 'node:fs';",
    "import * as yaml from 'yaml';",
    'const { readFileSync: load } = fs;',
    'const { promises: { readFile: slurp } } = fs;',
    'const again = load;',
    'const { load: parse } = yaml;',
    "it('reads through aliases', async () => {",
    "  expect(load('src/a.ts', 'utf8')).toMatch(/x/);",
    "  expect(await slurp('src/b.ts', 'utf8')).toMatch(/x/);",
    "  expect(again('src/c.ts', 'utf8')).toMatch(/x/);",
    "  expect(fs['readFileSync']('src/d.ts', 'utf8')).toMatch(/x/);",
    "  expect(parse('src/e.ts')).toEqual({});",
    '});',
    '',
  ].join('\n');
  const py = [
    'import io',
    'from pathlib import Path',
    'import yaml',
    '',
    'opener = io.open',
    'again = opener',
    'builtin_open = open',
    'read = Path.read_text',
    'parse = yaml.safe_load',
    '',
    'def test_forms():',
    "    assert 'x' in opener('src/a.py').read()",
    "    assert 'x' in again('src/b.py').read()",
    "    assert 'x' in builtin_open('src/c.py').read()",
    "    assert 'x' in read(Path('src/d.py'))",
    "    assert parse('src/e.py') == {}",
    '',
  ].join('\n');
  const { status, findings } = check({
    'forms.spec.ts': js,
    'test_forms.py': py,
  });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.file, f.rule, f.line]), [
    ['forms.spec.ts', 'source-text', 8],
    ['forms.spec.ts', 'source-text', 9],
    ['forms.spec.ts', 'source-text', 10],
    // A member called by string key is also the private-access warning.
    ['forms.spec.ts', 'private-access', 11],
    ['forms.spec.ts', 'source-text', 11],
    ['test_forms.py', 'source-text', 12],
    ['test_forms.py', 'source-text', 13],
    ['test_forms.py', 'source-text', 14],
    ['test_forms.py', 'source-text', 15],
  ]);
});

// A wrapper that returns the same reader (bind, promisify, partial,
// getattr) or a binding assigned after its declaration is still bound to it.
test('resolves readers through wrappers and later assignment', () => {
  const js = [
    "import * as fs from 'node:fs';",
    "import { promisify } from 'node:util';",
    'const bound = fs.readFileSync.bind(fs);',
    'const slurp = promisify(fs.readFile);',
    'let later: typeof fs.readFileSync;',
    'later = fs.readFileSync;',
    "it('reads through wrappers', async () => {",
    "  expect(bound('src/a.ts', 'utf8')).toMatch(/x/);",
    "  expect(await slurp('src/b.ts', 'utf8')).toMatch(/x/);",
    "  expect(later('src/c.ts', 'utf8')).toMatch(/x/);",
    "  expect(fs.readFileSync.call(fs, 'src/d.ts', 'utf8')).toMatch(/x/);",
    "  expect(bound.call(fs, 'docs/e.md', 'utf8')).toMatch(/x/);",
    '});',
    '',
  ].join('\n');
  const py = [
    'import io',
    'import functools',
    '',
    'part = functools.partial(open, encoding="utf-8")',
    'got = getattr(io, "open")',
    '',
    'def test_wrappers():',
    "    assert 'x' in part('src/a.py').read()",
    "    assert 'x' in got('src/b.py').read()",
    "    assert 'x' in got('docs/c.md').read()",
    '',
  ].join('\n');
  const { status, findings } = check({
    'wrappers.spec.ts': js,
    'test_wrappers.py': py,
  });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.file, f.rule, f.line]), [
    ['test_wrappers.py', 'source-text', 8],
    ['test_wrappers.py', 'source-text', 9],
    ['wrappers.spec.ts', 'source-text', 8],
    ['wrappers.spec.ts', 'source-text', 9],
    ['wrappers.spec.ts', 'source-text', 10],
    ['wrappers.spec.ts', 'source-text', 11],
  ]);
});

// A member is a binding too: a reader stored in an object, a class field,
// a dict entry or an instance attribute is still that reader.
test('resolves readers stored in members', () => {
  const js = [
    "import * as fs from 'node:fs';",
    'const readers = { load: fs.readFileSync };',
    'const { readFileSync: pick } = fs;',
    'const short = { pick };',
    'class Page { read = fs.readFileSync; static slurp = fs.readFileSync; }',
    'const parsers = { load: JSON.parse };',
    "it('reads through members', () => {",
    "  expect(readers.load('src/a.ts', 'utf8')).toMatch(/x/);",
    "  expect(short.pick('src/b.ts', 'utf8')).toMatch(/x/);",
    "  expect(new Page().read('src/c.ts', 'utf8')).toMatch(/x/);",
    "  expect(Page.slurp('src/d.ts', 'utf8')).toMatch(/x/);",
    "  expect(parsers.load('src/e.ts')).toEqual({});",
    '});',
    '',
  ].join('\n');
  const py = [
    'import io',
    '',
    'class Readers:',
    '    load = io.open',
    '',
    "readers = {'load': open}",
    "parsers = {'load': len}",
    '',
    'class TestMembers:',
    '    def setup_method(self):',
    '        self.reader = open',
    '',
    '    def test_members(self):',
    "        assert 'x' in Readers.load('src/a.py').read()",
    "        assert 'x' in readers['load']('src/b.py').read()",
    "        assert 'x' in self.reader('src/c.py').read()",
    "        assert parsers['load']('src/d.py') == 1",
    '',
  ].join('\n');
  const { status, findings } = check({
    'members.spec.ts': js,
    'test_members.py': py,
  });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.file, f.rule, f.line]), [
    ['members.spec.ts', 'source-text', 8],
    ['members.spec.ts', 'source-text', 9],
    ['members.spec.ts', 'source-text', 10],
    ['members.spec.ts', 'source-text', 11],
    ['test_members.py', 'source-text', 14],
    ['test_members.py', 'source-text', 15],
    ['test_members.py', 'source-text', 16],
  ]);
});

// A same-file function or getter that returns a reader, and a class
// attribute inherited from an in-file base, are bindings too.
test('resolves readers returned by same-file functions and inherited members', () => {
  const js = [
    "import * as fs from 'node:fs';",
    'const getReader = () => fs.readFileSync;',
    'function pickReader() { return fs.readFileSync; }',
    'class Page { get read() { return fs.readFileSync; } }',
    'const getParser = () => JSON.parse;',
    "it('reads through returns', () => {",
    "  expect(getReader()('src/a.ts', 'utf8')).toMatch(/x/);",
    "  expect(pickReader()('src/b.ts', 'utf8')).toMatch(/x/);",
    "  expect(new Page().read('src/c.ts', 'utf8')).toMatch(/x/);",
    "  expect(getParser()('src/d.ts')).toEqual({});",
    '});',
    '',
  ].join('\n');
  const py = [
    'import io',
    '',
    'def get_reader():',
    '    return io.open',
    '',
    'class Base:',
    '    reader = open',
    '',
    'class TestSub(Base):',
    '    def test_returns(self):',
    "        assert 'x' in get_reader()('src/a.py').read()",
    "        assert 'x' in self.reader('src/b.py').read()",
    '',
  ].join('\n');
  const { status, findings } = check({
    'returns.spec.ts': js,
    'test_returns.py': py,
  });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.file, f.rule, f.line]), [
    ['returns.spec.ts', 'source-text', 7],
    ['returns.spec.ts', 'source-text', 8],
    ['returns.spec.ts', 'source-text', 9],
    ['test_returns.py', 'source-text', 11],
    ['test_returns.py', 'source-text', 12],
  ]);
});

// Binding forms compose: a callee is evaluated through in-file literals by
// any literal key or index, however the forms are chained — destructuring a
// member, indexing a list, unpacking a tuple, a key written after the
// literal. Resolving each form to its own spelling lets the next composition
// skip the audit.
test('resolves readers through any composition of bindings', () => {
  const js = [
    "import * as fs from 'node:fs';",
    'const readers = { load: fs.readFileSync, nested: { grab: fs.readFileSync }, parse: JSON.parse };',
    'const { load } = readers;',
    'const { nested: { grab } } = readers;',
    'const [first] = [fs.readFileSync];',
    'const list = [fs.readFileSync];',
    "const viaKey = readers['nested'].grab;",
    'const later: any = {};',
    'later.load = fs.readFileSync;',
    'const { parse } = readers;',
    "it('reads through compositions', () => {",
    "  expect(load('src/a.ts', 'utf8')).toMatch(/x/);",
    "  expect(grab('src/b.ts', 'utf8')).toMatch(/x/);",
    "  expect(first('src/c.ts', 'utf8')).toMatch(/x/);",
    "  expect(list[0]('src/d.ts', 'utf8')).toMatch(/x/);",
    "  expect(viaKey('src/e.ts', 'utf8')).toMatch(/x/);",
    "  expect(readers['nested']['grab']('src/f.ts', 'utf8')).toMatch(/x/);",
    "  expect(later.load('src/g.ts', 'utf8')).toMatch(/x/);",
    "  expect(parse('src/h.ts')).toEqual({});",
    "  expect(({ ...later }).load('src/i.ts', 'utf8')).toMatch(/x/);",
    '});',
    '',
  ].join('\n');
  const py = [
    'import io',
    '',
    "readers = {'load': open, 'nested': {'grab': io.open}, 'parse': len}",
    'alias = readers',
    'load, measure = open, len',
    "(first,) = [readers['load']]",
    'listed = [open]',
    "picked = readers['nested']['grab']",
    'later = {}',
    "later['load'] = open",
    '',
    'class Readers:',
    '    load = io.open',
    '',
    'R = Readers',
    '',
    'def test_compositions():',
    "    assert 'x' in alias['load']('src/a.py').read()",
    "    assert 'x' in readers['nested']['grab']('src/b.py').read()",
    "    assert 'x' in load('src/c.py').read()",
    "    assert 'x' in first('src/d.py').read()",
    "    assert 'x' in listed[0]('src/e.py').read()",
    "    assert 'x' in picked('src/f.py').read()",
    "    assert 'x' in later['load']('src/g.py').read()",
    "    assert 'x' in R.load('src/h.py').read()",
    "    assert measure('src/i.py') == 1",
    "    assert alias['parse']('src/j.py') == 1",
    "    assert 'x' in getattr(Readers, 'load')('src/k.py').read()",
    "    assert 'x' in {**readers}['load']('src/l.py').read()",
    "    assert 'x' in readers.get('load')('src/m.py').read()",
    "    assert alias.get('parse')('src/n.py') == 1",
    '',
  ].join('\n');
  const { status, findings } = check({
    'compose.spec.ts': js,
    'test_compose.py': py,
  });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.file, f.rule, f.line]), [
    ['compose.spec.ts', 'source-text', 12],
    ['compose.spec.ts', 'source-text', 13],
    ['compose.spec.ts', 'source-text', 14],
    ['compose.spec.ts', 'source-text', 15],
    ['compose.spec.ts', 'source-text', 16],
    ['compose.spec.ts', 'private-access', 17],
    ['compose.spec.ts', 'source-text', 17],
    ['compose.spec.ts', 'source-text', 18],
    ['compose.spec.ts', 'source-text', 20],
    ['test_compose.py', 'source-text', 18],
    ['test_compose.py', 'source-text', 19],
    ['test_compose.py', 'source-text', 20],
    ['test_compose.py', 'source-text', 21],
    ['test_compose.py', 'source-text', 22],
    ['test_compose.py', 'source-text', 23],
    ['test_compose.py', 'source-text', 24],
    ['test_compose.py', 'source-text', 25],
    ['test_compose.py', 'source-text', 28],
    ['test_compose.py', 'source-text', 29],
    ['test_compose.py', 'source-text', 30],
  ]);
});

// The path argument is a value like the reader is: a code-file path stored
// in a member, destructured or unpacked, reaches the read the same way.
test('resolves source paths through the same bindings as readers', () => {
  const js = [
    "import { readFileSync } from 'node:fs';",
    "const paths = { source: 'src/a.ts', nested: { deep: 'src/b.ts' }, data: 'fixtures/x.json' };",
    'const { source } = paths;',
    "const list = ['src/c.ts'];",
    'const [first] = list;',
    'const later: any = {};',
    "later.file = 'src/d.ts';",
    "it('reads stored paths', () => {",
    "  expect(readFileSync(paths.source, 'utf8')).toMatch(/x/);",
    "  expect(readFileSync(source, 'utf8')).toMatch(/x/);",
    "  expect(readFileSync(paths['nested'].deep, 'utf8')).toMatch(/x/);",
    "  expect(readFileSync(first, 'utf8')).toMatch(/x/);",
    "  expect(readFileSync(later.file, 'utf8')).toMatch(/x/);",
    "  expect(readFileSync(paths.data, 'utf8')).toMatch(/x/);",
    '});',
    '',
  ].join('\n');
  const py = [
    "paths = {'source': 'src/a.py', 'data': 'fixtures/x.json'}",
    "source, data = 'src/b.py', 'fixtures/y.json'",
    '',
    'class Paths:',
    "    module = 'src/c.py'",
    '',
    'def test_stored_paths():',
    "    assert 'x' in open(paths['source']).read()",
    "    assert 'x' in open(source).read()",
    "    assert 'x' in open(Paths.module).read()",
    "    assert 'x' in open(paths.get('source')).read()",
    "    assert 'x' in open(paths['data']).read()",
    "    assert 'x' in open(data).read()",
    '',
  ].join('\n');
  const { status, findings } = check({
    'paths.spec.ts': js,
    'test_paths.py': py,
  });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.file, f.rule, f.line]), [
    ['paths.spec.ts', 'source-text', 9],
    ['paths.spec.ts', 'source-text', 10],
    ['paths.spec.ts', 'source-text', 11],
    ['paths.spec.ts', 'source-text', 12],
    ['paths.spec.ts', 'source-text', 13],
    ['test_paths.py', 'source-text', 8],
    ['test_paths.py', 'source-text', 9],
    ['test_paths.py', 'source-text', 10],
    ['test_paths.py', 'source-text', 11],
  ]);
});

// Python passes the path by keyword as readily as by position:
// `open(file=...)`, `codecs.open(filename=...)`, a helper's own parameter
// name, or a `**{...}` literal. Reading only `args[0]` let every one of
// them through.
test('finds source paths passed by keyword', () => {
  const py = [
    'import codecs',
    'import io',
    '',
    'def load(path):',
    '    return open(path).read()',
    '',
    'def load_kw(*, rel):',
    "    return open(file=rel, mode='r').read()",
    '',
    'def test_keyword_reads():',
    "    assert 'x' in open(file='src/a.py', mode='r').read()",
    "    assert 'x' in io.open(file='src/b.py').read()",
    "    assert 'x' in codecs.open(filename='src/c.py').read()",
    "    assert 'x' in load(path='src/d.py')",
    "    assert 'x' in load_kw(rel='src/e.py')",
    "    assert 'x' in open(**{'file': 'src/f.py'}).read()",
    "    assert 'x' in open(file='fixtures/x.json').read()",
    "    assert 'x' in load(path='fixtures/y.json')",
    '',
  ].join('\n');
  const { status, findings } = check({ 'test_keywords.py': py });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.rule, f.line]), [
    ['source-text', 11],
    ['source-text', 12],
    ['source-text', 13],
    ['source-text', 14],
    ['source-text', 15],
    ['source-text', 16],
  ]);
});

// A same-file helper whose parameter reaches a read is itself a read sink,
// to a fixed point, so wrapping readFileSync/open hides nothing.
test('traces source reads through same-file read helpers', () => {
  const js = [
    "const read = (p: string) => readFileSync(p, 'utf8');",
    'function readAll(rel: string) { return read(rel); }',
    "it('reads via helpers', () => {",
    "  expect(read('src/main.ts')).toMatch(/x/);",
    "  expect(readAll('src/other.ts')).toMatch(/x/);",
    "  expect(read('docs/a.md')).toMatch(/x/);",
    '});',
    '',
  ].join('\n');
  const py = [
    'def read(p):',
    '    return open(p).read()',
    '',
    'slurp = lambda q: read(q)',
    '',
    'def test_src():',
    "    assert 'x' in read('src/main.py')",
    "    assert 'x' in slurp('src/b.py')",
    "    assert 'x' in read('docs/a.md')",
    '',
  ].join('\n');
  const { status, findings } = check({
    'helpers.spec.ts': js,
    'test_helpers.py': py,
  });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.file, f.rule, f.line]), [
    ['helpers.spec.ts', 'source-text', 4],
    ['helpers.spec.ts', 'source-text', 5],
    ['test_helpers.py', 'source-text', 7],
    ['test_helpers.py', 'source-text', 8],
  ]);
});

for (const kind of ['function', 'arrow']) {
  test(`follows aliases of same-file ${kind} read helpers in JS and TS`, () => {
    const body = [
      kind === 'function'
        ? "function source(p) { return readFileSync(p, 'utf8'); }"
        : "const source = (p) => readFileSync(p, 'utf8');",
      'const load = source;',
      'const again = load;',
      'let assigned;',
      'assigned = again;',
      'let switched = (p) => p;',
      'switched = source;',
      "it('reads aliased helpers', () => {",
      "  expect(load('src/service.ts')).toContain('x');",
      "  expect(again('src/other.ts')).toContain('x');",
      "  expect(assigned('src/assigned.ts')).toContain('x');",
      "  expect(switched('src/switched.ts')).toContain('x');",
      "  expect(again('docs/readme.md')).toContain('x');",
      '});',
    ].join('\n');
    const { status, findings } = check({
      'aliases.spec.js': body,
      'aliases.spec.ts': body,
    });
    assert.equal(status, 1);
    assert.deepEqual(findings.map((f) => [f.file, f.rule, f.line]), [
      ['aliases.spec.js', 'source-text', 9],
      ['aliases.spec.js', 'source-text', 10],
      ['aliases.spec.js', 'source-text', 11],
      ['aliases.spec.js', 'source-text', 12],
      ['aliases.spec.ts', 'source-text', 9],
      ['aliases.spec.ts', 'source-text', 10],
      ['aliases.spec.ts', 'source-text', 11],
      ['aliases.spec.ts', 'source-text', 12],
    ]);
  },);
}

for (const kind of ['function', 'lambda']) {
  test(`follows aliases of same-file Python ${kind} read helpers`, () => {
    const body = [
      kind === 'function'
        ? 'def source(p):\n    return open(p).read()'
        : 'source = lambda p: open(p).read()',
      'load = source',
      'again = load',
      'assigned = None',
      'assigned = again',
      'def test_aliases():',
      "    assert 'x' in load('src/service.py')",
      "    assert 'x' in again('src/other.py')",
      "    assert 'x' in assigned('src/assigned.py')",
      "    assert 'x' in again('docs/readme.md')",
    ].join('\n');
    const { status, findings } = check({ 'test_aliases.py': body });
    assert.equal(status, 1);
    const first = kind === 'function' ? 8 : 7;
    assert.deepEqual(findings.map((f) => [f.rule, f.line]), [
      ['source-text', first],
      ['source-text', first + 1],
      ['source-text', first + 2],
    ]);
  },);
}

test('follows local helper identities through structural binding compositions', () => {
  const js = [
    "function source(p) { return readFileSync(p, 'utf8'); }",
    'const readers = { load: source, nested: [source] };',
    'const { load } = readers;',
    'const [first] = readers.nested;',
    'function getSource() { return readers.load; }',
    'const bound = source.bind(null);',
    "it('reads composed helper bindings', () => {",
    "  expect(readers.load('src/a.ts')).toContain('x');",
    "  expect(readers['load']('src/b.ts')).toContain('x');",
    "  expect(readers.nested[0]('src/c.ts')).toContain('x');",
    "  expect(load('src/d.ts')).toContain('x');",
    "  expect(first('src/e.ts')).toContain('x');",
    "  expect(getSource()('src/f.ts')).toContain('x');",
    "  expect(bound('src/g.ts')).toContain('x');",
    "  expect(first('docs/a.md')).toContain('x');",
    '});',
  ].join('\n');
  const py = [
    'from functools import partial',
    'def source(p):',
    '    return open(p).read()',
    "readers = {'load': source, 'nested': [source]}",
    "load = readers['load']",
    "first, = readers['nested']",
    'def get_source():',
    "    return readers['load']",
    'bound = partial(source)',
    'def test_composed():',
    "    assert 'x' in readers['load']('src/a.py')",
    "    assert 'x' in readers['nested'][0]('src/b.py')",
    "    assert 'x' in load('src/c.py')",
    "    assert 'x' in first('src/d.py')",
    "    assert 'x' in get_source()('src/e.py')",
    "    assert 'x' in bound('src/f.py')",
    "    assert 'x' in first('docs/a.md')",
  ].join('\n');
  const { status, findings } = check({
    'composed.spec.ts': js,
    'test_composed.py': py,
  });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.file, f.rule, f.line]), [
    ['composed.spec.ts', 'source-text', 8],
    ['composed.spec.ts', 'private-access', 9],
    ...Array.from({ length: 6 }, (_, index) => [
      'composed.spec.ts',
      'source-text',
      index + 9,
    ]),
    ...Array.from({ length: 6 }, (_, index) => [
      'test_composed.py',
      'source-text',
      index + 11,
    ]),
  ]);
});

test('indexes anonymous helpers in collections and terminates factory cycles', () => {
  const { status, findings } = check({
    'anonymous.spec.ts': [
      "const readers = [(p) => readFileSync(p, 'utf8')];",
      "function getReader() { return (p) => readFileSync(p, 'utf8'); }",
      'function left() { return right(); }',
      'function right() { return left(); }',
      'const cycle = left();',
      "it('reads an anonymous helper', () => {",
      "  expect(readers[0]('src/service.ts')).toContain('x');",
      "  expect(getReader()('src/from-factory.ts')).toContain('x');",
      "  expect(readers[0]('docs/readme.md')).toContain('x');",
      "  expect(typeof cycle).toBe('function');",
      '});',
    ].join('\n'),
    'test_anonymous.py': [
      'readers = [lambda p: open(p).read()]',
      'def get_reader():',
      '    return lambda p: open(p).read()',
      'def left():',
      '    return right()',
      'def right():',
      '    return left()',
      'cycle = left()',
      'def test_anonymous():',
      "    assert 'x' in readers[0]('src/service.py')",
      "    assert 'x' in get_reader()('src/from-factory.py')",
      "    assert 'x' in readers[0]('docs/readme.md')",
      '    assert callable(cycle)',
    ].join('\n'),
  });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.file, f.rule, f.line]), [
    ['anonymous.spec.ts', 'source-text', 7],
    ['anonymous.spec.ts', 'source-text', 8],
    ['test_anonymous.py', 'source-text', 10],
    ['test_anonymous.py', 'source-text', 11],
  ]);
});

test('keeps every path slot of aliased helpers and multi-path wrappers', () => {
  const { status, findings } = check({
    'slots.spec.ts': [
      "function first(a, b) { return readFileSync(a, 'utf8'); }",
      "function second(a, b) { const path = b; return readFileSync(path, 'utf8'); }",
      'function both(a, b) { return first(a, b) + second(a, b); }',
      'let load = first;',
      'load = second;',
      'const readers = [both];',
      "it('reads every possible helper path', () => {",
      "  expect(load('docs/a.md', 'src/b.ts')).toContain('x');",
      "  expect(readers[0]('docs/c.md', 'src/d.ts')).toContain('x');",
      "  expect(both('src/e.ts', 'docs/f.md')).toContain('x');",
      "  expect(both('docs/a.md', 'docs/b.md')).toContain('x');",
      '});',
    ].join('\n'),
    'test_slots.py': [
      'def first(a, b):',
      '    return open(a).read()',
      'def second(a, b):',
      '    path = b; return open(path).read()',
      'def both(a, b):',
      '    return first(a, b) + second(a, b)',
      'load = first',
      'load = second',
      'readers = [both]',
      'def test_slots():',
      "    assert 'x' in load('docs/a.md', 'src/b.py')",
      "    assert 'x' in readers[0]('docs/c.md', 'src/d.py')",
      "    assert 'x' in both('src/e.py', 'docs/f.md')",
      "    assert 'x' in both('docs/a.md', 'docs/b.md')",
    ].join('\n'),
  });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.file, f.rule, f.line]), [
    ...[8, 9, 10].map((line) => ['slots.spec.ts', 'source-text', line]),
    ...[11, 12, 13].map((line) => ['test_slots.py', 'source-text', line]),
  ]);
});

test('does not confuse shadowed function aliases with readers and terminates alias cycles', () => {
  const { status, findings } = check({
    'shadowed.spec.ts': [
      "function source(p) { return readFileSync(p, 'utf8'); }",
      'const load = source;',
      'const first = second;',
      'const second = first;',
      "it('keeps lexical bindings', () => {",
      '  const load = (value) => value;',
      "  expect(load('src/not-read.ts')).toBe('src/not-read.ts');",
      "  expect(typeof first).toBe('function');",
      '});',
    ].join('\n'),
    'test_shadowed.py': [
      'def source(p):',
      '    return open(p).read()',
      'load = source',
      'first = second',
      'second = first',
      'def test_shadowed():',
      '    load = lambda value: value',
      "    assert load('src/not-read.py') == 'src/not-read.py'",
      '    assert callable(first)',
    ].join('\n'),
  });
  assert.equal(status, 0);
  assert.deepEqual(findings, []);
});

test('detects mock-echo through unittest equality assertions', () => {
  const body = [
    'class T(TestCase):',
    '    def test_echo(self):',
    '        client = Mock(return_value=user)',
    '        self.assertEqual(client(), user)',
    '',
    '    def test_reversed(self):',
    "        api.get.return_value = {'id': 1}",
    "        self.assertIs({'id': 1}, svc.load())",
    '',
  ].join('\n');
  const { status, findings } = check({ 'test_unittest_echo.py': body });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.rule, f.line]), [
    ['mock-echo', 4],
    ['mock-echo', 8],
  ]);
});

// A cast is not evidence of private access; the member's declaration on
// the value's own type is. `res as unknown as RouteResponse` then
// `res.json()` calls public API, while the same cast reaching a `private`,
// `protected` or undeclared member is coupled to internals, inline or
// through a lexically scoped alias. When the type cannot be resolved, an
// `as any` cast stays the evidence. Test doubles are never flagged.
test('detects private-access by member visibility, through casts and scoped aliases', () => {
  const body = [
    'class Service {',
    '  private flush(): void {}',
    '  protected reset(): void {}',
    '  save(): void {}',
    '  ok(): boolean { return true; }',
    '}',
    'interface Internals { flush(): void; reset(): void; compute(): number }',
    'const service = new Service();',
    "it('flushes', () => {",
    '  (service as unknown as Internals).flush();',
    '  const hidden = service as unknown as Internals;',
    '  hidden.reset();',
    '  hidden.compute();',
    '  (service as unknown as { save(): void }).save();',
    '  const internals = unresolved as any;',
    '  internals.compute();',
    '  const repo = { find: jest.fn() } as unknown as Repo;',
    '  repo.find();',
    '  (useAuthStore as unknown as jest.Mock).mockImplementation(() => 1);',
    '  expect(service.ok()).toBe(true);',
    '});',
    'class Reply { json(): unknown { return {}; } }',
    'interface RouteResponse { json(): unknown }',
    "it('reads a reply through its public shape', () => {",
    '  const res = new Reply() as unknown as RouteResponse;',
    '  expect(res.json()).toEqual({});',
    '});',
    "it('uses its own svc', () => {",
    '  const svc = buildService();',
    '  svc.save();',
    '  expect(svc.ok()).toBe(true);',
    '});',
    "it('casts a different svc', () => {",
    '  const svc = build() as any;',
    '  expect(svc.ok()).toBe(true);',
    '});',
    '',
  ].join('\n');
  const { status, findings } = check({ 'casts.spec.ts': body });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.rule, f.line]), [
    ['private-access', 10],
    ['private-access', 12],
    ['private-access', 13],
    ['private-access', 16],
    ['private-access', 35],
  ]);
});

// Python reads go through the same whole-path model as JS: `/`, `+`,
// Path(), os.path.join and joinpath compose one candidate, and pathlib's
// own .open() is a read sink like open() and read_text().
test('audits Python source reads on whole paths, pathlib open included', () => {
  const body = [
    'import os',
    'from pathlib import Path',
    'HERE = Path(__file__).parent',
    'def test_fixture_reads():',
    "    assert parse((HERE / 'fixtures' / 'sample.py').read_text())",
    "    assert parse(open(os.path.join(os.path.dirname(__file__), 'fixtures', 'a.py')).read())",
    "    assert parse(HERE.joinpath('testdata', 'b.py').open().read())",
    '',
    'def test_pathlib_open():',
    "    assert 'x' in Path('src/main.py').open().read()",
    '',
    'def test_composed_source():',
    "    assert 'y' in (HERE.parent / 'src' / 'main.py').read_text()",
    '',
  ].join('\n');
  const { status, findings } = check({ 'test_paths.py': body });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.rule, f.line]), [
    ['source-text', 10],
    ['source-text', 13],
  ]);
});

test('audits Python tests on their syntax tree', () => {
  const body = [
    'import pytest',
    'def test_none():',
    '    svc.save(1)',
    '',
    'def test_placeholder():',
    '    svc.save(1)',
    '    assert True',
    '    assert svc.ok()',
    '',
    'def test_echo():',
    "    client.get.return_value = {'id': 1}",
    "    assert client.load() == {'id': 1}",
    '',
    'def test_source():',
    "    assert 'x' in open('src/main.py').read()",
    '',
    'def test_private():',
    '    assert obj._compute() == 1',
    '',
    'def check(x):',
    '    assert x',
    '',
    'def test_through_helper():',
    '    check(svc.ok())',
    '',
    'def test_raises():',
    '    with pytest.raises(ValueError):',
    '        svc.bad()',
    '',
  ].join('\n');
  const { status, findings } = check({ 'test_tree.py': body });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.rule, f.line]), [
    ['zero-assertion', 2],
    ['placeholder-assertion', 7],
    ['mock-echo', 12],
    ['source-text', 15],
    ['private-access', 18],
  ]);
});

test("does not read one test's mock as another test's fixture", () => {
  const body = [
    "it('requests the user by id', async () => {",
    '  http.get.mockResolvedValue(user);',
    "  await client.loadUser('u1');",
    "  expect(http.get).toHaveBeenCalledWith('/users/u1');",
    '});',
    "it('parses a stored user', () => {",
    '  const parsed = parseUser(JSON.stringify(user));',
    '  expect(parsed).toEqual(user);',
    '});',
    '',
  ].join('\n');
  assert.deepEqual(check({ 'scoped.spec.ts': body }), {
    status: 0,
    findings: [],
  });
});

test("does not read a sibling suite's beforeEach mock as a fixture", () => {
  const body = [
    "describe('loading', () => {",
    '  beforeEach(() => {',
    '    http.get.mockResolvedValue(user);',
    '  });',
    "  it('requests the user by id', async () => {",
    "    await client.loadUser('u1');",
    "    expect(http.get).toHaveBeenCalledWith('/users/u1');",
    '  });',
    '});',
    "describe('parsing', () => {",
    "  it('parses a stored user', () => {",
    '    const parsed = parseUser(JSON.stringify(user));',
    '    expect(parsed).toEqual(user);',
    '  });',
    '});',
    '',
  ].join('\n');
  assert.deepEqual(check({ 'suites.spec.ts': body }), {
    status: 0,
    findings: [],
  });
});

test("does not read a conditional suite's beforeEach mock as a sibling's fixture", () => {
  const body = [
    "describe.runIf(hasRedis())('loading', () => {",
    '  beforeEach(() => {',
    '    http.get.mockResolvedValue(user);',
    '  });',
    "  it('requests the user by id', async () => {",
    "    await client.loadUser('u1');",
    "    expect(http.get).toHaveBeenCalledWith('/users/u1');",
    '  });',
    '});',
    "describe('parsing', () => {",
    "  it('parses a stored user', () => {",
    '    const parsed = parseUser(JSON.stringify(user));',
    '    expect(parsed).toEqual(user);',
    '  });',
    '});',
    '',
  ].join('\n');
  assert.deepEqual(check({ 'conditional.spec.ts': body }), {
    status: 0,
    findings: [],
  });
});

test('still reads a beforeEach mock as every test’s fixture', () => {
  const body = [
    'beforeEach(() => {',
    '  http.get.mockResolvedValue(user);',
    '});',
    "it('loads the user', async () => {",
    "  const r = await client.loadUser('u1');",
    '  expect(r).toEqual(user);',
    '});',
    '',
  ].join('\n');
  const { status, findings } = check({ 'shared.spec.ts': body });
  assert.equal(status, 1);
  assert.deepEqual(findings.map((f) => [f.rule, f.line]), [
    ['mock-echo', 6],
  ]);
});

test('passes a suite that asserts behaviour, including through a helper', () => {
  assert.deepEqual(check({ 'good.spec.ts': GOOD }), {
    status: 0,
    findings: [],
  });
});

test('honours an allowance with a reason and ignores one without', () => {
  const annotate = (note) =>
    FIXTURES['placeholder-assertion'].replace(
      '  expect(true)',
      `  // can-it-fail: allow placeholder-assertion — ${note}\n  expect(true)`,
    );
  const allowed = annotate('kept as a smoke marker for the loader');
  const bare = annotate('x');
  assert.deepEqual(check({ 'a.spec.ts': allowed }).findings, []);
  assert.deepEqual(check({ 'b.spec.ts': bare }).findings.map((f) => f.rule), ['placeholder-assertion']);
});