"""The rules of patterns.cjs, for Python: browser tests that wait a fixed time
or find elements by their place in the page, integration tests that replace
the code they are meant to run, and tests that could reach a real database.

Run by python_audit.py. Files are parsed, never imported.
"""

import ast
import os
import re

WHOLE_SYSTEM = re.compile(r"(?:^|[/._-])(?:integration|e2e|end[-_]to[-_]end)(?:[-_]?(?:tests?|specs?))?(?=[/._-])", re.I)
NOT_BEHAVIOUR = re.compile(r"(?:^|\.)(?:mocks?|fixtures?|env|config|settings|constants?|logger|logging|log|telemetry|analytics|tracing|metrics|sentry)(?:\.|$)", re.I)
BROWSER_MODULES = {"playwright", "selenium", "splinter", "pyppeteer", "seleniumbase"}
SELECTOR_CALLS = {"locator", "query_selector", "query_selector_all", "wait_for_selector", "frame_locator", "find_element", "find_elements",
                  "find_element_by_xpath", "find_elements_by_xpath", "find_element_by_css_selector", "find_elements_by_css_selector",
                  "eval_on_selector", "eval_on_selector_all"}
PAGE_SELECTOR_CALLS = {"click", "dblclick", "fill", "type", "press", "hover", "check", "uncheck", "tap", "focus", "select_option", "text_content",
                       "inner_text", "inner_html", "get_attribute", "is_visible", "is_hidden", "input_value"}
DATABASE_MODULES = {"sqlalchemy", "sqlmodel", "psycopg", "psycopg2", "asyncpg", "pymongo", "motor", "mongoengine", "pymysql", "MySQLdb", "aiomysql",
                    "mysql", "redis", "peewee", "tortoise", "databases"}
DATABASE_SETTING = re.compile(r"(?:^|_)(?:DATABASE|DB|POSTGRES|POSTGRESQL|PG|MYSQL|MONGO|MONGODB|REDIS)(?:_|$)")
DATABASE_URL = re.compile(r"^(?:postgres(?:ql)?|mysql|mariadb|mongodb|mssql|redis|rediss)(?:\+\w+)?://", re.I)
CONNECTS = {"create_engine", "create_async_engine", "connect", "create_pool", "ConnectionPool", "AsyncConnectionPool", "MongoClient", "AsyncMongoClient",
            "AsyncIOMotorClient", "from_url", "Database"}


def remote_database_host(text):
    """See remoteDatabaseHost in patterns.cjs. The two share their test cases."""
    if not DATABASE_URL.match(text):
        return None
    rest = re.sub(r"^[^/]*//", "", text)
    authority = re.split(r"[/?#]", rest)[0]
    host = re.sub(r":\d*$", "", authority.rsplit("@", 1)[-1].split(",")[0]).lower()
    if not re.match(r"^[a-z0-9.-]+\.[a-z]{2,}$", host):
        return None
    if re.search(r"(?:^|[.-])(?:localhost|local|internal|test|tests|testing|ci|dev|example|invalid|fake|foo|bar)(?=[.-]|$)", host):
        return None
    if re.match(r"^(?:[\w-]+\.)?(?:host|hostname|domain|server|somewhere|myhost|mydomain|company|abc|xyz)\.(?:com|net|org|io)$", host):
        return None
    if "test" in rest[len(authority):]:
        return None
    return host


def layout_of(selector):
    """See layoutOf in patterns.cjs."""
    text = selector.strip()
    if re.match(r"^(?:xpath=|\(*//|\.//)", text):
        places = re.sub(r"^xpath=", "", text)
        places = re.sub(r"((?:ancestor|ancestor-or-self|following|preceding)::[\w*-]+)\[1\]", r"\1", places)
        if re.match(r"^(?:ancestor|ancestor-or-self|following|preceding)::", places):
            places = re.sub(r"\[1\]$", "", places)
        if re.search(r"\[\d+\]", places):
            return "a position in an XPath"
        before = None
        while before != places:
            before, places = places, re.sub(r"\[[^\[\]]*\]", "", places)
        steps = [s for s in places.split("/") if s and s not in ("..", ".")]
        return "an XPath of %d steps" % len(steps) if len(steps) >= 4 else None
    plain = re.sub(r"\"[^\"]*\"|'[^']*'", '""', text)
    if re.search(r":nth-(?:last-)?(?:child|of-type)\(", plain):
        return "a position among its neighbours"
    if re.search(r"\.(?:css|sc|jsx|emotion)-(?=[\w-]*\d)[a-zA-Z0-9]{5,}\b", plain):
        return "a class name that a build generates"
    if len([step for step in plain.split(">") if step.strip() in ("div", "span")]) >= 2:
        return "a chain of parent elements"
    return None


