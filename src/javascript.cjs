'use strict';
/**
 * Audits JavaScript and TypeScript tests on the TypeScript compiler's syntax
 * tree.
 *
 * `auditJavaScript({ ts, root, files, coupling })` returns
 * `{ findings, problems }`: `problems` are the files that could not be read or
 * parsed, and a finding is
 * `{category, file, line, description, severity, scope, unclear}`, where
 * `scope` is the enclosing test's `[firstLine, lastLine]` (or null) and
 * `unclear` says why the test could not be judged. cli.cjs applies the
 * allowances written in the test files.
 *
 * Why a syntax tree. The first version was a regex scanner, and there was
 * always another spelling it could not see: `.each`, then `.each<T>`, then
 * `.runIf(c)`, then `(onPosix ? it : it.skip)(…)`, a named callback, a mocked
 * value wrapped onto a second line. Those are all the same question, "what does this expression evaluate to", and only a parser
 * answers it in one place.
 */

const fs = require('fs');
const path = require('path');

// ── Vocabulary ───────────────────────────────────────────────────────────
// The runner API as data. A test root yields a test function; a modifier
// keeps the kind; `skip`/`todo` on a test never run a body. Suites keep
// `skip`: a skipped suite still bounds which tests its hooks' mocks reach.
const TEST_ROOTS = new Set(['it', 'test', 'fit']);
const SKIPPED_TEST_ROOTS = new Set(['xit', 'xtest']);
const SUITE_ROOTS = new Set(['describe', 'context', 'suite', 'fdescribe', 'xdescribe']);
const MODIFIERS = {
  test: new Set(['only', 'concurrent', 'sequential', 'fails', 'failing', 'serial']),
  suite: new Set(['only', 'skip', 'concurrent', 'sequential', 'shuffle', 'serial']),
};
const SKIP_MODIFIERS = new Set(['skip', 'todo']);
// `.runIf(c)` / `.skipIf(c)` / `.each(t)` / `.for(t)` return the function,
// and so does `.extend(fixtures)` (Playwright and Vitest custom fixtures).
const FACTORIES = new Set(['runIf', 'skipIf', 'each', 'for', 'extend']);
// Packages whose `test`/`it`/`describe` exports are a test runner's.
const RUNNER_MODULE = /^(?:vitest|@jest\/globals|@playwright\/test|playwright\/test|node:test|bun:test|mocha|ava|tap|uvu|cypress)$/;

