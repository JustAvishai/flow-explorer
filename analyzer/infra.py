"""Source-backed GCP Pub/Sub links. Reads source text without evaluating HCL or Python."""
import ast
from collections import defaultdict
from dataclasses import dataclass, field
import os
from pathlib import Path
import re
import stat


# This reader handles blocks and balanced attribute expressions in native HCL.
# Opaque strings, comments and heredocs cannot introduce resource declarations.
_TOKEN = re.compile(
    r'(?P<comment>\#[^\n]*|//[^\n]*|/\*[\s\S]*?\*/)'
    r'|(?P<heredoc><<-?\s*(?P<marker>[\w-]+)[^\n]*\n[\s\S]*?^\s*(?P=marker)\s*$)'
    r'|(?P<string>"(?:\\.|[^"\\$]|\$(?!\{)|\$\{(?:[^"}]|"(?:\\.|[^"\\])*")*\})*")'
    r'|(?P<word>[\w-]+)|(?P<newline>\n)|(?P<space>[^\S\n]+)|(?P<symbol>.)', re.M)
_HOLE = re.compile(r'\$\{[^{}]+\}')
_REF = re.compile(r'(google_[\w]+)\.([\w-]+)(?:\[[^\]]+\])?\.(name|id|uri|url)$')
_FUN = (ast.FunctionDef, ast.AsyncFunctionDef)
_SKIP = {'__pycache__', '__pypackages__', 'node_modules', 'vendor', 'third_party', 'venv', 'env',
         'dist', 'out', 'build', 'target', 'generated', 'coverage', 'cdk.out', 'site-packages',
         'dist-packages', 'test', 'tests', 'fixtures', 'testdata'}
_MAX_FILES = 1800
_MAX_BYTES = 16 * 1024 * 1024
_MAX_FILE_BYTES = 1024 * 1024


@dataclass(frozen=True)
class Value:
    text: str
    path: str
    line: int

    @property
    def location(self):
        return f'{self.path}:{self.line}'


@dataclass
class Block:
    words: tuple
    path: str
    line: int
    end: int
    attrs: dict = field(default_factory=dict)
    children: list = field(default_factory=list)

    @property
    def scope(self):
        return str(Path(self.path).parent)

    @property
    def reference(self):
        return '.'.join(self.words[1:])

    @property
    def id(self):
        return f'tf:{self.path}:{self.reference}:{self.line}'


def _tokens(source):
    line = 1
    for token in _TOKEN.finditer(source):
        kind, raw = token.lastgroup, token.group()
        if kind not in ('comment', 'space'):
            yield raw, line, token.start(), token.end()
        line += raw.count('\n')


def _blocks(path, source):
    tokens = list(_tokens(source))
    root = Block((), path, 1, 1)
    stack, i = [root], 0
    while i < len(tokens):
        text, line, _, _ = tokens[i]
        if text == '}' and len(stack) > 1:
            stack.pop().end = line
        elif re.fullmatch(r'[\w-]+', text):
            if i + 1 < len(tokens) and tokens[i + 1][0] == '=':
                start = i + 2
                i = _expression_end(tokens, start)
                if start < i:
                    raw = source[tokens[start][2]:tokens[i - 1][3]]
                    stack[-1].attrs[text] = Value(raw.strip(), path, line)
                continue
            j = i + 1
            while j < len(tokens) and tokens[j][0].startswith('"'):
                j += 1
            if j < len(tokens) and tokens[j][0] == '{':
                words = tuple(t[0].strip('"') for t in tokens[i:j])
                child = Block(words, path, line, line)
                stack[-1].children.append(child)
                stack.append(child)
                i = j
        i += 1
    return root.children


def _expression_end(tokens, i):
    depth = 0
    while i < len(tokens):
        text = tokens[i][0]
        if not depth and text in ('\n', '}'):
            break
        depth += int(text in ('{', '[', '(')) - int(text in ('}', ']', ')'))
        i += 1
    return i


def _one(items):
    return items[0] if len(items) == 1 else None


