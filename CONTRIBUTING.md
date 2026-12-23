# Contributing

Thank you for looking. The most useful reports are small:

- **A false alarm:** the shortest test that is reported and should not be.
- **A miss:** the shortest test that can never fail and is not reported.

## Work on it

```sh
npm ci
npm test          # needs python3 on the path
npm run check     # the checker on its own tests
```

`src/javascript.cjs` audits JavaScript and TypeScript, `src/python_audit.py` audits Python, and `src/cli.cjs` picks the files and prints. There is no build step.

Every change to a rule needs a sample in `test/` that fails without it. For a false alarm, add the look-alike that should still be reported next to it.

What we hold to:

- The code being audited is never run or imported.
- When a test cannot be judged, say so. Do not guess in either direction.
- No network, no model, and no dependency other than `typescript`.

A new rule has to be about whether a test *can* fail. Style, naming and structure belong in a linter.

By opening a pull request you agree that your contribution is licensed under the Apache License 2.0, as section 5 of the license says.

We are a small team and read issues about once a week.
