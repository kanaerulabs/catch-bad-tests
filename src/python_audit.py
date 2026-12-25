"""Audits Python tests on the standard library's `ast`.

Run by cli.cjs with `{"root", "files", "setupFiles", "assertions", "coupling"}` on stdin; prints `{"findings": [...], "problems": [...]}` in the same shape as
auditJavaScript. javascript.cjs is the JavaScript half and explains
why both read syntax trees. Needs Python 3.8 or later and nothing else.
"""

import ast
import json
import os
import re
import sys
import threading

# cli.cjs starts Python with -I, which leaves this folder off the path.
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from python_patterns import audit_patterns  # noqa: E402

CODE_FILE = re.compile(r"\.(?:tsx?|jsx?|mjs|cjs|py)$")
FIXTURE_PATH = re.compile(r"(?:^|[\\/])(?:fixtures?|__fixtures__|testdata|test-data)[\\/]")


class AuditError(Exception):
    """One file could not be audited, so nothing may be said about it."""


# ── Python ───────────────────────────────────────────────────

ASSERT_RAISERS = {"raises", "warns", "fail", "deprecated_call"}  # pytest.*
# The convention for a helper that asserts, anywhere in its name:
# `assert_valid`, `run_and_expect_error`. Used for a callee whose body this
# project does not define.
ASSERTING_NAME = re.compile(r"(?:^|_)(?:assert|expect)(?:s|ed|ions?)?(?:_|$)|^assert|(?:^|[a-z])(?:Assert|Expect)(?![a-z])")
# A callee named like a check whose body cannot be found may assert.
MAY_CHECK = re.compile(r"^_?(?:verify|check|ensure|should|must|validate|require|compare|match|run_test|do_test|eq_|ok_)")
# Starting another program and requiring it to succeed.
RUNS_PROGRAM = re.compile(r"^(?:check_call|check_output|run|runpytest\w*|run_pytest|invoke)$")
# A test that says its point is that nothing raises.
NO_THROW = re.compile(
    r"(?:\b(?:not|never|without|no|doesnt|dont)|n[’']t)[\W_][^.]{0,40}?(?:raise|throw|crash|err(?:or)?|fail|except|warn|block|hang|deadlock)"
    r"|\bnothing happens\b|\bdoes nothing\b|\bsurvives?\b|\bno-?op\b|\bsmoke\b|\b(?:is |be )?(?:safe|harmless|idempotent)\b", re.I)
# Browser waits that fail the test when what they wait for never comes.
WAITS_FOR = re.compile(r"^wait_for(?!_timeout$)(?:_|$)")
CALL_RECORDS = {"call_args", "call_args_list", "calls", "mock_calls", "method_calls", "call_count", "called", "request", "requests"}
MOCK_RETURN_KWARGS = {"return_value"}
# `side_effect=fn` / `x.side_effect = fn`: fn runs only if the double is called.
MOCK_IMPL_KWARGS = {"side_effect"}


# Python's name scopes. A class body is one only for code directly in it.
SCOPES = (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef,
          ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)


def is_test_def(node):
    """A function pytest or unittest would collect. `collectable` is set by
    audit_py: a nested `def test_…` and a fixture named `test_client` are not
    tests."""
    return isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and getattr(node, "collectable", False)


def mark_tests(tree):
    def visit(body):
        for node in body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                decorators = [dotted(d.func if isinstance(d, ast.Call) else d)[-1:] for d in node.decorator_list]
                node.collectable = node.name.startswith("test") and not any(d in (["fixture"], ["yield_fixture"]) for d in decorators)
            elif isinstance(node, ast.ClassDef):
                visit(node.body)
            elif isinstance(node, (ast.If, ast.Try, ast.With)):
                visit(node.body)
                visit(getattr(node, "orelse", []))
    visit(tree.body)


def dotted(node):
    """`a.b.c` → ['a', 'b', 'c']; [] for anything that is not a name chain."""
    parts = []
    while isinstance(node, ast.Attribute):
        parts.insert(0, node.attr)
        node = node.value
    if isinstance(node, ast.Call):
        return dotted(node.func) + parts
    if isinstance(node, ast.Name):
        return [node.id] + parts
    return parts


def canonical(node):
    return ast.dump(node, annotate_fields=False, include_attributes=False)


def is_echo_literal(node):
    """A non-empty dict, sequence or string: see isEchoLiteral in audit-js.cjs."""
    if isinstance(node, ast.Dict):
        return bool(node.keys)
    if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
        return bool(node.elts)
    return isinstance(node, ast.Constant) and isinstance(node.value, (str, bytes)) and len(node.value) > 0