// `expect(x)` asserts only when a matcher runs on it.
const EXPECT_ROOTS = new Set(['expect', 'expectTypeOf']);
// `expect.element` is Vitest browser mode's retrying form.
const EXPECT_WRAPPERS = new Set(['soft', 'poll', 'element']);
// A call whose callee chain names `assert` is an assertion API: `assert(x)`,
// `assert.equal`, `assert.strict.equal`, `sinon.assert.calledWith`,
// `t.assert.ok`. A name merely *starting* with `should` or `verify` is not:
// `shouldRefreshToken(…)` is a production predicate.
const ASSERT_SEGMENT = 'assert';
// ava / tap: `t.is(…)` on the test's own context parameter.
const CONTEXT_ASSERTIONS = new Set([
  'is', 'not', 'true', 'false', 'truthy', 'falsy', 'deepEqual', 'notDeepEqual',
  'throws', 'throwsAsync', 'notThrows', 'notThrowsAsync', 'ok', 'notOk', 'equal',
  'notEqual', 'same', 'notSame', 'match', 'regex', 'like', 'snapshot', 'pass',
  'fail', 'plan', 'error', 'strictSame', 'rejects', 'resolves',
]);
// Testing Library queries throw when nothing matches: the query is the check.
// The name alone is not evidence — `apiClient.getById` and Playwright's
// non-throwing `page.getByRole` share its shape — so a query also has to be
// bound to Testing Library (queryRoot).
const THROWING_QUERY = /^(get|find)(All)?By(Role|LabelText|PlaceholderText|Text|DisplayValue|AltText|Title|TestId)$/;
const TESTING_LIBRARY = /^@testing-library\//;
// Testing Library's query producers: `render(…)`, `within(el)` and project
// wrappers named for them (`renderWithProviders`).
const QUERY_PRODUCER = /^(render|within)/;
// The prefix convention for assertion helpers, wherever they are defined.
const ASSERTION_HELPER = /^(assert|expect)[A-Z_]/;
// The same convention anywhere in a helper's or page object's method name:
// `cart.expectTotal(3)`, `terminal.runAndExpectOutput(…)`. Used only for a
// callee whose body cannot be found.
const ASSERTING_NAME = /^(?:assert|expect)(?:[A-Z_\d]|$)|[a-z\d_](?:Assert|Expect)(?:[A-Z_\d]|$)/;
// `page.waitForURL(…)`, `waitFor(…)`: fails the test when the condition never
// holds. `waitForTimeout` only sleeps.
const WAITS_FOR = /^waitFor(?!Timeout$)(?:[A-Z]|$)/;
// A callee named like a check whose body cannot be found may assert.
const MAY_CHECK = /^(?:verify|check|ensure|must|validate|require|compare|match)(?:[A-Z_\d]|$)|^should[A-Z_\d]|(?:Fixture|Scenario|TestCase|Conformance|Suite)$|^(?:run|test)[A-Z]\w*(?:Test|Tests|Case|Cases)$/;
// A child process that exits non-zero fails the test that started it.
/** Cypress queries, which retry and then fail the test when nothing matches. */
const CYPRESS_QUERY = /^(?:contains|get|find(?:All)?(?:By\w+)?|its|url|title|location|hash|getCookie|focused)$/;
/** Its other commands. Any more are the project's own or a plugin's, and may check something. */
const CYPRESS_COMMAND = new Set([
  ...'visit intercept request task exec log viewport wait then wrap within as click dblclick rightclick type clear check uncheck select focus blur'.split(' '),
  ...'trigger scrollTo scrollIntoView submit reload go clock tick spy stub fixture readFile writeFile session origin screenshot pause debug'.split(' '),
  ...'clearCookie clearCookies setCookie getCookies getAllCookies clearAllCookies clearLocalStorage clearAllLocalStorage clearAllSessionStorage'.split(' '),
  ...'window document root each spread invoke end selectFile mount hover filter eq first last parent parents parentsUntil children closest siblings'.split(' '),
  ...'next nextAll nextUntil prev prevAll prevUntil not shadow press server route env stub should and prompt'.split(' '),
]);
/** What a callback-style test calls its first parameter. ava and tap call theirs `t`. */
const DONE = /^(?:done|cb|callback|next|finish|finished)$/;
const TIMERS = new Set(['setTimeout', 'setImmediate', 'nextTick', 'queueMicrotask']);
const RUNS_PROGRAM = /^(?:exec|execFile|spawn|fork)(?:Sync)?$|^execa(?:Sync|Command|CommandSync|Node)?$|^\$$/;
// A test that says its point is that nothing throws.
const NO_THROW = /(?:\b(?:not|never|without|no)|n[’']t)\b[^.]{0,40}\b(?:throw(?:s|ing|n)?|crash(?:es|ing)?|err(?:or|ors|oring)?|fail(?:s|ing|ure)?|reject(?:s|ing)?|panic|complain|warn(?:ing|ings)?)\b|\bno-?op\b|\btype-?checks?\b|\bcompiles?\b|\b(?:is |be )?(?:safe|harmless|tolerat\w+|idempotent)\b/i;
// Compile-time assertions: `type t = Expect<Equal<A, B>>`.
const TYPE_ASSERTION = /^(?:Expect|Assert|Equals?|IsEqual|AssertEqual|AssertTrue|ExpectTrue|ExpectEqual|TypesMatch|Exact|StrictEqual)$/;
const ECHO_MATCHERS = new Set(['toBe', 'toEqual', 'toStrictEqual', 'toMatchObject']);
// chai assertions that are properties, not calls: `expect(x).to.be.true`.
const CHAI_TERMINALS = new Set([
  'true', 'false', 'null', 'undefined', 'NaN', 'ok', 'exist', 'empty',
  'arguments', 'extensible', 'sealed', 'frozen', 'finite',
]);
const PLACEHOLDER_ASSERTS = new Set([
  'equal', 'strictEqual', 'deepEqual', 'deepStrictEqual',
]);
const MOCK_VALUE_METHODS = new Set([
  'mockResolvedValue', 'mockResolvedValueOnce', 'mockReturnValue',
  'mockReturnValueOnce', 'resolves', 'returns',
]);
const MOCK_IMPL_METHODS = new Set(['mockImplementation', 'mockImplementationOnce', 'callsFake']);
const MOCK_FACTORIES = new Set(['fn']); // jest.fn(impl) / vi.fn(impl)
// jest.mock(path, factory) / vi.mock(path, factory): the factory's exports
// are mocked values exactly as a mockReturnValue argument is.
const MODULE_MOCKS = new Set(['mock', 'doMock', 'unstable_mockModule']);
const READ_CALLS = new Set(['readFileSync', 'readFile', 'readTextFile']);
// Wrappers whose result is the function they are given: promisify(fs.readFile).
const FUNCTION_WRAPPERS = new Set(['promisify']);
const PATH_BUILDERS = new Set(['join', 'resolve']); // path.join / path.resolve
const CODE_FILE = /\.(?:tsx?|jsx?|mjs|cjs|py)$/;
const FIXTURE_PATH = /(?:^|[\\/])(?:fixtures?|__fixtures__|testdata|test-data)[\\/]/;
const GLOBAL_OBJECTS = new Set([
  'window', 'global', 'globalThis', 'process', 'navigator', 'document', 'console', 'self',
]);

// A cast target naming a mock type, and a member of the mock library's API.
const MOCK_TYPE = /\b(?:Mock|Mocked|MockedFunction|MockedClass|MockedObject|MockInstance|SpyInstance|Spied|SpiedFunction|SpiedClass)\b/;
const MOCK_API = /^mock[A-Z]|^(?:calls|results|instances)$/;

// ── Helpers ──────────────────────────────────────────────────────────────

/** One file could not be audited, so nothing may be said about it. */
class AuditError extends Error {}

function createAuditor({ ts, root: ROOT, files: FILES, coupling = false }) {
  function unwrap(node) {
    while (
      node &&
      (ts.isParenthesizedExpression(node) ||
        ts.isAsExpression(node) ||
        ts.isNonNullExpression(node) ||
        ts.isTypeAssertionExpression(node) ||
        (ts.isSatisfiesExpression && ts.isSatisfiesExpression(node)))
    ) {
      node = node.expression;
    }
    return node;
  }

  function isFunction(node) {
    return !!node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node));
  }

  function walk(node, visit) {
    visit(node);
    ts.forEachChild(node, (child) => walk(child, visit));
  }

  /** The names a callee chain is built from: `a.b.c(...)` → ['a','b','c']. */
  function chainNames(expr) {
    const names = [];
    for (let e = unwrap(expr); e;) {
      if (ts.isIdentifier(e)) {
        names.unshift(e.text);
        break;
      }
      if (ts.isPropertyAccessExpression(e)) {
        names.unshift(e.name.text);
        e = unwrap(e.expression);
      } else if (ts.isCallExpression(e)) {
        e = unwrap(e.expression);
      } else if (ts.isElementAccessExpression(e)) {
        e = unwrap(e.expression);
      } else {
        break;
      }
    }
    return names;
  }

  /**
   * Type programs for private-access, one per nearest tsconfig, built only when
   * a file casts a receiver around its type. A cast alone is not evidence:
   * `res as unknown as RouteResponse` then `res.json()` calls a public method.
   * The evidence is the member's declaration on the value's own type —
   * `private`, `protected`, `#name`, or not declared at all.
   */
  const configOf = new Map();
  function nearestConfig(abs) {
    const dir = path.dirname(abs);
    if (!configOf.has(dir)) configOf.set(dir, ts.findConfigFile(dir, ts.sys.fileExists) || '');
    return configOf.get(dir);
  }
  const programs = new Map();
  const needTypes = new Set();
  let typesReady = false;
  function typeProgram(abs) {
    if (!typesReady) {
      needTypes.add(abs);
      return null;
    }
    // A helper module is already in the program of the test that imports it.
    if (!needTypes.has(abs)) {
      return [...programs.values()].find((p) => p.getSourceFile(abs)) || null;
    }
    const config = nearestConfig(abs);
    if (!programs.has(config)) {
      let options = {
        allowJs: true,
        jsx: ts.JsxEmit.Preserve,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        target: ts.ScriptTarget.Latest,
        esModuleInterop: true,
      };
      if (config) {
        const host = { ...ts.sys, onUnRecoverableConfigFileDiagnostic() { } };
        const parsed = ts.getParsedCommandLineOfConfigFile(config, {}, host);
        if (parsed) options = parsed.options;
      }
      options = { ...options, noEmit: true, skipLibCheck: true, allowJs: true };
      const roots = [...needTypes].filter((f) => nearestConfig(f) === config);
      programs.set(config, ts.createProgram(roots, options));
    }
    return programs.get(config);
  }

  /**
   * A checker over this one file and nothing else: no lib, no imports
   * resolved, nothing read from disk. It is used only for scope resolution
   * (which declaration an identifier, or a member of an in-file object or
   * class, is bound to), which needs the binder and not the project's types.
   * Unbound globals (`describe`, `expect`) resolve to no declaration.
   */
  function bindFile(sf) {
    const host = {
      getSourceFile: (f) => (f === sf.fileName ? sf : undefined),
      fileExists: (f) => f === sf.fileName,
      readFile: () => undefined,
      getDefaultLibFileName: () => 'lib.d.ts',
      writeFile() { },
      getCurrentDirectory: () => ROOT,
      getDirectories: () => [],
      getCanonicalFileName: (f) => f,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
    };
    const options = { noLib: true, noResolve: true, types: [], allowJs: true, noEmit: true };
    return ts.createProgram({ rootNames: [sf.fileName], options, host }).getTypeChecker();
  }

  /**
   * Everything known about one file. Test files are asked for `findings()`;
   * a helper module a test calls into is asked whether the function declared at
   * a position asserts (`assertsAt`).
   */
  const models = new Map();
  function auditFile(abs, rel) {
    if (!models.has(abs)) {
      models.set(abs, null); // an import cycle asks again before we are done
      models.set(abs, buildModel(abs, rel));
    }
    return models.get(abs);
  }

  function buildModel(abs, rel) {
    let text;
    try {
      text = fs.readFileSync(abs, 'utf8');
    } catch (error) {
      throw new AuditError(`cannot read ${rel}: ${error.code || error.message}`);
    }
    const kind = /\.tsx$/.test(rel)
      ? ts.ScriptKind.TSX
      : /\.jsx$/.test(rel)
        ? ts.ScriptKind.JSX
        : /\.[cm]?js$/.test(rel)
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true, kind);
    if (sf.parseDiagnostics.length && FILES.includes(rel)) {
      const { line } = sf.getLineAndCharacterOfPosition(sf.parseDiagnostics[0].start);
      throw new AuditError(`cannot parse ${rel}:${line + 1}: ${ts.flattenDiagnosticMessageText(sf.parseDiagnostics[0].messageText, ' ')}`);
    }
    const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const endLineOf = (node) => sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;

    // ── Bindings ──────────────────────────────────────────────────────────
    // Every identifier resolves to the declaration it is bound to where it is
    // used, through the TypeScript binder — never to a same-named declaration
    // elsewhere in the file. Name-keyed file-wide maps let a sibling suite's
    // asserting `caseBody` vouch for an empty one, and a production `test`
    // imported under an alias register tests: every wrong match either hid a
    // finding or invented one, so there is no safe direction to err in.
    const checker = bindFile(sf);
    function symbolOf(id) {
      const p = id.parent;
      if (p && ts.isShorthandPropertyAssignment(p) && p.name === id) return checker.getShorthandAssignmentValueSymbol(p);
      if (p && ts.isExportSpecifier(p)) return checker.getExportSpecifierLocalTargetSymbol(p);
      return checker.getSymbolAtLocation(id);
    }
    /**
     * What `id` names, comparable by identity: its symbol, or — unbound in this
     * file, a global or an injected name — the name itself, which then means
     * the same thing everywhere it appears.
     */
    function bindingOf(id) {
      return symbolOf(id) || `global:${id.text}`;
    }
    /** The declaration `id` is bound to; null for an unbound global. */
    function declOf(id) {
      const symbol = symbolOf(id);
      return (symbol && symbol.declarations && symbol.declarations[0]) || null;
    }
    /** The value a `const`/`let`/`var` binding was initialised with. */
    function initOf(id) {
      const d = declOf(id);
      return d && ts.isVariableDeclaration(d) && d.initializer ? d.initializer : null;
    }
    // Index assignments before resolving function identities. An alias assigned
    // after its declaration is the same binding for readers and asserting helpers.
    const assignedValues = new Map(); // declaration -> [assigned expression]
    const memberWrites = []; // [member access target, assigned expression]
    const writing = new Set(); // member writes being evaluated: guards `o.k.k = …`
    walk(sf, (node) => {
      if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return;
      const left = unwrap(node.left);
      if (left && (ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left))) memberWrites.push([left, node.right]);
      const id = left && (ts.isIdentifier(left) ? left : ts.isPropertyAccessExpression(left) ? left.name : null);
      const d = id && declOf(id);
      if (!d) return;
      if (!assignedValues.has(d)) assignedValues.set(d, []);
      assignedValues.get(d).push(node.right);
    });
    /**
     * The same-file function a declaration binds, if it binds one. An overload
     * signature binds the implementation its symbol shares; an abstract method
     * or a `declare`d function binds nothing.
     */
    function fnsOfDecl(d, seen = new Set()) {
      if (!d || seen.has(d)) return [];
      seen.add(d);
      if (ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d)) {
        if (d.body) return [d];
        const decls = (d.symbol && d.symbol.declarations) || [];
        const implementation = decls.find((o) => (ts.isFunctionDeclaration(o) || ts.isMethodDeclaration(o)) && o.body);
        return implementation ? [implementation] : [];
      }
      const found = new Set();
      for (const value of declValues(d)) {
        const init = unwrap(value);
        if (isFunction(init)) {
          found.add(init);
          continue;
        }
        const binding = ts.isIdentifier(init) ? declOf(init) : ts.isPropertyAccessExpression(init) ? declOf(init.name) : null;
        for (const fn of fnsOfDecl(binding, new Set(seen))) found.add(fn);
      }
      return [...found];
    }
    function fnOfDecl(d) {
      return fnsOfDecl(d)[0] || null;
    }
    /**
     * The same-file function a call reaches: `read(…)` through its lexical
     * binding, `this.read(…)` / `helpers.read(…)` / `new Page().read(…)`
     * through the member the binder resolves on the receiver's in-file type.
     * An import or an unresolved receiver reaches nothing here.
     */
    const resolvingFunctions = new Set();
    function functionsOf(expr, seen = new Set()) {
      const e = unwrap(expr);
      if (!e || seen.has(e) || resolvingFunctions.has(e)) return [];
      seen.add(e);
      resolvingFunctions.add(e);
      try {
        const found = new Set();
        if (isFunction(e) && e.body) found.add(e);
        const binding = ts.isIdentifier(e) ? declOf(e) : ts.isPropertyAccessExpression(e) ? declOf(e.name) : null;
        for (const fn of fnsOfDecl(binding)) found.add(fn);
        for (const value of boundValues(e)) {
          for (const fn of functionsOf(value, new Set(seen))) found.add(fn);
        }
        if (ts.isCallExpression(e)) {
          for (const factory of functionsOf(e.expression, new Set(seen))) {
            for (const value of returnedValues(factory)) {
              for (const fn of functionsOf(value, new Set(seen))) found.add(fn);
            }
          }
        }
        return [...found];
      } finally {
        resolvingFunctions.delete(e);
      }
    }
    function calleeFns(call) {
      return functionsOf(call.expression);
    }
    function calleeFn(call) {
      return calleeFns(call)[0] || null;
    }
    // Every same-file function a binding names: the fixed points range over
    // these. Member functions are also indexed by name for dynamic dispatch.
    const boundFunctions = [];
    const membersNamed = new Map();
    walk(sf, (node) => {
      if (isFunction(node) && node.body && !boundFunctions.includes(node)) boundFunctions.push(node);
      const fns = (ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)) ? fnsOfDecl(node) : [];
      // An overload signature names its implementation, indexed once from there.
      if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && !node.body) return;
      for (const fn of fns) {
        if (!boundFunctions.includes(fn)) boundFunctions.push(fn);
        if (!ts.isVariableDeclaration(node) && !ts.isFunctionDeclaration(node) && node.name && ts.isIdentifier(node.name)) {
          if (!membersNamed.has(node.name.text)) membersNamed.set(node.name.text, []);
          membersNamed.get(node.name.text).push(fn);
        }
      }
    });
    /**
     * The same-file functions a call may run. Exact wherever the binder
     * resolves the callee to a body; a method the binder resolves to a
     * same-file interface member (`(caller as Proof).proof()`) is dynamic
     * dispatch and may run any same-file member of that name. A receiver it
     * cannot resolve at all — an import, a fixture — reaches nothing: sharing a
     * method name with an unrelated in-file class is not a binding. Only the
     * assertion count reads the dispatch set — a read-helper match there could
     * invent a finding.
     */
    function mayRun(call) {
      const exact = calleeFns(call);
      if (exact.length) return exact;
      const callee = unwrap(call.expression);
      if (!ts.isPropertyAccessExpression(callee)) return [];
      const d = declOf(callee.name);
      const dynamic = d && (ts.isMethodSignature(d) || ts.isPropertySignature(d));
      return dynamic ? membersNamed.get(callee.name.text) || [] : [];
    }

    // Bindings of each element of a collection — `for (const p of PATHS)` and
    // `PATHS.map((p) => …)` — resolve to that collection, so a path read in a
    // loop is traced back to the literals it iterates. Keyed by declaration.
    const ITERATORS = new Set(['map', 'forEach', 'flatMap', 'filter', 'some', 'every']);
    const iterated = new Map();
    walk(sf, (node) => {
      if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
        for (const d of node.initializer.declarations) {
          if (ts.isIdentifier(d.name)) iterated.set(d, node.expression);
        }
      } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ITERATORS.has(node.expression.name.text)) {
        const fn = node.arguments[0] && unwrap(node.arguments[0]);
        const first = isFunction(fn) && fn.parameters[0];
        if (first && ts.isIdentifier(first.name)) iterated.set(first, node.expression.expression);
      }
    });

    function runnerRoot(name) {
      if (TEST_ROOTS.has(name)) return 'test';
      if (SUITE_ROOTS.has(name)) return 'suite';
      if (SKIPPED_TEST_ROOTS.has(name)) return 'skip';
      return null;
    }

    /**
     * The module an import or `require` destructuring binding comes from, and
     * the name it is exported under: `import { test as base } from 'x'` and
     * `const { test: base } = require('x')` both give { module: 'x', exported:
     * 'test' }. Null for any other declaration.
     */
    function importOf(d) {
      if (ts.isImportSpecifier(d)) {
        const decl = d.parent.parent.parent;
        const module = ts.isStringLiteral(decl.moduleSpecifier) ? decl.moduleSpecifier.text : null;
        return { module, exported: (d.propertyName || d.name).text };
      }
      if (ts.isBindingElement(d) && ts.isObjectBindingPattern(d.parent) && ts.isVariableDeclaration(d.parent.parent)) {
        const init = d.parent.parent.initializer && unwrap(d.parent.parent.initializer);
        const required = init && ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === 'require';
        const spec = required && init.arguments[0];
        const key = d.propertyName || d.name;
        if (!spec || !ts.isStringLiteral(spec) || !ts.isIdentifier(key)) return null;
        return { module: spec.text, exported: key.text };
      }
      return null;
    }

    // ── What a callee evaluates to ────────────────────────────────────────
    // 'test' | 'suite' | 'skip' | null. `seen` guards alias cycles.
    function resolveRunner(expr, seen = new Set()) {
      const e = unwrap(expr);
      if (!e) return null;
      if (ts.isIdentifier(e)) {
        const d = declOf(e);
        if (!d) return runnerRoot(e.text); // the runner's globals
        const imported = importOf(d);
        if (imported) {
          // Imported under its own name, a runner root is the runner (a local
          // Playwright fixture re-exports `test`). Renamed, it is the runner
          // only when it comes from a runner package: `import { test as
          // matchesPolicy } from './policy'` is a production function.
          const renamed = imported.exported !== e.text;
          return !renamed || (imported.module && RUNNER_MODULE.test(imported.module)) ? runnerRoot(imported.exported) : null;
        }
        // A whole-module binding is named by the file, not the module:
        // `import test from 'node:test'`, `const test = require('node:test')`,
        // `declare const it: …`. Its local name is the only evidence.
        if (ts.isImportClause(d) || ts.isNamespaceImport(d) || ts.isImportEqualsDeclaration(d)) return runnerRoot(e.text);
        if (ts.isVariableDeclaration(d)) {
          const init = d.initializer && unwrap(d.initializer);
          if (!init || (ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === 'require')) return runnerRoot(e.text);
          // `const maybeIt = onPosix ? it : it.skip;`
          if (!seen.has(d)) {
            seen.add(d);
            return resolveRunner(d.initializer, seen);
          }
        }
        return null;
      }
      if (ts.isPropertyAccessExpression(e)) {
        const base = resolveRunner(e.expression, seen);
        if (base !== 'test' && base !== 'suite') return base === 'skip' ? 'skip' : null;
        const name = e.name.text;
        if (MODIFIERS[base].has(name)) return base;
        if (base === 'test' && SKIP_MODIFIERS.has(name)) return 'skip';
        return null;
      }
      if (ts.isCallExpression(e)) {
        // `it.each(table)` / `it.runIf(cond)`: the factory call's callee.
        const callee = unwrap(e.expression);
        if (ts.isPropertyAccessExpression(callee) && FACTORIES.has(callee.name.text)) {
          return resolveRunner(callee.expression, seen);
        }
        return null;
      }
      if (ts.isTaggedTemplateExpression(e)) {
        const tag = unwrap(e.tag);
        if (ts.isPropertyAccessExpression(tag) && FACTORIES.has(tag.name.text)) {
          return resolveRunner(tag.expression, seen);
        }
        return null;
      }
      if (ts.isConditionalExpression(e)) {
        // `(onPosix ? it : it.skip)(…)` runs the body whenever a branch is live.
        const branches = [resolveRunner(e.whenTrue, seen), resolveRunner(e.whenFalse, seen)];
        if (branches.includes('test')) return 'test';
        if (branches.includes('suite')) return 'suite';
        if (branches.includes('skip')) return 'skip';
        return null;
      }
      if (ts.isBinaryExpression(e) && (e.operatorToken.kind === ts.SyntaxKind.BarBarToken || e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)) {
        const right = resolveRunner(e.right, seen);
        return right === 'test' || right === 'suite' ? right : resolveRunner(e.left, seen);
      }
      return null;
    }

    /**
     * The body a test or suite call runs: `{ fn }` when it is visible here,
     * `{ opaque: true }` when the call passes a body this file cannot show
     * (`it('saves', importedBody)`, `it('x', makeBody())`), and null when it
     * passes none (`it('todo')`). An opaque body used to read as "no body" and
     * the test was dropped as a todo — an assertion-free imported body then
     * audited clean. A wrapper call is looked through for its inline body
     * (`it('x', withDb(async (db) => { … }))`).
     */
    function callbackOf(call) {
      const args = call.arguments.length === 1 ? call.arguments : call.arguments.slice(1);
      let opaque = false;
      for (const arg of args) {
        const a = unwrap(arg);
        const found = bodyOf(a);
        if (found) return { fn: found };
        if (passesBody(a)) opaque = true;
      }
      return opaque ? { opaque: true } : null;
    }

    function bodyOf(a) {
      if (isFunction(a)) return a;
      if (ts.isIdentifier(a)) {
        const fn = fnOfDecl(declOf(a));
        if (fn) return fn;
      }
      if (ts.isCallExpression(a)) {
        for (const inner of a.arguments) {
          const found = bodyOf(unwrap(inner));
          if (found) return found;
        }
      }
      return null;
    }

    /** Could this argument be a test body? Options objects and timeouts are not. */
    function passesBody(a) {
      if (ts.isCallExpression(a) || ts.isPropertyAccessExpression(a) || ts.isElementAccessExpression(a)) return true;
      if (!ts.isIdentifier(a)) return false;
      if (a.text === 'undefined') return false;
      const init = initOf(a) && unwrap(initOf(a));
      return !(init && (ts.isObjectLiteralExpression(init) || isPrimitiveLiteral(init)));
    }

    const tests = []; // {call, fn}
    const suites = []; // {call, fn}
    const opaqueTests = []; // test calls whose body this file cannot show
    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      const kindOf = resolveRunner(node.expression);
      if (kindOf !== 'test' && kindOf !== 'suite') return;
      const body = callbackOf(node);
      if (!body) return; // `it('todo')` is a todo, not a test.
      if (body.opaque) {
        if (kindOf === 'test') opaqueTests.push(node);
        return;
      }
      (kindOf === 'test' ? tests : suites).push({ call: node, fn: body.fn });
    });

    // ── Assertions ────────────────────────────────────────────────────────
    function isExpectCall(node) {
      if (!ts.isCallExpression(node)) return false;
      const callee = unwrap(node.expression);
      if (ts.isIdentifier(callee)) {
        if (EXPECT_ROOTS.has(callee.text)) return true;
        // `const softly = expect.configure({ soft: true })`
        const made = unwrap(initOf(callee));
        const names = made && ts.isCallExpression(made) ? chainNames(made.expression) : [];
        return names.length === 2 && EXPECT_ROOTS.has(names[0]) && /^(?:configure|extend)$/.test(names[1]);
      }
      return (
        ts.isPropertyAccessExpression(callee) &&
        EXPECT_WRAPPERS.has(callee.name.text) &&
        ts.isIdentifier(unwrap(callee.expression)) &&
        EXPECT_ROOTS.has(unwrap(callee.expression).text)
      );
    }

    /**
     * An expect asserts only when a matcher runs: its member chain has to
     * reach an invoked call (`.toBe(…)`, `.resolves.not.toBeNull()`,
     * `.to.equal(…)`) or end on a chai terminal property (`.to.be.true`).
     * Modifiers alone — `.resolves`, `.not`, `.to` — run nothing, which is how
     * `return expect(p).resolves` passed as an assertion.
     */
    function hasMatcher(call) {
      let child = call;
      for (let p = call.parent; p; child = p, p = p.parent) {
        if (ts.isParenthesizedExpression(p) || ts.isNonNullExpression(p)) continue;
        if (ts.isCallExpression(p) && p.expression === child) return child !== call;
        if (!(ts.isPropertyAccessExpression(p) && p.expression === child)) break;
      }
      return ts.isPropertyAccessExpression(child) && CHAI_TERMINALS.has(child.name.text);
    }

    /**
     * `it('fires', (done) => { bus.on('x', () => done()); bus.emit('x'); })`
     * fails with a timeout when the event never comes, and so checks that it
     * does. A `done()` in the open, or on a timer, always runs.
     */
    function isDone(node) {
      if (!ts.isIdentifier(node) || !DONE.test(node.text)) return false;
      const parameter = declOf(node);
      if (!parameter || node.parent === parameter || !ts.isParameter(parameter)) return false;
      const fn = parameter.parent;
      if (fn.parameters[0] !== parameter || !tests.some((t) => t.fn === fn)) return false;
      const call = node.parent;
      if (!ts.isCallExpression(call)) return false;
      const isTimer = (c) => TIMERS.has(chainNames(c.expression).pop());
      if (call.expression !== node) return !isTimer(call); // `.end(done)`
      if (call.arguments.length) return true; // `done(error)`
      for (let p = call.parent; p && p !== fn; p = p.parent) {
        if (isFunction(p)) return !(ts.isCallExpression(p.parent) && isTimer(p.parent));
      }
      return false;
    }

    /** ava/tap's `t`: the first parameter of a test callback, nothing else. */
    function contextParams(fn) {
      if (!tests.some((t) => t.fn === fn)) return new Set();
      const first = fn.parameters && fn.parameters[0];
      return first && ts.isIdentifier(first.name) ? new Set([first]) : new Set();
    }
    const isContext = (expr, ctx) => ts.isIdentifier(expr) && ctx.has(declOf(expr));

    /** Direct assertion at this node, ignoring helper calls. */
    function directAssertion(node, ctx) {
      if (isExpectCall(node)) return hasMatcher(node);
      if (ts.isPropertyAccessExpression(node) && node.name.text === 'should' && ts.isPropertyAccessExpression(node.parent)) {
        return true; // chai `x.should.equal(1)`
      }
      if (isDone(node)) return true;
      if (!ts.isCallExpression(node)) return false;
      const callee = unwrap(node.expression);
      const names = chainNames(callee);
      // `expect.fail()`, `expect.unreachable()`, and Jasmine's global `fail()`.
      if (names.length === 2 && EXPECT_ROOTS.has(names[0]) && /^(?:fail|unreachable)$/.test(names[1])) return true;
      if (names.length === 1 && names[0] === 'fail' && ts.isIdentifier(callee) && !declOf(callee)) return true;
      if (names[0] === 'cy' && names.length > 1) {
        // A query whose result goes nowhere is there to check that it finds something.
        const ends = !(node.parent && ts.isPropertyAccessExpression(node.parent));
        if (ends && CYPRESS_QUERY.test(names[names.length - 1])) return true;
        const [first] = node.arguments;
        if (names[names.length - 1] === 'wait' && first && (ts.isArrayLiteralExpression(first) || (ts.isStringLiteralLike(first) && first.text.startsWith('@')))) return true;
      }
      // `console.assert` only logs: it never throws, so it cannot fail a test.
      if (names.includes(ASSERT_SEGMENT) && names[0] !== 'console') return true;
      if (ts.isPropertyAccessExpression(callee)) {
        const method = callee.name.text;
        // supertest: `request(app).get('/x').expect(401)`.
        if (method === 'expect' && !ts.isIdentifier(unwrap(callee.expression))) return true;
        if (method === 'expect' && isContext(unwrap(callee.expression), ctx)) return true;
        const target = unwrap(callee.expression);
        if (isContext(target, ctx) && CONTEXT_ASSERTIONS.has(method)) return true;
        if (THROWING_QUERY.test(method) && queryRoot(callee.expression)) return true;
        // Cypress: `cy.get('h1').should('exist').and('contain', 'Hi')` retries
        // and fails the test when the chainer never holds. The callback form
        // asserts only through its body: an inline callback is read as code
        // that runs (its own expects count there), a named one only when that
        // helper asserts — `should(() => {})` proves nothing.
        if ((method === 'should' || method === 'and') && names[0] === 'cy') {
          const chainer = node.arguments[0] && unwrap(node.arguments[0]);
          if (!chainer || isFunction(chainer)) return false;
          const named = ts.isIdentifier(chainer) && fnOfDecl(declOf(chainer));
          if (named) return asserting.has(named);
          return true;
        }
      }
      if (ts.isIdentifier(callee)) {
        if (THROWING_QUERY.test(callee.text) && queryBinding(callee)) return true;
        if (ASSERTION_HELPER.test(callee.text) && !fnOfDecl(declOf(callee))) return true;
        if ((ASSERTING_NAME.test(callee.text) || WAITS_FOR.test(callee.text)) && !fnOfDecl(declOf(callee))) return true;
      }
      if (ts.isPropertyAccessExpression(callee) && names[0] !== 'console' && (ASSERTING_NAME.test(callee.name.text) || WAITS_FOR.test(callee.name.text)) &&
        !EXPECT_ROOTS.has(chainNames(callee)[0]) && !calleeFn(node)) return true;
      return false;
    }

    /**
     * Whether expr evaluates to a Testing Library query holder: `screen`, the
     * result of `render(…)`/`within(…)` (or a same-file function returning
     * one), or a name bound to any of those.
     */
    function queryRoot(expr, seen = new Set()) {
      const e = unwrap(expr);
      if (!e || seen.has(e)) return false;
      seen.add(e);
      if (ts.isAwaitExpression(e)) return queryRoot(e.expression, seen);
      if (ts.isCallExpression(e)) return queryProducer(e, seen);
      if (!ts.isIdentifier(e)) return false;
      const d = declOf(e);
      if (!d) return e.text === 'screen';
      const imported = importOf(d);
      if (imported) return imported.exported === 'screen' || TESTING_LIBRARY.test(imported.module || '');
      if (ts.isNamespaceImport(d) || ts.isImportClause(d)) {
        const decl = ts.isNamespaceImport(d) ? d.parent.parent : d.parent;
        return ts.isStringLiteral(decl.moduleSpecifier) && TESTING_LIBRARY.test(decl.moduleSpecifier.text);
      }
      if (ts.isVariableDeclaration(d) && d.initializer) return queryRoot(d.initializer, seen);
      return false;
    }

    function queryProducer(call, seen) {
      const callee = unwrap(call.expression);
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
      const fn = calleeFn(call);
      if (fn) return returnedValues(fn).some((v) => queryRoot(v, seen));
      return QUERY_PRODUCER.test(name);
    }

    /** A bare query (`getByText(…)`) destructured from a producer or imported from Testing Library. */
    function queryBinding(id) {
      const d = declOf(id);
      if (!d) return false;
      const imported = importOf(d);
      if (imported) return TESTING_LIBRARY.test(imported.module || '');
      if (ts.isBindingElement(d) && ts.isObjectBindingPattern(d.parent) && ts.isVariableDeclaration(d.parent.parent)) {
        const init = d.parent.parent.initializer;
        return !!init && queryRoot(init);
      }
      return false;
    }

    /** A call that stores its function argument as a test double's behaviour. */
    function isMockSinkCall(call) {
      if (!call || !ts.isCallExpression(call)) return false;
      const callee = unwrap(call.expression);
      if (!ts.isPropertyAccessExpression(callee)) return false;
      const method = callee.name.text;
      const viaRunner = /^(jest|vi)$/.test(chainNames(callee)[0] || '');
      return MOCK_IMPL_METHODS.has(method) || (MOCK_FACTORIES.has(method) && viaRunner);
    }

    /**
     * A function that runs only if the code under test calls a mock: passed
     * inline to `mockImplementation`, `callsFake` or `jest.fn`/`vi.fn`, or bound
     * to a name whose every use is such an argument. Its assertions prove
     * nothing on their own — the test passes when the mock is never called.
     */
    function mockSink(node, scope) {
      let p = node.parent;
      let child = node;
      while (p && (ts.isParenthesizedExpression(p) || ts.isAsExpression(p))) { child = p; p = p.parent; }
      if (p && ts.isCallExpression(p) && p.arguments.includes(child)) return isMockSinkCall(p);
      let binding = null;
      if (ts.isFunctionDeclaration(node)) binding = node.name;
      else if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) binding = p.name;
      if (!binding) return false;
      const bound = symbolOf(binding);
      let uses = 0;
      let sinks = 0;
      const look = (n) => {
        if (n === node) return;
        if (n !== binding && ts.isIdentifier(n) && n.text === binding.text && symbolOf(n) === bound) {
          uses += 1;
          if (ts.isCallExpression(n.parent) && n.parent.arguments.includes(n) && isMockSinkCall(n.parent)) sinks += 1;
        } else ts.forEachChild(n, look);
      };
      look(scope);
      return uses > 0 && uses === sinks;
    }

    /**
     * `expect.hasAssertions()` or `expect.assertions(n)` with a literal n > 0
     * directly in body: the runner then fails the test when no assertion ran,
     * which is the proof a mock implementation's expect needs to count
     * (mockSink). `expect.assertions(0)` explicitly permits none, and a
     * computed count proves nothing statically.
     */
    function plansAssertions(body) {
      let found = false;
      const visit = (n) => {
        if (found || (n !== body && isFunction(n))) return;
        if (ts.isCallExpression(n)) {
          const c = unwrap(n.expression);
          const onExpect = ts.isPropertyAccessExpression(c) && ts.isIdentifier(unwrap(c.expression)) && unwrap(c.expression).text === 'expect';
          const count = n.arguments[0] && unwrap(n.arguments[0]);
          if (onExpect && c.name.text === 'hasAssertions') found = true;
          if (onExpect && c.name.text === 'assertions' && count && ts.isNumericLiteral(count) && Number(count.text) > 0) found = true;
        }
        ts.forEachChild(n, visit);
      };
      visit(body);
      return found;
    }

    /**
     * A callback-style test's `done`: the test times out unless it is called,
     * so a mock implementation that calls it is proven to have run.
     */
    function doneParam(fn) {
      if (!tests.some((t) => t.fn === fn)) return null;
      const first = fn.parameters && fn.parameters[0];
      return first && ts.isIdentifier(first.name) ? first : null;
    }

    function callsParam(node, param) {
      if (!param) return false;
      let found = false;
      const visit = (n) => {
        if (found) return;
        if (ts.isCallExpression(n) && ts.isIdentifier(unwrap(n.expression)) && declOf(unwrap(n.expression)) === param) found = true;
        else ts.forEachChild(n, visit);
      };
      visit(node);
      return found;
    }

    function calledName(node) {
      if (!ts.isCallExpression(node)) return null;
      return boundName(unwrap(node.expression), new Set());
    }

    /**
     * The name a callee is bound to. One evaluator follows every binding form
     * and their compositions: an import or require renaming, a variable's
     * initializer and later assignments, a wrapper returning the function it is
     * given (`.bind`, `promisify`), a same-file function or getter's return
     * value, and a member of an in-file object or array literal selected by any
     * literal key or index — through member access (`readers.load`,
     * `readers['load']`, `list[0]`), destructuring (`const { load } =
     * readers`, nested, array patterns), a spread (`{ ...readers }`), a class
     * field or `this.read = …`, and a key written after the literal
     * (`later.load = …`). Resolving each form
     * to its own spelling lets the next composition skip the
     * source-text audit, so each form is one step of this evaluator rather
     * than a case of its own. Beyond a syntax-tree audit: a key computed at run
     * time, and a container filled by a call (`Object.assign`, `push`).
     * `seen` guards alias cycles.
     */
    function boundName(expr, seen) {
      const callee = unwrap(expr);
      if (!callee) return null;
      // `getReader()(path)`: the callee is what the call returns.
      if (ts.isCallExpression(callee)) return valueName(callee, seen);
      if (ts.isIdentifier(callee)) {
        const d = declOf(callee);
        return (d && !seen.has(d) && declName(d, seen)) || callee.text;
      }
      const key = memberKey(callee);
      if (key === null) return null;
      // A member the binder resolves on an in-file type (a class field, an
      // object literal's property) is a declaration like a variable's.
      if (ts.isPropertyAccessExpression(callee)) {
        const d = declOf(callee.name);
        const named = d && !seen.has(d) && declName(d, seen);
        if (named) return named;
      }
      // Otherwise the member of whatever literal its receiver evaluates to; a
      // module or an unresolved receiver leaves the member's own name.
      return memberName(objectOf(callee.expression, new Set()), key, seen) || key;
    }
    /**
     * The values an identifier or member access evaluates to, by the steps
     * `boundName` follows: a declaration's initializer and assignments, the
     * collection a loop variable iterates, a destructured element of an in-file
     * literal, and a literal's member under any literal key. Empty when the
     * value is not in the file.
     */
    function boundValues(expr) {
      const e = unwrap(expr);
      if (ts.isCallExpression(e)) {
        const fn = unwrap(e.expression);
        if (ts.isPropertyAccessExpression(fn) && fn.name.text === 'bind') return [fn.expression];
        if (FUNCTION_WRAPPERS.has(boundName(fn, new Set())) && e.arguments[0]) return [e.arguments[0]];
        return [];
      }
      if (ts.isIdentifier(e)) {
        const d = declOf(e);
        if (!d) return [];
        if (iterated.has(d)) return [iterated.get(d)];
        if (ts.isBindingElement(d)) {
          const key = bindingKey(d);
          const source = key === null ? null : patternSource(d.parent, new Set());
          return source ? memberValues(source, key) : [];
        }
        if (ts.isGetAccessorDeclaration(d)) return returnedValues(d);
        return declValues(d);
      }
      const key = memberKey(e);
      if (key === null) return [];
      if (ts.isPropertyAccessExpression(e)) {
        const d = declOf(e.name);
        if (d && ts.isGetAccessorDeclaration(d)) return returnedValues(d);
        const declared = d ? declValues(d) : [];
        if (declared.length) return declared;
      }
      const outer = objectOf(e.expression, new Set());
      return outer ? memberValues(outer, key) : [];
    }
    /** The literal key a member access selects: `o.k`, `o['k']`, `o[0]`; null when computed. */
    function memberKey(node) {
      if (ts.isPropertyAccessExpression(node)) return node.name.text;
      if (ts.isElementAccessExpression(node)) {
        const k = unwrap(node.argumentExpression);
        if (k && (ts.isStringLiteralLike(k) || ts.isNumericLiteral(k))) return k.text;
      }
      return null;
    }
    /** The key a destructuring element selects; null for a rest or computed key. */
    function bindingKey(el) {
      if (el.dotDotDotToken) return null;
      if (ts.isArrayBindingPattern(el.parent)) return String(el.parent.elements.indexOf(el));
      const key = el.propertyName || el.name;
      return ts.isIdentifier(key) || ts.isStringLiteralLike(key) || ts.isNumericLiteral(key) ? key.text : null;
    }
    /** The name a declaration binds its value under, or null when it binds none. */
    function declName(d, seen) {
      seen.add(d);
      const imported = importOf(d);
      if (imported) return imported.exported;
      if (ts.isBindingElement(d)) {
        const key = bindingKey(d);
        if (key === null) return null;
        const source = patternSource(d.parent, new Set());
        // Destructured from a module or an unresolved object: the key it selects.
        return (source && memberName(source, key, seen)) || (ts.isObjectBindingPattern(d.parent) ? key : null);
      }
      // `get read() { return fs.readFileSync; }`: what the getter returns.
      if (ts.isGetAccessorDeclaration(d)) return pickName(returnedValues(d), seen);
      if (ts.isShorthandPropertyAssignment(d)) {
        const value = checker.getShorthandAssignmentValueSymbol(d);
        const vd = value && value.declarations && value.declarations[0];
        return vd && !seen.has(vd) ? declName(vd, seen) : null;
      }
      // A value assigned anywhere decides as well as the initializer does: a
      // reader among them makes the binding a reader.
      return pickName(declValues(d), seen);
    }
    /** The values a variable, property or field declaration takes: initializer and assignments. */
    function declValues(d) {
      const init = (ts.isVariableDeclaration(d) || ts.isPropertyAssignment(d) || ts.isPropertyDeclaration(d)) && d.initializer;
      return [init, ...(assignedValues.get(d) || [])].filter(Boolean);
    }
    /** Of the values a binding takes, a reader if any is one. */
    function pickName(values, seen) {
      const names = values.map((v) => valueName(v, new Set(seen))).filter(Boolean);
      return names.find((n) => READ_CALLS.has(n)) || names[0] || null;
    }
    /** The name a member of an in-file literal is bound to; null when it has none. */
    function memberName(literal, key, seen) {
      return literal ? pickName(memberValues(literal, key), seen) : null;
    }
    /**
     * The values stored under `key` in an in-file object or array literal: its
     * own property or element, and every `x.key = …` / `x['key'] = …` whose
     * receiver evaluates to that literal.
     */
    function memberValues(literal, key) {
      const values = [];
      if (ts.isArrayLiteralExpression(literal)) {
        const el = /^\d+$/.test(key) && !literal.elements.slice(0, Number(key)).some(ts.isSpreadElement) ? literal.elements[Number(key)] : null;
        if (el && !ts.isSpreadElement(el) && !ts.isOmittedExpression(el)) values.push(el);
      } else {
        for (const p of literal.properties) {
          // `{ ...readers }`: the spread literal's members.
          if (ts.isSpreadAssignment(p)) {
            const spread = objectOf(p.expression, new Set());
            if (spread && spread !== literal && ts.isObjectLiteralExpression(spread)) values.push(...memberValues(spread, key));
            continue;
          }
          const name = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name) || ts.isNumericLiteral(p.name)) ? p.name.text : null;
          if (name !== key) continue;
          if (ts.isPropertyAssignment(p)) values.push(p.initializer);
          else if (ts.isShorthandPropertyAssignment(p)) values.push(p.name);
          else if (ts.isGetAccessorDeclaration(p)) values.push(...returnedValues(p));
        }
      }
      for (const [target, value] of memberWrites) {
        if (writing.has(target) || memberKey(target) !== key) continue;
        writing.add(target);
        try {
          if (objectOf(target.expression, new Set()) === literal) values.push(value);
        } finally {
          writing.delete(target);
        }
      }
      return values;
    }
    /** The in-file object or array literal an expression evaluates to, or null. */
    function objectOf(expr, seen) {
      const e = unwrap(expr);
      if (!e) return null;
      if (ts.isObjectLiteralExpression(e) || ts.isArrayLiteralExpression(e)) return e;
      if (ts.isIdentifier(e)) return objectOfDecl(declOf(e), seen);
      if (ts.isCallExpression(e)) {
        const body = calleeFn(e);
        if (!body || seen.has(body)) return null;
        seen.add(body);
        return firstObject(returnedValues(body), seen);
      }
      const key = memberKey(e);
      if (key === null) return null;
      if (ts.isPropertyAccessExpression(e)) {
        const found = objectOfDecl(declOf(e.name), seen);
        if (found) return found;
      }
      const outer = objectOf(e.expression, seen);
      return outer ? firstObject(memberValues(outer, key), seen) : null;
    }
    function firstObject(values, seen) {
      for (const v of values) {
        const found = objectOf(v, new Set(seen));
        if (found) return found;
      }
      return null;
    }
    function objectOfDecl(d, seen) {
      if (!d || seen.has(d)) return null;
      seen.add(d);
      if (ts.isBindingElement(d)) {
        const key = bindingKey(d);
        const source = key === null ? null : patternSource(d.parent, seen);
        return source ? firstObject(memberValues(source, key), seen) : null;
      }
      if (ts.isGetAccessorDeclaration(d)) return firstObject(returnedValues(d), seen);
      if (ts.isShorthandPropertyAssignment(d)) {
        const value = checker.getShorthandAssignmentValueSymbol(d);
        return objectOfDecl(value && value.declarations && value.declarations[0], seen);
      }
      return firstObject(declValues(d), seen);
    }
    /** The literal a destructuring pattern takes apart: its initializer, or its parent element's value. */
    function patternSource(pattern, seen) {
      const owner = pattern.parent;
      if (ts.isVariableDeclaration(owner)) return owner.initializer ? objectOf(owner.initializer, seen) : null;
      if (ts.isBindingElement(owner)) return objectOfDecl(owner, seen);
      return null;
    }
    /** The name a value expression is bound to: an alias, or a wrapper's target. */
    function valueName(expr, seen) {
      const v = unwrap(expr);
      if (!v) return null;
      if (ts.isIdentifier(v) || ts.isPropertyAccessExpression(v) || ts.isElementAccessExpression(v)) return boundName(v, seen);
      if (!ts.isCallExpression(v)) return null;
      const fn = unwrap(v.expression);
      if (ts.isPropertyAccessExpression(fn) && fn.name.text === 'bind') return boundName(fn.expression, seen);
      if (FUNCTION_WRAPPERS.has(boundName(fn, new Set(seen))) && v.arguments[0]) return valueName(v.arguments[0], seen);
      // A same-file function's call is what it returns.
      const body = calleeFn(v);
      if (!body || seen.has(body)) return null;
      seen.add(body);
      return pickName(returnedValues(body), seen);
    }
    // Same-file helpers whose bodies assert, to a fixed point.
    const asserting = new Set();
    for (let grew = true; grew;) {
      grew = false;
      for (const fn of boundFunctions) {
        if (asserting.has(fn)) continue;
        if (bodyAsserts(fn)) {
          asserting.add(fn);
          grew = true;
        }
      }
    }

    function bodyAsserts(fn) {
      return assertionNodes(fn).length > 0;
    }

    /**
     * A function defined inside `scope` that can never run: a function
     * expression standing alone as a statement, or one bound to a name that
     * nothing else in `scope` mentions. Anything that escapes — passed to a
     * call (`forEach`, `waitFor`, `expect(() => …).toThrow`), placed in an
     * object handed to the code under test, returned, or referenced by name —
     * may run, so its assertions count. Only provably dead code is excluded.
     */
    function deadFunction(node, scope) {
      let binding = null;
      if (ts.isFunctionDeclaration(node)) binding = node.name;
      else if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
        let p = node.parent;
        while (p && (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression?.(p))) p = p.parent;
        if (p && ts.isExpressionStatement(p)) return true;
        if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) binding = p.name;
      }
      if (!binding) return false;
      // A function's references to itself (recursion) do not make it run.
      const bound = symbolOf(binding);
      let used = false;
      const look = (n) => {
        if (used || n === node) return;
        if (n !== binding && ts.isIdentifier(n) && n.text === binding.text && symbolOf(n) === bound) used = true;
        else ts.forEachChild(n, look);
      };
      look(scope);
      return !used;
    }

    /**
     * Every node that can run when fn runs, with whether it sits inside a
     * nested function: fn's own body and the nested functions that escape —
     * never a nested test, and never a nested function that is defined and then
     * dropped (deadFunction). The single reachability model: assertion counting
     * and placeholder/mock-echo classification all read this, so an assertion
     * that cannot run neither satisfies nor trips any category.
     */
    function executableNodes(fn) {
      const out = [];
      const guarded = fn.body && plansAssertions(fn.body);
      const done = doneParam(fn);
      const visit = (node, nested) => {
        if (node !== fn && tests.some((t) => t.fn === node)) return;
        if (node !== fn.body && isFunction(node) && deadFunction(node, fn.body)) return;
        if (node !== fn.body && isFunction(node) && !guarded && !callsParam(node, done) && mockSink(node, fn.body)) return;
        out.push({ node, nested });
        const inner = nested || (node !== fn.body && isFunction(node));
        ts.forEachChild(node, (child) => visit(child, inner));
      };
      if (fn.body) visit(fn.body, false);
      return out;
    }

    /** `new Promise((resolve, reject) => { … reject(new Error(…)) })`: a throw by another name. */
    function rejects(node) {
      if (!ts.isNewExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== 'Promise') return false;
      const executor = node.arguments && node.arguments[0] && unwrap(node.arguments[0]);
      const reject = isFunction(executor) && executor.parameters[1];
      if (!reject || !ts.isIdentifier(reject.name)) return false;
      let used = false;
      walk(executor.body, (n) => {
        if (ts.isIdentifier(n) && n.text === reject.name.text && declOf(n) === reject) used = true;
      });
      return used;
    }

    /**
     * Every assertion that can run when fn runs (executableNodes), including
     * calls to same-file asserting helpers.
     * A `throw` counts only in fn's own body: one inside a nested function is a
     * stub's behaviour (`mockImplementation(() => { throw err })`), not a check.
     */
    function assertionNodes(fn) {
      const ctx = contextParams(fn);
      const found = [];
      for (const { node, nested } of executableNodes(fn)) {
        if (ts.isThrowStatement(node)) {
          if (!nested) found.push(node);
        } else if (rejects(node)) {
          found.push(node);
        } else if (directAssertion(node, ctx)) found.push(node);
        else {
          if (ts.isCallExpression(node) && mayRun(node).some((fn) => asserting.has(fn))) found.push(node);
        }
      }
      return found;
    }

    // ── Literals ──────────────────────────────────────────────────────────
    function isPrimitiveLiteral(node) {
      const e = unwrap(node);
      return (
        ts.isStringLiteral(e) ||
        ts.isNoSubstitutionTemplateLiteral(e) ||
        ts.isNumericLiteral(e) ||
        e.kind === ts.SyntaxKind.TrueKeyword ||
        e.kind === ts.SyntaxKind.FalseKeyword ||
        e.kind === ts.SyntaxKind.NullKeyword ||
        (ts.isIdentifier(e) && e.text === 'undefined')
      );
    }

    /** A canonical spelling: object keys sorted, trivia and quote style gone. */
    function canonical(node) {
      const e = unwrap(node);
      if (ts.isObjectLiteralExpression(e)) {
        const props = e.properties.map((p) => {
          if (ts.isShorthandPropertyAssignment(p)) return `${p.name.text}:${p.name.text}`;
          if (ts.isPropertyAssignment(p)) {
            const key = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) || ts.isNumericLiteral(p.name) ? p.name.text : p.name.getText(sf);
            return `${key}:${canonical(p.initializer)}`;
          }
          return p.getText(sf).replace(/\s+/g, '');
        });
        return `{${props.sort().join(',')}}`;
      }
      if (ts.isArrayLiteralExpression(e)) return `[${e.elements.map(canonical).join(',')}]`;
      if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return JSON.stringify(e.text);
      return e.getText(sf).replace(/\s+/g, '');
    }

    /**
     * A mocked literal specific enough that seeing it again means it came back:
     * a non-empty object, array or string. Booleans, numbers, nullish and empty
     * values recur by coincidence — a test mocking one repository with `[]`
     * and asserting another field is `[]` echoes nothing.
     */
    function isEchoLiteral(node) {
      const e = unwrap(node);
      if (ts.isObjectLiteralExpression(e)) return e.properties.length > 0;
      if (ts.isArrayLiteralExpression(e)) return e.elements.length > 0;
      return (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) && e.text.length > 0;
    }

    // ── Mocked values, scoped lexically ───────────────────────────────────
    // Which mocks a test sees is lexical scope: its own body, and the suites
    // enclosing it with their hooks, up to the module. Collecting them
    // file-wide reported a test comparing its own fixture as an echo because
    // a sibling test, or a sibling suite's beforeEach, had mocked that name.
    function returnedValues(fn) {
      if (!fn.body) return [];
      if (!ts.isBlock(fn.body)) return [fn.body];
      const out = [];
      const visit = (node) => {
        if (node !== fn && isFunction(node)) return;
        if (ts.isReturnStatement(node) && node.expression) out.push(node.expression);
        ts.forEachChild(node, visit);
      };
      visit(fn.body);
      return out;
    }

    /**
     * What a module-mock factory's exports hand back. A module object's
     * function members contribute what they return, its nested objects
     * (`default: { … }`) are namespaces walked the same way, and any other
     * member is itself the mocked value. Spreads (`...actual`) are real code.
     */
    function exportedValues(expr, depth = 0) {
      const e = unwrap(expr);
      if (!ts.isObjectLiteralExpression(e) || depth > 2) return [e];
      const out = [];
      for (const prop of e.properties) {
        if (ts.isMethodDeclaration(prop)) out.push(...returnedValues(prop));
        else if (ts.isShorthandPropertyAssignment(prop)) out.push(prop.name);
        else if (ts.isPropertyAssignment(prop)) {
          const init = unwrap(prop.initializer);
          if (isFunction(init)) out.push(...returnedValues(init));
          else if (ts.isObjectLiteralExpression(init)) out.push(...exportedValues(init, depth + 1));
          else out.push(init);
        }
      }
      return out;
    }

    function mockedValuesOf(call) {
      const callee = unwrap(call.expression);
      if (!ts.isPropertyAccessExpression(callee)) return [];
      const method = callee.name.text;
      const viaRunner = /^(jest|vi)$/.test(chainNames(callee)[0] || '');
      if (MOCK_VALUE_METHODS.has(method)) return [...call.arguments];
      if (MODULE_MOCKS.has(method) && viaRunner) {
        const factory = call.arguments[1] && unwrap(call.arguments[1]);
        return isFunction(factory) ? returnedValues(factory).flatMap((v) => exportedValues(v)) : [];
      }
      const impl = call.arguments[0] && unwrap(call.arguments[0]);
      if ((MOCK_IMPL_METHODS.has(method) || (MOCK_FACTORIES.has(method) && viaRunner)) && isFunction(impl)) {
        return returnedValues(impl);
      }
      return [];
    }

    /** Identifiers a mocked value hands back: `ok(fixture)` hands back fixture. */
    function valueNames(node, into) {
      const e = unwrap(node);
      if (ts.isIdentifier(e)) {
        if (!['undefined', 'NaN', 'Infinity'].includes(e.text)) into.add(bindingOf(e));
        return;
      }
      if (ts.isPropertyAssignment(e)) return valueNames(e.initializer, into);
      if (ts.isShorthandPropertyAssignment(e)) return valueNames(e.name, into);
      if (ts.isPropertyAccessExpression(e)) return valueNames(e.expression, into);
      if (isFunction(e)) return;
      ts.forEachChild(e, (child) => valueNames(child, into));
    }

    const testOf = new Map(tests.map((t) => [t.fn, t]));
    const suiteFns = new Set(suites.map((s) => s.fn));
    const mocks = []; // {names:Set, literals:Set, owner}
    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      const values = mockedValuesOf(node);
      if (!values.length) return;
      let owner = sf;
      for (let p = node.parent; p; p = p.parent) {
        if (testOf.has(p) || suiteFns.has(p)) {
          owner = p;
          break;
        }
      }
      const names = new Set();
      const literals = new Set();
      for (const v of values) {
        valueNames(v, names);
        if (isEchoLiteral(v)) literals.add(canonical(v));
      }
      mocks.push({ names, literals, owner });
    });

    function within(node, ancestor) {
      for (let p = node; p; p = p.parent) if (p === ancestor) return true;
      return false;
    }

    function mocksVisibleTo(test) {
      const names = new Set();
      const literals = new Set();
      for (const m of mocks) {
        const visible = m.owner === test.fn || (!testOf.has(m.owner) && (m.owner === sf || within(test.call, m.owner)));
        if (!visible) continue;
        m.names.forEach((n) => names.add(n));
        m.literals.forEach((l) => literals.add(l));
      }
      return { names, literals };
    }

    /**
     * `expect(S).toBe|toEqual|toStrictEqual(E)` with an optional
     * `.resolves`/`.rejects` and no `.not`, as {subject, expected, chain}.
     */
    function equalityExpectation(node) {
      if (!isExpectCall(node) || !node.arguments.length) return null;
      const chain = [];
      let e = node;
      for (; ;) {
        const p = e.parent;
        if (!p || !ts.isPropertyAccessExpression(p) || p.expression !== e) return null;
        const name = p.name.text;
        if (ECHO_MATCHERS.has(name)) {
          const call = p.parent;
          if (!call || !ts.isCallExpression(call) || call.expression !== p || call.arguments.length !== 1) return null;
          return { subject: node.arguments[0], expected: call.arguments[0], chain, call };
        }
        if (!['not', 'resolves', 'rejects'].includes(name)) return null;
        chain.push(name);
        e = p;
      }
    }

    function isNameChain(node) {
      const e = unwrap(node);
      return ts.isIdentifier(e) || (ts.isPropertyAccessExpression(e) && isNameChain(e.expression));
    }

    // ── Assertions outside this file ──────────────────────────────────────
    const visiting = new Set();
    /** Does the function declared at this position assert when it runs? */
    function assertsAt(pos) {
      const fn = boundFunctions.find((f) => f.getStart(sf) === pos) || boundFunctions.find((f) => f.pos <= pos && pos < f.end && f.name && f.name.getStart(sf) === pos);
      if (!fn || visiting.has(fn)) return false;
      visiting.add(fn);
      try {
        return asserting.has(fn) || assertsInModules(reachableNodes(fn));
      } finally {
        visiting.delete(fn);
      }
    }

    /** A test whose assertions are types: they fail the build, not the run. */
    function typeLevel(fn) {
      if (/@ts-expect-error/.test(text.slice(fn.pos, fn.end))) return true;
      let found = false;
      walk(fn, (node) => {
        if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && TYPE_ASSERTION.test(node.typeName.text)) found = true;
        // `expectTypeOf(x).toEqualTypeOf<T>()` holds wherever it is written.
        if (ts.isIdentifier(node) && (node.text === 'expectTypeOf' || node.text === 'assertType')) found = true;
      });
      return found;
    }

    function saysNoThrow(test) {
      const title = test.call.arguments[0] && unwrap(test.call.arguments[0]);
      const named = title && (ts.isStringLiteralLike(title) ? title.text : ts.isTemplateExpression(title) ? title.getText(sf) : '');
      if (named && NO_THROW.test(named)) return true;
      const comments = text.slice(test.fn.pos, test.fn.end).match(/\/\/.*|\/\*[\s\S]*?\*\//g) || [];
      return comments.some((c) => NO_THROW.test(c));
    }

    /**
     * True when a call in `nodes` reaches an assertion in another file of the
     * project, 'why not' when one might and cannot be followed, else null.
     */
    function assertsElsewhere(test) {
      const nodes = reachableNodes(test.fn);
      const found = assertsInModules(nodes);
      if (found) return true;
      for (const node of nodes) {
        if (!ts.isCallExpression(node) || calleeFn(node)) continue;
        const callee = unwrap(node.expression);
        const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
        if (RUNS_PROGRAM.test(boundName(callee, new Set()) || name)) return 'it runs another program, which may do the checking';
        if (chainNames(callee)[0] === 'cy' && !CYPRESS_QUERY.test(name) && !CYPRESS_COMMAND.has(name)) return `it calls cy.${name}(), a command of the project or a plugin`;
        if (MAY_CHECK.test(name) && !declarationOf(node)) return `it calls ${name}(), which could not be followed`;
      }
      return null;
    }

    /** The nodes of fn and of every same-file function its calls reach. */
    function reachableNodes(fn, seen = new Set()) {
      if (seen.has(fn)) return [];
      seen.add(fn);
      const nodes = executableNodes(fn).map((e) => e.node);
      return nodes.concat(nodes.filter(ts.isCallExpression).flatMap((call) => calleeFns(call).flatMap((f) => reachableNodes(f, seen))));
    }

    function assertsInModules(nodes) {
      for (const node of nodes) {
        if (!ts.isCallExpression(node) || calleeFn(node)) continue;
        const target = declarationOf(node);
        if (!target || target.file === abs) continue;
        const model = auditFile(target.file, path.relative(ROOT, target.file));
        if (model && model.assertsAt(target.pos)) return true;
      }
      return false;
    }

    /** The node in the type program's copy of this file at the same span. */
    function programNode(psf, node) {
      const pos = node.getStart(sf);
      const end = node.getEnd();
      let found = null;
      const visit = (n) => {
        if (found || n.end < end || n.getStart(psf) > pos) return;
        if (n.getStart(psf) === pos && n.end === end && n.kind === node.kind) found = n;
        else ts.forEachChild(n, visit);
      };
      visit(psf);
      return found;
    }

    /**
     * Where the function a call runs is declared, through the project's own
     * types: an imported helper, a method of an imported page object, a
     * fixture's typed member. Null when the types do not resolve, or the
     * declaration is a package's or has no body.
     */
    function declarationOf(call) {
      const program = typeProgram(abs);
      const psf = program && program.getSourceFile(abs);
      const pcall = psf && programNode(psf, call);
      if (!pcall) return null;
      const checker = program.getTypeChecker();
      let symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(pcall.expression) ? pcall.expression.name : pcall.expression);
      if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
      for (const d of (symbol && symbol.declarations) || []) {
        let fn = d;
        if ((ts.isVariableDeclaration(d) || ts.isPropertyAssignment(d) || ts.isPropertyDeclaration(d)) && d.initializer) {
          fn = d.initializer;
          while (ts.isParenthesizedExpression(fn) || ts.isAsExpression(fn) || ts.isSatisfiesExpression(fn)) fn = fn.expression;
        }
        if (ts.isShorthandPropertyAssignment(d)) {
          const value = checker.getShorthandAssignmentValueSymbol(d);
          fn = (value && value.valueDeclaration) || d;
          if (ts.isVariableDeclaration(fn) && fn.initializer) fn = fn.initializer;
        }
        if (!isFunction(fn) || !fn.body) continue;
        const source = fn.getSourceFile();
        if (source.isDeclarationFile || /[\\/]node_modules[\\/]/.test(source.fileName)) continue;
        return { file: path.normalize(source.fileName), pos: fn.getStart(source) };
      }
      return null;
    }

    // ── Findings ──────────────────────────────────────────────────────────
    function findingsOf() {
      const findings = [];
      const seen = new Set();
      function add(category, node, description, scope, { severity = 'error', unclear = null } = {}) {
        const line = lineOf(node);
        const key = `${category}:${line}`;
        if (seen.has(key)) return;
        seen.add(key);
        findings.push({ category, file: rel, line, description, severity, scope, unclear });
      }

      for (const call of opaqueTests) {
        add('zero-assertion', call,
          'The body of this test is defined outside this file, or built by a call.',
          [lineOf(call), endLineOf(call)], { unclear: 'its body is not in this file' });
      }

      for (const test of tests) {
        const scope = [lineOf(test.call), endLineOf(test.call)];
        const real = assertionNodes(test.fn);
        const holders = [];
        const runnable = executableNodes(test.fn).map((e) => e.node);
        runnable.forEach((node) => {
          const eq = equalityExpectation(node);
          if (eq && !eq.chain.length && isPrimitiveLiteral(eq.subject) && isPrimitiveLiteral(eq.expected) && canonical(eq.subject) === canonical(eq.expected)) {
            holders.push(node);
            return;
          }
          if (isExpectCall(node) && node.arguments.length === 1) {
            const p = node.parent;
            const arg = unwrap(node.arguments[0]);
            if (p && ts.isPropertyAccessExpression(p) && ts.isCallExpression(p.parent) && p.parent.arguments.length === 0 &&
              ((p.name.text === 'toBeTruthy' && arg.kind === ts.SyntaxKind.TrueKeyword) || (p.name.text === 'toBeFalsy' && arg.kind === ts.SyntaxKind.FalseKeyword))) {
              holders.push(node);
            }
            return;
          }
          if (ts.isCallExpression(node)) {
            const names = chainNames(node.expression);
            if (names[0] !== 'assert') return;
            const last = names[names.length - 1];
            const [a, b] = node.arguments;
            if ((names.length === 1 || last === 'ok') && node.arguments.length === 1 && unwrap(a).kind === ts.SyntaxKind.TrueKeyword) holders.push(node);
            else if (PLACEHOLDER_ASSERTS.has(last) && a && b && isPrimitiveLiteral(a) && isPrimitiveLiteral(b) && canonical(a) === canonical(b)) holders.push(node);
          }
        });
        for (const h of holders) {
          add('placeholder-assertion', h,
            'This assertion compares a literal with itself, so it passes whatever the code does. Assert observable behaviour instead.', scope,
            { severity: holders.length >= real.length ? 'error' : 'warning' });
        }
        if (!real.length) {
          if (typeLevel(test.fn)) continue;
          const elsewhere = assertsElsewhere(test);
          if (elsewhere === true) continue;
          add('zero-assertion', test.call,
            'No assertion runs in this test. It passes unless something throws. Assert the behaviour it is named for.', scope,
            { unclear: elsewhere || (saysNoThrow(test) ? 'it says its point is that nothing throws' : null) });
          continue;
        }
        if (holders.length >= real.length) continue;
        const { names, literals } = mocksVisibleTo(test);
        if (!names.size && !literals.size) continue;
        const echoes = [];
        runnable.forEach((node) => {
          const eq = equalityExpectation(node);
          if (!eq || eq.chain.includes('not')) return;
          // Only a result can be the mocked value handed back: a name or a field
          // read off one (`result.data`), an awaited call, or a
          // `.resolves`/`.rejects` chain. A subject read through a call
          // (`store.getState().x`) checks that other state kept a value.
          const s = unwrap(eq.subject);
          const isResult = isNameChain(s) || ts.isAwaitExpression(s) || eq.chain.includes('resolves') || eq.chain.includes('rejects');
          if (!isResult) return;
          const exp = unwrap(eq.expected);
          if ((ts.isIdentifier(exp) && names.has(bindingOf(exp))) || (isEchoLiteral(exp) && literals.has(canonical(exp)))) {
            echoes.push(node);
          }
        });
        if (echoes.length && echoes.length >= real.length) {
          add('mock-echo', echoes[0],
            'Every assertion checks a value this test mocked. Nothing about the request, the arguments or the mapping is checked, so code that ignores its input still passes.', scope);
        }
      }

      if (!coupling) return findings;

      // Source text read as code: a code-file path, directly or through
      // same-file bindings and path builders, handed to a read call.
      //
      // Each candidate is a whole path. `join`/`resolve` and `+` concatenate
      // their parts, so the `fixtures` directory in one argument stays attached
      // to the file name in the next — filtering components separately read
      // `join(__dirname, 'fixtures', 'sample.ts')` as a bare `sample.ts`. A part
      // with no literal (`__dirname`) contributes nothing; any other call is
      // opaque and contributes each argument's candidates.
      function concatPaths(parts, sep) {
        let acc = null;
        for (const part of parts) {
          if (!part.length) continue;
          acc = acc === null ? part : acc.flatMap((a) => part.map((p) => a + sep + p)).slice(0, 64);
        }
        return acc || [];
      }

      function pathLiterals(expr, depth = 0) {
        const e = unwrap(expr);
        if (!e || depth > 8) return [];
        if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return [e.text];
        if (ts.isTemplateExpression(e)) return [e.head.text + e.templateSpans.map((s) => s.literal.text).join('')];
        // A path held in a binding or member is evaluated like a reader is:
        // through `boundValues`, so every binding form the reader audit follows
        // reaches the path as well.
        if (ts.isIdentifier(e)) return boundValues(e).flatMap((v) => pathLiterals(v, depth + 1));
        if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
          const values = boundValues(e);
          if (values.length) return values.flatMap((v) => pathLiterals(v, depth + 1));
          // `new URL('x', import.meta.url).pathname`: a member of a built path.
          return ts.isPropertyAccessExpression(e) ? pathLiterals(e.expression, depth + 1) : [];
        }
        if (ts.isArrayLiteralExpression(e)) return e.elements.flatMap((el) => pathLiterals(el, depth + 1));
        if (ts.isCallExpression(e) || ts.isNewExpression(e)) {
          const args = (e.arguments || []).map((a) => pathLiterals(a, depth + 1));
          const builder = ts.isCallExpression(e) && PATH_BUILDERS.has(chainNames(e.expression).at(-1));
          return builder ? concatPaths(args, '/') : args.flat();
        }
        if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
          return concatPaths([pathLiterals(e.left, depth + 1), pathLiterals(e.right, depth + 1)], '');
        }
        return [];
      }

      /**
       * Whether a path can only name a file of the repository: literals, the
       * test's own location and path builders over them. A part this file does
       * not define (a parameter, `mkdtemp(…)`) may be a directory the test wrote,
       * and reading its own output back is an ordinary assertion.
       */
      function inRepository(expr, depth = 0) {
        const e = unwrap(expr);
        if (!e || depth > 8) return false;
        if (ts.isStringLiteralLike(e) || ts.isNumericLiteral(e)) return true;
        if (ts.isTemplateExpression(e)) return e.templateSpans.every((s) => inRepository(s.expression, depth + 1));
        if (ts.isIdentifier(e) && (e.text === '__dirname' || e.text === '__filename')) return true;
        if (/^import\.meta\.(?:url|dirname|filename)$/.test(e.getText(sf)) || /^process\.cwd\(\)$/.test(e.getText(sf))) return true;
        const values = boundValues(e);
        if (values.length) return values.every((v) => inRepository(v, depth + 1));
        if (ts.isArrayLiteralExpression(e)) return e.elements.every((el) => inRepository(el, depth + 1));
        if (ts.isBinaryExpression(e)) return inRepository(e.left, depth + 1) && inRepository(e.right, depth + 1);
        if (ts.isPropertyAccessExpression(e)) return inRepository(e.expression, depth + 1);
        if (ts.isCallExpression(e) || ts.isNewExpression(e)) {
          const name = chainNames(e.expression).at(-1);
          const builder = PATH_BUILDERS.has(name) || ['dirname', 'normalize', 'fileURLToPath', 'URL', 'pathToFileURL'].includes(name);
          return builder && (e.arguments || []).every((a) => inRepository(a, depth + 1));
        }
        return false;
      }

      /**
       * The value a receiver was cast from, when the cast goes around member
       * visibility: `x as any`, or `x as unknown as T` (any cast laundered
       * through `unknown` or `any`). Followed through same-file aliases, so
       * `const internals = svc as unknown as Internals; internals.flush()` is the
       * same access as the inline cast. Aliases resolve lexically — the nearest
       * enclosing declaration of that name — so one test's `svc` is never read
       * as another's. Test doubles return null: a literal stub cast to a type
       * (`{ find: jest.fn() } as unknown as Repo`) and a cast to a mock type
       * (`useAuthStore as unknown as jest.Mock`) configure a double rather than
       * reach into a real object. So does a plain `x as T`.
       * Returns the cast-from value and whether the cast's target is `any`.
       */
      function castAroundTypes(expr, seen = new Set()) {
        let e = expr;
        while (e && (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e))) e = e.expression;
        if (!e) return null;
        if (ts.isIdentifier(e)) {
          const init = initOf(e);
          if (!init || seen.has(init)) return null;
          seen.add(init);
          return castAroundTypes(init, seen);
        }
        if (!(ts.isAsExpression(e) || ts.isTypeAssertionExpression(e))) return null;
        if (MOCK_TYPE.test(e.type.getText(sf))) return null;
        const loose = (t) => t.kind === ts.SyntaxKind.AnyKeyword || t.kind === ts.SyntaxKind.UnknownKeyword;
        let operand = e.expression;
        while (ts.isParenthesizedExpression(operand)) operand = operand.expression;
        let laundered = e.type.kind === ts.SyntaxKind.AnyKeyword;
        if ((ts.isAsExpression(operand) || ts.isTypeAssertionExpression(operand)) && loose(operand.type)) {
          laundered = true;
          operand = unwrap(operand.expression);
        }
        if (!laundered) return null;
        const value = unwrap(operand);
        if (ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value) || isFunction(value)) return null;
        return { value, toAny: e.type.kind === ts.SyntaxKind.AnyKeyword };
      }

      /**
       * How `member` is declared on the type `value` has before the cast:
       * 'hidden' (private, protected, #private, or absent from a known type),
       * 'public', or 'unknown' when the type cannot be resolved.
       */
      function memberVisibility(value, member) {
        const program = typeProgram(abs);
        const psf = program && program.getSourceFile(abs);
        const pnode = psf && programNode(psf, value);
        if (!pnode) return 'unknown';
        const checker = program.getTypeChecker();
        const type = checker.getTypeAtLocation(pnode);
        if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) return 'unknown';
        const prop = checker.getPropertyOfType(checker.getApparentType(type), member);
        if (!prop) {
          const indexed = checker.getIndexInfosOfType(checker.getApparentType(type)).length > 0;
          return indexed ? 'public' : 'hidden';
        }
        const decls = prop.declarations || [];
        const hidden = decls.some((d) =>
          (ts.getCombinedModifierFlags(d) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) ||
          (d.name && ts.isPrivateIdentifier(d.name)));
        return hidden ? 'hidden' : 'public';
      }

      function enclosingTestScope(node) {
        for (let p = node; p; p = p.parent) {
          const t = testOf.get(p);
          if (t) return [lineOf(t.call), endLineOf(t.call)];
        }
        return null;
      }

      /**
       * Same-file read helpers: function → every parameter index whose value reaches a
       * read, to a fixed point (`const read = (p) => readFileSync(p, 'utf8')`, a
       * helper that calls `read`). A call to one is a read of its argument, so
       * `read('src/main.ts')` is the same source read as the inline call.
       */
      const readHelpers = new Map(); // helper function -> every path parameter index
      function readTargets(node) {
        if (!ts.isCallExpression(node)) return [];
        const targets = new Set();
        const name = calledName(node);
        if (READ_CALLS.has(name) && node.arguments[0]) targets.add(node.arguments[0]);
        // `fs.readFileSync.call(fs, path)`: the path is the second argument.
        const callee = unwrap(node.expression);
        if (name === 'call' && ts.isPropertyAccessExpression(callee) && READ_CALLS.has(boundName(callee.expression, new Set())) && node.arguments[1]) {
          targets.add(node.arguments[1]);
        }
        for (const helper of calleeFns(node)) {
          for (const index of readHelpers.get(helper) || []) {
            if (node.arguments[index]) targets.add(node.arguments[index]);
          }
        }
        return [...targets];
      }
      /** Parameter bindings reached through the same structural values as callees. */
      function pathSlots(expr, params, seen = new Set()) {
        const slots = new Set();
        walk(expr, (node) => {
          if (seen.has(node)) return;
          seen.add(node);
          if (ts.isIdentifier(node)) {
            const index = params.indexOf(declOf(node));
            if (index >= 0) slots.add(index);
          }
          for (const value of boundValues(node)) {
            for (const index of pathSlots(value, params, seen)) slots.add(index);
          }
        });
        return slots;
      }
      for (let grew = true; grew;) {
        grew = false;
        for (const fn of boundFunctions) {
          const slots = readHelpers.get(fn) || new Set();
          walk(fn, (node) => {
            for (const target of readTargets(node)) {
              for (const index of pathSlots(target, fn.parameters || [])) {
                if (!slots.has(index)) {
                  slots.add(index);
                  grew = true;
                }
              }
            }
          });
          if (slots.size) readHelpers.set(fn, slots);
        }
      }

      walk(sf, (node) => {
        if (!ts.isCallExpression(node)) return;
        const callee = unwrap(node.expression);
        const targets = readTargets(node);
        if (targets.length) {
          const code = targets.filter(inRepository).flatMap((target) => pathLiterals(target)).filter((l) => CODE_FILE.test(l) && !FIXTURE_PATH.test(l));
          if (code.length) {
            add('source-text', node,
              `Test reads source code as text (${code[code.length - 1]}). It fails on refactors that keep the behaviour, and passes on regressions written another way. Call the code and assert what it does.`,
              enclosingTestScope(node));
          }
        }
        // Private members reached around the type system.
        if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
          const target = callee.expression;
          const cast = castAroundTypes(target);
          const root = chainNames(cast ? cast.value : target)[0];
          if (root && GLOBAL_OBJECTS.has(root)) return;
          const member = ts.isPropertyAccessExpression(callee)
            ? callee.name.text
            : ts.isStringLiteral(callee.argumentExpression)
              ? callee.argumentExpression.text
              : callee.argumentExpression.getText(sf);
          // `mockImplementation`, `mockReset` and friends configure a double;
          // they are the mock library's API, not the object's internals. An
          // unresolvable type keeps the `as any` cast as the evidence; a cast to
          // a named shape needs the member's declaration to say it is hidden.
          const visibility = cast && !MOCK_API.test(member) ? memberVisibility(cast.value, member) : 'public';
          if (visibility === 'hidden' || (visibility === 'unknown' && cast.toAny)) {
            add('private-access', node,
              `Test calls ${member}() through a cast, and ${member} is not public. Drive the public API.`,
              enclosingTestScope(node), { severity: 'warning' });
          } else if (ts.isElementAccessExpression(callee) && ts.isStringLiteral(callee.argumentExpression) && /^[_A-Za-z][\w$]*$/.test(callee.argumentExpression.text)) {
            add('private-access', node,
              `Test calls ${root}['${callee.argumentExpression.text}']() by string key to get around member visibility. Drive the public API.`,
              enclosingTestScope(node), { severity: 'warning' });
          }
        }
      });

      return findings;
    }

    return { findings: findingsOf, assertsAt };
  }

  // Most files are settled by their own syntax. The rest are asked again once
  // a type program rooted at just those files exists.
  const problems = [];
  const settled = [];
  for (const rel of FILES) {
    const abs = path.join(ROOT, rel);
    try {
      settled.push({ abs, rel, findings: auditFile(abs, rel).findings() });
    } catch (error) {
      if (!(error instanceof AuditError || error instanceof RangeError)) throw error;
      problems.push({ file: rel, message: error instanceof RangeError ? `cannot read ${rel}: its code is nested too deeply` : error.message });
    }
  }
  typesReady = true;
  const findings = settled.flatMap((file) => (needTypes.has(file.abs) ? auditFile(file.abs, file.rel).findings() : file.findings));
  return { findings, problems };
}

function auditJavaScript(options) {
  return createAuditor(options);
}

module.exports = { auditJavaScript };
