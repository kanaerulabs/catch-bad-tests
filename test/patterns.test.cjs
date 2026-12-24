'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { test } = require('node:test');
const { layoutOf, remoteDatabaseHost } = require('../src/patterns.cjs');
const { audit } = require('./helpers.cjs');

/** The lines a rule reports in one file. */
function lines(rule, file, body, others = {}) {
  const result = audit({ [file]: body, ...others }, '--rule', rule);
  assert.deepEqual(result.problems, []);
  return result.findings.map((f) => f.line);
}

// Both languages have to give the same answer to each of these.
const LAYOUT = {
  '//div[2]/span': true,
  'xpath=//main/div/section/form/input': true,
  '(//button)[3]': true,
  'tr:nth-child(2) td': true,
  'li:nth-of-type(1)': true,
  '.css-1q2w3e4 button': true,
  '.sc-bdVaJa4': true,
  '.panel > div > div > button': true,
  'table > thead > tr > th': false,
  '//button[@data-testid="save"]': false,
  'xpath=..': false,
  'xpath=ancestor::label[1]': false,
  "xpath=ancestor::*[starts-with(@data-testid, 'row-')][1]": false,
  "xpath=ancestor::*[.//*[@data-testid='drop']][1]": false,
  'ancestor::tr[1]/td[2]': false, // no xpath= in front: Playwright reads this as CSS
  'xpath=ancestor::tr[1]/td[2]': true,
  '.save-button': false,
  '.css-grid': false,
  '[data-testid="a > b > c > d"]': false,
  'ul > li': false,
  'text=Save': false,
};
const HOSTS = {
  'postgres://app:pw@db.acme.io:5432/app': 'db.acme.io',
  'mongodb+srv://u:p@cluster0.ab1cd.mongodb.net/app': 'cluster0.ab1cd.mongodb.net',
  'postgresql+asyncpg://u:p@prod.eu-west-1.rds.amazonaws.com/app': 'prod.eu-west-1.rds.amazonaws.com',
  'postgres://app:pw@db.acme.io:5432/app_test': null,
  'postgres://localhost/app': null,
  'postgres://u:p@127.0.0.1:5432/app': null,
  'postgres://u:p@postgres:5432/app': null,
  'postgres://u:p@host.docker.internal/app': null,
  'postgres://u:p@db.example.com/app': null,
  'mysql://u:p@test-db.acme.io/app': null,
  'postgresql://scott:tiger@host.com/x': null,
  'https://db.acme.io/app': null,
};

test('both languages judge selectors and database addresses the same way', () => {
  for (const [selector, expected] of Object.entries(LAYOUT)) assert.equal(layoutOf(selector) !== null, expected, selector);
  for (const [url, expected] of Object.entries(HOSTS)) assert.equal(remoteDatabaseHost(url), expected, url);
  const script = `import json, sys; sys.dont_write_bytecode = True; sys.path.insert(0, sys.argv[1]); from python_patterns import layout_of, remote_database_host
a, b = json.load(sys.stdin); print(json.dumps([[layout_of(s) for s in a], [remote_database_host(u) for u in b]]))`;
  const run = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-c', script, path.join(__dirname, '../src')], { input: JSON.stringify([Object.keys(LAYOUT), Object.keys(HOSTS)]), encoding: 'utf8' });
  const [layouts, hosts] = JSON.parse(run.stdout);
  assert.deepEqual(layouts, Object.keys(LAYOUT).map(layoutOf));
  assert.deepEqual(hosts, Object.keys(HOSTS).map(remoteDatabaseHost));
});

test('fixed-wait: a wait in a browser test, unless it is polling', () => {
  const body = `import { test, expect } from '@playwright/test';
const PAUSE = 300;
test('saves', async ({ page }) => {
  await page.waitForTimeout(500);
  await page.waitForTimeout(PAUSE);
  await new Promise((done) => setTimeout(done, 1000));
  await page.waitForTimeout(0);
  while (!(await page.title())) await page.waitForTimeout(50);
  await expect(async () => { await page.waitForTimeout(50); }).toPass();
  await page.waitForSelector('#done', { timeout: 500 });
});
`;
  assert.deepEqual(lines('fixed-wait', 'a.spec.ts', body), [4, 5, 6]);
  // The same calls in a test with no browser are about timers, not pages.
  assert.deepEqual(lines('fixed-wait', 'a.test.ts', body.replace('@playwright/test', 'vitest')), []);
  assert.deepEqual(lines('fixed-wait', 'e2e/a.cy.js', "it('x', () => {\n  cy.wait(500);\n  cy.wait('@save');\n  cy.wait(['@a', '@b']);\n});\n"), [2]);
  const python = `import time
from playwright.sync_api import expect
def test_save(page):
    page.wait_for_timeout(500)
    time.sleep(2)
    for _ in range(5):
        time.sleep(1)
    page.wait_for_selector("#done")
`;
  assert.deepEqual(lines('fixed-wait', 'test_a.py', python), [4, 5]);
  assert.deepEqual(lines('fixed-wait', 'test_a.py', python.replace('playwright.sync_api', 'somewhere')), []);
});

