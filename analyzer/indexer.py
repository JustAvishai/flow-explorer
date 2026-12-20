"""Index Python source without importing modules from the inspected folder."""

import ast
import io
import json
import os
import re
import stat
import sys
import tokenize
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path

MAX_FILES = 1500
MAX_DIRECTORIES = 4000
MAX_FILE_BYTES = 1024 * 1024
MAX_TOTAL_BYTES = 12 * 1024 * 1024
MAX_CALLS = 50000
MAX_SYMBOLS = 12000
IGNORED = {
    "__pycache__", "__pypackages__", "node_modules", "venv", "env", "site-packages",
    "dist-packages", "vendor", "third_party", "build", "dist", "out", "target",
    "generated", "coverage", "cdk.out", "test", "tests", "testdata", "fixtures",
}
HTTP_VERBS = {"get", "post", "put", "patch", "delete", "options", "head", "trace", "websocket"}


def dotted(node):
    """Return only attribute chains with a name as their root."""
    parts = []
    while isinstance(node, ast.Attribute):
        parts.append(node.attr)
        node = node.value
    if isinstance(node, ast.Name):
        return ".".join([node.id] + parts[::-1])
    return ""


def module_name(path):
    parts = list(path.with_suffix("").parts)
    if parts and parts[-1] == "__init__":
        parts.pop()
    return ".".join(parts)


def sources(root, warn, dockerfiles):
    size = count = directories = 0
    for folder, subdirs, files in os.walk(root, followlinks=False, onerror=lambda e: warn(str(e))):
        directories += 1
        if directories > MAX_DIRECTORIES:
            warn("Python scan reached the directory limit.")
            return
        folder = Path(folder)
        subdirs[:] = sorted(d for d in subdirs if not d.startswith(".") and d not in IGNORED
                            and not (folder / d).is_symlink())
        for name in sorted(files):
            lower = name.lower()
            if (lower == "dockerfile" or lower.endswith(".dockerfile") or lower.startswith("dockerfile.")) and not lower.endswith(".dockerignore"):
                if len(dockerfiles) < 128:
                    dockerfiles.append((folder / name).relative_to(root))
            if (not name.endswith(".py") or name.startswith((".", "test_"))
                    or name.endswith(("_test.py", "_pb2.py", "_pb2_grpc.py", "_generated.py"))
                    or name == "conftest.py"):
                continue
            path = folder / name
            relative = path.relative_to(root)
            try:
                meta = path.lstat()
                if not stat.S_ISREG(meta.st_mode):
                    continue
                count += 1
                if count > MAX_FILES or size + min(meta.st_size, MAX_FILE_BYTES) > MAX_TOTAL_BYTES:
                    warn("Python scan reached the file count or total source size limit.")
                    return
                if meta.st_size > MAX_FILE_BYTES:
                    warn(f"Skipped large Python file: {relative}")
                    continue
                with path.open("rb") as stream:
                    raw = stream.read(MAX_FILE_BYTES + 1)
                if len(raw) > MAX_FILE_BYTES:
                    warn(f"Skipped large Python file: {relative}")
                    continue
                size += len(raw)
                coding, _ = tokenize.detect_encoding(io.BytesIO(raw).readline)
                tree = ast.parse(raw.decode(coding), filename=relative.as_posix())
            except (OSError, ValueError, SyntaxError, LookupError, RecursionError, TypeError) as exc:
                warn(f"Skipped {relative}: {str(exc)[:180]}")
                continue
            yield relative, tree


@dataclass(frozen=True)
class Imported:
    name: str
    relative: bool = False


@dataclass(eq=False)
class WebObject:
    kind: str
    prefix: object
    owner: str


@dataclass(eq=False)
class TypedParameter:
    scope: object
    name: str


def literal_prefix(call):
    for keyword in call.keywords:
        if keyword.arg is None:
            return None
        if keyword.arg == "prefix":
            value = keyword.value
            return value.value if isinstance(value, ast.Constant) and isinstance(value.value, str) else None
    return ""


@dataclass(eq=False)
class Scope:
    kind: str
    name: str
    parent: object = None
    id: str = ""
    bindings: dict = field(default_factory=dict)
    calls: list = field(default_factory=list)

    def bind(self, name, target):
        if name in self.bindings and self.bindings[name] != target:
            target = None  # Conflicting bindings are ambiguous without control-flow analysis.
        self.bindings[name] = target


