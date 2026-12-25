# catch-bad-tests

Finds tests that can't fail, tests that fail for no reason, and tests that could touch real data. For JavaScript, TypeScript and Python.

```ts
it('saves the order', async () => {
  await service.save(order);
  expect(true).toBe(true);
});

it('loads the user', async () => {
  http.get.mockResolvedValue(user);
  expect(await client.loadUser('u1')).toEqual(user);
});
```

Both tests are green. Both stay green if you delete the logic they are named for. Coverage counts them, reviewers skim past them, and coding agents write a lot of them. `catch-bad-tests` points at them:

```
$ npx catch-bad-tests
order.test.ts:3  placeholder-assertion
  This assertion compares a literal with itself, so it passes whatever the code does. Assert observable behaviour instead.

user.test.ts:3  mock-echo
  Every assertion checks a value this test mocked. Nothing about the request, the arguments or the mapping is checked, so code that ignores its input still passes.

2 test files: 2 findings
```

It reads your tests as syntax trees. It never runs or imports them, calls no model, and sends nothing anywhere.

## Use it

```sh
npx catch-bad-tests                    # every test file in this folder
npx catch-bad-tests src/billing        # one folder or file
npx catch-bad-tests --changed          # only tests this branch touched
```

It needs Node 20 or later, and Python 3.8 or later if you have Python tests. There is nothing to configure. It finds tests by the usual names (`cart.test.ts`, `cart_spec.js`, `cart.cy.js`, `test_cart.py`) and folders (`test`, `tests`, `spec`, `__tests__`).

`--changed` is the easiest way to start on an existing project: old tests stay as they are, and new ones have to be able to fail.

### In GitHub Actions

```yaml
on: pull_request
permissions:
  contents: read
jobs:
  tests-can-fail:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0          # --changed needs the history
      - run: npx catch-bad-tests@0.1.0 --changed origin/${{ github.base_ref }} --format github
```

### With a coding agent

Add one line to the instructions your agent reads:

> After you write or change tests, run `npx catch-bad-tests --changed` and fix what it finds.

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Nothing found |
| 1 | At least one finding |
| 2 | Something could not be read or parsed, or there were no tests to look at, so the result is not complete |

## What it reports

**Tests that can't fail**

| Rule | The test… |
| --- | --- |
| `zero-assertion` | runs no assertion, so it passes unless something throws |
| `placeholder-assertion` | compares a literal with itself: `expect(true).toBe(true)`, `assert 1 == 1` |
| `mock-echo` | only checks that a value it told a mock to return came back |

**Browser tests that fail for no reason** (Playwright, Cypress, Puppeteer, Selenium, WebdriverIO)

| Rule | The test… |
| --- | --- |
| `fixed-wait` | sleeps and hopes the page is ready: `page.waitForTimeout(2000)` |
| `layout-selector` | finds an element by its place in the page: `div:nth-child(3)`, `//table/tbody/tr[2]` |

**Tests that could touch real data**

| Rule | The test, or its setup file… |
| --- | --- |
| `live-database` | loads your everyday `.env` and then uses a database, or connects to a database elsewhere by its address |

Three more rules are off by default, because plenty of good projects do these things on purpose. `--all` turns them on, and `--rule <name>` picks any rule alone:

| Rule | The test… |
| --- | --- |
| `mocked-integration` | is an integration test by its name, and mocks the project's own code |
| `source-text` | reads a source file as text and matches on it, so it breaks on refactors and misses real bugs |
| `private-access` | calls a private member through a cast or a string key |

[docs/rules.md](docs/rules.md) shows each rule with a way to fix it.

### When it cannot tell, it says so

An assertion is often somewhere else: in a helper, a page object, a fixture, a base class. `catch-bad-tests` follows those through your own files. When the trail leaves your code, or the test says its point is that nothing throws, it does not guess. The test is counted as "not judged", and `--unclear` lists each one with the reason.

### Allow one

Give the rule and a reason, on the line, the line above, or anywhere in the test:

```ts
// catch-bad-tests: allow zero-assertion -- importing without a crash is the whole test
```

`allow-file` covers the file. An allowance without a reason does nothing, and the output says so.

## How well it works

**The first three rules.** We ran them over the test suites of 21 public projects, 6,235 test files, in December 2026.

| | Test files | Findings | Not judged |
| --- | --- | --- | --- |
| JavaScript and TypeScript, 5 projects | 3,376 | 5 | 7 |
| Python, 16 projects | 2,859 | 506 | 711 |

We read samples of the findings, not all of them. Most Python ones are tests that call something and check nothing. That is often deliberate, as in "this input is accepted". The rule still reports them, because such a test cannot tell a right answer from a wrong one. If your project does this on purpose, start with `--changed`.

**The other default rules, and `mocked-integration`.** We ran these over 20 public projects, 34,981 test files, in the same month. The projects are partly the same.

| `fixed-wait` | `layout-selector` | `live-database` | `mocked-integration` (off by default) |
| --- | --- | --- | --- |
| 197 | 74 | 0 | 219 |

None of these projects set off `live-database`, which is what we would expect of well-kept ones. The rules only speak up when the file itself shows the problem, so they will miss some. A wait that polls in a loop is left alone, and so is a test that stops unless its database is a test one. In a sample of about 40 that we read, each did what the rule says. Whether that is a mistake is your call: a few of the waits are for an animation, and most of the mocks stand in for a licence check or an audit log.

What it cannot do:

- It does not know whether an assertion is a *good* one. `expect(result).toBeDefined()` passes this check. Mutation testing answers that question, at a much higher cost.
- `live-database` reads your tests, not your settings. It cannot see where `DATABASE_URL` points.
- `mock-echo` is the most opinionated rule. A thin wrapper whose only job is to hand a value on will trip it.
- Large TypeScript projects take a while when helpers live in other files, because their types have to be loaded. A project with 2,664 test files took 73 seconds. `--changed` takes a few.
- Jest, Vitest, Mocha, `node:test`, Playwright, Cypress, AVA, tap, pytest and unittest are covered. A runner with its own vocabulary may not be.

## Where it comes from

[Kanaeru Labs](https://kanaeru.ai) builds software with coding agents. This started as one of the checks an agent's tests have to pass before a person reviews them.

## Contributing

False alarms are the most useful thing you can report: open an issue with the smallest test that shows it. See [CONTRIBUTING.md](CONTRIBUTING.md). For security problems, see [SECURITY.md](SECURITY.md).

[MIT](LICENSE).
