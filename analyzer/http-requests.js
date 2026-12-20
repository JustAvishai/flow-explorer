'use strict';

function requestPath(ts, arg) {
  if (!arg) return;
  let value;
  if (ts.isStringLiteralLike(arg)) value = arg.text;
  else if (ts.isTemplateExpression(arg)) {
    value = arg.head.text;
    for (const span of arg.templateSpans) {
      if (/[?#]/.test(value)) break;
      // Only an entire path segment can stand in for a route parameter.
      if (!value.endsWith('/') || (span.literal.text && !/^[/#?]/.test(span.literal.text))) return;
      value += '{}' + span.literal.text;
    }
  } else return;
  value = value.split(/[?#]/, 1)[0];
  if (value.length <= 2048 && value.startsWith('/') && !value.startsWith('//') &&
      !value.includes('\\') && !/(?:^|\/)\.{1,2}(?:\/|$)/.test(value)) return value;
}

function requestMethod(ts, options) {
  if (!options) return 'GET';
  if (!ts.isObjectLiteralExpression(options)) return;
  let method = 'GET';
  for (const prop of options.properties) {
    if (ts.isSpreadAssignment(prop) || ts.isComputedPropertyName(prop.name)) method = undefined;
    else if (prop.name.text === 'method') {
      method = ts.isPropertyAssignment(prop) && ts.isStringLiteralLike(prop.initializer)
        ? prop.initializer.text.toUpperCase() : undefined;
    }
  }
  return method;
}

function collectRequests(sites, checker, definitions, changedBindings, isBuiltinName, expressionTarget, metadata) {
  const ts = require('../vendor/typescript/typescript.js');
  const wrappers = new Map();
  const requests = [];
  function record(site, arg, method, via) {
    const path = requestPath(ts, arg);
    if (!path) return;
    const location = site.source.getLineAndCharacterOfPosition(arg.getStart(site.source));
    requests.push({from: site.owner, method, url: path, path: metadata.get(site.source).relative,
      line: location.line + 1, startColumn: location.character + 1, via});
  }
  for (const site of sites) {
    const call = site.node;
    if (!ts.isCallExpression(call) || !isBuiltinName(call.expression, 'fetch')) continue;
    const arg = call.arguments[0], method = requestMethod(ts, call.arguments[1]);
    if (!arg || !method) continue;
    if (!ts.isIdentifier(arg)) { record(site, arg, method); continue; }
    const binding = checker.getSymbolAtLocation(arg);
    const param = binding?.valueDeclaration;
    if (!param || !ts.isParameter(param) || changedBindings.has(binding) || definitions.get(param.parent) !== site.owner) continue;
    if (!wrappers.has(site.owner)) wrappers.set(site.owner, []);
    const line = site.source.getLineAndCharacterOfPosition(call.getStart(site.source)).line + 1;
    wrappers.get(site.owner).push({index: param.parent.parameters.indexOf(param), method, via: metadata.get(site.source).relative + ':' + line});
  }
  if (wrappers.size) {
    for (const site of sites) {
      const call = site.node;
      if (!ts.isCallExpression(call) || !call.arguments.some(arg => ts.isStringLiteralLike(arg) || ts.isTemplateExpression(arg))) continue;
      for (const wrapper of wrappers.get(expressionTarget(call.expression)) || []) {
        record(site, call.arguments[wrapper.index], wrapper.method, wrapper.via);
      }
    }
  }
  return requests;
}

// Only link a same-origin path to a unique mounted endpoint with the same verb.
function linkRequests(graph, requests) {
  const routes = new Map();
  for (const n of graph.nodes) {
    if (!n.mountedRoute) continue;
    const space = n.label.indexOf(' ');
    const segments = n.label.slice(space + 1).split('/');
    const key = n.label.slice(0, space) + ':' + segments.length;
    if (!routes.has(key)) routes.set(key, []);
    routes.get(key).push({n, segments});
  }
  const added = new Set();
  for (const request of requests) {
    const segments = request.url.split('/');
    const candidates = routes.get(request.method + ':' + segments.length) || [];
    const matches = candidates.filter(route => route.segments.every((token, i) =>
      token === segments[i] || (/^\{\w+\}$/.test(token) && segments[i] !== '')));
    if (matches.length !== 1) continue;
    const to = matches[0].n;
    const id = 'request:' + JSON.stringify([request.from, to.id, request.line, request.startColumn]);
    if (added.has(id)) continue;
    added.add(id);
    graph.edges.push({id, from:request.from, to:to.id, label:'requests', path:request.path,
      line:request.line, startColumn:request.startColumn, detail:'Matches the local route ' + to.label +
        (request.via ? ' via fetch at ' + request.via : ' at this fetch call')});
  }
}

module.exports = {collectRequests, linkRequests};