def declaration(kind, id_, label, path, node, detail):
    return dict(id=id_, kind=kind, label=label, path=path, line=node.lineno,
                endLine=node.end_lineno or node.lineno, detail=detail)


def edge(source, target, label, path, line, detail, column=0):
    return {"id": f"{label}|{source}|{target}|{line}|{column}", "from": source, "to": target,
            "label": label, "path": path, "line": line, "detail": detail}


def route_specs(decorator):
    if not isinstance(decorator, ast.Call) or not isinstance(decorator.func, ast.Attribute):
        return
    verb = decorator.func.attr.lower()
    keywords = {k.arg: k.value for k in decorator.keywords}
    route = decorator.args[0] if decorator.args else keywords.get("path")
    if not isinstance(route, ast.Constant) or not isinstance(route.value, str):
        return
    if route.value and not route.value.startswith("/"):
        return
    if verb in HTTP_VERBS:
        yield verb.upper(), route.value
    elif verb in {"api_route", "route"}:
        methods = keywords.get("methods")
        if methods is None:
            yield "GET", route.value
        elif isinstance(methods, (ast.Tuple, ast.List, ast.Set)):
            for method in methods.elts:
                if isinstance(method, ast.Constant) and isinstance(method.value, str):
                    yield method.value.upper(), route.value


def is_main_guard(node):
    condition = node.test
    if not (isinstance(condition, ast.Compare) and len(condition.ops) == 1
            and isinstance(condition.ops[0], ast.Eq)):
        return False
    left, right = condition.left, condition.comparators[0]
    if isinstance(left, ast.Constant):
        left, right = right, left
    return (isinstance(left, ast.Name) and left.id == "__name__"
            and isinstance(right, ast.Constant) and right.value == "__main__")


def condition_text(test, truth):
    if not truth and isinstance(test, ast.UnaryOp) and isinstance(test.op, ast.Not):
        return condition_text(test.operand, True)
    expression = " ".join(ast.unparse(test).split())
    if len(expression) > 90:
        expression = expression[:89] + "…"
    if truth:
        return expression
    if isinstance(test, (ast.Name, ast.Attribute, ast.Call)):
        return "not " + expression
    return "not (" + expression + ")"


