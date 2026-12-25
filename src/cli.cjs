'use strict';
/**
 * The command line: chooses the test files, runs the two audits, applies the
 * allowances written in the files, prints, and picks the exit code.
 *
 * Nothing here or in the audits runs, imports or changes the code it reads,
 * and nothing is sent anywhere.
 */

const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { parseArgs } = require('util');
const { auditJavaScript } = require('./javascript.cjs');
const { auditPatterns } = require('./patterns.cjs');

const RULES = ['zero-assertion', 'placeholder-assertion', 'mock-echo', 'fixed-wait', 'layout-selector', 'live-database'];
/** Off unless asked for: plenty of good projects do these on purpose. */
const STRICT_RULES = ['mocked-integration', 'source-text', 'private-access'];
const COUPLING_RULES = ['source-text', 'private-access'];
/** These follow a test through the project's helpers, which takes most of the time. */
const ASSERTION_RULES = ['zero-assertion', 'placeholder-assertion', 'mock-echo', ...COUPLING_RULES];

const JS_TEST = /(?:\.(?:test|spec|cy)\.[cm]?[jt]sx?|[.-]e2e-spec\.[cm]?[jt]sx?|[_-](?:test|spec)\.[cm]?[jt]sx?|(?:^|\/)test\.[cm]?[jt]sx?|(?:^|\/)__tests__\/.*\.[cm]?[jt]sx?)$/;
const PY_TEST = /(?:^|\/)(?:test_[^/]*|[^/]*_test|tests)\.py$/;
/** Mocha and node:test take any file in these folders, helpers too, so its text has to say. */
const JS_TEST_FOLDER = /^(?:.*\/)?(?:test|tests|spec)\/(?!(?:.*\/)?(?:fixtures?|helpers?|support|utils?|mocks?|data)\/).*\.[cm]?[jt]sx?$/;
const REGISTERS_TESTS = /^[ \t]*(?:(?:const|await)\s.*)?\b(?:it|test|describe|suite|specify|context)(?:\.\w+)*\s*\(\s*['"`]/m;
/** Not tests, but where tests are pointed at a database: read for live-database only. */
const JS_SETUP = /(?:^|\/)(?:jest|vitest|playwright|cypress)[.-](?:[\w.-]*[.-])?(?:setup|config|env)[\w.-]*$|(?:^|\/)(?:tests?|e2e|__tests__|integration)\/(?:[\w-]+\/)*(?:global[-.]?)?(?:setup|env)[\w.-]*$/i;
const PY_SETUP = /(?:^|\/)conftest\.py$/;
const JS_FILE = /\.[cm]?[jt]sx?$/;
const PY_FILE = /\.py$/;
// Other people's code, build output, and sample files that are data for a test.
const SKIPPED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'coverage', 'vendor', 'venv', '.venv', 'site-packages',
  '__pycache__', '.next', '.tox', '__fixtures__', 'testdata',
]);

const HELP = `catch-bad-tests: find tests that cannot fail, fail for no reason, or could
touch real data.

Usage
  catch-bad-tests [path ...]        audit test files here, or under the given paths
  catch-bad-tests --changed [base]  audit only test files changed since the branch
                                    left base (default: the repository's main branch)

Options
  --all               turn on every rule, the three stricter ones too
  --rule <name>       use this rule only (repeatable)
  --unclear           list the tests that could not be judged, and why
  --exclude <glob>    leave out matching files (repeatable)
  --format <format>   text (default), json, or github (annotations)
  --python <path>     Python to use for Python tests (default: python3)
  -h, --help          show this help
  -v, --version       show the version

Rules
  ${RULES.slice(0, 3).join(', ')},
  ${RULES.slice(3).join(', ')}
  with --all: ${STRICT_RULES.join(', ')}

Exit code
  0  nothing found
  1  at least one finding
  2  something could not be audited, or there were no tests to audit

Allow one finding, with a reason, on its line, the line above, or in the test:
  // catch-bad-tests: allow zero-assertion -- compiles only; the types are the test
`;

class UsageError extends Error {}

const toPosix = (p) => p.split(path.sep).join('/');

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
}

const lines0 = (text) => text.split('\0').filter(Boolean);

function insideGit(root) {
  try {
    return git(root, ['rev-parse', '--is-inside-work-tree']).trim() === 'true';
  } catch {
    return false;
  }
}

