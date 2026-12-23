# Rules

A test is only worth its running time if some change to the code would turn it red. Each rule names one way a test ends up unable to do that.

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

## source-text (with `--coupling`)

The test opens a source file and matches on its text.

```ts
expect(readFileSync('src/server.ts', 'utf8')).toMatch(/rateLimit\(/);
```

It turns red when someone renames a variable, and stays green when the limit is set to a million. Call the code and check what it does. Reading fixtures, generated output and files the test wrote itself is not reported.

## private-access (with `--coupling`)

The test calls a private member through a cast (`(cart as any).sumLines()`), a string key (`cart['sumLines']()`), or an underscore name in Python. The test now depends on how the class is built. Go through the public method that uses it.