class Module(ast.NodeVisitor):
    def __init__(self, path, tree):
        self.path = path.as_posix()
        self.module = module_name(path)
        self.root = self.scope = Scope("module", "")
        self.scopes = [self.root]
        self.conditions = ()
        self.nodes = []
        self.edges = []
        self.routes = []
        self.route_owners = []
        self.mounts = []
        self.loop_routers = {}
        self.mains = []
        self.visit(tree)
        if path.name == "__main__.py" and not self.mains and tree.body:
            scope = self.main_scope(tree.body[0], tree.body[-1].end_lineno)
            scope.calls = self.root.calls

    def qualify(self, name):
        return self.scope.name + "." + name if self.scope.name else name

    def main_scope(self, node, end):
        id_ = f"main:{self.path}:{node.lineno}"
        name = "__main__"
        entry = declaration("function", id_, name, self.path, node, "Python module entry point")
        entry["endLine"] = end or node.lineno
        self.nodes.append(entry)
        self.mains.append(id_)
        scope = Scope("main", "", self.root, id_)
        self.scopes.append(scope)
        return scope

    def body_in(self, scope, body):
        outer = self.scope
        conditions = self.conditions
        self.conditions = ()
        self.scope = scope
        self.statements(body)
        self.scope = outer
        self.conditions = conditions

    def statements(self, body, condition=None):
        outer = self.conditions
        if condition:
            self.conditions += (condition,)
        for statement in body:
            self.visit(statement)
            # A return/raise guard also constrains the following siblings.
            if (isinstance(statement, ast.If) and not statement.orelse
                    and isinstance(statement.body[-1], (ast.Return, ast.Raise))):
                self.conditions += (condition_text(statement.test, False),)
        self.conditions = outer

    def visit_If(self, node):
        if self.scope is self.root and is_main_guard(node):
            self.body_in(self.main_scope(node, node.body[-1].end_lineno), node.body)
            for statement in node.orelse:
                self.visit(statement)
        else:
            self.visit(node.test)
            self.statements(node.body, condition_text(node.test, True))
            if node.orelse:
                self.statements(node.orelse, condition_text(node.test, False))

    def visit_FunctionDef(self, node):
        name = self.qualify(node.name)
        id_ = f"fn:{self.path}:{name}:{node.lineno}"
        scope = Scope("function", name, self.scope, id_)
        self.scope.bind(node.name, scope)
        self.scopes.append(scope)
        docs = ast.get_docstring(node, clean=False) or ""
        summary = docs.strip().splitlines()[0][:240] if docs.strip() else ""
        self.nodes.append(declaration("function", id_, name, self.path, node, summary or f"Python function {name}"))
        for deco in node.decorator_list:
            for method, path in route_specs(deco):
                label = f"{method} {path}"
                rid = f"http:{self.path}:{deco.lineno}:{method}"
                info = f"Declared by @{dotted(deco.func)} on {name}"
                self.nodes.append(declaration("endpoint", rid, label, self.path, deco, info))
                self.edges.append(edge(rid, id_, "handles", self.path, node.lineno, info))
                self.routes.append(rid)
                self.route_owners.append((self.scope, dotted(deco.func.value), self.nodes[-1], self.edges[-1]))
        args = node.args
        positional = args.posonlyargs + args.args
        static = any(dotted(d).split(".")[-1] == "staticmethod" for d in node.decorator_list)
        for arg in positional + args.kwonlyargs + [args.vararg, args.kwarg]:
            if arg is not None:
                annotation = dotted(arg.annotation)
                scope.bindings[arg.arg] = TypedParameter(self.scope, annotation) if annotation else None
        if self.scope.kind == "class" and positional and not static:
            scope.bindings[positional[0].arg] = self.scope
        self.body_in(scope, node.body)

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_ClassDef(self, node):
        scope = Scope("class", self.qualify(node.name), self.scope)
        scope.protocol = any(dotted(base.value if isinstance(base, ast.Subscript) else base).split(".")[-1] == "Protocol"
                             for base in node.bases)
        self.scope.bind(node.name, scope)
        self.scopes.append(scope)
        self.body_in(scope, node.body)

    def visit_Import(self, node):
        for alias in node.names:
            name = alias.asname or alias.name.split(".")[0]
            self.scope.bind(name, Imported(alias.name if alias.asname else name))

    def visit_ImportFrom(self, node):
        base = (node.module or "").split(".") if node.module else []
        if node.level:
            parents = Path(self.path).parent.parts
            if node.level > len(parents) + 1:
                return
            base = list(parents[:len(parents) - node.level + 1]) + base
        for alias in node.names:
            if alias.name != "*":
                target = ".".join(base + [alias.name])
                self.scope.bind(alias.asname or alias.name, Imported(target, bool(node.level)))

    def visit_Assign(self, node):
        if len(node.targets) == 1 and isinstance(node.targets[0], ast.Name) and isinstance(node.value, ast.Call):
            name = node.targets[0].id
            constructor = dotted(node.value.func).split(".")
            binding = self.scope.bindings.get(constructor[0], self.root.bindings.get(constructor[0]))
            if isinstance(binding, Imported):
                source = ".".join([binding.name, *constructor[1:]])
                if source in {"fastapi.FastAPI", "fastapi.APIRouter"}:
                    kind = source.split(".")[-1]
                    owner = self.scope.id
                    if kind == "FastAPI" and not owner and self.scope is self.root:
                        owner = f"app:{self.path}:{name}:{node.lineno}"
                        self.nodes.append(declaration("service", owner, name, self.path, node, "FastAPI application"))
                    self.scope.bind(name, WebObject(kind, literal_prefix(node.value), owner))
                    self.visit(node.value)
                    return
        self.generic_visit(node)

    def visit_For(self, node):
        if not (isinstance(node.target, ast.Name) and isinstance(node.iter, (ast.Tuple, ast.List))):
            return self.generic_visit(node)
        self.visit(node.target)
        self.visit(node.iter)
        previous = self.loop_routers
        self.loop_routers = {**previous, (self.scope, node.target.id): [dotted(v) for v in node.iter.elts]}
        self.statements(node.body)
        self.loop_routers = previous
        self.statements(node.orelse)

    def visit_Name(self, node):
        if isinstance(node.ctx, (ast.Store, ast.Del)):
            self.scope.bind(node.id, None)

    def visit_Lambda(self, node):
        # An anonymous callable needs its own scope to attribute calls.
        pass

    def visit_comprehension_expression(self, node):
        # Python evaluates the first iterable outside the comprehension scope.
        first, *remaining = node.generators
        self.visit(first.iter)
        outer = self.scope
        self.scope = Scope("comprehension", outer.name, outer, outer.id)
        self.scopes.append(self.scope)
        self.visit(first.target)
        for condition in first.ifs:
            self.visit(condition)
        for generator in remaining:
            self.visit(generator.iter)
            self.visit(generator.target)
            for condition in generator.ifs:
                self.visit(condition)
        if isinstance(node, ast.DictComp):
            self.visit(node.key)
            self.visit(node.value)
        else:
            self.visit(node.elt)
        self.scope = outer

    visit_DictComp = visit_ListComp = visit_SetComp = visit_GeneratorExp = visit_comprehension_expression

    def visit_ExceptHandler(self, node):
        if node.name:
            self.scope.bind(node.name, None)
        self.generic_visit(node)

    def visit_Call(self, node):
        chain = dotted(node.func)
        if chain.endswith(".include_router"):
            value = node.args[0] if node.args else next((k.value for k in node.keywords if k.arg == "router"), None)
            router = dotted(value)
            routers = self.loop_routers.get((self.scope, router), [router])
            self.mounts.append((self.scope, chain.rsplit(".", 1)[0], routers, literal_prefix(node), node.lineno))
        if chain:
            conditions = ", ".join(self.conditions[-2:])
            self.scope.calls.append((chain, node.lineno, node.col_offset, conditions))
        self.generic_visit(node)