class Terraform:
    def __init__(self, root, blocks):
        self.resources = [b for b in blocks if b.words[:1] == ('resource',) and len(b.words) == 3]
        self.locals, self.calls, self.refs = defaultdict(list), defaultdict(list), defaultdict(list)
        for b in self.resources:
            self.refs[b.scope, b.reference].append(b)
        for b in blocks:
            if b.words == ('locals',):
                for key, value in b.attrs.items():
                    self.locals[b.scope, key].append(value)
            if b.words[:1] == ('module',) and 'source' in b.attrs:
                src = b.attrs['source'].text.strip('"')
                if src.startswith(('./', '../')):
                    target = (root / b.scope / src).resolve()
                    if target.is_relative_to(root):
                        self.calls[str(target.relative_to(root))].append(b)

    def ref(self, scope, expr):
        parts = _REF.fullmatch(expr)
        if parts:
            return _one(self.refs[scope, '.'.join(parts.groups()[:2])])
        return None

    def resolve(self, value, scope, seen=(), budget=None):
        """Return a display template and every source location used to derive it."""
        if budget is None:
            budget = [128]
        budget[0] -= 1
        if not value or budget[0] < 0 or len(seen) > 10 or (value.text, scope) in seen:
            return None, []
        raw = value.text
        seen = (*seen, (raw, scope))
        if raw.startswith('{'):
            mapping = re.fullmatch(r'\{\s*for\s+[\w]+\s+in\s+[^:]+:\s*[\w]+\s*=>\s*(".*")\s*\}', raw, re.S)
            if not mapping:
                return None, []
            raw = mapping.group(1)
        if raw.startswith('"') and raw.endswith('"'):
            evidence = [value.location]
            def interpolate(m):
                inner = Value(m[0][2:-1], value.path, value.line)
                resolved, refs = self.resolve(inner, scope, seen, budget)
                if resolved is not None:
                    evidence.extend(refs)
                    return resolved
                return m[0]
            if len(raw) > 4096 or raw.count('${') > 16:
                return None, []
            return _HOLE.sub(interpolate, raw[1:-1])[:4096], list(dict.fromkeys(evidence))
        ref = re.fullmatch(r'(local|var)\.([\w-]+)(?:\[each\.(?:key|value)\])?', raw)
        if not ref:
            return None, []
        if ref[1] == 'local':
            next_value = _one(self.locals[scope, ref[2]])
        else:
            module = _one(self.calls[scope])
            if not module:
                return None, []
            next_value, scope = module.attrs.get(ref[2]), module.scope
        resolved, refs = self.resolve(next_value, scope, seen, budget)
        return resolved, [value.location, *refs]


def _children(block, kind):
    for child in block.children:
        if child.words == (kind,):
            yield child
        yield from _children(child, kind)


def _qualifier(block):
    return ' Conditional on ' + block.attrs['count'].text + '.' if 'count' in block.attrs else ''


def _node(graph, identifier, kind, label, source, end, detail):
    graph['nodes'].append(dict(id=identifier, kind=kind, label=label, path=source.path,
                               line=source.line, endLine=end, detail=detail))


def _edge(graph, start, end, label, source, detail, **metadata):
    graph['edges'].append(dict(id=f'tf:{start}>{end}@{source.path}:{source.line}',
                               **{'from': start, 'to': end}, label=label, path=source.path,
                               line=source.line, detail=detail, **metadata))


def _source_paths(root, graph):
    paths, total = [], 0
    for count, (folder, dirs, files) in enumerate(os.walk(root)):
        if count >= 4000:
            graph['warnings'].append('Infrastructure scan reached its directory limit.')
            break
        dirs[:] = sorted(d for d in dirs if not d.startswith('.') and d not in _SKIP
                         and not Path(folder, d).is_symlink())
        for name in sorted(files):
            if (not name.endswith(('.py', '.tf')) or name.startswith(('.', 'test_')) or
                    name.endswith(('_test.py', '_pb2.py', '_pb2_grpc.py', '_generated.py')) or name == 'conftest.py'):
                continue
            path = Path(folder, name)
            try:
                meta = path.lstat()
                if not stat.S_ISREG(meta.st_mode) or meta.st_size > _MAX_FILE_BYTES:
                    continue
                if len(paths) >= _MAX_FILES or total + meta.st_size > _MAX_BYTES:
                    graph['warnings'].append('Infrastructure scan reached its file count or size limit.')
                    return paths
                total += meta.st_size
                paths.append(path)
            except OSError:
                continue
    return paths


def _sources(root, paths, extension):
    for path in paths:
        if path.suffix != extension:
            continue
        try:
            with path.open('rb') as stream:
                raw = stream.read(_MAX_FILE_BYTES + 1)
            if len(raw) <= _MAX_FILE_BYTES:
                yield path.relative_to(root).as_posix(), raw.decode('utf-8')
        except (ValueError, OSError):
            continue


