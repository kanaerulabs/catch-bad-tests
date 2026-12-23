# can-it-fail

Finds tests that pass whatever the code does. For JavaScript, TypeScript and Python.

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

Both tests are green. Both stay green if you delete the logic they are named for. Coverage counts them, reviewers skim past them, and coding agents write a lot of them. `can-it-fail` points at them:

```
$ npx can-it-fail
order.test.ts:3  placeholder-assertion
  This assertion compares a literal with itself, so it passes whatever the code does. Assert observable behaviour instead.

user.test.ts:3  mock-echo
  Every assertion checks a value this test mocked. Nothing about the request, the arguments or the mapping is checked, so code that ignores its input still passes.

2 test files: 2 findings
```

It reads your tests as syntax trees. It never runs or imports them, calls no model, and sends nothing anywhere.

## Use it

```sh
npx can-it-fail                    # every test file in this folder
npx can-it-fail src/billing        # one folder or file
npx can-it-fail --changed          # only tests this branch touched
```

It needs Node 20 or later, and Python 3.8 or later if you have Python tests. There is nothing to configure.

`--changed` is the easiest way to start on an existing project: old tests stay as they are, and new ones have to be able to fail.

### In GitHub Actions

```yaml
- uses: actions/checkout@v7
  with:
    fetch-depth: 0          # --changed needs the history
- run: npx can-it-fail@0.1.0 --changed origin/${{ github.base_ref }} --format github
```

### With a coding agent

Add one line to the instructions your agent reads:

> After you write or change tests, run `npx can-it-fail --changed` and fix what it finds.

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Nothing found |
| 1 | At least one finding |
| 2 | Something could not be read or parsed, so the result is not complete |

## What it reports

| Rule | The test… |
| --- | --- |
| `zero-assertion` | runs no assertion, so it passes unless something throws |
| `placeholder-assertion` | compares a literal with itself: `expect(true).toBe(true)`, `assert 1 == 1` |
| `mock-echo` | only checks that a value it told a mock to return came back |

Two more rules are off by default, because plenty of good projects do these things on purpose. `--coupling` turns them on:

| Rule | The test… |
| --- | --- |
| `source-text` | reads a source file as text and matches on it, so it breaks on refactors and misses real bugs |
| `private-access` | calls a private member through a cast or a string key |

[docs/rules.md](docs/rules.md) shows each rule with a way to fix it.

### When it cannot tell, it says so

An assertion is often somewhere else: in a helper, a page object, a fixture, a base class. `can-it-fail` follows those through your own files. When the trail leaves your code, or the test says its point is that nothing throws, it does not guess. The test is counted as "not judged", and `--unclear` lists each one with the reason.

### Allow one

Give the rule and a reason, on the line, the line above, or anywhere in the test:

```ts
// can-it-fail: allow zero-assertion -- importing without a crash is the whole test
```

`allow-file` covers the file. An allowance without a reason does nothing, and the output says so.

## How well it works

We ran version 0.1.0 over the test suites of 21 public projects, 6,208 test files, in December 2026.

| | Test files | Findings | Not judged |
| --- | --- | --- | --- |
| JavaScript and TypeScript, 5 projects | 3,352 | 5 | 7 |
| Python, 16 projects | 2,856 | 528 | 716 |

We read samples of the findings, not all of them. Most Python ones are tests that call something and check nothing. That is often deliberate, as in "this input is accepted". The rule still reports them, because such a test cannot tell a right answer from a wrong one. If your project does this on purpose, start with `--changed`.

What it cannot do:

- It does not know whether an assertion is a *good* one. `expect(result).toBeDefined()` passes this check. Mutation testing answers that question, at a much higher cost.
- `mock-echo` is the most opinionated rule. A thin wrapper whose only job is to hand a value on will trip it.
- Large TypeScript projects take a while when helpers live in other files, because their types have to be loaded. The largest project above, with 2,664 test files, took 73 seconds. `--changed` takes a few.
- Jest, Vitest, Mocha, `node:test`, Playwright, Cypress, AVA, tap, pytest and unittest are covered. A runner with its own vocabulary may not be.

## Where it comes from

[Kanaeru Labs](https://kanaeru.ai) builds software with coding agents. This started as one of the checks an agent's tests have to pass before a person reviews them.

## Contributing

False alarms are the most useful thing you can report: open an issue with the smallest test that shows it. See [CONTRIBUTING.md](CONTRIBUTING.md). For security problems, see [SECURITY.md](SECURITY.md).

[Apache License 2.0](LICENSE).