def audit_py(rel, text, project, coupling=False, helpers_only=False):
    try:
        tree = ast.parse(text, filename=rel)
    except SyntaxError as error:
        raise AuditError("cannot parse %s:%s: %s" % (rel, error.lineno, error.msg))
    mark_tests(tree)
    parents = {}
    for node in ast.walk(tree):
        for child in ast.iter_child_nodes(node):
            parents[child] = node

    def enclosing(node, predicate):
        p = parents.get(node)
        while p is not None and not predicate(p):
            p = parents.get(p)
        return p

    # ── Bindings ──────────────────────────────────────────────
    # Every name resolves to the scope that binds it where it is used —
    # Python's own rule: the enclosing function, lambda and comprehension
    # scopes outward to the module, a class body only for code directly in
    # it, `global` redirected to the module. Keyed by name file-wide, one
    # class's asserting `verify` vouched for another's empty one; every
    # wrong match hid a finding or invented one.
    scopes = {}

    def binding_scope(node):
        if node not in scopes:
            scopes[node] = enclosing(node, lambda p: isinstance(p, SCOPES))
        return scopes[node]

    declared_global = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Global):
            declared_global.setdefault(binding_scope(node), set()).update(node.names)

    table = {}  # scope -> name -> [(binding node, assigned value or None)]

    def bind(scope, name, node, value=None):
        if name in declared_global.get(scope, ()):
            scope = tree
        table.setdefault(scope, {}).setdefault(name, []).append((node, value))

    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            bind(binding_scope(node), node.name, node)
        elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            parent, value = parents.get(node), None
            if isinstance(parent, ast.Assign) and node in parent.targets:
                value = parent.value
            elif isinstance(parent, ast.AnnAssign) and parent.target is node:
                value = parent.value
            bind(binding_scope(node), node.id, node, value)
        elif isinstance(node, ast.arg):
            bind(binding_scope(node), node.arg, node)
        elif isinstance(node, ast.alias):
            bind(binding_scope(node), (node.asname or node.name).split(".")[0], node)

    def resolve(name_node):
        """The scope binding this Name where it is read; None when nothing in
        the file binds it (a builtin, or a name injected from outside)."""
        scope, innermost = binding_scope(name_node), True
        while scope is not None:
            if (innermost or not isinstance(scope, ast.ClassDef)) and name_node.id in table.get(scope, {}):
                return scope
            scope, innermost = binding_scope(scope), False
        return None

    def bindings_of(name_node):
        scope = resolve(name_node)
        return table[scope][name_node.id] if scope is not None else []

    def identity(name_node):
        """What a Name refers to, comparable across uses."""
        scope = resolve(name_node)
        return (id(scope), name_node.id) if scope is not None else ("global", name_node.id)

    def fn_of(binding):
        node, value = binding
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and not is_test_def(node):
            return node
        return value if isinstance(value, ast.Lambda) else None

    resolving_functions = set()

    def functions_of(expr, seen=None):
        """Concrete same-file bodies through the shared structural bindings.
        Imports and unknown receivers supply no body; alias/factory cycles stop."""
        seen = set() if seen is None else seen
        if id(expr) in seen or id(expr) in resolving_functions:
            return []
        seen.add(id(expr))
        resolving_functions.add(id(expr))
        try:
            found = [expr] if isinstance(expr, ast.Lambda) else []
            if isinstance(expr, ast.Name):
                found += [fn for binding in bindings_of(expr) if (fn := fn_of(binding)) is not None]
            elif isinstance(expr, ast.Attribute) and isinstance(expr.value, ast.Name):
                cls = owner_class(expr.value)
                if cls is not None:
                    found += class_members(cls, expr.attr)
            for value in bound_values(expr):
                found += functions_of(value, set(seen))
            if isinstance(expr, ast.Call):
                for value in returned(expr, set(seen)):
                    found += functions_of(value, set(seen))
            return list(dict.fromkeys(found))
        finally:
            resolving_functions.remove(id(expr))

    def class_members(cls, name, seen=None):
        """Methods named `name` on an in-file class or its in-file bases."""
        seen = seen or set()
        if id(cls) in seen:
            return []
        seen.add(id(cls))
        found = [fn for fn in cls.body if isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)) and fn.name == name]
        for statement in cls.body:
            # `check = staticmethod(module_level_check)`
            if isinstance(statement, ast.Assign) and any(isinstance(t, ast.Name) and t.id == name for t in statement.targets):
                value = statement.value
                if isinstance(value, ast.Call) and dotted(value.func) in (["staticmethod"], ["classmethod"]) and value.args:
                    value = value.args[0]
                if isinstance(value, ast.Name) and value.id == name:  # the module's own, not this attribute
                    found += [fn for binding in table.get(tree, {}).get(name, ()) if (fn := fn_of(binding)) is not None]
                else:
                    found += functions_of(value)
        for base in cls.bases:
            if isinstance(base, ast.Name):
                for node, _ in bindings_of(base):
                    if isinstance(node, ast.ClassDef):
                        found += class_members(node, name, seen)
        return found

    def callees(call):
        """Resolve same-file function identities through their bound values."""
        return functions_of(call.func)

    classes = [n for n in ast.walk(tree) if isinstance(n, ast.ClassDef)]

    def subclasses(cls):
        """In-file classes deriving from `cls`, transitively."""
        found, frontier = [], [cls]
        while frontier:
            parent = frontier.pop()
            for sub in classes:
                if sub not in found and any(
                    isinstance(b, ast.Name) and any(node is parent for node, _ in bindings_of(b)) for b in sub.bases
                ):
                    found.append(sub)
                    frontier.append(sub)
        return found

    reached, bodies = {}, {}

    def may_run(call):
        """callees, or — for `self.check()` that the enclosing class leaves to
        a subclass (a template method) — dynamic dispatch to that method on
        the class's in-file subclasses. Any other receiver this file cannot
        resolve (an injected or imported object) reaches nothing: sharing a
        method name with an unrelated class is not a binding. Only assertion
        counting reads this; a read-helper match through dispatch could
        invent a finding."""
        if call not in reached:
            reached[call] = reach(call)
        return reached[call]

    def reach(call):
        exact = callees(call)
        func = call.func
        if exact or not (isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name) and func.value.id in ("self", "cls")):
            return exact
        method = enclosing(call, lambda p: isinstance(p, (ast.FunctionDef, ast.AsyncFunctionDef)) and isinstance(parents.get(p), ast.ClassDef))
        if method is None:
            return []
        return [fn for sub in subclasses(parents[method]) for fn in sub.body if isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)) and fn.name == func.attr]

    helper_defs = [n for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and not is_test_def(n)]
    helper_defs += [n for n in ast.walk(tree) if isinstance(n, ast.Lambda)]
    tests = [n for n in ast.walk(tree) if is_test_def(n)]

    def direct_assertion(node):
        if isinstance(node, ast.Assert):
            return True
        if isinstance(node, ast.Raise) and node.exc is not None:
            names = dotted(node.exc.func if isinstance(node.exc, ast.Call) else node.exc)
            return bool(names) and names[-1] == "AssertionError"
        if isinstance(node, ast.Call):
            # Playwright: `expect(page).to_have_title(...)` — the matcher call
            # is the assertion; `expect(page)` alone checks nothing.
            func = node.func
            if isinstance(func, ast.Attribute) and re.match(r"^(not_)?to_", func.attr) \
                    and isinstance(func.value, ast.Call) and dotted(func.value.func)[-1:] == ["expect"]:
                return True
            names = dotted(node.func)
            if not names:
                return False
            last = names[-1]
            # self.assertEqual, mock.assert_called_once_with, assert_frame_equal
            if last.startswith("assert"):
                return True
            if ASSERTING_NAME.search(last) and not callees(node):
                return True
            if len(names) >= 2 and names[-2] == "pytest" and last in ASSERT_RAISERS:
                return True
            if names == ["self", "fail"]:
                return True
            if names[0] != "asyncio" and len(names) > 1 and not callees(node) and (WAITS_FOR.match(last) or last in ("until", "until_not")):
                return True
        return False

    asserting = set()

    def dead(node, scope):
        """A definition inside `scope` that can never run.

        A nested def, async def or class whose name nothing else in `scope`
        loads; a lambda standing alone as a statement or bound only to names
        nothing loads. Anything that escapes (passed to a call, returned,
        stored, referenced by name) may run, so its assertions still count.
        Only provably dead code is excluded.
        """
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            if node.decorator_list:
                return False  # handed to its decorator, which may register it
            names = {(id(binding_scope(node)), node.name)}
        elif isinstance(node, ast.Lambda):
            parent = parents.get(node)
            if isinstance(parent, ast.Expr):
                return True
            if not (isinstance(parent, ast.Assign) and parent.value is node
                    and all(isinstance(t, ast.Name) for t in parent.targets)):
                return False
            names = {(id(binding_scope(t)), t.id) for t in parent.targets}
        else:
            return False
        # A definition's references to itself (recursion) do not make it run.
        stack = [scope]
        while stack:
            n = stack.pop()
            if n is node:
                continue
            if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load) and identity(n) in names:
                return False
            stack.extend(ast.iter_child_nodes(n))
        return True

    def sink_use(node):
        """`Mock(side_effect=node)`, `patch(..., side_effect=node)` or
        `x.side_effect = node`: node becomes a double's behaviour."""
        parent = parents.get(node)
        if isinstance(parent, ast.keyword) and parent.arg in MOCK_IMPL_KWARGS and parent.value is node:
            return True
        return isinstance(parent, ast.Assign) and parent.value is node and any(
            isinstance(t, ast.Attribute) and t.attr in MOCK_IMPL_KWARGS for t in parent.targets)

    def mock_sink(node, scope):
        """A definition that runs only if the code under test calls a mock:
        a lambda handed straight to `side_effect`, or a nested def or lambda
        whose every load is. Its assertions prove nothing on their own — the
        test passes when the mock is never called."""
        if isinstance(node, ast.Lambda) and sink_use(node):
            return True
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            names = {(id(binding_scope(node)), node.name)}
        elif isinstance(node, ast.Lambda):
            parent = parents.get(node)
            if not (isinstance(parent, ast.Assign) and parent.value is node
                    and all(isinstance(t, ast.Name) for t in parent.targets)):
                return False
            names = {(id(binding_scope(t)), t.id) for t in parent.targets}
        else:
            return False
        uses = [n for n in ast.walk(scope) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load)
                and identity(n) in names and not any(a is node for a in ancestors(n))]
        return bool(uses) and all(sink_use(n) for n in uses)

    def ancestors(node):
        p = parents.get(node)
        while p is not None:
            yield p
            p = parents.get(p)

    def executable(fn):
        """Every node that can run when fn runs: its own body and the nested
        definitions that escape. Never a nested test, and never a nested
        definition that is made and then dropped (dead). The single
        reachability model: assertion counting and placeholder/mock-echo
        classification all read this."""
        if fn in bodies:
            return bodies[fn]
        out = bodies[fn] = []
        stack = list(ast.iter_child_nodes(fn))
        while stack:
            node = stack.pop()
            if is_test_def(node) or dead(node, fn) or mock_sink(node, fn):
                continue
            out.append(node)
            stack.extend(ast.iter_child_nodes(node))
        return out

    def hand_written(node, test):
        """`if i <= last: raise RuntimeError(...)` in the test's own body: a
        check spelled out. A raise in a stub the test defines is not one."""
        return is_test_def(test) and isinstance(node, ast.Raise) and node.exc is not None \
            and enclosing(node, lambda p: isinstance(p, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda))) is test \
            and isinstance(parents.get(node), ast.If)

    def assertions(fn):
        """Every assertion that can run when fn runs (executable), including
        calls to same-file asserting helpers."""
        found = []
        for node in executable(fn):
            if direct_assertion(node) or hand_written(node, fn):
                found.append(node)
            elif isinstance(node, ast.Call) and any(id(fn) in asserting for fn in may_run(node)):
                found.append(node)
        return found

    # Mocked values: `x.return_value = v`, `Mock(return_value=v)`,
    # `patch(..., return_value=v)`, scoped to the test, else the class, else
    # the module.
    mocks = []  # (names, literals, owner)

    def record(value, at):
        names = {identity(n) for n in ast.walk(value) if isinstance(n, ast.Name)}
        literals = {canonical(value)} if is_echo_literal(value) else set()
        owner = enclosing(at, lambda p: is_test_def(p) or isinstance(p, ast.ClassDef))
        mocks.append((names, literals, owner))

    for node in ast.walk(tree):
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Attribute) and target.attr == "return_value":
                    record(node.value, node)
        elif isinstance(node, ast.Call):
            for kw in node.keywords:
                if kw.arg in MOCK_RETURN_KWARGS:
                    record(kw.value, node)

    def visible(test):
        cls = enclosing(test, lambda p: isinstance(p, ast.ClassDef))
        names, literals = set(), set()
        for n, l, owner in mocks:
            if owner is test or owner is None or (isinstance(owner, ast.ClassDef) and owner is cls):
                names |= n
                literals |= l
        return names, literals

    findings = []
    seen = set()

    def add(category, node, description, scope, severity="error", unclear=None):
        key = (category, node.lineno)
        if key in seen:
            return
        seen.add(key)
        findings.append({
            "category": category, "file": rel, "line": node.lineno,
            "description": description, "severity": severity, "scope": scope, "unclear": unclear,
        })

    def scope_of(node):
        test = node if is_test_def(node) else enclosing(node, is_test_def)
        return [test.lineno, test.end_lineno] if test is not None else None

    def same_literal(a, b):
        return isinstance(a, ast.Constant) and isinstance(b, ast.Constant) and canonical(a) == canonical(b)

    # Source text read as code, directly or through the bindings it names.
    # Each candidate is a whole path, built the way audit-js.cjs builds one:
    # `/` and `+`, Path()/PurePath(), os.path.join and joinpath concatenate
    # their parts, so `Path(__file__).parent / 'fixtures' / 'sample.py'` is
    # fixtures/sample.py rather than a bare sample.py. A part with no literal
    # (__file__, .parent) contributes nothing; any other call is opaque and
    # contributes each argument's candidates and its receiver's.
    def concat_paths(parts, sep):
        acc = None
        for part in parts:
            if not part:
                continue
            acc = part if acc is None else [a + sep + b for a in acc for b in part][:64]
        return acc or []

    def path_literals(node, depth=0):
        if node is None or depth > 8:
            return []
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            return [node.value]
        # A path held in a binding, entry or attribute is evaluated like a
        # reader is: through `bound_values`, so every binding form the reader
        # audit follows reaches the path as well.
        if isinstance(node, (ast.Name, ast.Subscript)):
            return [c for v in bound_values(node) for c in path_literals(v, depth + 1)]
        if isinstance(node, ast.JoinedStr):
            return ["".join(v.value for v in node.values if isinstance(v, ast.Constant))]
        if isinstance(node, ast.BinOp) and isinstance(node.op, (ast.Div, ast.Add)):
            sep = "/" if isinstance(node.op, ast.Div) else ""
            return concat_paths([path_literals(node.left, depth + 1), path_literals(node.right, depth + 1)], sep)
        if isinstance(node, ast.Call):
            values = bound_values(node)
            if values:
                return [c for v in values for c in path_literals(v, depth + 1)]
            args = [path_literals(a, depth + 1) for a in node.args]
            name = dotted(node.func)
            if name[-1:] in (["Path"], ["PurePath"]) or name[-2:] == ["path", "join"]:
                return concat_paths(args, "/")
            if name[-1:] == ["joinpath"] and isinstance(node.func, ast.Attribute):
                return concat_paths([path_literals(node.func.value, depth + 1)] + args, "/")
            out = [c for a in args for c in a]
            if isinstance(node.func, ast.Attribute):
                out += path_literals(node.func.value, depth + 1)
            return out
        if isinstance(node, ast.Attribute):
            values = bound_values(node)
            # `Path(__file__).parent`: an attribute of a built path.
            return [c for v in values for c in path_literals(v, depth + 1)] if values else path_literals(node.value, depth + 1)
        return []

    OPENER_MODULES = ("builtins", "io", "codecs")
    OPENERS = {(m, "open") for m in OPENER_MODULES}
    # Path's own readers called unbound on a path: `Path.read_text(p)`.
    PATH_READERS = {("pathlib.Path", m) for m in ("read_text", "read_bytes", "open")}

    def pick(bound):
        """Of the values a binding takes, a reader if any is one."""
        bound = [b for b in bound if b[0] or b[1]]
        readers = [b for b in bound if b in OPENERS or b in PATH_READERS]
        return (readers or bound or [("", None)])[0]

    def owner_class(name_node, seen=None):
        """The in-file class a receiver names: its own class for `self` or
        `cls` inside a method, or a class the name is bound to, directly or
        through another name (`R = Readers`)."""
        if name_node.id in ("self", "cls"):
            method = enclosing(name_node, lambda p: isinstance(p, (ast.FunctionDef, ast.AsyncFunctionDef)) and isinstance(parents.get(p), ast.ClassDef))
            return parents[method] if method is not None else None
        seen = seen if seen is not None else set()
        for node, value in bindings_of(name_node):
            if isinstance(node, ast.ClassDef):
                return node
            if isinstance(value, ast.Name) and id(node) not in seen:
                seen.add(id(node))
                cls = owner_class(value, seen)
                if cls is not None:
                    return cls
        return None

    def key_of(subscript):
        """The literal key a subscript selects; None when computed at run time."""
        k = subscript.slice
        if isinstance(k, ast.UnaryOp) and isinstance(k.op, ast.USub) and isinstance(k.operand, ast.Constant):
            k = ast.Constant(-k.operand.value) if isinstance(k.operand.value, int) else k
        if isinstance(k, ast.Constant) and isinstance(k.value, (str, int)) and not isinstance(k.value, bool):
            return k.value
        return None

    # `later['load'] = open`: entries written after the literal.
    subscript_writes = [(t, node.value) for node in ast.walk(tree) if isinstance(node, ast.Assign)
                        for t in node.targets if isinstance(t, ast.Subscript)]
    writing = set()  # subscript writes being evaluated: guards `d[k][k] = …`

    def entries(literal, key):
        """Values stored under `key` in an in-file dict, list or tuple literal:
        its own entry, and every `x[key] = …` whose receiver evaluates to it."""
        values = []
        if isinstance(literal, ast.Dict):
            for k, v in zip(literal.keys, literal.values):
                if k is None:
                    # `{**readers}`: the spread literal's entries.
                    spread = literal_of(v)
                    values += entries(spread, key) if spread is not None and spread is not literal else []
                elif isinstance(k, ast.Constant) and k.value == key:
                    values.append(v)
        elif isinstance(key, int) and -len(literal.elts) <= key < len(literal.elts) \
                and not any(isinstance(e, ast.Starred) for e in literal.elts):
            values.append(literal.elts[key])
        for target, value in subscript_writes:
            if id(target) in writing or key_of(target) != key:
                continue
            writing.add(id(target))
            try:
                if literal_of(target.value) is literal:
                    values.append(value)
            finally:
                writing.discard(id(target))
        return values

    def unpacked(name_node):
        """A name bound by unpacking (`load, _ = open, len`): the assigned
        value and the positions down to the name; None otherwise."""
        path, node = [], name_node
        while isinstance(parents.get(node), (ast.Tuple, ast.List)):
            outer = parents[node]
            if any(isinstance(e, ast.Starred) for e in outer.elts):
                return None
            path.append(outer.elts.index(node))
            node = outer
        assign = parents.get(node)
        if not path or not isinstance(assign, ast.Assign) or node not in assign.targets:
            return None
        return assign.value, path[::-1]

    def bound_value(binding, seen):
        """The expression a binding assigns, unpacking followed; None for an
        import, def, parameter, or anything else without one."""
        node, value = binding
        if value is None and isinstance(node, ast.Name):
            u = unpacked(node)
            if u is not None:
                value, path = u
                for index in path:
                    literal = literal_of(value, set(seen))
                    found = entries(literal, index) if literal is not None else []
                    if not found:
                        return None
                    value = found[0]
        return value

    def member_of(receiver, attr):
        """`receiver.attr` as a node, for `getattr(receiver, "attr")`."""
        node = ast.Attribute(value=receiver, attr=attr, ctx=ast.Load())
        parents[node] = parents.get(receiver)
        return node

    def dict_get(call):
        """`d.get("k")` as `d["k"]` when `d` is an in-file dict; None otherwise."""
        func = call.func
        if not (isinstance(func, ast.Attribute) and func.attr == "get" and call.args
                and isinstance(call.args[0], ast.Constant) and isinstance(literal_of(func.value), ast.Dict)):
            return None
        node = ast.Subscript(value=func.value, slice=call.args[0], ctx=ast.Load())
        parents[node] = call
        return node

    def returned(call, seen):
        """What the same-file functions a call reaches return."""
        values = []
        for fn in callees(call):
            if id(fn) in seen:
                continue
            seen.add(id(fn))
            if isinstance(fn, ast.Lambda):
                values.append(fn.body)
            else:
                values += [n.value for n in walk_own(fn) if isinstance(n, ast.Return) and n.value is not None]
        return values

    def literal_of(expr, seen=None):
        """The in-file dict, list or tuple literal an expression evaluates to,
        by the same steps `origin` follows; None when there is none."""
        seen = seen if seen is not None else set()
        if isinstance(expr, (ast.Dict, ast.List, ast.Tuple)):
            return expr
        candidates = []
        if isinstance(expr, ast.Name):
            bindings = bindings_of(expr)
            if bindings and id(bindings[-1][0]) not in seen:
                seen.add(id(bindings[-1][0]))
                candidates = [bound_value(bindings[-1], seen)]
        elif isinstance(expr, ast.Subscript):
            key = key_of(expr)
            outer = literal_of(expr.value, seen) if key is not None else None
            candidates = entries(outer, key) if outer is not None else []
        elif isinstance(expr, ast.Attribute) and isinstance(expr.value, ast.Name):
            cls = owner_class(expr.value)
            candidates = member_values(cls, expr.attr) if cls is not None else []
        elif isinstance(expr, ast.Call):
            entry = dict_get(expr)
            func = origin(expr.func, set(seen))
            if entry is not None:
                candidates = [entry]
            elif func == ("builtins", "getattr") and len(expr.args) >= 2 \
                    and isinstance(expr.args[1], ast.Constant) and isinstance(expr.args[1].value, str):
                candidates = [member_of(expr.args[0], expr.args[1].value)]
            else:
                candidates = returned(expr, seen)
        for value in candidates:
            if value is not None:
                literal = literal_of(value, set(seen))
                if literal is not None:
                    return literal
        return None

    def bound_values(expr):
        """The values a name, entry, class attribute, `d.get("k")` or
        `getattr(x, "k")` evaluates to, by the steps `literal_of` follows;
        empty when the value is not in the file."""
        if isinstance(expr, ast.Name):
            return [v for v in (bound_value(b, set()) for b in bindings_of(expr)) if v is not None]
        if isinstance(expr, ast.Subscript):
            key = key_of(expr)
            outer = literal_of(expr.value) if key is not None else None
            return entries(outer, key) if outer is not None else []
        if isinstance(expr, ast.Attribute) and isinstance(expr.value, ast.Name):
            cls = owner_class(expr.value)
            return member_values(cls, expr.attr) if cls is not None else []
        if isinstance(expr, ast.Call):
            if origin(expr.func) == ("functools", "partial") and expr.args:
                return [expr.args[0]]
            entry = dict_get(expr)
            if entry is not None:
                return [entry]
            if origin(expr.func) == ("builtins", "getattr") and len(expr.args) >= 2 \
                    and isinstance(expr.args[1], ast.Constant) and isinstance(expr.args[1].value, str):
                return [member_of(expr.args[0], expr.args[1].value)]
        return []

    def walk_own(fn):
        """Nodes of a function's own body, not of functions nested in it."""
        stack = list(ast.iter_child_nodes(fn))
        while stack:
            node = stack.pop()
            yield node
            if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)):
                stack.extend(ast.iter_child_nodes(node))

    def member_values(cls, attr, seen=None):
        """Values `attr` takes on an in-file class or its in-file bases:
        assigned in a class body, or through `self.attr = …` / `cls.attr = …`
        in any of its methods."""
        seen = seen if seen is not None else set()
        if id(cls) in seen:
            return []
        seen.add(id(cls))
        values = []
        for base in cls.bases:
            if isinstance(base, ast.Name):
                for node, _ in bindings_of(base):
                    if isinstance(node, ast.ClassDef):
                        values += member_values(node, attr, seen)
        for stmt in cls.body:
            if isinstance(stmt, ast.Assign) and any(isinstance(t, ast.Name) and t.id == attr for t in stmt.targets):
                values.append(stmt.value)
            elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name) and stmt.target.id == attr and stmt.value:
                values.append(stmt.value)
        for fn in cls.body:
            if not isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            for node in ast.walk(fn):
                if isinstance(node, ast.Assign) and any(
                    isinstance(t, ast.Attribute) and t.attr == attr and isinstance(t.value, ast.Name) and t.value.id in ("self", "cls")
                    for t in node.targets
                ):
                    values.append(node.value)
        return values

    def origin(expr, seen=None):
        """(module, name) an expression is bound to. One evaluator follows
        every binding form and their compositions: an import renaming (`from
        io import open as load`, `import io as streams` is ("io", None)),
        reassignment (`opener = io.open`, `again = opener`), unpacking (`load,
        _ = open, len`), a wrapper that returns what it is given
        (`partial(open)`), `getattr(x, "k")` as `x.k`, `d.get("k")` as
        `d["k"]`, a class attribute (inherited
        too, `self.reader = open`, through `R = Readers`), a same-file
        function's return value, an entry of an in-file dict, list or tuple
        literal by any literal key or index (`readers['nested']['grab']`,
        `listed[0]`, `later['load'] = …`, `{**readers}`), and attribute access on what those
        resolve to (`Path.read_text` is ("pathlib.Path", "read_text")). An
        unbound name is the builtin. Resolving each form to its own spelling
        lets the next composition skip the source-text audit, so
        each form is one step here rather than a case of its own. Beyond a
        syntax-tree audit: a key computed at run time, and a container filled
        by a call (`update`, `append`). Anything else is ("", its own name)."""
        seen = seen if seen is not None else set()
        if isinstance(expr, ast.Call):
            # A wrapper that returns what it is given: `partial(open, …)`,
            # `getattr(io, "open")`.
            wrapper = origin(expr.func, set(seen))
            if wrapper == ("functools", "partial") and expr.args:
                return origin(expr.args[0], set(seen))
            # `getattr(x, "load")` is `x.load`, whatever `x` is.
            if wrapper == ("builtins", "getattr") and len(expr.args) >= 2 \
                    and isinstance(expr.args[1], ast.Constant) and isinstance(expr.args[1].value, str):
                return origin(member_of(expr.args[0], expr.args[1].value), set(seen))
            # `readers.get("load")` on an in-file dict is `readers["load"]`.
            entry = dict_get(expr)
            if entry is not None:
                return origin(entry, set(seen))
            # A same-file function's call is what it returns.
            return pick([origin(v, set(seen)) for v in returned(expr, seen)])
        if isinstance(expr, ast.Subscript):
            # An entry of whatever in-file literal the receiver evaluates to,
            # by any literal key or index: `readers['load']`, `listed[0]`,
            # `readers['nested']['grab']`, `later['load'] = …`.
            key = key_of(expr)
            literal = literal_of(expr.value, set(seen)) if key is not None else None
            if literal is None:
                return ("", None)
            return pick([origin(v, set(seen)) for v in entries(literal, key)])
        if isinstance(expr, ast.Attribute) and isinstance(expr.value, ast.Name):
            # A member is a binding like a variable: `Readers.load`, and
            # `self.reader` set in any method, follow the in-file class.
            cls = owner_class(expr.value)
            if cls is not None:
                values = member_values(cls, expr.attr)
                values = [v for v in values if id(v) not in seen]  # `self.a = self.a.b`
                if values:
                    seen.update(id(v) for v in values)
                    return pick([origin(v, set(seen)) for v in values])
        if isinstance(expr, ast.Attribute):
            base = origin(expr.value, seen) if isinstance(expr.value, (ast.Name, ast.Attribute)) else ("", None)
            if base[0] and base[1] is None:
                return (base[0], expr.attr)
            if base[0] and base[1]:
                return ("%s.%s" % base, expr.attr)
            return ("", expr.attr)
        if not isinstance(expr, ast.Name):
            return ("", None)
        bindings = bindings_of(expr)
        if not bindings:
            # An unbound `io` or `codecs` is spelled as the module it names.
            return (expr.id, None) if expr.id in OPENER_MODULES[1:] else ("builtins", expr.id)
        node, value = bindings[-1]
        if id(node) in seen:
            return ("", expr.id)
        seen.add(id(node))
        if isinstance(node, ast.alias):
            parent = parents.get(node)
            if isinstance(parent, ast.ImportFrom):
                return (parent.module or "", node.name)
            return (node.name if node.asname else node.name.split(".")[0], None)
        value = bound_value((node, value), seen)
        if isinstance(value, (ast.Name, ast.Attribute, ast.Call, ast.Subscript)):
            return origin(value, seen)
        return ("", expr.id)

    grew = True
    while grew:
        grew = False
        for fn in helper_defs:
            if id(fn) not in asserting and assertions(fn):
                asserting.add(id(fn))
                grew = True

    def outside(call):
        """(module file, name) of a project function this call reaches in
        another file: an imported helper, a member of an imported module, or a
        method inherited from an imported class."""
        func = call.func
        if isinstance(func, ast.Name):
            for node, _ in bindings_of(func):
                if isinstance(node, ast.alias) and isinstance(parents.get(node), ast.ImportFrom):
                    yield project.module(rel, parents[node]), node.name
        elif isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name):
            if func.value.id in ("self", "cls"):
                cls = owner_class(func.value)
                for base in inherited(cls) if cls is not None else ():
                    yield base[0], "%s.%s" % (base[1], func.attr)
                return
            for node, _ in bindings_of(func.value):
                if isinstance(node, ast.alias):
                    stmt = parents.get(node)
                    if isinstance(stmt, ast.ImportFrom):
                        yield project.module(rel, stmt, node.name), func.attr
                        yield project.module(rel, stmt), "%s.%s" % (node.name, func.attr)
                    else:
                        yield project.find(rel, node.name), func.attr

    def inherited(cls, seen=None):
        """(module file, class name) of every base imported from the project."""
        seen = set() if seen is None else seen
        if id(cls) in seen:
            return
        seen.add(id(cls))
        for base in cls.bases:
            if not isinstance(base, ast.Name):
                continue
            for node, _ in bindings_of(base):
                if isinstance(node, ast.ClassDef):
                    yield from inherited(node, seen)
                elif isinstance(node, ast.alias) and isinstance(parents.get(node), ast.ImportFrom):
                    yield project.module(rel, parents[node]), node.name

    def asserts_outside(fn, seen=None):
        """Does fn, or a same-file helper it calls, reach an assertion in
        another file of the project?"""
        seen = set() if seen is None else seen
        if id(fn) in seen:
            return False
        seen.add(id(fn))
        for node in executable(fn):
            if isinstance(node, ast.Call):
                if any(path and project.asserts(path, name) for path, name in outside(node)):
                    return True
                if any(asserts_outside(f, seen) for f in may_run(node)):
                    return True
        return False

    if helpers_only:
        exported = {}
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                exported[node.name] = id(node) in asserting or bool(assertions(node)) or asserts_outside(node)
            elif isinstance(node, ast.ClassDef):
                exported["class " + node.name] = [(p, n) for p, n in inherited(node) if p]
                for method in node.body:
                    if isinstance(method, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        exported["%s.%s" % (node.name, method.name)] = bool(assertions(method)) or asserts_outside(method)
                for base in node.bases:
                    if isinstance(base, ast.Name) and any(isinstance(b, ast.ClassDef) for b, _ in bindings_of(base)):
                        exported["class " + node.name].append((rel, base.id))
            elif isinstance(node, ast.ImportFrom):
                # A package that re-exports its helpers.
                for alias in node.names:
                    exported.setdefault(alias.asname or alias.name, (project.module(rel, node), alias.name))
        return exported

    def marked_benchmark(test):
        """`@pytest.mark.benchmark`, or `pytestmark = pytest.mark.benchmark`."""
        marks = list(test.decorator_list)
        marks += [n.value for n in tree.body if isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "pytestmark" for t in n.targets)]
        return any(isinstance(n, ast.Attribute) and n.attr == "benchmark" for m in marks for n in ast.walk(m))

    def why_unclear(test):
        """Why a test with no assertion in sight may still have one."""
        params = {a.arg for a in test.args.args + test.args.kwonlyargs} - {"self", "cls"}
        if params & {"benchmark", "aiobenchmark"} or marked_benchmark(test):
            return "it is a benchmark, which measures rather than checks"
        for node in executable(test):
            if not isinstance(node, ast.Call):
                continue
            names = dotted(node.func)
            if not names or callees(node):
                continue
            if names[0] in params:
                verdict = project.fixture_asserts(rel, names[0])
                if verdict:
                    return True
                if verdict is None and (len(names) == 1 or MAY_CHECK.search(names[-1])):
                    return "it calls the fixture %s, which could not be followed" % names[0]
            if names[-1].startswith("test_"):
                return "it calls another test, %s()" % names[-1]
            if RUNS_PROGRAM.search(names[-1]) and len(names) > 1:
                return "it runs another program, which may do the checking"
            if MAY_CHECK.search(names[-1]) and not any(path for path, _ in outside(node)):
                return "it calls %s(), which could not be followed" % names[-1]
        said = [test.name.replace("_", " "), ast.get_docstring(test) or ""]
        lines = text.split("\n")[test.lineno - 1:test.end_lineno]
        said += [line.split("#", 1)[1] for line in lines if "#" in line]
        return "it says its point is that nothing raises" if any(NO_THROW.search(s) for s in said) else None

    def never_raised(test):
        """`AssertionError("…")` standing alone, without `raise`."""
        return any(isinstance(n, ast.Expr) and isinstance(n.value, ast.Call) and dotted(n.value.func) == ["AssertionError"]
                   for n in ast.walk(test))

    def skipped(test):
        """Never runs: marked so, or its first statement skips it."""
        holders = [test, parents.get(test)]
        for decorator in [d for h in holders if isinstance(h, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) for d in h.decorator_list]:
            if dotted(decorator)[-2:] in (["mark", "skip"], ["unittest", "skip"]) or dotted(decorator) == ["skip"]:
                return True
        body = [n for n in test.body if not (isinstance(n, ast.Expr) and isinstance(n.value, ast.Constant))]
        first = body[0] if body else None
        call = first.value if isinstance(first, ast.Expr) else first.exc if isinstance(first, ast.Raise) else None
        return isinstance(call, ast.Call) and dotted(call.func) in (["pytest", "skip"], ["self", "skipTest"], ["unittest", "SkipTest"], ["SkipTest"])

    def describe_empty(test):
        body = [n for n in test.body if not isinstance(n, ast.Pass) and not (isinstance(n, ast.Expr) and isinstance(n.value, ast.Constant))]
        if not body:
            return "This test is empty, so it always passes."
        if never_raised(test):
            return "AssertionError(...) is created here but never raised, so nothing fails. Write `raise AssertionError(...)`."
        if any(direct_assertion(n) for n in ast.walk(test)):
            return "The only assertions here sit in a function this test never calls, or in a mock's side effect that may never run, so the test can pass without reaching them."
        return "No assertion runs in this test. It passes unless something raises. Assert the behaviour it is named for."

    for test in tests:
        scope = [test.lineno, test.end_lineno]
        real = assertions(test)
        holders = []
        runnable = sorted(executable(test), key=lambda n: (getattr(n, "lineno", 0), getattr(n, "col_offset", 0)))
        for node in runnable:
            if isinstance(node, ast.Assert):
                t = node.test
                if isinstance(t, ast.Constant) and t.value in (True, 1) and not isinstance(t.value, str):
                    holders.append(node)
                elif isinstance(t, ast.Compare) and len(t.ops) == 1 and isinstance(t.ops[0], (ast.Eq, ast.Is)) \
                        and same_literal(t.left, t.comparators[0]):
                    holders.append(node)
            elif isinstance(node, ast.Call):
                names = dotted(node.func)
                last = names[-1] if names else ""
                args = node.args
                if last in ("assertTrue",) and len(args) == 1 and isinstance(args[0], ast.Constant) and args[0].value is True:
                    holders.append(node)
                elif last in ("assertEqual", "assertEquals", "assertIs") and len(args) == 2 and same_literal(args[0], args[1]):
                    holders.append(node)
        for h in holders:
            add("placeholder-assertion", h,
                "This assertion compares a literal with itself, so it passes whatever the code does. Assert observable behaviour instead.",
                scope, "error" if len(holders) >= len(real) else "warning")
        if not real and skipped(test):
            continue
        if not real:
            unclear = asserts_outside(test) or (None if never_raised(test) else why_unclear(test))
            if unclear is not True:
                add("zero-assertion", test, describe_empty(test),
                    scope, unclear=unclear)
            continue
        if len(holders) >= len(real):
            continue
        names, literals = visible(test)
        if not names and not literals:
            continue
        def mocked(n):
            return (isinstance(n, ast.Name) and identity(n) in names) or \
                (is_echo_literal(n) and canonical(n) in literals)

        def result_like(n):
            if any(isinstance(part, ast.Attribute) and part.attr in CALL_RECORDS for part in ast.walk(n)):
                return False  # what the code sent to the mock, not what the mock sent back
            return isinstance(n, (ast.Name, ast.Attribute, ast.Await, ast.Call)) and not mocked(n)

        echoes = []
        for node in runnable:
            # `assert result == v` and unittest's `assertEqual(result, v)` /
            # `assertIs` are the same equality check, either argument order.
            pair = None
            if isinstance(node, ast.Assert) and isinstance(node.test, ast.Compare):
                t = node.test
                if len(t.ops) == 1 and isinstance(t.ops[0], (ast.Eq, ast.Is)):
                    pair = (t.left, t.comparators[0])
            elif isinstance(node, ast.Call) and dotted(node.func)[-1:] in (["assertEqual"], ["assertEquals"], ["assertIs"]) \
                    and len(node.args) >= 2:
                pair = (node.args[0], node.args[1])
            if pair is None:
                continue
            a, b = pair
            if (result_like(a) and mocked(b)) or (result_like(b) and mocked(a)):
                echoes.append(node)
        if echoes and len(echoes) >= len(real):
            add("mock-echo", echoes[0],
                "Every assertion checks a value this test mocked. Nothing about the request, the arguments or the mapping is checked, so code that ignores its input still passes.",
                scope)

    if not coupling:
        return findings

    # Read sinks: open(p), io/codecs.open(p), a path's own read_text(),
    # read_bytes() and open(), and a same-file read helper — a def or lambda
    # whose parameter reaches a read, to a fixed point — called on a path.
    read_helpers = {}  # id(helper) -> ordered set of (parameter index, name)
    # The path parameter of each opener, for a path passed by keyword.
    OPENER_PARAMS = {("codecs", "open"): "filename"}

    def argument(call, index, name):
        """The value a call passes for one parameter: by position (`index`,
        None for keyword-only), by keyword (`name`, None for positional-only),
        or through a `**{...}` literal. Python passes a path to `open(file=p)`
        as surely as to `open(p)`, so reading `args[0]` alone let it through."""
        if index is not None and index < len(call.args) \
                and not any(isinstance(a, ast.Starred) for a in call.args[:index + 1]):
            return call.args[index]
        if name is None:
            return None
        for kw in call.keywords:
            if kw.arg == name:
                return kw.value
            if kw.arg is None:
                literal = literal_of(kw.value)
                found = entries(literal, name) if isinstance(literal, ast.Dict) else []
                if found:
                    return found[-1]
        return None

    # Resolved by binding (callees, not may_run): a wrong match here invents
    # a finding.
    def read_targets(node):
        if not isinstance(node, ast.Call):
            return []
        func = node.func
        bound = origin(func)
        targets = []
        if bound in OPENERS:
            targets.append(argument(node, 0, OPENER_PARAMS.get(bound, "file")))
        if bound in PATH_READERS:
            targets.append(argument(node, 0, "self"))
        if isinstance(func, ast.Attribute) and func.attr in ("read_text", "read_bytes", "open"):
            targets.append(func.value)
        for fn in callees(node):
            for slot in read_helpers.get(id(fn), {}):
                targets.append(argument(node, *slot))
        return list(dict.fromkeys(target for target in targets if target is not None))

    def path_slots(expr, fn, slots, seen=None):
        """Parameters reached through the shared structural value bindings."""
        seen = set() if seen is None else seen
        found = {}
        for node in ast.walk(expr):
            if id(node) in seen:
                continue
            seen.add(id(node))
            if isinstance(node, ast.Name) and node.id in slots and resolve(node) is fn:
                found[slots[node.id]] = None
            for value in bound_values(node):
                found.update(path_slots(value, fn, slots, seen))
        return found

    grew = True
    while grew:
        grew = False
        for fn in helper_defs:
            positional = fn.args.posonlyargs + fn.args.args
            if [a.arg for a in positional[:1]] in (["self"], ["cls"]):
                positional = positional[1:]
            # name -> (index, keyword): positional-only parameters take no
            # keyword, keyword-only ones no position.
            slots = {a.arg: (i, None if a in fn.args.posonlyargs else a.arg) for i, a in enumerate(positional)}
            slots.update({a.arg: (None, a.arg) for a in fn.args.kwonlyargs})
            known = read_helpers.get(id(fn), {})
            for node in ast.walk(fn):
                for target in read_targets(node):
                    for slot in path_slots(target, fn, slots):
                        if slot not in known:
                            known[slot] = None
                            grew = True
            if known:
                read_helpers[id(fn)] = known

    for node in ast.walk(tree):
        targets = read_targets(node)
        code = [literal for target in targets for literal in path_literals(target)
                if CODE_FILE.search(literal) and not FIXTURE_PATH.search(literal)]
        if code:
            add("source-text", node,
                "Test reads source code as text (%s). It fails on refactors that keep the behaviour, and passes on regressions written another way. Call the code and assert what it does." % code[-1],
                scope_of(node))

    # Private members reached from outside the object.
    for node in ast.walk(tree):
        if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)):
            continue
        attr, owner = node.func.attr, node.func.value
        if not re.match(r"^_[a-z]\w*$", attr) or not isinstance(owner, ast.Name):
            continue
        if owner.id in ("self", "cls", "super"):
            continue
        add("private-access", node,
            "Test calls the private member %s.%s. Drive the public API." % (owner.id, attr),
            scope_of(node), "warning")

    return findings