/** Files under `dir`, relative to root: git's list where there is one. */
function filesUnder(root, dir, tracked) {
  if (tracked) {
    const rel = toPosix(path.relative(root, dir)) || '.';
    return lines0(git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', rel]))
      .filter((file) => fs.existsSync(path.join(root, file)));
  }
  const found = [];
  const visit = (at) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) visit(path.join(at, entry.name));
      } else if (entry.isFile()) {
        found.push(toPosix(path.relative(root, path.join(at, entry.name))));
      }
    }
  };
  visit(dir);
  return found;
}

function isTest(root, file) {
  if (/\.d\.[cm]?ts$/.test(file)) return false;
  if (JS_TEST.test(file) || PY_TEST.test(file)) return true;
  if (!JS_TEST_FOLDER.test(file) || isSetup(file)) return false;
  try {
    return REGISTERS_TESTS.test(fs.readFileSync(path.join(root, file), 'utf8'));
  } catch {
    return true; // the audit says why it could not be read
  }
}
const isSetup = (file) => (JS_FILE.test(file) && JS_SETUP.test(file)) || PY_SETUP.test(file);
/** Where git lists the files, a folder called `build` that is in the list is source. */
const isSkipped = (file, tracked) => file.split('/').slice(0, -1).some((part) => SKIPPED_DIRS.has(part) && !(tracked && /^(?:build|out|coverage)$/.test(part)));

/** The commit this branch left its base at. */
function mergeBase(root, wanted) {
  const candidates = wanted ? [wanted] : ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master'];
  for (const ref of candidates) {
    try {
      return git(root, ['merge-base', ref, 'HEAD']).trim();
    } catch {
      // not a ref here, or no shared history: try the next one
    }
  }
  throw new UsageError(
    wanted
      ? `cannot find where this branch left ${wanted}. In CI, check out the full history.`
      : 'cannot find the main branch. Name it: --changed <base>. In CI, check out the full history.',
  );
}

function changedFiles(root, wanted) {
  if (wanted && wanted.startsWith('-')) throw new UsageError(`not a branch or commit: ${wanted}`);
  const base = mergeBase(root, wanted);
  const changed = lines0(git(root, ['diff', '--name-only', '--relative', '-z', '--diff-filter=ACMRT', base, '--']));
  const untracked = lines0(git(root, ['ls-files', '-z', '--others', '--exclude-standard']));
  return [...new Set([...changed, ...untracked])];
}