def _scoped_nodes(fn):
    todo = list(fn.body)
    while todo:
        item = todo.pop()
        if isinstance(item, _FUN + (ast.ClassDef, ast.Lambda)):
            continue
        yield item
        todo.extend(ast.iter_child_nodes(item))


def _literal(node):
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None


def _leaf(node):
    return node.id if isinstance(node, ast.Name) else getattr(node, 'attr', None)


def _environment_args(call):
    args = [_literal(v) for v in call.args]
    if args[:2] != ['run', 'deploy'] and args[:3] != ['gcloud', 'run', 'deploy']:
        return
    for i, arg in enumerate(args[:-1]):
        if arg not in ('--set-env-vars', '--update-env-vars') or not args[i + 1]:
            continue
        values, delimiter = args[i + 1], ','
        if values.startswith('^') and '^' in values[1:]:
            delimiter, values = values[1:].split('^', 1)
        if not delimiter:
            continue
        for assignment in values.split(delimiter):
            key, _, val = assignment.partition('=')
            if re.fullmatch(r'[A-Za-z_][\w]*', key) and re.fullmatch(r'[\w.~%+/-]+', val):
                yield key, val, call.args[i + 1].lineno


def _settings_class(cls):
    if 'BaseSettings' not in [_leaf(b) for b in cls.bases]:
        return {}
    cfg = [n.value for n in cls.body if isinstance(n, ast.Assign) and
           any(_leaf(t) == 'model_config' for t in n.targets) and isinstance(n.value, ast.Call)]
    opts = {kw.arg: kw.value for c in cfg for kw in c.keywords}
    prefix = _literal(opts.get('env_prefix')) if 'env_prefix' in opts else ''
    if prefix is None:
        return {}
    result = {}
    for n in cls.body:
        if not isinstance(n, ast.AnnAssign) or not isinstance(n.target, ast.Name):
            continue
        if isinstance(n.value, ast.Call) and any(kw.arg in ('alias', 'validation_alias') for kw in n.value.keywords):
            continue
        env_key = prefix + n.target.id
        sensitive = opts.get('case_sensitive')
        if not (isinstance(sensitive, ast.Constant) and sensitive.value is True):
            env_key = env_key.upper()
        result[n.target.id] = (env_key, n.lineno)
    return result


def _module_name(path):
    return path[:-3].replace('/', '.').removesuffix('.__init__')


class PythonSources:
    def __init__(self):
        self.env, self.settings, self.modules = defaultdict(list), {}, {}

    def add(self, path, source):
        if not any(token in source for token in ('publish', 'BaseSettings', '--set-env-vars', '--update-env-vars')):
            return
        try:
            tree = ast.parse(source)
        except (ValueError, SyntaxError, RecursionError):
            return
        self.modules[path] = tree
        for item in tree.body:
            if isinstance(item, ast.ClassDef):
                fields = _settings_class(item)
                if fields:
                    self.settings[path, item.name] = fields
        if '--set-env-vars' in source or '--update-env-vars' in source:
            for call in (n for n in ast.walk(tree) if isinstance(n, ast.Call)):
                for key, val, line in _environment_args(call):
                    self.env[key].append(Value(val, path, line))

    def setting(self, path, fn, attr):
        if not isinstance(attr.value, ast.Name):
            return None
        modules = [n.module for n in self.modules[path].body if isinstance(n, ast.ImportFrom) and n.module]
        results = []
        for (src, name), fields in self.settings.items():
            if src != path and not any(_module_name(src) == m or _module_name(src).endswith('.' + m) for m in modules):
                continue
            params = [p for p in fn.args.args if p.arg == attr.value.id]
            if not params or not (name.lower() == attr.value.id.lower() or _leaf(params[0].annotation) == name):
                continue
            if attr.attr in fields:
                key, line = fields[attr.attr]
                results.append((key, f'{src}:{line}'))
        return _one(results)


