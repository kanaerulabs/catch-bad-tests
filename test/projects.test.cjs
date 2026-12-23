'use strict';
/** Tests judged by what their helpers do in other files, and tests that
 * cannot be judged. */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { audit } = require('./helpers.cjs');

const lines = (list) => list.map((f) => `${f.file}:${f.line}`);

test('follows an imported TypeScript helper to its assertion', () => {
  const result = audit({
    'src/asserts.ts': "import { expect } from 'vitest';\nexport function sameUser(a: unknown, b: unknown) { expect(a).toEqual(b); }\n",
    'src/plain.ts': 'export function touch(a: unknown) { return a; }\n',
    'src/index.ts': "export { sameUser } from './asserts';\n",
    'src/user.test.ts': [
      "import { it } from 'vitest';",
      "import { sameUser } from './index';",
      "import { touch } from './plain';",
      "it('loads', () => { sameUser(load(), user); });",
      "it('touches', () => { touch(load()); });",
    ].join('\n'),
  });
  assert.deepEqual(lines(result.findings), ['src/user.test.ts:5']);
  assert.deepEqual(result.unclear, []);
});

test('follows a page object to its assertion', () => {
  const result = audit({
    'page.ts': "import { expect } from '@playwright/test';\nexport class Cart { async total(n: number) { await expect(this.sum).toHaveText(String(n)); } async open() {} }\n",
    'cart.spec.ts': [
      "import { test } from '@playwright/test';",
      "import { Cart } from './page';",
      "test('adds up', async () => { const cart = new Cart(); await cart.total(3); });",
      "test('opens', async () => { const cart = new Cart(); await cart.open(); });",
    ].join('\n'),
  });
  assert.deepEqual(lines(result.findings), ['cart.spec.ts:4']);
});

test('follows Python imports, base classes and conftest fixtures', () => {
  const result = audit({
    'tests/__init__.py': '',
    'tests/helpers.py': 'def same(a, b):\n    assert a == b\n\ndef touch(a):\n    return a\n',
    'tests/base.py': 'class Base:\n    def compare_all(self, a):\n        self.assertTrue(a)\n',
    'tests/conftest.py': 'import pytest\n\n@pytest.fixture\ndef matches():\n    def inner(a, b):\n        assert a == b\n    return inner\n',
    'tests/test_user.py': [
      'from .helpers import same, touch',
      'from .base import Base',
      'def test_same(): same(load(), 1)',
      'def test_touch(): touch(load())',
      'def test_fixture(matches): matches(load(), 1)',
      'class TestAll(Base):',
      '    def test_all(self): self.compare_all(load())',
    ].join('\n'),
  });
  assert.deepEqual(lines(result.findings), ['tests/test_user.py:4']);
  assert.deepEqual(result.unclear, []);
});

test('does not judge a test whose checking it cannot see, and says why', () => {
  const result = audit({
    'a.test.ts': [
      "import { savesBody, verifyOrder } from 'shared-tests';",
      "it('imported body', savesBody);",
      "it('imported check', () => { verifyOrder(load()); });",
      "it('does not throw on an empty list', () => { sum([]); });",
      "it('builds', () => { execFileSync('node', ['build.js']); });",
      "it('sums', () => { sum([]); });",
    ].join('\n'),
    'test_a.py': [
      'from shared_tests import verify_order',
      'def test_order(): verify_order(load())',
      'def test_empty_list_does_not_raise(): total([])',
      'def test_speed(benchmark): benchmark(total, [1])',
      'def test_total(): total([])',
    ].join('\n'),
  });
  assert.deepEqual(lines(result.findings), ['a.test.ts:6', 'test_a.py:5']);
  assert.deepEqual(lines(result.unclear), ['a.test.ts:2', 'a.test.ts:3', 'a.test.ts:4', 'a.test.ts:5', 'test_a.py:2', 'test_a.py:3', 'test_a.py:4']);
  assert.ok(result.unclear.every((f) => f.why.length > 10));
});

test('accepts assertions the type checker makes', () => {
  const result = audit({
    'types.test.ts': [
      "it('keeps the shape', () => { type t = Expect<Equal<Shape, { a: 1 }>>; });",
      "it('refuses a number', () => {\n  // @ts-expect-error a string is required\n  greet(1);\n});",
    ].join('\n'),
  });
  assert.deepEqual(result.findings, []);
});

test('names the Python mistakes it can recognise', () => {
  const { findings } = audit({
    'test_b.py': [
      'def test_empty():',
      '    """Not written yet."""',
      'def test_never_raised():',
      '    if load() != 1:',
      '        AssertionError("wrong")',
      'def test_raises_by_hand():',
      '    if load() != 1:',
      '        raise RuntimeError("wrong")',
      'def test_callback_only():',
      '    def check(value):',
      '        assert value == 1',
      '    load()',
    ].join('\n'),
  });
  assert.deepEqual(findings.map((f) => f.line), [1, 3, 9]);
  assert.match(findings[0].message, /empty/);
  assert.match(findings[1].message, /never raised/);
  assert.match(findings[2].message, /never calls/);
});

test('does not take a request sent to a mock for an echo of its reply', () => {
  const { findings } = audit({
    'test_c.py': [
      'def test_sends_what_it_read(api):',
      '    source = {"a": 1}',
      '    api.get.return_value = source',
      '    copy(api)',
      '    assert api.put.call_args.kwargs == source',
      'def test_echo(api):',
      '    source = {"a": 1}',
      '    api.get.return_value = source',
      '    result = read(api)',
      '    assert result == source',
    ].join('\n'),
  });
  assert.deepEqual(findings.map((f) => [f.rule, f.line]), [['mock-echo', 10]]);
});

test('leaves the coupling rules off until asked', () => {
  const files = { 'a.test.ts': "it('wires it', () => { expect(readFileSync('src/index.ts', 'utf8')).toMatch(/token/); expect((cart as any).sum()).toBe(1); });" };
  assert.equal(audit(files).status, 0);
  assert.deepEqual(audit(files, '--coupling').findings.map((f) => f.rule), ['private-access', 'source-text']);
});

test('counts a Python check that is handed to a decorator, or shared as a class attribute', () => {
  const result = audit({
    'test_d.py': [
      'def check_exit(code):',
      '    assert code == 0',
      'def quiet(code):',
      '    return code',
      'class TestRun:',
      '    check_exit = staticmethod(check_exit)',
      '    quiet = staticmethod(quiet)',
      '    def test_shared(self): self.check_exit(run())',
      '    def test_quiet(self): self.quiet(run())',
      'def test_registered(app):',
      '    @app.on_error',
      '    def handler(error):',
      '        assert error.code == 404',
      '    app.open("/missing")',
    ].join('\n'),
  });
  assert.deepEqual(result.findings.map((f) => f.line), [9]);
  assert.deepEqual(result.unclear, []);
});