class Resolver:
    def __init__(self, modules, root):
        self.paths = {m.module: m for m in modules}
        self.aliases = defaultdict(set)
        for m in modules:
            parts = m.module.split(".") if m.module else []
            if (root / "__init__.py").is_file():
                self.aliases[".".join([root.name] + parts)].add(m)
            for i, part in enumerate(parts):
                if part == "src" and i + 1 < len(parts):
                    self.aliases[".".join(parts[i+1:])].add(m)
            # Package under a service directory, e.g. services/foo/app/__init__.py.
            for i in range(1, len(parts)):
                parent = ".".join(parts[:i])
                package = ".".join(parts[:i+1])
                if parent not in self.paths and package in self.paths and self.paths[package].path.endswith("/__init__.py"):
                    self.aliases[".".join(parts[i:])].add(m)

    def module(self, name, relative):
        if name in self.paths:
            return self.paths[name]
        if not relative:
            options = self.aliases.get(name, ())
            if len(options) == 1:
                return next(iter(options))
        return None

    def target(self, binding, attrs, depth=0):
        # Absolute imports may pass through package __init__.py re-exports.
        if depth > 16:
            return None
        if isinstance(binding, TypedParameter) and attrs:
            cls = self.lookup(binding.scope, binding.name, depth + 1)
            if isinstance(cls, Scope) and cls.kind == "class" and not cls.protocol:
                return self.target(cls, attrs, depth + 1)
            return None
        if isinstance(binding, Imported):
            names = binding.name.split(".") + attrs
            for i in range(len(names), 0, -1):
                module = self.module(".".join(names[:i]), binding.relative)
                if module:
                    return self.target(module.root, names[i:], depth + 1)
            return None
        if isinstance(binding, WebObject) and not attrs:
            return binding
        if not isinstance(binding, Scope):
            return None
        if attrs:
            if binding.kind not in ("class", "module"):
                return None
            return self.target(binding.bindings.get(attrs[0]), attrs[1:], depth + 1)
        return binding

    def lookup(self, scope, expression, depth=0):
        name, *attrs = expression.split(".")
        while scope is not None:
            if name in scope.bindings:
                return self.target(scope.bindings[name], attrs, depth)
            scope = scope.parent
            while scope is not None and scope.kind == "class":
                scope = scope.parent
        return None

    def call(self, scope, expression):
        target = self.lookup(scope, expression)
        if isinstance(target, Scope) and target.kind == "class":
            target = target.bindings.get("__init__")
        return target if isinstance(target, Scope) and target.kind == "function" else None