class Publisher:
    def __init__(self, py, path, fn):
        self.py, self.path, self.fn = py, path, fn
        self.assigned = defaultdict(list)
        for stmt in _scoped_nodes(fn):
            if isinstance(stmt, (ast.Assign, ast.AnnAssign)):
                for name in stmt.targets if isinstance(stmt, ast.Assign) else [stmt.target]:
                    if isinstance(name, ast.Name) and stmt.value is not None:
                        self.assigned[name.id].append(stmt.value)

    def candidates(self, expr, before, depth=0):
        if depth > 12 or expr is None:
            return []
        location = f'{self.path}:{expr.lineno}'
        if isinstance(expr, ast.Name):
            earlier = [v for v in self.assigned[expr.id] if v.lineno <= before]
            value = _one(earlier)
            return self.candidates(value, value.lineno, depth + 1) if value else []
        if isinstance(expr, ast.BoolOp) and isinstance(expr.op, ast.Or):
            return [(val, f'Conditional alternative at {location}. {why}') for alt in expr.values
                    for val, why in self.candidates(alt, before, depth + 1)]
        if isinstance(expr, ast.IfExp):
            return [(val, f'Conditional alternative at {location}. {why}') for alt in (expr.body, expr.orelse)
                    for val, why in self.candidates(alt, before, depth + 1)]
        if isinstance(expr, ast.Call) and isinstance(expr.func, ast.Name):
            helpers = [f for f in self.py.modules[self.path].body if isinstance(f, _FUN) and f.name == expr.func.id]
            helper = _one(helpers)
            if helper and helper is not self.fn:
                visitor = Publisher(self.py, self.path, helper)
                return [(v, f'{helper.name} at {location}. {why}') for r in _scoped_nodes(helper)
                        if isinstance(r, ast.Return) for v, why in visitor.candidates(r.value, r.lineno, depth + 1)]
        if isinstance(expr, ast.Attribute):
            setting = self.py.setting(self.path, self.fn, expr)
            if setting:
                key, field_ref = setting
                deployments = self.py.env[key]
                if len({v.text for v in deployments}) == 1:
                    v = deployments[0]
                    return [(v.text, f'{key} (settings field {field_ref}, deployment value {v.location}).')]
        if isinstance(expr, ast.JoinedStr):
            template = ''.join('${' + ast.unparse(v.value) + '}' if isinstance(v, ast.FormattedValue) else str(v.value) for v in expr.values)
            return [(template, f'Python template {template} at {location}.')]
        val = _literal(expr)
        return [(val, f'Literal at {location}.')] if val else []

    def targets(self, call):
        dest = call.args[0] if call.args else next((k.value for k in call.keywords if k.arg == 'topic'), None)
        if isinstance(dest, ast.Name):
            dest = _one([v for v in self.assigned[dest.id] if v.lineno <= call.lineno])
        if (isinstance(dest, ast.Call) and isinstance(dest.func, ast.Attribute) and dest.func.attr == 'topic_path' and
                ast.dump(dest.func.value) == ast.dump(call.func.value)):
            arg = dest.args[1] if len(dest.args) >= 2 else next((k.value for k in dest.keywords if k.arg == 'topic'), None)
            return self.candidates(arg, dest.lineno)
        literal = _literal(dest)
        if literal and re.fullmatch(r'projects/[^/]+/topics/[^/]+', literal):
            return [(literal.split('/')[-1], f'Pub/Sub topic path at {self.path}:{dest.lineno}.')]
        return []


def _matches(candidate, template):
    candidate = candidate.split('/topics/')[-1]
    if not _HOLE.sub('', template):
        return False
    if _HOLE.search(candidate):
        return _HOLE.sub('{}', candidate) == _HOLE.sub('{}', template)
    pattern = r'[\w.%+~-]+'.join(re.escape(s) for s in _HOLE.split(template))
    return re.fullmatch(pattern, candidate) is not None


def _publishers(graph, py, topics):
    functions = {(n['path'], n['line']): n for n in graph['nodes'] if n['kind'] == 'function'}
    for path, tree in py.modules.items():
        for fn in (f for f in ast.walk(tree) if isinstance(f, _FUN)):
            node = functions.get((path, fn.lineno))
            if not node:
                continue
            resolver = None
            for call in _scoped_nodes(fn):
                if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute) and call.func.attr == 'publish'):
                    continue
                resolver = resolver or Publisher(py, path, fn)
                seen = set()
                for candidate, why in resolver.targets(call):
                    matches = [t for t in topics if _matches(candidate, t[1])]
                    if len(matches) != 1:
                        continue
                    topic, name, refs = matches[0]
                    if topic.id in seen:
                        continue
                    seen.add(topic.id)
                    detail = f'{why} Matches declared name {name} ({", ".join(refs)}).{_qualifier(topic)}'
                    inferred = _HOLE.search(name) or _HOLE.search(candidate) or 'deployment value' in why or 'Conditional' in why
                    _edge(graph, node['id'], topic.id, 'Publishes · inferred' if inferred else 'Publishes',
                          Value('', path, call.lineno), detail, operation=ast.unparse(call.func))