test('layout-selector: only selectors given to a browser', () => {
  const body = `import { test } from '@playwright/test';
const ROW = 'tr:nth-child(2)';
test('opens', async ({ page }) => {
  await page.locator(ROW).click();
  await page.click('//div[3]/a');
  await page.locator(\`.css-1q2w3e4 >> text=\${name}\`).click();
  await page.getByRole('button').first().click();
  notes.get('tr:nth-child(2)');
  await page.locator('[data-testid="save"]').click();
});
`;
  assert.deepEqual(lines('layout-selector', 'a.spec.ts', body), [4, 5, 6]);
  assert.deepEqual(lines('layout-selector', 'a.test.ts', body.replace('@playwright/test', 'vitest')), []);
  assert.deepEqual(lines('layout-selector', 'a.cy.ts', "it('x', () => {\n  cy.get('li:nth-child(3)').click();\n});\n"), [2]);
  const python = `from selenium.webdriver.common.by import By
def test_open(driver):
    driver.find_element(By.XPATH, "//table/tbody/tr[2]").click()
    driver.find_element(By.ID, "save").click()
`;
  assert.deepEqual(lines('layout-selector', 'test_a.py', python), [3]);
});

test('live-database: .env loaded by something that uses a database', () => {
  const uses = "import { Client } from 'pg';\n";
  for (const load of [
    "import 'dotenv/config';",
    "import dotenv from 'dotenv'; dotenv.config();",
    "import { config } from 'dotenv'; config({ path: '../.env' });",
    "import * as dotenv from 'dotenv'; dotenv.config({ path: path.join(__dirname, '../../.env') });",
    "require('dotenv').config();",
    'process.loadEnvFile();',
    "ConfigModule.forRoot({ envFilePath: ['.env.test', '.env'] });",
  ]) {
    assert.deepEqual(lines('live-database', 'src/a.test.ts', uses + load), [2], load);
    assert.deepEqual(lines('live-database', 'src/a.test.ts', load), [], `${load} with no database in sight`);
    assert.deepEqual(lines('live-database', 'src/a.test.ts', `${uses}${load}\nif (!process.env.DATABASE_URL.includes('test')) throw new Error('not a test database');`), [], `${load} with a guard`);
  }
  for (const load of ["import dotenv from 'dotenv'; dotenv.config({ path: '.env.test' });", "ConfigModule.forRoot({ envFilePath: '.env.test' });", 'app.config();']) {
    assert.deepEqual(lines('live-database', 'src/a.test.ts', uses + load), [], load);
  }
  const python = (load) => `import sqlalchemy\nfrom dotenv import load_dotenv, find_dotenv\n${load}\n`;
  for (const load of ['load_dotenv()', 'load_dotenv(".env")', 'load_dotenv(find_dotenv())']) assert.deepEqual(lines('live-database', 'test_a.py', python(load)), [3], load);
  assert.deepEqual(lines('live-database', 'test_a.py', python('load_dotenv(".env.test")')), []);
  assert.deepEqual(lines('live-database', 'test_a.py', python('load_dotenv()').replace('sqlalchemy', 'json')), []);
});

test('live-database: reads setup files too, for this rule only, and counts tests only', () => {
  const tests = { 'a.test.ts': "it('saves', () => { expect(save()).toBe(1); });\n", 'test_a.py': 'def test_a():\n    assert load()\n' };
  const result = audit({
    ...tests,
    'vitest.setup.ts': "import 'dotenv/config';\nprocess.env.DATABASE_URL;\nit('is not a test', () => {});\n",
    'tests/conftest.py': 'import os\nfrom dotenv import load_dotenv\nload_dotenv()\nURL = os.environ["DATABASE_URL"]\n',
  });
  assert.deepEqual(result.findings.map((f) => [f.file, f.line, f.rule]), [['tests/conftest.py', 3, 'live-database'], ['vitest.setup.ts', 1, 'live-database']]);
  assert.equal(result.files, 2);
});