def connect_web_routes(modules, resolver, graph):
    mounts = defaultdict(list)
    for m in modules:
        for scope, receiver, routers, prefix, line in m.mounts:
            app = resolver.lookup(scope, receiver)
            if not isinstance(app, WebObject) or app.kind != "FastAPI" or not app.owner or prefix is None:
                continue
            for ref in routers:
                router = resolver.lookup(scope, ref)
                if isinstance(router, WebObject) and router.kind == "APIRouter":
                    mounts[router].append((app.owner, prefix, m.path, line))
    for m in modules:
        for scope, receiver, route, handler in m.route_owners:
            obj = resolver.lookup(scope, receiver)
            if not isinstance(obj, WebObject) or obj.prefix is None:
                continue
            method, _, suffix = route["label"].partition(" ")
            local = obj.prefix + suffix
            registrations = mounts[obj]
            if obj.kind == "FastAPI" and obj.owner:
                registrations = [(obj.owner, "", route["path"], route["line"])]
            # Each distinct URL needs its own endpoint when a router is mounted twice.
            endpoints = {}
            for owner, prefix, file, line in registrations:
                label = method + " " + (prefix + local or "/")
                if label not in endpoints:
                    rid = route["id"]
                    if endpoints:
                        rid += ":" + label
                        graph["nodes"].append(dict(route, id=rid, label=label, mountedRoute=True))
                        graph["edges"].append(edge(rid, handler["to"], "handles", handler["path"],
                                                   handler["line"], handler["detail"]))
                        m.routes.append(rid)
                    else:
                        route.update(label=label, mountedRoute=True)
                    endpoints[label] = rid
                graph["edges"].append(edge(owner, endpoints[label], "registers", file, line, label))
            if not registrations:
                route["label"] = method + " " + (local or "/")


def docker_command(source):
    """Read literal exec-form defaults from the final image stage."""
    image = ""
    entrypoint, cmd = [], []
    line = 0
    for number, raw in enumerate(source.splitlines(), 1):
        parts = raw.strip().split(None, 1)
        if len(parts) != 2:
            continue
        key, value = parts[0].upper(), parts[1].strip()
        if key == "FROM":
            image = next((w for w in value.split() if not w.startswith("--")), "")
            entrypoint, cmd, line = [], [], 0
        elif image and key in {"CMD", "ENTRYPOINT"}:
            try:
                args = json.loads(value)
            except ValueError:
                args = None
            if not isinstance(args, list) or not all(isinstance(arg, str) for arg in args):
                args = None
            if key == "ENTRYPOINT":
                entrypoint = args
            else:
                cmd = args
            line = number
    if image and line and entrypoint is not None and cmd is not None:
        return image, entrypoint + cmd, line


def container_target(image, argv, resolver):
    if not argv:
        return None
    executable = Path(argv[0]).name
    if re.fullmatch(r"python(?:3(?:\.\d+)?)?", executable) and argv[1:2] == ["-m"] and len(argv) >= 3:
        name = argv[2]
        if name != "uvicorn":
            module = resolver.module(name, False)
            if module and Path(module.path).name == "__init__.py":
                module = resolver.module(name + ".__main__", False)
            if module and len(module.mains) == 1:
                return "Python process", name, module.mains[0]
            return None
        executable, argv = name, argv[2:]
    if executable == "uvicorn":
        matches = [s for s in argv[1:] if re.fullmatch(r"[\w.]+:[\w.]+", s)]
        if len(matches) != 1:
            return None
        name, attr = matches[0].split(":")
        role = "Backend API"
    elif re.fullmatch(r"public\.ecr\.aws/lambda/python(?:[:@].+)?", image) and len(argv) == 1 and "." in argv[0]:
        name, attr = argv[0].rsplit(".", 1)
        role = "Lambda"
    else:
        return None
    module = resolver.module(name, False)
    obj = resolver.lookup(module.root, attr) if module else None
    if isinstance(obj, Scope) and obj.kind == "function":
        return role, attr if role == "Lambda" else name, obj.id
    if role == "Backend API" and isinstance(obj, WebObject) and obj.kind == "FastAPI" and obj.owner:
        return role, name, obj.owner
    return None