/** `*` within a folder, `**` across folders, `?` one character. */
function globToRegExp(glob) {
  const folder = /[*?]/.test(glob.split('/').pop()) ? '' : '(?:/.*)?'; // `e2e` means what is in it, too
  const source = glob.replace(/^\.\//, '').replace(/\/$/, '/**')
    .split(/(\*\*\/?|\*|\?)/)
    .map((part) => ({ '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' })[part] ?? part.replace(/[.+^${}()|[\]\\]/g, '\\$&'))
    .join('');
  return new RegExp(`^${source}${folder}$`);
}

function chooseFiles(root, paths, options) {
  const tracked = insideGit(root);
  const named = new Set();
  let files;
  if (options.changed) {
    if (!tracked) throw new UsageError('--changed needs a git repository.');
    if (paths.length > 1) throw new UsageError('--changed takes one base, not a list of paths.');
    files = changedFiles(root, paths[0]).filter((file) => !isSkipped(file, tracked) && (isSetup(file) || isTest(root, file)));
  } else {
    files = [];
    for (const given of paths.length ? paths : ['.']) {
      const stat = fs.statSync(path.resolve(root, given), { throwIfNoEntry: false });
      if (!stat) throw new UsageError(`no such file or folder: ${given}`);
      // root is a real path, and on macOS /tmp and /var are not.
      const abs = fs.realpathSync(path.resolve(root, given));
      if (/^\.\.(?:\/|$)/.test(toPosix(path.relative(root, abs)))) throw new UsageError(`${given} is outside ${root}. Run catch-bad-tests from the project's folder.`);
      if (stat.isDirectory()) {
        const found = filesUnder(root, abs, tracked).filter((file) => !isSkipped(toPosix(path.relative(abs, path.join(root, file))), tracked) && (isSetup(file) || isTest(root, file)));
        const tests = found.filter((file) => isTest(root, file));
        if (!paths.length && !tests.length) throw new UsageError('no test files here. It looks for names like cart.test.ts, cart_spec.js, test_cart.py and cart.cy.js, and in folders called test, tests, spec and __tests__.');
        if (paths.length && !tests.length) throw new UsageError(`no test files under ${given}`);
        files.push(...found);
      } else {
        // A file named outright is audited whatever it is called.
        const file = toPosix(path.relative(root, abs));
        if (!JS_FILE.test(file) && !PY_FILE.test(file)) throw new UsageError(`not a JavaScript, TypeScript or Python file: ${given}`);
        files.push(file);
        named.add(file);
      }
    }
  }
  const excluded = (options.exclude ?? []).map(globToRegExp);
  const chosen = [...new Set(files)].filter((file) => !excluded.some((pattern) => pattern.test(file))).sort();
  const audited = (file) => named.has(file) || isTest(root, file);
  return { files: chosen.filter(audited), setupFiles: chosen.filter((file) => !audited(file)) };
}

function auditPython(python, request) {
  const script = path.join(__dirname, 'python_audit.py');
  // -I: ignore PYTHON* variables and the current folder, so nothing in the
  // audited project is imported. UTF-8 whatever the system's own encoding is.
  const run = spawnSync(python, ['-I', '-X', 'utf8', script], { input: JSON.stringify(request), encoding: 'utf8', maxBuffer: 1 << 28 });
  if (run.error) {
    throw new UsageError(`Python tests need Python 3.8 or later, and "${python}" could not be started (${run.error.code || run.error.message}). Name one with --python, or leave the Python tests out with --exclude '**/*.py'.`);
  }
  if (!run.stdout) throw new Error(`the Python audit stopped: ${run.stderr.trim().split('\n').slice(-3).join('\n')}`);
  return JSON.parse(run.stdout);
}

// `catch-bad-tests: allow zero-assertion -- reason`, in either comment syntax.
const ALLOW = /(?:\/\/|#|\/\*|\*)\s*catch-bad-tests:\s*allow(-file)?\s+([a-z-]+)\s*(?:--|—|:)?\s*(.*?)\s*(?:\*\/)?\s*$/;
const MIN_REASON = 10;

/** Splits findings by the allowances in the files. One without a reason, or
 * for a rule that does not exist, is reported and allows nothing. */
function applyAllowances(root, findings) {
  const byFile = new Map();
  const notes = [];
  const allowancesIn = (file) => {
    if (!byFile.has(file)) {
      const found = [];
      fs.readFileSync(path.join(root, file), 'utf8').split(/\r?\n/).forEach((text, index) => {
        const match = ALLOW.exec(text);
        if (!match) return;
        const [, whole, rule, reason] = match;
        const line = index + 1;
        if (![...RULES, ...STRICT_RULES].includes(rule)) notes.push(`${file}:${line}: no such rule: ${rule}. This allowance does nothing.`);
        else if (reason.length < MIN_REASON) notes.push(`${file}:${line}: an allowance needs a reason. This one does nothing.`);
        else found.push({ line, rule, whole: !!whole });
      });
      byFile.set(file, found);
    }
    return byFile.get(file);
  };
  const kept = [];
  const allowed = [];
  for (const finding of findings) {
    const [first, last] = finding.scope ?? [finding.line, finding.line];
    const hit = allowancesIn(finding.file).some(
      (a) => a.rule === finding.category && (a.whole || (a.line >= Math.min(first, finding.line) - 1 && a.line <= Math.max(last, finding.line))),
    );
    (hit ? allowed : kept).push(finding);
  }
  return { kept, allowed, notes };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function printText(result, options) {
  const out = [];
  for (const f of result.findings) out.push(`${f.file}:${f.line}  ${f.rule}\n  ${f.message}`);
  if (options.unclear) for (const f of result.unclear) out.push(`${f.file}:${f.line}  not judged\n  No assertion was found, but ${f.why}.`);
  for (const note of result.notes) out.push(note);
  for (const problem of result.problems) out.push(problem.message);
  const summary = [`${plural(result.files, 'test file')}: ${plural(result.findings.length, 'finding')}`];
  if (result.unclear.length) summary.push(`${result.unclear.length} not judged${options.unclear ? '' : ' (--unclear lists them)'}`);
  if (result.allowed) summary.push(`${result.allowed} allowed`);
  if (result.problems.length) summary.push(`${plural(result.problems.length, 'file')} could not be audited`);
  out.push(summary.join(', '));
  return `${out.join('\n\n')}\n`;
}

const escapeData = (s) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escapeProperty = (s) => escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

/** GitHub places an annotation by the path from the top of the repository. */
function fromTop(root) {
  try {
    return git(root, ['rev-parse', '--show-prefix']).trim();
  } catch {
    return '';
  }
}

function printGithub(root, result, options) {
  const top = fromTop(root);
  const lines = result.findings.map((f) => `::${f.severity} file=${escapeProperty(top + f.file)},line=${f.line},title=${f.rule}::${escapeData(f.message)}`);
  for (const p of result.problems) lines.push(`::error file=${escapeProperty(top + p.file)}::${escapeData(p.message)}`);
  return `${lines.join('\n')}${lines.length ? '\n' : ''}${printText({ ...result, findings: [], problems: [] }, options).replace(/: 0 findings/, `: ${plural(result.findings.length, 'finding')}`)}`;
}

function main(argv, { cwd = process.cwd(), stdout = process.stdout, stderr = process.stderr } = {}) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        changed: { type: 'boolean' },
        all: { type: 'boolean' },
        rule: { type: 'string', multiple: true },
        unclear: { type: 'boolean' },
        exclude: { type: 'string', multiple: true },
        format: { type: 'string', default: 'text' },
        python: { type: 'string', default: process.platform === 'win32' ? 'python' : 'python3' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    });
  } catch (error) {
    stderr.write(`${error.message}\n\n${HELP}`);
    return 2;
  }
  const { values: options, positionals } = parsed;
  if (options.help) {
    stdout.write(HELP);
    return 0;
  }
  if (options.version) {
    stdout.write(`${require('../package.json').version}\n`);
    return 0;
  }
  try {
    if (!['text', 'json', 'github'].includes(options.format)) throw new UsageError(`unknown format: ${options.format}`);
    const root = fs.realpathSync(cwd);
    const known = [...RULES, ...STRICT_RULES];
    const unknown = (options.rule ?? []).find((rule) => !known.includes(rule));
    if (unknown !== undefined) throw new UsageError(`no such rule: ${unknown}. The rules are ${known.join(', ')}.`);
    const wanted = new Set(options.rule ?? (options.all ? known : RULES));
    const wants = (rule) => wanted.has(rule);
    const { files, setupFiles } = chooseFiles(root, positionals, options);
    const request = { root, coupling: COUPLING_RULES.some(wants) };
    const parts = [];
    const only = (pattern) => ({ files: files.filter((file) => pattern.test(file)), setupFiles: wants('live-database') ? setupFiles.filter((file) => pattern.test(file)) : [] });
    const js = only(JS_FILE);
    const py = only(PY_FILE);
    const assertions = ASSERTION_RULES.some(wants);
    if (js.files.length && assertions) parts.push(auditJavaScript({ ...request, ts: require('typescript'), files: js.files }));
    if (js.files.length || js.setupFiles.length) parts.push(auditPatterns({ ts: require('typescript'), root, ...js, wants }));
    if (py.files.length || py.setupFiles.length) parts.push(auditPython(options.python, { ...request, assertions, ...py }));

    const { kept, allowed, notes } = applyAllowances(root, parts.flatMap((part) => part.findings).filter((finding) => wants(finding.category)));
    kept.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || (a.category < b.category ? -1 : 1)));
    const result = {
      files: files.length,
      findings: kept.filter((f) => !f.unclear).map((f) => ({ rule: f.category, file: f.file, line: f.line, severity: f.severity, message: f.description })),
      unclear: kept.filter((f) => f.unclear).map((f) => ({ file: f.file, line: f.line, why: f.unclear })),
      allowed: allowed.length,
      notes,
      // A file both halves could not read is one problem.
      problems: [...new Map(parts.flatMap((part) => part.problems).map((problem) => [problem.file, problem])).values()],
    };
    if (options.format === 'json') stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else stdout.write(options.format === 'github' ? printGithub(root, result, options) : printText(result, options));
    if (result.problems.length) return 2;
    return result.findings.length ? 1 : 0;
  } catch (error) {
    stderr.write(`catch-bad-tests: ${error instanceof UsageError ? error.message : error.stack}\n`);
    return 2;
  }
}

module.exports = { main, RULES, STRICT_RULES };