test('live-database: a real address in the test, shown without its password', () => {
  const url = 'postgres://app:hunter2@db.acme.io/app';
  for (const [file, body] of [
    ['a.test.ts', `const URL = '${url}';\nconst db = new Pool({ connectionString: URL });\n`],
    ['b.test.ts', `\nmongoose.connect('${url}');\n`],
    ['test_a.py', `\nengine = create_engine("${url}")\n`],
  ]) {
    const { findings } = audit({ [file]: body }, '--rule', 'live-database');
    assert.deepEqual(findings.map((f) => f.line), [2], file);
    assert.match(findings[0].message, /db\.acme\.io/);
    assert.ok(!JSON.stringify(findings).includes('hunter2'));
  }
  assert.deepEqual(lines('live-database', 'a.test.ts', `expect(parse('${url}').host).toBe('db.acme.io');\n`), []);
});

test('mocked-integration: an integration test that replaces the project’s own code', () => {
  const body = `import { vi } from 'vitest';
vi.mock('../src/orders');
vi.mock('stripe');
vi.mock('../src/logger');
vi.mock('../src/clock', async (original) => ({ ...(await original()), now: () => 0 }));
vi.mock('../src/cart', async () => ({ ...(await vi.importActual('../src/cart')), total: () => 1 }));
vi.mock(import('../src/stock'), () => ({}));
`;
  assert.deepEqual(lines('mocked-integration', 'test/integration/a.test.ts', body), [2, 5, 7]);
  assert.deepEqual(lines('mocked-integration', 'src/a.integration.test.ts', body), [2, 5, 7]);
  assert.deepEqual(lines('mocked-integration', 'src/integrations/a.test.ts', body), [], 'a feature called integrations');
  assert.deepEqual(lines('mocked-integration', 'src/a.test.ts', body), []);

  const app = { 'app/__init__.py': '', 'app/orders.py': 'import requests\nfrom app.tax import rate\ndef save(): pass\n', 'app/tax.py': 'def rate(): pass\n' };
  const python = `from unittest.mock import patch
@patch("app.orders.save")
@patch("app.orders.rate")
@patch("app.orders.requests")
@patch("stripe.Charge")
def test_save(*_): pass
def test_later(monkeypatch):
    monkeypatch.setattr("app.orders.save", None)
`;
  assert.deepEqual(lines('mocked-integration', 'tests/integration/test_a.py', python, app), [2, 3, 8]);
  assert.deepEqual(lines('mocked-integration', 'tests/test_a.py', python, app), []);
  assert.deepEqual(lines('mocked-integration', 'tests/test_a.py', `import pytest\npytestmark = pytest.mark.integration\n${python}`, app), [4, 5, 10]);
});

test('--rule takes known rules, and the strict ones are off by default', () => {
  const files = { 'e2e/a.test.ts': "vi.mock('../src/a');\nit('x', () => { save(); });\n" };
  const rules = (...args) => audit(files, ...args).findings.map((f) => f.rule);
  assert.deepEqual(rules(), ['zero-assertion']);
  assert.deepEqual(rules('--all'), ['mocked-integration', 'zero-assertion']);
  assert.deepEqual(rules('--rule', 'mocked-integration'), ['mocked-integration']);
  assert.throws(() => audit(files, '--rule', 'nope'), /no such rule: nope/);
});

test('a file that does not parse is a problem, whichever rules run', () => {
  const broken = audit({ 'b.test.ts': "it('x', () => {", 'test_c.py': 'def test_c(:\n' }, '--rule', 'fixed-wait');
  assert.equal(broken.status, 2);
  assert.deepEqual(broken.problems.map((p) => p.file), ['b.test.ts', 'test_c.py']);
});

test('an allowance covers the new rules', () => {
  const body = "import { test } from '@playwright/test';\ntest('fades', async ({ page }) => {\n  // catch-bad-tests: allow fixed-wait -- the fade has no event to wait for\n  await page.waitForTimeout(200);\n});\n";
  const result = audit({ 'a.spec.ts': body }, '--rule', 'fixed-wait');
  assert.equal(result.findings.length, 0);
  assert.equal(result.allowed, 1);
});
