'use strict';
/**
 * The rules one file's own syntax settles: browser tests that wait a fixed
 * time or find elements by their place in the page, integration tests that
 * replace the code they are meant to run, and tests that could reach a real
 * database. python_patterns.py holds the same rules for Python.
 *
 * Each of them asks for evidence in the file itself. Where a file does not
 * show enough, it is left alone.
 */

const fs = require('fs');
const path = require('path');

/** `tests/integration/x.test.ts`, `x.integration.test.ts`, `e2e/x.spec.ts`; not a feature folder called `integrations`. */
const WHOLE_SYSTEM = /(?:^|[/._-])(?:integration|e2e|end-to-end)(?:[-_]?(?:tests?|specs?))?(?=[/._-])/i;
const BROWSER_MODULE = /^(?:@playwright\/test|playwright(?:-core|\/test)?|puppeteer(?:-core)?|selenium-webdriver|webdriverio|@wdio\/globals|cypress|testcafe)$/;
const CYPRESS_FILE = /\.cy\.[cm]?[jt]sx?$|(?:^|\/)cypress\//;

const MOCKERS = new Set(['jest', 'vi', 'vitest']);
const MODULE_MOCKS = new Set(['mock', 'doMock', 'unstable_mockModule']);
/** The project's own modules by the usual spellings; anything else may be a package. */
const OWN_MODULE = /^(?:\.{1,2}(?:\/|$)|[@~]\/|#|src\/)/;
/** Doubles and stand-ins a test may load on purpose, and things with no behaviour of their own. */
const NOT_BEHAVIOUR = /(?:^|\/)(?:__mocks__|mocks?|fixtures?|env|envs|config|constants?|logger|logging|log|telemetry|analytics|tracing|metrics|sentry)(?:\/|\.|$)|\.(?:css|scss|svg|png|json)$/i;

const SELECTOR_CALLS = new Set([
  'locator', '$', '$$', '$eval', '$$eval', 'waitForSelector', 'querySelector', 'querySelectorAll', 'frameLocator', 'xpath', 'css',
]);
/** On a page or `cy`, these take a selector first; on anything else they may not. */
const PAGE_SELECTOR_CALLS = new Set([
  'click', 'dblclick', 'fill', 'type', 'press', 'hover', 'check', 'uncheck', 'tap', 'focus', 'selectOption', 'textContent', 'innerText',
  'innerHTML', 'getAttribute', 'isVisible', 'isHidden', 'inputValue', 'get', 'find',
]);
const PAGE = /(?:^|[a-z])(?:page|frame|popup)$/i;

const DATABASE_MODULE = /^(?:pg|pg-promise|postgres|mysql2?|mariadb|mongodb|mongoose|typeorm|@nestjs\/typeorm|@nestjs\/mongoose|@prisma\/client|drizzle-orm|knex|sequelize|kysely|mssql|redis|ioredis)(?:\/|$)/;
const DATABASE_SETTING = /(?:^|_)(?:DATABASE|DB|POSTGRES|POSTGRESQL|PG|MYSQL|MONGO|MONGODB|REDIS)(?:_|$)/;
const DATABASE_URL = /^(?:postgres(?:ql)?|mysql|mariadb|mongodb|mssql|redis|rediss)(?:\+\w+)?:\/\//i;
const CONNECTS = /^(?:connect|createConnection|createPool|createClient|Pool|Client|MongoClient|PrismaClient|Sequelize|DataSource|Redis|Kysely|drizzle|knex|postgres|pgp|forRoot)$/;

/** The host of a database address, or null when it is one a test may use freely. */
function remoteDatabaseHost(text) {
  if (!DATABASE_URL.test(text)) return null;
  const authority = text.replace(/^[^/]*\/\//, '').split(/[/?#]/)[0];
  const host = authority.slice(authority.lastIndexOf('@') + 1).split(',')[0].replace(/:\d*$/, '').toLowerCase();
  // A name with no dot is a container or a machine on the test's own network.
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) return null;
  if (/(?:^|[.-])(?:localhost|local|internal|test|tests|testing|ci|dev|example|invalid|fake|foo|bar)(?=[.-]|$)/.test(host)) return null;
  // `host.com`, `db.domain.com`, `server.com`: placeholders, as is a name that is only a word like that.
  if (/^(?:[\w-]+\.)?(?:host|hostname|domain|server|somewhere|myhost|mydomain|company|abc|xyz)\.(?:com|net|org|io)$/.test(host)) return null;
  if (/test/.test(text.replace(/^[^/]*\/\/[^/]*/, ''))) return null; // the database itself is named for tests
  return host;
}

/** Whether a CSS selector or XPath finds its element by where it sits in the page. */
function layoutOf(selector) {
  const text = selector.trim();
  const xpath = /^(?:xpath=|\(*\/\/|\.\/\/)/.test(text);
  if (xpath) {
    // `ancestor::label[1]` is the nearest one, which is a relation and not a place.
    let places = text.replace(/^xpath=/, '').replace(/((?:ancestor|ancestor-or-self|following|preceding)::[\w*-]+)\[1\]/g, '$1');
    if (/^(?:ancestor|ancestor-or-self|following|preceding)::/.test(places)) places = places.replace(/\[1\]$/, '');
    if (/\[\d+\]/.test(places)) return 'a position in an XPath';
    for (let before; before !== places;) {
      before = places;
      places = places.replace(/\[[^[\]]*\]/g, ''); // conditions, the inner ones first
    }
    const steps = places.split('/').filter((step) => step && step !== '..' && step !== '.');
    return steps.length >= 4 ? `an XPath of ${steps.length} steps` : null;
  }
  const plain = text.replace(/"[^"]*"|'[^']*'/g, '""');
  if (/:nth-(?:last-)?(?:child|of-type)\(/.test(plain)) return 'a position among its neighbours';
  if (/\.(?:css|sc|jsx|emotion)-(?=[\w-]*\d)[a-zA-Z0-9]{5,}\b/.test(plain)) return 'a class name that a build generates';
  // `.panel > div > div > button`. A table's own parts, `table > tbody > tr`, are its meaning.
  if (plain.split('>').filter((step) => /^\s*(?:div|span)\s*$/.test(step)).length >= 2) return 'a chain of parent elements';
  return null;
}

function createPatterns({ ts, root, files, setupFiles = [], wants }) {
  const unwrap = (node) => {
    while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node) || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(node)))) node = node.expression;
    return node;
  };
  const isFunction = (node) => ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node);
  const isText = (node) => !!node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));
  const nameOf = (callee) => (ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '');
  const receiverOf = (callee) => (ts.isPropertyAccessExpression(callee) ? unwrap(callee.expression) : null);
  const lastName = (node) => (node && ts.isIdentifier(node) ? node.text : node && ts.isPropertyAccessExpression(node) ? node.name.text : '');
  function rootName(node) {
    let at = unwrap(node);
    while (at && (ts.isPropertyAccessExpression(at) || ts.isCallExpression(at) || ts.isElementAccessExpression(at))) at = unwrap(at.expression);
    return at && ts.isIdentifier(at) ? at.text : '';
  }

  function readFile(rel, isSetup) {
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    const kind = /\.[cm]?tsx?$/.test(rel) ? (/x$/.test(rel) ? ts.ScriptKind.TSX : ts.ScriptKind.TS) : /\.[cm]?js$/.test(rel) ? ts.ScriptKind.JS : ts.ScriptKind.JSX;
    const sf = ts.createSourceFile(path.join(root, rel), text, ts.ScriptTarget.Latest, true, kind);
    if (sf.parseDiagnostics.length && !isSetup) {
      problems.push({ file: rel, message: `cannot parse ${rel}:${sf.getLineAndCharacterOfPosition(sf.parseDiagnostics[0].start).line + 1}: ${ts.flattenDiagnosticMessageText(sf.parseDiagnostics[0].messageText, ' ')}` });
      return [];
    }
    const lineAt = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
    const findings = [];

    // One pass collects what the rules look at.
    const calls = [];
    const imports = new Set();
    const constants = new Map(); // name -> its only value, or null
    const propertyValues = [];
    const settings = new Set(); // the database settings it reads
    let setsDatabase = false; // `process.env.DATABASE_URL = …`: the file chooses its own
    const visit = (node) => {
      if (ts.isImportDeclaration(node) && isText(node.moduleSpecifier)) imports.add(node.moduleSpecifier.text);
      else if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        calls.push(node);
        if (ts.isCallExpression(node) && nameOf(node.expression) === 'require' && isText(node.arguments[0])) imports.add(node.arguments[0].text);
      } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) constants.set(node.name.text, constants.has(node.name.text) ? null : node.initializer ?? null);
      else if (ts.isPropertyAssignment(node)) propertyValues.push(node);
      else if (ts.isPropertyAccessExpression(node) && DATABASE_SETTING.test(node.name.text) && lastName(unwrap(node.expression)) === 'env') {
        if (ts.isBinaryExpression(node.parent) && node.parent.left === node && node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) setsDatabase = true;
        else settings.add(node.name.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    const valueOf = (node) => {
      const at = unwrap(node);
      return at && ts.isIdentifier(at) ? unwrap(constants.get(at.text)) : at;
    };
    const textOf = (node) => {
      const at = valueOf(node);
      if (isText(at)) return at.text;
      // A template's fixed parts are enough to see its shape.
      if (at && ts.isTemplateExpression(at)) return at.head.text + at.templateSpans.map((span) => `X${span.literal.text}`).join('');
      return null;
    };
    const numberOf = (node) => {
      const at = valueOf(node);
      return at && ts.isNumericLiteral(at) ? Number(at.text.replace(/_/g, '')) : null;
    };
    /** The test around a node, or its own lines: where an allowance counts. */
    const scopeOf = (node) => {
      for (let p = node.parent; p; p = p.parent) {
        if (ts.isCallExpression(p) && /^(?:it|test|fit|xit|xtest)$/.test(rootName(p.expression)) && p.arguments.some(isFunction)) return [lineAt(p.getStart(sf)), lineAt(p.getEnd())];
      }
      return [lineAt(node.getStart(sf)), lineAt(node.getEnd())];
    };
    const add = (category, node, description, severity = 'error') => {
      if (wants(category)) findings.push({ file: rel, line: lineAt(node.getStart(sf)), category, severity, description, scope: scopeOf(node) });
    };

    if (!isSetup) {
      const inBrowser = CYPRESS_FILE.test(rel) || [...imports].some((name) => BROWSER_MODULE.test(name));
      if (inBrowser) browserRules();
      if (WHOLE_SYSTEM.test(rel)) replacedCode();
    }
    databaseRule();
    return findings;

    function browserRules() {
      /** A wait inside a loop, or a callback that is tried again, is polling. */
      const isPolling = (node) => {
        for (let p = node.parent; p; p = p.parent) {
          if (ts.isWhileStatement(p) || ts.isDoStatement(p) || ts.isForStatement(p) || ts.isForOfStatement(p)) return true;
          if (isFunction(p)) {
            const call = p.parent && ts.isCallExpression(p.parent) ? p.parent : null;
            if (!call) return false;
            if (/^(?:it|test|describe|beforeEach|afterEach|beforeAll|afterAll|step|before|after)$/.test(rootName(call.expression))) return false;
            const next = call.parent && ts.isPropertyAccessExpression(call.parent) ? call.parent.name.text : '';
            if (/^(?:poll|retry|route|waitUntil|evaluate|on|once)$/.test(nameOf(call.expression)) || next === 'toPass') return true;
          }
        }
        return false;
      };
      for (const call of calls) {
        const name = nameOf(call.expression);
        const receiver = ts.isCallExpression(call) ? receiverOf(call.expression) : null;
        const args = call.arguments ?? [];
        let wait = null;
        if (name === 'waitForTimeout' && receiver) wait = numberOf(args[0]) ?? NaN;
        else if (name === 'wait' && rootName(receiver) === 'cy' && numberOf(args[0]) !== null) wait = numberOf(args[0]);
        else if (name === 'pause' && lastName(receiver) === 'browser' && args.length) wait = numberOf(args[0]) ?? NaN;
        else if (ts.isNewExpression(call) && name === 'Promise' && args[0] && isFunction(args[0]) && ts.isAwaitExpression(call.parent)) {
          // `await new Promise((done) => setTimeout(done, 500))`, and nothing else in it.
          const body = ts.isBlock(args[0].body) ? (args[0].body.statements.length === 1 && ts.isExpressionStatement(args[0].body.statements[0]) ? args[0].body.statements[0].expression : null) : args[0].body;
          const timer = body && unwrap(body);
          if (timer && ts.isCallExpression(timer) && nameOf(timer.expression) === 'setTimeout') wait = numberOf(timer.arguments[1]) ?? NaN;
        }
        if (wait !== null && wait !== 0 && !isPolling(call)) {
          add('fixed-wait', call, `This waits ${Number.isNaN(wait) ? 'a fixed time' : `${wait} ms`} and hopes the page is ready. On a slow machine it fails, on a fast one it wastes the time. Wait for what the test needs: an element, a response, a URL.`, 'warning');
        }

        const takesSelector = SELECTOR_CALLS.has(name) || (PAGE_SELECTOR_CALLS.has(name) && receiver && (PAGE.test(lastName(receiver)) || rootName(receiver) === 'cy'));
        if (!takesSelector) continue;
        const selector = textOf(args[0]);
        const layout = selector && layoutOf(selector);
        if (layout) add('layout-selector', call, `This finds its element by ${layout}, so it breaks, or quietly picks another element, when the page is rearranged. Use the element's role, label or test id.`, 'warning');
      }
    }

    function replacedCode() {
      for (const call of calls) {
        const callee = call.expression;
        const receiver = receiverOf(callee);
        if (!receiver || !MOCKERS.has(lastName(receiver)) || !MODULE_MOCKS.has(nameOf(callee))) continue;
        let target = call.arguments[0];
        if (target && ts.isCallExpression(target) && target.expression.kind === ts.SyntaxKind.ImportKeyword) target = target.arguments[0]; // vi.mock(import('./db'))
        if (!isText(target) || !OWN_MODULE.test(target.text) || NOT_BEHAVIOUR.test(target.text)) continue;
        // Keeping the original and changing one export is a narrower choice than replacing it.
        const factory = call.arguments[1];
        if (factory && /\b(?:importActual|requireActual|importOriginal)\b/.test(factory.getText(sf))) continue;
        if (factory && ts.isObjectLiteralExpression(factory)) continue; // { spy: true } keeps the code
        add('mocked-integration', call, `This is an integration test by its name, and it replaces ${target.text}, a part of the project. It passes when the parts no longer fit together. Use the real one, or move it to the unit tests.`);
      }
    }

    function databaseRule() {
      // `TEST_DATABASE_URL` alone is the arrangement this rule asks for.
      const testOnly = settings.size > 0 && [...settings].every((name) => /(?:^|_)TEST(?:_|$)/.test(name));
      const usesDatabase = !testOnly && !setsDatabase && (settings.size > 0 || [...imports].some((name) => DATABASE_MODULE.test(name)));
      // A file that stops unless the database is a test one has done what this rule asks for.
      const guarded = /\bif\s*\([^\n]*(?:test|localhost)[\s\S]{0,200}?\b(?:throw\b|process\.exit\()/i.test(text) ||
        /\b(?:assert|invariant|expect)[\w.]*\([^\n]*(?:DATABASE|DB_|\burl\b)[^\n]*(?:test|localhost)/i.test(text);
      if (usesDatabase && !guarded) {
        // `e2e/.env`, next to the tests, is a file made for them.
        const besideTests = /(?:^|\/)(?:tests?|e2e)$/.test(path.posix.dirname(rel));
        const everyday = (node, joined = false) => {
          const value = textOf(node);
          return value !== null && /(?:^|\/)\.env$/.test(value) && !/(?:^|\/)(?:tests?|e2e)\/\.env$/.test(value) && !(joined && besideTests && /^(?:\.\/)?\.env$/.test(value));
        };
        const hit = (node) => add('live-database', node, 'This loads .env, the settings for everyday work, and then uses a database. If those point at real data, the test changes it. Load .env.test, or stop unless the database is a test one.');
        for (const name of imports) {
          if (name !== 'dotenv/config') continue;
          const statement = sf.statements.find((s) => ts.isImportDeclaration(s) && s.moduleSpecifier.text === name) ?? calls.find((c) => isText(c.arguments?.[0]) && c.arguments[0].text === name);
          if (statement) hit(statement);
        }
        for (const call of calls) {
          const receiver = receiverOf(call.expression);
          const name = nameOf(call.expression);
          const options = call.arguments?.[0] && valueOf(call.arguments[0]);
          const where = options && ts.isObjectLiteralExpression(options) ? options.properties.find((p) => p.name && p.name.getText(sf) === 'path') : null;
          const isDotenv = (name === 'config' && (/^dotenv$/i.test(rootName(receiver)) || (receiver && /require\(['"]dotenv['"]\)/.test(receiver.getText(sf))) || (!receiver && imports.has('dotenv'))));
          if (isDotenv && (!options || (ts.isObjectLiteralExpression(options) && (where ? ts.isPropertyAssignment(where) && loadsEveryday(where.initializer) : !options.properties.length)))) hit(call);
          else if (name === 'loadEnvFile' && lastName(receiver) === 'process' && (!options || loadsEveryday(call.arguments[0]))) hit(call);
        }
        for (const property of propertyValues) if (property.name.getText(sf) === 'envFilePath' && loadsEveryday(property.initializer)) hit(property);

        function loadsEveryday(node) {
          const value = valueOf(node);
          if (!value) return false;
          if (ts.isArrayLiteralExpression(value)) return value.elements.some(loadsEveryday);
          // path.join(__dirname, '../.env')
          if (ts.isCallExpression(value)) return /^(?:join|resolve)$/.test(nameOf(value.expression)) && value.arguments.length > 0 && everyday(value.arguments[value.arguments.length - 1], true);
          return everyday(value);
        }
      }
      for (const call of calls) {
        if (!CONNECTS.test(nameOf(call.expression))) continue;
        const places = (call.arguments ?? []).flatMap((argument) => {
          const value = valueOf(argument);
          return value && ts.isObjectLiteralExpression(value) ? value.properties.filter(ts.isPropertyAssignment).map((p) => p.initializer) : [argument];
        });
        const host = places.map((place) => textOf(place)).filter(Boolean).map(remoteDatabaseHost).find(Boolean);
        if (host) add('live-database', call, `This connects to a database at ${host}, written into the test. Every run reads or changes what is there. Use a database the test starts itself.`);
      }
    }
  }

  const findings = [];
  const problems = [];
  for (const [list, isSetup] of [[files, false], [setupFiles, true]]) {
    for (const rel of list) {
      try {
        findings.push(...readFile(rel, isSetup));
      } catch (error) {
        if (!error.code && !(error instanceof RangeError)) throw error;
        if (error instanceof RangeError) problems.push({ file: rel, message: `cannot read ${rel}: its code is nested too deeply` });
        else if (!isSetup) problems.push({ file: rel, message: `cannot read ${rel}: ${error.code}` });
      }
    }
  }
  return { findings, problems };
}

module.exports = { auditPatterns: createPatterns, remoteDatabaseHost, layoutOf };
