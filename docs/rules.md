# Rules

A test is worth its running time if a change that breaks the code turns it red, and nothing else does. The first three rules find tests that never turn red. The next two find browser tests that turn red by themselves. `live-database` is about what a test can do to your data. The last three are off by default.

## zero-assertion

No assertion runs. The test passes unless something throws.

```python
def test_applies_the_discount():
    apply_discount(order, "SPRING")
```

Check what the call was for:

```python
def test_applies_the_discount():
    apply_discount(order, "SPRING")
    assert order.total == 90
```

An assertion counts only if it can run. One inside a function that the test never calls does not, and neither does one inside a mock's implementation: if the code never calls the mock, the test passes without reaching it. A bare `expect(x)` with no matcher is not an assertion.

In Python the message is more exact when it can be: the test is empty, or it creates an `AssertionError` and never raises it.

If the point is that nothing throws, say so in the test's name ("does not throw on an empty list") and it is no longer reported. Better, say it in code: `expect(() => sum([])).not.toThrow()`.

## placeholder-assertion

The assertion compares a literal with itself.

```ts
expect(true).toBe(true);
```

Usually it was put there to get past a rule that every test needs an assertion. Replace it with one about the code, or delete the test. When the same test also has real assertions, this is a warning.

## mock-echo

Every assertion checks a value that the test itself told a mock to return.

```ts
http.get.mockResolvedValue(user);
expect(await client.loadUser('u1')).toEqual(user);
```

`loadUser` could ignore the id, call the wrong address or skip a field, and this stays green. Check what was sent, or what the code did to the reply:

```ts
http.get.mockResolvedValue({ id: 'u1', full_name: 'Ada' });
expect(await client.loadUser('u1')).toEqual({ id: 'u1', name: 'Ada' });
expect(http.get).toHaveBeenCalledWith('/users/u1');
```

One assertion about something else is enough to clear the test.

## fixed-wait

A browser test sleeps for a set time.

```ts
await page.getByRole('button', { name: 'Save' }).click();
await page.waitForTimeout(2000);
expect(await page.getByText('Saved').isVisible()).toBe(true);
```

On a slow machine two seconds is not enough, and on a fast one it is two seconds lost. Wait for what the test needs:

```ts
await page.getByRole('button', { name: 'Save' }).click();
await expect(page.getByText('Saved')).toBeVisible();
```

`cy.wait(500)`, `browser.pause(500)`, `time.sleep(2)` and an awaited `setTimeout` are the same thing. A wait inside a loop, `toPass` or `poll` is polling, and is not reported. Neither is a wait in a test with no browser.

If there is nothing to wait for, as with an animation, allow it and say so.

## layout-selector

A browser test finds an element by where it sits.

```ts
await page.locator('main > div > div > button:nth-child(2)').click();
```

Someone adds a button, and the test fails, or worse, clicks the wrong one. Use what the element is to a person, or a test id:

```ts
await page.getByRole('button', { name: 'Delete' }).click();
await page.getByTestId('delete').click();
```

Reported are `:nth-child` and `:nth-of-type`, a position in an XPath or one of four steps or more, chains of bare `div` and `span` parents, and class names a build generates, like `.css-1q2w3e4`. An ordinary class name is not.

## live-database

The test could read or change real data. Two things count:

```ts
import 'dotenv/config';                     // loads .env
import { Client } from 'pg';
```

`.env` holds the settings for everyday work. The day someone puts a real database there to look into a problem, the next test run cleans it out. `['.env.test', '.env']` has the same trouble: whatever is missing from the first comes from the second. Load `.env.test` only, or stop when the database is not a test one, which also settles the finding:

```ts
if (!process.env.DATABASE_URL?.includes('test')) throw new Error('Not a test database');
```

The other is an address on another machine, written into the test and connected to. Local addresses, container names, example domains and databases with "test" in their name are fine. The message names the host and never the password.

This rule also reads the files that set tests up, such as `conftest.py`, `vitest.setup.ts` and `playwright.config.ts`.

## mocked-integration (with `--all`)

A test under `integration/` or `e2e/`, with `.integration.` or `.e2e.` in its name, or marked `pytest.mark.integration`, replaces a part of the project.

```ts
// checkout.integration.test.ts
vi.mock('../src/orders');
```

An integration test is there to show that the parts fit together, and this one has taken a part out. Mocking other people's services is not reported, and neither are mocks of loggers, config and the like, or ones that keep the original and change one piece. In Python, `patch` and `monkeypatch.setattr` count when they name the target as text.

## source-text (with `--all`)

The test opens a source file and matches on its text.

```ts
expect(readFileSync('src/server.ts', 'utf8')).toMatch(/rateLimit\(/);
```

It turns red when someone renames a variable, and stays green when the limit is set to a million. Call the code and check what it does. Reading fixtures, generated output and files the test wrote itself is not reported.

## private-access (with `--all`)

The test calls a private member through a cast (`(cart as any).sumLines()`), a string key (`cart['sumLines']()`), or an underscore name in Python. The test now depends on how the class is built. Go through the public method that uses it.