def dotted(node):
    parts = []
    while isinstance(node, (ast.Attribute, ast.Call)):
        if isinstance(node, ast.Attribute):
            parts.insert(0, node.attr)
            node = node.value
        else:
            node = node.func
    return [node.id] + parts if isinstance(node, ast.Name) else parts


def audit_patterns(rel, text, project, is_setup=False):
    tree = ast.parse(text, filename=rel)
    parents, imports, modules, constants, calls = {}, set(), {}, {}, []
    settings, sets_database = set(), False  # the ones it reads; whether it chooses its own
    for node in ast.walk(tree):
        for child in ast.iter_child_nodes(node):
            parents[child] = node
        if isinstance(node, ast.Import):
            for alias in node.names:
                imports.add(alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom) and not node.level and node.module:
            imports.add(node.module.split(".")[0])
            for alias in node.names:
                modules[alias.asname or alias.name] = node.module.split(".")[0]
        elif isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            name = node.targets[0].id
            constants[name] = None if name in constants else node.value
        elif isinstance(node, ast.Call):
            calls.append(node)
            if dotted(node.func)[-2:] in (["os", "getenv"], ["environ", "get"]) and node.args and is_text(node.args[0]):
                if DATABASE_SETTING.search(node.args[0].value):
                    settings.add(node.args[0].value)
        elif isinstance(node, ast.Subscript) and dotted(node.value)[-1:] == ["environ"]:
            key = getattr(node.slice, "value", node.slice)  # Python 3.8 wraps the index
            key = getattr(key, "value", key)
            if isinstance(key, str) and DATABASE_SETTING.search(key):
                if isinstance(node.ctx, ast.Store):
                    sets_database = True
                else:
                    settings.add(key)
    findings = []

    def value_of(node):
        return constants.get(node.id) if isinstance(node, ast.Name) else node

    def text_of(node):
        node = value_of(node)
        if is_text(node):
            return node.value
        if isinstance(node, ast.JoinedStr):
            return "".join(part.value if is_text(part) else "X" for part in node.values)
        return None

    def scope_of(node):
        first, last = node.lineno, getattr(node, "end_lineno", node.lineno)
        p = parents.get(node)
        while p is not None:
            if isinstance(p, (ast.FunctionDef, ast.AsyncFunctionDef)) and p.name.startswith("test"):
                return [min([p.lineno] + [d.lineno for d in p.decorator_list]), getattr(p, "end_lineno", last)]
            p = parents.get(p)
        return [first, last]

    def add(category, node, description, severity="error"):
        findings.append({"file": rel, "line": node.lineno, "category": category, "severity": severity, "description": description, "scope": scope_of(node)})

    def marked_integration(node):
        while node is not None:
            if any(dotted(d)[-1:] in (["integration"], ["e2e"]) and "mark" in dotted(d) for d in getattr(node, "decorator_list", ())):
                return True
            node = parents.get(node)
        mark = constants.get("pytestmark")
        marks = mark.elts if isinstance(mark, (ast.List, ast.Tuple)) else [mark]
        return any(m is not None and dotted(m)[-1:] in (["integration"], ["e2e"]) for m in marks)

    def in_loop(node):
        p = parents.get(node)
        while p is not None and not isinstance(p, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            if isinstance(p, (ast.While, ast.For, ast.AsyncFor)):
                return True
            p = parents.get(p)
        return False

    if not is_setup and imports & BROWSER_MODULES:
        for call in calls:
            chain = dotted(call.func)
            name = chain[-1] if chain else ""
            sleeps = name == "wait_for_timeout" or chain == ["time", "sleep"] or chain == ["asyncio", "sleep"] or (chain == ["sleep"] and modules.get("sleep") in ("time", "asyncio"))
            if sleeps and call.args and not in_loop(call):
                amount = value_of(call.args[0])
                amount = amount.value if isinstance(amount, ast.Constant) and isinstance(amount.value, (int, float)) else None
                if amount != 0:
                    unit = "ms" if name == "wait_for_timeout" else "s"
                    add("fixed-wait", call, "This waits %s and hopes the page is ready. On a slow machine it fails, on a fast one it wastes the time. Wait for what the test needs: an element, a response, a URL." % (
                        "a fixed time" if amount is None else "%s %s" % (amount, unit)), "warning")
            on_page = len(chain) > 1 and re.search(r"(?:^|_)(?:page|frame|popup)$", chain[-2], re.I)
            if name in SELECTOR_CALLS or (name in PAGE_SELECTOR_CALLS and on_page):
                layout = next((layout for layout in (layout_of(t) for t in (text_of(a) for a in call.args[:2]) if t) if layout), None)
                if layout:
                    add("layout-selector", call, "This finds its element by %s, so it breaks, or quietly picks another element, when the page is rearranged. Use the element's role, label or test id." % layout, "warning")

    if not is_setup:
        for call in calls:
            chain = dotted(call.func)
            if not (chain[-1:] == ["patch"] or chain[-2:] == ["monkeypatch", "setattr"]) or not call.args or not is_text(call.args[0]):
                continue
            target = call.args[0].value
            if NOT_BEHAVIOUR.search(target) or not (WHOLE_SYSTEM.search(rel) or marked_integration(call)) or not defined_here(project, rel, target):
                continue
            add("mocked-integration", call, "This is an integration test by its name, and it replaces %s, a part of the project. It passes when the parts no longer fit together. Use the real one, or move it to the unit tests." % target)

    test_only = bool(settings) and all(re.search(r"(?:^|_)TEST(?:_|$)", name) for name in settings)
    uses_database = not test_only and not sets_database and (bool(settings) or bool(imports & DATABASE_MODULES))
    guarded = re.search(r"\bif\b[^\n]*(?:test|localhost)[^\n]*:\s*\n?[\s\S]{0,200}?\b(?:raise|pytest\.exit|sys\.exit)\b|\bassert\b[^\n]*(?:DATABASE|DB_|db_url|database_url)[^\n]*(?:test|localhost)|\bassert\b[^\n]*(?:test|localhost)[^\n]*(?:DATABASE|DB_|db_url|database_url)", text, re.I)
    for call in calls:
        chain = dotted(call.func)
        name = chain[-1] if chain else ""
        if name == "load_dotenv" and uses_database and not guarded:
            given = call.args[0] if call.args else next((k.value for k in call.keywords if k.arg in ("dotenv_path", "stream")), None)
            path = text_of(given) if given is not None else ".env"
            found = isinstance(given, ast.Call) and dotted(given.func)[-1:] == ["find_dotenv"] and not given.args
            if found or (path and re.search(r"(?:^|/)\.env$", path) and not re.search(r"(?:^|/)(?:tests?|e2e)/\.env$", path)):
                add("live-database", call, "This loads .env, the settings for everyday work, and then uses a database. If those point at real data, the test changes it. Load .env.test, or stop unless the database is a test one.")
        if name in CONNECTS:
            for place in list(call.args) + [k.value for k in call.keywords]:
                value = text_of(place)
                host = remote_database_host(value) if value else None
                if host:
                    add("live-database", call, "This connects to a database at %s, written into the test. Every run reads or changes what is there. Use a database the test starts itself." % host)
                    break
    return findings


def is_text(node):
    return isinstance(node, ast.Constant) and isinstance(node.value, str)


def defined_here(project, rel, target):
    """Whether `pkg.module.thing` names something this project defines. A
    library reached through one of its modules (`pkg.module.requests.get`) is
    not."""
    parts = target.split(".")
    for size in range(len(parts) - 1, 0, -1):
        found = project.find(rel, ".".join(parts[:size]))
        if not found:
            continue
        try:
            tree = ast.parse(project.read(found))
        except (SyntaxError, ValueError):
            return False
        wanted = parts[size]
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.name == wanted:
                return True
            if isinstance(node, ast.ImportFrom) and any((a.asname or a.name) == wanted for a in node.names):
                return bool(node.level) or bool(project.find(found, node.module or ""))
        return False
    return False