def _push(graph, tf, subscription, topic, push, endpoints):
    match = re.fullmatch(r'"\$\{([^}]+)\}(/[^"$?#]*)?"', push.text)
    if not match:
        return
    service = tf.ref(subscription.scope, match[1])
    if not service or service.words[1] not in ('google_cloud_run_v2_service', 'google_cloud_run_service'):
        return
    route = match[2] or '/'
    detail = f'{subscription.reference} pushes to {service.reference}{route}.{_qualifier(subscription)}'
    _edge(graph, topic.id, service.id, 'Push subscription', push, detail)
    commands = [(a, re.search(r'"-m"\s*,\s*"([\w.]+)"', a.text))
                for c in _children(service, 'containers') for a in [c.attrs.get('command')] if a]
    modules = [m[1].replace('.', '/') + '.py' for a, m in commands if m]
    if len(modules) != 1:
        return
    targets = [n for n in endpoints if n['label'] == 'POST ' + route and
               (n['path'] == modules[0] or n['path'].endswith('/' + modules[0]))]
    endpoint = _one(targets)
    if endpoint:
        detail = f'Push URL at {push.location} and Python module in the container command identify {endpoint["label"]}.'
        cmd = next(a for a, m in commands if m)
        if not any(e['from'] == service.id and e['to'] == endpoint['id'] for e in graph['edges']):
            _edge(graph, service.id, endpoint['id'], 'POST to handler', cmd, detail)


def _subscriptions(graph, tf):
    endpoints = [n for n in graph['nodes'] if n['kind'] == 'endpoint']
    for sub in tf.resources:
        if sub.words[1] != 'google_pubsub_subscription' or 'topic' not in sub.attrs:
            continue
        topic = tf.ref(sub.scope, sub.attrs['topic'].text)
        if not topic or topic.words[1] != 'google_pubsub_topic':
            continue
        for block in sub.children:
            if block.words == ('push_config',) and 'push_endpoint' in block.attrs:
                _push(graph, tf, sub, topic, block.attrs['push_endpoint'], endpoints)
            if block.words == ('bigquery_config',) and 'table' in block.attrs:
                table = block.attrs['table']
                name, refs = tf.resolve(table, sub.scope)
                target = f'{sub.id}:table:{table.line}'
                _node(graph, target, 'table', name or table.text, table, block.end, f'BigQuery destination in {sub.reference}.')
                detail = f'{sub.reference} uses {sub.attrs["topic"].text} at {sub.attrs["topic"].location}. Table expression {table.text} ({", ".join(refs)}).'
                _edge(graph, topic.id, target, 'Writes to BigQuery', table, detail + _qualifier(sub))


def enrich(root: Path, graph: dict):
    root = root.resolve()
    py, blocks = PythonSources(), []
    paths = _source_paths(root, graph)
    for path, source in _sources(root, paths, '.tf'):
        blocks.extend(_blocks(path, source))
    tf = Terraform(root, blocks)
    if not tf.resources:
        return
    topics = []
    kinds = {'google_pubsub_topic': 'topic', 'google_cloud_run_v2_service': 'service', 'google_cloud_run_service': 'service'}
    for b in tf.resources:
        kind = kinds.get(b.words[1])
        if not kind:
            continue
        name, refs = tf.resolve(b.attrs.get('name'), b.scope)
        label = name or b.reference
        _node(graph, b.id, kind, label, b, b.end, f'{b.reference}. Declared in {b.path}:{b.line}.{_qualifier(b)}')
        if kind == 'topic' and name:
            topics.append((b, name, refs))
        if kind == 'service':
            for env in _children(b, 'env'):
                key, val = env.attrs.get('name'), env.attrs.get('value')
                if key and val and re.fullmatch(r'"[A-Z_][A-Z_0-9]*"', key.text):
                    result, _ = tf.resolve(val, env.scope)
                    if result:
                        py.env[key.text.strip('"')].append(Value(result, env.path, val.line))
    _subscriptions(graph, tf)
    if topics:
        for path, source in _sources(root, paths, '.py'):
            py.add(path, source)
        _publishers(graph, py, topics)
