# Contributing

Thank you for looking. The most useful reports are small:

- **A false alarm:** the shortest test that is reported and should not be.
- **A miss:** the shortest bad test that a rule should have caught.

## Work on it

```sh
npm ci
npm test          # needs python3 on the path
npm run check     # the checker on its own tests
```

`src/javascript.cjs` and `src/python_audit.py` follow assertions and mocks through a project. `src/patterns.cjs` and `src/python_patterns.py` hold the rules one file settles by itself, and have to agree with each other. `src/cli.cjs` picks the files and prints. There is no build step.

Every change to a rule needs a sample in `test/` that fails without it. For a false alarm, add the look-alike that should still be reported next to it.

What we hold to:

- The code being audited is never run or imported.
- When a test cannot be judged, say so. Do not guess in either direction.
- No network, no model, and no dependency other than `typescript`.

A new rule has to be about a test that can't fail, fails for no reason, or does harm. Style, naming and structure belong in a linter.

By opening a pull request you agree that your contribution is licensed under the MIT License, like the rest of the project.

We are a small team and read issues about once a week.