# ── The rest of the project ──────────────────────────────────

class Project:
    """Finds and reads the helpers a test file imports. Files are parsed, never
    imported."""

    def __init__(self, root):
        self.root = os.path.abspath(root)
        self.exports = {}
        self.conftests = {}

    def read(self, rel):
        try:
            with open(os.path.join(self.root, rel), encoding="utf-8-sig", errors="replace") as fh:
                return fh.read()
        except OSError as error:
            # A named file nobody could read was not audited. Calling it clean
            # would let a misspelt path pass.
            raise AuditError("cannot read %s: %s" % (rel, error.strerror or error))

    def module(self, rel, statement, member=None):
        """The file `from x import y` reads, or `x/y.py` when member is given."""
        name = statement.module or ""
        if member:
            name = "%s.%s" % (name, member) if name else member
        if statement.level:
            base = os.path.dirname(rel)
            for _ in range(statement.level - 1):
                base = os.path.dirname(base)
            return self.file_at(os.path.join(base, *name.split(".")) if name else base)
        return self.find(rel, name)

    def find(self, rel, dotted_name):
        """An absolute import, tried from the test's directory up to the root
        (pytest puts each on the path) and from `src/`."""
        parts, base = dotted_name.split("."), os.path.dirname(rel)
        while True:
            found = self.file_at(os.path.join(base, *parts))
            if found or not base:
                return found or self.file_at(os.path.join("src", *parts))
            base = os.path.dirname(base)

    def file_at(self, stem):
        for candidate in (stem + ".py", os.path.join(stem, "__init__.py")):
            if os.path.isfile(os.path.join(self.root, candidate)):
                return os.path.normpath(candidate)
        return None

    def exported(self, rel):
        if rel not in self.exports:
            self.exports[rel] = {}  # an import cycle asks again before we are done
            try:
                text = self.read(rel)
                ast.parse(text)
            except (SyntaxError, AuditError):
                return {}
            self.exports[rel] = audit_py(rel, text, self, helpers_only=True)
        return self.exports[rel]

    def asserts(self, rel, name, depth=0):
        """Whether function `name` or method `Class.method` of a file asserts."""
        found = self.exported(rel).get(name) if rel and depth < 8 else None
        if isinstance(found, tuple):
            return self.asserts(found[0], found[1], depth + 1)
        if found is None and rel and "." in name and depth < 8:
            cls, method = name.split(".", 1)
            alias = self.exported(rel).get(cls)
            if isinstance(alias, tuple):
                return self.asserts(alias[0], "%s.%s" % (alias[1], method), depth + 1)
            return any(self.asserts(p, "%s.%s" % (n, method), depth + 1) for p, n in self.exported(rel).get("class " + cls, ()))
        return bool(found)

    def fixture_asserts(self, rel, name):
        """Whether the fixture `name` hands out code that asserts: True, False,
        or None when no fixture of that name is found in the file or a
        conftest.py above it."""
        base, places = os.path.dirname(rel), [rel]
        while True:
            places.append(os.path.join(base, "conftest.py"))
            if not base:
                break
            base = os.path.dirname(base)
        for place in places:
            if place not in self.conftests:
                path = os.path.join(self.root, place)
                try:
                    self.conftests[place] = ast.parse(self.read(place)) if os.path.isfile(path) else None
                except SyntaxError:
                    self.conftests[place] = None
            tree = self.conftests[place]
            for node in ast.walk(tree) if tree is not None else ():
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.decorator_list and (
                    node.name == name or any(isinstance(k, ast.keyword) and k.arg == "name" and isinstance(k.value, ast.Constant) and k.value.value == name
                                             for d in node.decorator_list for k in ast.walk(d))):
                    return any(isinstance(n, ast.Assert) or (isinstance(n, ast.Call) and ASSERTING_NAME.search((dotted(n.func) or [""])[-1]))
                               for n in ast.walk(node)) or None
        return None


# ── Main ─────────────────────────────────────────────────────

def main():
    request = json.load(sys.stdin)
    project = Project(request["root"])
    findings, problems = [], []
    for rel in request["files"]:
        try:
            text = project.read(rel)
            if request["assertions"]:
                findings += audit_py(rel, text, project, request["coupling"])
            findings += audit_patterns(rel, text, project)
        except AuditError as error:
            problems.append({"file": rel, "message": str(error)})
        except SyntaxError as error:
            problems.append({"file": rel, "message": "cannot parse %s:%s: %s" % (rel, error.lineno, error.msg)})
    for rel in request.get("setupFiles", ()):
        try:
            findings += audit_patterns(rel, project.read(rel), project, is_setup=True)
        except (AuditError, SyntaxError):
            pass  # not a test, so nothing is claimed about it
    json.dump({"findings": findings, "problems": problems}, sys.stdout)


if __name__ == "__main__":
    # The audit follows calls recursively. Deep suites (Django's) need more
    # stack than the main thread's default.
    sys.setrecursionlimit(20000)
    threading.stack_size(255 * 1024 * 1024)  # Windows takes less than 256 MiB
    worker = threading.Thread(target=main)
    worker.start()
    worker.join()