def container_entries(root, files, resolver, graph):
    for path in files:
        candidate = root / path
        try:
            info = candidate.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_FILE_BYTES:
                continue
            with candidate.open("rb") as stream:
                data = stream.read(MAX_FILE_BYTES + 1)
            command = docker_command(data.decode()) if len(data) <= MAX_FILE_BYTES else None
        except (OSError, UnicodeError):
            continue
        if not command:
            continue
        image, argv, line = command
        target = container_target(image, argv, resolver)
        if not target:
            continue
        role, name, target_id = target
        file = path.as_posix()
        image_name = re.sub(r"(?:^dockerfile\.?|\.dockerfile$)", "", path.name, flags=re.I)
        title = name if role == "Lambda" else (image_name or name)
        label = f"{role} · {title}"
        id_ = f"docker:{file}:{line}"
        detail = " ".join(argv)
        graph["nodes"].append(dict(id=id_, kind="entry", label=label, launchRole=role, path=file,
                                   line=line, endLine=line, detail=detail))
        graph["edges"].append(edge(id_, target_id, "starts", file, line, detail))
        yield id_


def analyze(root):
    root = Path(root).resolve()
    graph = dict(nodes=[], edges=[], entries=[], warnings=[])

    def warn(message):
        if len(graph["warnings"]) < 50:
            graph["warnings"].append(message)
        elif len(graph["warnings"]) == 50:
            graph["warnings"].append("Additional scan warnings omitted.")

    if not root.is_dir():
        warn("The selected folder is unavailable.")
        return graph
    modules = []
    calls = symbols = 0
    dockerfiles = []
    for path, tree in sources(root, warn, dockerfiles):
        try:
            m = Module(path, tree)
        except RecursionError:
            warn(f"Skipped deeply nested Python file: {path}")
            continue
        calls += sum(len(scope.calls) for scope in m.scopes)
        symbols += len(m.nodes)
        if calls > MAX_CALLS or symbols > MAX_SYMBOLS:
            warn("Python scan reached the symbol or call count limit.")
            break
        modules.append(m)
        graph["nodes"].extend(m.nodes)
        graph["edges"].extend(m.edges)

    resolver = Resolver(modules, root)
    fallback = []
    for m in modules:
        for scope in m.scopes:
            if not scope.id:
                continue
            if scope.kind == "function" and scope.parent is m.root and scope.name in {"main", "cli"}:
                fallback.append(scope.id)
            for chain, line, column, conditions in scope.calls:
                target = resolver.call(scope, chain)
                if target:
                    detail = chain + "()" + (" when " + conditions if conditions else "")
                    link = edge(scope.id, target.id, "calls", m.path, line, detail, column)
                    if conditions:
                        link["condition"] = conditions
                    graph["edges"].append(link)

    connect_web_routes(modules, resolver, graph)
    entries = [id_ for m in modules for id_ in m.routes]
    entries.extend(container_entries(root, dockerfiles, resolver, graph))
    entries.extend(id_ for m in modules for id_ in m.mains)
    if not entries:
        entries = fallback
    if not entries:
        called = {e["to"] for e in graph["edges"] if e["from"] != e["to"]}
        public = [s.id for m in modules for s in m.scopes if s.kind == "function"
                  and s.parent.kind in {"module", "class"} and not s.name.split(".")[-1].startswith("_")]
        candidates = public or [n["id"] for n in graph["nodes"] if n["kind"] == "function"]
        entries = [id_ for id_ in candidates if id_ not in called] or candidates
    graph["entries"] = entries
    return graph


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("Usage: indexer.py WORKSPACE_FOLDER")
    folder = Path(sys.argv[1]).resolve()
    result = analyze(folder)
    # Isolated Python deliberately omits even this trusted extension directory.
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from infra import enrich

    if folder.is_dir():
        enrich(folder, result)
    print(json.dumps(result, separators=(",", ":")))
