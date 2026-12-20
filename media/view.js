(() => {
  'use strict';

  const vscode = acquireVsCodeApi();
  const $ = id => document.getElementById(id);
  const make = (tag, className, value) => {
    const item = document.createElement(tag);
    if (className) item.className = className;
    if (value !== undefined) item.textContent = String(value);
    return item;
  };
  const paths = {
    module: ['M3 6h7l2 3h9v11H3z'],
    file: ['M6 3h8l4 4v14H6z', 'M14 3v5h4'],
    entry: ['M5 4l14 8-14 8z'],
    symbol: ['m7 6-5 6 5 6m10-12 5 6-5 6'],
    endpoint: ['M4 8h11m-3-3 3 3-3 3', 'M20 16H9m3-3-3 3 3 3'],
    service: ['M4 5h16v6H4zM4 14h16v5H4z', 'M7 8h.1M7 16.5h.1'],
    topic: ['M3 7h9m-4 5h9m-4 5h8', 'm9 4 3 3-3 3m5-1 3 3-3 3m4-1 3 3-3 3'],
    function: ['m8 6-5 6 5 6m8-12 5 6-5 6m-3-14-2 16'],
    table: ['M4 5h16v14H4zM4 10h16M10 10v9'],
    external: ['M13 4h7v7m0-7L10 14', 'M10 6H5v13h13v-5'],
    down: ['m6 9 6 6 6-6'],
    right: ['m9 6 6 6-6 6'],
    loop: ['M6 8h9a5 5 0 0 1 0 10h-2', 'm9 4-4 4 4 4'],
    arrow: ['M.5 0v9q0 7 7 7h11q7 0 7 7v12', 'm21.5 31 4 4 4-4']
  };

  function icon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', name === 'arrow' ? '0 0 33 36' : '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    if (name === 'arrow') svg.classList.add('edge-arrow');
    for (const d of paths[name] || paths.function) {
      const path = document.createElementNS(ns, 'path');
      path.setAttribute('d', d);
      svg.append(path);
    }
    return svg;
  }

  function button(className, label, click) {
    const b = make('button', className);
    b.type = 'button';
    b.title = label;
    b.setAttribute('aria-label', label);
    b.addEventListener('click', click);
    return b;
  }

  const kindNames = { endpoint: 'Endpoint', service: 'Service', topic: 'Topic', table: 'Table', function: 'Function', file: 'File', module: 'Module', entry: 'Entry point', symbol: 'Symbol', event: 'Event' };
  const storage = vscode.getState() || {};
  const pageSize = 12;
  const projectionEdgeLimit = 1600;
  let nodes = new Map();
  let edges = new Map();
  let outgoing = new Map();
  let projections = new Map();
  let workspace = '';
  let entry = '';
  let chosenEntry = '';
  let mode = 'overview';
  let selection;
  let overrides = new Map();
  let pageSizes = new Map();
  const openTraces = new Set();
  const traceCalls = new Map();
  const directBranches = new Set();
  let visibleLimit = 90;
  let focusAfterRender;
  let selectionTrigger;
  let loaded = false;
  let mapRequest = 0;
  let mapScene;

  function kindName(n) { return kindNames[n.kind] || 'Symbol'; }
  function nodeName(n) { return String(n.label || n.id); }
  function siteText(record) {
    if (!record.path) return '';
    return record.path + (Number(record.line) > 0 ? ':' + record.line : '');
  }
  function basename(path) { return String(path || '').split(/[/\\]/).pop(); }
  function shortSite(record) {
    return record.path ? basename(record.path) + (Number(record.line) > 0 ? ':' + record.line : '') : '';
  }
  function edgeName(e) { return String(e.label || 'calls'); }
  function postSource(type, id) { vscode.postMessage({ type, id }); }
  function say(message) { $('announcement').textContent = message; }

  function loadGraph(data) {
    const payload = data.graph || {};
    const nextWorkspace = String(data.workspace || '');
    const prevEntry = loaded && workspace === nextWorkspace ? chosenEntry : storage.workspace === nextWorkspace ? storage.chosenEntry : '';
    const prevMode = loaded && workspace === nextWorkspace ? mode : storage.workspace === nextWorkspace ? storage.mode : '';
    workspace = nextWorkspace;
    nodes = new Map();
    edges = new Map();
    outgoing = new Map();
    projections = new Map();
    for (const n of payload.nodes || []) {
      if (n && typeof n.id === 'string') nodes.set(n.id, n);
    }
    for (const e of payload.edges || []) {
      if (!e || typeof e.id !== 'string' || !nodes.has(e.from) || !nodes.has(e.to)) continue;
      edges.set(e.id, e);
      if (!outgoing.has(e.from)) outgoing.set(e.from, []);
      outgoing.get(e.from).push(e);
    }
    const preferred = payload.preferredEntry || payload.entries?.[0] || nodes.keys().next().value;
    chosenEntry = nodes.has(data.focusEntry) ? data.focusEntry : nodes.has(prevEntry) ? prevEntry : '';
    entry = chosenEntry || preferred || '';
    mode = data.focusEntry ? 'calls' : ['overview', 'calls'].includes(prevMode) ? prevMode : 'archify';
    loaded = true;
    $('workspace').textContent = workspace;
    $('workspace').title = workspace;
    $('refresh').disabled = false;
    $('canvas').setAttribute('aria-busy', 'false');
    updateEntryButton();
    showWarnings(Array.isArray(payload.warnings) ? payload.warnings : []);
    resetGraphView();
    say(nodes.size ? 'Loaded ' + nodes.size + ' source nodes.' : 'No source nodes found.');
  }

  function updateEntryButton() {
    const node = nodes.get(entry);
    $('entry-name').textContent = node ? nodeName(node) : 'No entry points';
    $('entry').disabled = !nodes.size;
    $('entry').title = node ? 'Change starting point · ' + siteText(node) : '';
    $('entry').setAttribute('aria-label', node ? 'Change starting point: ' + nodeName(node) : 'Choose a starting point');
    if (node) vscode.postMessage({type: 'entryChanged', id: entry});
  }

  function showWarnings(values) {
    const panel = $('warnings');
    panel.hidden = !values.length;
    panel.querySelector('summary').textContent = values.length + (values.length === 1 ? ' scan note' : ' scan notes');
    panel.querySelector('ul').replaceChildren(...values.map(w => make('li', '', w)));
  }

  function resetGraphView() {
    overrides.clear();
    pageSizes.clear();
    openTraces.clear();
    traceCalls.clear();
    directBranches.clear();
    visibleLimit = 90;
    selection = undefined;
    selectionTrigger = undefined;
    $('inspector').hidden = true;
    $('canvas').scrollTop = 0;
    $('canvas').scrollLeft = 0;
    $('archify').setAttribute('aria-pressed', String(mode === 'archify'));
    $('archify').disabled = !entry;
    $('overview').setAttribute('aria-pressed', String(mode === 'overview'));
    $('calls').setAttribute('aria-pressed', String(mode === 'calls'));
    $('overview').disabled = !entry;
    $('calls').disabled = !entry;
    vscode.setState({ workspace, chosenEntry, mode });
    render();
  }

  function changeRoot(id, nextMode, choose = true) {
    if (!nodes.has(id)) return;
    if (choose) chosenEntry = id;
    entry = id;
    mode = nextMode;
    updateEntryButton();
    resetGraphView();
    $('canvas').focus({ preventScroll: true });
  }

  function rawConnections(id) {
    return (outgoing.get(id) || []).map(edge => ({ edge, path: [edge.id] }));
  }

  // Each overview arrow keeps its real final edge and the intervening call-site IDs.
  // A shared helper is visited once per origin, and individual call sites stay available in the full tree.
  function overviewBranches(items) {
    if (items.length <= 4) return items;
    const picked = new Set();
    const targets = new Set();
    const add = connection => {
      if (picked.size < 4 && !targets.has(connection.edge.to)) {
        picked.add(connection);
        targets.add(connection.edge.to);
      }
    };
    const routeGroups = new Set();
    for (const c of items) {
      const target = nodes.get(c.edge.to);
      if (!target.mountedRoute) continue;
      const group = target.label.split(' ')[1].split('/').slice(0, 3).join('/');
      if (!routeGroups.has(group)) { routeGroups.add(group); add(c); }
    }
    for (const c of items) if (outgoing.has(c.edge.to)) add(c);
    for (const c of items) add(c);
    return [...items.filter(c => picked.has(c)), ...items.filter(c => !picked.has(c))];
  }

  function connections(id, branchMode) {
    if (branchMode === 'calls') return { items: rawConnections(id), clipped: false };
    if (projections.has(id)) return projections.get(id);
    const seen = new Set([id]);
    const queue = [{ id, trail: [] }];
    const items = [];
    let scanned = 0;
    let clipped = false;
    scan: for (let cursor = 0; cursor < queue.length; cursor++) {
      const hop = queue[cursor];
      for (const edge of outgoing.get(hop.id) || []) {
        if (++scanned > projectionEdgeLimit) { clipped = true; break scan; }
        if (['imports', 'exports', 'defines', 'exposes method'].includes(edge.label)) continue;
        const target = nodes.get(edge.to);
        const trail = [...hop.trail, edge.id];
        if (['endpoint', 'topic', 'service', 'table'].includes(target.kind)) {
          items.push({ edge, path: trail });
        } else if ((target.kind === 'function' || (target.kind === 'module' && ['starts', 'loads'].includes(edge.label))) && !seen.has(target.id)) {
          seen.add(target.id);
          if (trail.length < 30) queue.push({ id: target.id, trail });
          else clipped = true;
        }
      }
    }
    const result = { items: overviewBranches(items.length ? items : rawConnections(id)), clipped };
    projections.set(id, result);
    return result;
  }

  function edgeType(e) {
    const path = String(e.path || '');
    if (e.label === 'defines') return 'Declaration';
    if (e.label === 'imports' || e.label === 'loads') return 'Module reference';
    if (e.label === 'calls' || e.label === 'constructs') return 'Call site';
    if (e.label === 'handles') return 'Route handler';
    if (e.label === 'requests') return 'HTTP request';
    if (e.label === 'registers') return 'Route registration';
    if (/\.(?:tf|ya?ml|json|toml|hcl)(?:$|\.)/i.test(path)) return 'Configuration';
    if (/\.(?:py|tsx?|jsx?|mjs|cjs)$/i.test(path)) return 'Call site';
    return 'Connection';
  }

  function render() {
    const canvas = $('graph-content');
    canvas.replaceChildren();
    mapRequest++;
    mapScene = undefined;
    canvas.classList.toggle('is-archify', mode === 'archify');
    if (!entry || !nodes.has(entry)) {
      canvas.append(make('p', 'empty', 'No supported entry points found in this workspace.'));
      return;
    }
    if (mode === 'archify') {
      mapScene = ArchifyMap.sceneFor(entry, id => connections(id, 'overview'));
      const {ids, routes} = mapScene;
      canvas.append(make('p', 'empty', 'Laying out flow…'));
      vscode.postMessage({type: 'renderArchify', request: mapRequest, ids, routes});
      return;
    }
    const tree = make('ul', 'graph-tree');
    tree.setAttribute('aria-label', mode === 'overview' ? 'Drill Down' : 'Overview');
    const root = make('li');
    tree.append(root);
    const run = { total: 0, clipped: false, expanded: new Set(), focus: null };
    root.append(buildNode(entry, 0, new Set(), run, [], mode));
    canvas.append(tree);
    if (run.clipped) {
      const more = button('graph-more', 'Show more of the graph', () => {
        visibleLimit = Math.min(visibleLimit + 90, 450);
        render();
      });
      more.textContent = visibleLimit < 450 ? 'Show more nodes' : 'Showing 450 nodes. Select a node to start a smaller flow.';
      more.disabled = visibleLimit >= 450;
      canvas.append(more);
    }
    if (run.focus) run.focus.focus({ preventScroll: true });
    focusAfterRender = undefined;
  }

  function inspectRoute(route, trigger) {
    const path = route.path.map(id => edges.get(id));
    const final = path[path.length - 1];
    const body = prepareInspector(edgeName(final), {type: 'edge', id: final.id}, trigger);
    body.append(make('h3', 'inspect-title', nodeName(nodes.get(route.from)) + ' → ' + nodeName(nodes.get(final.to))));
    const steps = make('ol', 'trace-steps');
    for (const hop of path) {
      const label = hop.operation || nodeName(nodes.get(hop.to));
      const step = sourceLink(hop, 'openEdge', label + ' · ' + shortSite(hop));
      const li = make('li');
      li.append(step);
      if (hop.condition) li.append(make('div', 'step-condition', 'when ' + hop.condition));
      steps.append(li);
    }
    body.append(steps);
    if (final.operation) {
      const helpers = companionCalls(final.from, final);
      if (helpers) body.append(helpers);
    }
    if (final.detail) body.append(make('p', 'inspect-description', final.detail));
    if (final.path) postSource('openEdge', final.id);
  }

  function bindMapItem(el, label, fn, keyboard = true) {
    el.setAttribute('aria-label', label);
    if (keyboard) { el.setAttribute('role', 'button'); el.setAttribute('tabindex', '0'); }
    let title = el.querySelector(':scope > title');
    if (!title) {
      title = document.createElementNS('http://www.w3.org/2000/svg', 'title');
      el.prepend(title);
    }
    title.textContent = label;
    el.addEventListener('click', fn);
    if (keyboard) el.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      fn();
    });
  }

  function showMap(data) {
    if (mode !== 'archify' || !mapScene || data.request !== mapRequest) return;
    const canvas = $('graph-content');
    try {
      if (data.error) throw Error(data.error);
      const svg = ArchifyMap.readSvg(data.svg);
      svg.setAttribute('role', 'group');
      svg.setAttribute('aria-label', 'Flow from ' + nodeName(nodes.get(entry)));
      const viewport = make('div', 'map-viewport');
      viewport.append(svg);
      const size = svg.viewBox.baseVal;
      svg.setAttribute('width', size.width);
      svg.setAttribute('height', size.height);
      for (const el of svg.querySelectorAll('[data-node-id]')) {
        const n = nodes.get(mapScene.ids[Number(el.dataset.nodeId.slice(1))]);
        bindMapItem(el, nodeName(n) + ' · ' + siteText(n), () => selectNode(n, el, n.id, 'archify'));
      }
      for (const el of svg.querySelectorAll('[data-edge-id]')) {
        const route = mapScene.routes[Number(el.dataset.edgeId.slice(1))];
        const edge = edges.get(route.path[route.path.length - 1]);
        const via = edge.operation ? ' via ' + nodeName(nodes.get(edge.from)) : '';
        const label = edgeName(edge) + via + ' → ' + nodeName(nodes.get(edge.to));
        bindMapItem(el, label, () => inspectRoute(route, el), el.localName === 'g');
      }
      const tools = make('div', 'map-tools');
      const scale = button('inspect-action', 'Toggle between actual size and fit to width', () => {
        const fit = viewport.classList.toggle('fit');
        scale.textContent = fit ? 'Actual size' : 'Fit to width';
      });
      const startFitted = size.width <= canvas.clientWidth * 1.35;
      viewport.classList.toggle('fit', startFitted);
      scale.textContent = startFitted ? 'Actual size' : 'Fit to width';
      tools.append(scale);
      if (mapScene.limited) {
        const more = button('inspect-action', 'Show all source connections', () => changeRoot(entry, 'calls', false));
        more.textContent = 'More connections';
        tools.append(more);
      }
      canvas.replaceChildren(tools, viewport);
      ArchifyMap.clearLabelOverlaps(svg);
      const watermark = document.createElementNS(svg.namespaceURI, 'text');
      watermark.classList.add('diagram-watermark');
      watermark.textContent = 'Archify';
      watermark.setAttribute('text-anchor', 'end');
      watermark.setAttribute('x', size.x + size.width - 8);
      watermark.setAttribute('y', size.y + size.height + 11);
      size.height += 18;
      svg.setAttribute('height', size.height);
      svg.append(watermark);
      say('Diagram ready. ' + mapScene.ids.length + ' nodes.');
    } catch (error) {
      canvas.replaceChildren(make('p', 'empty', 'Could not draw the diagram. ' + error.message));
    }
  }

  function buildNode(id, depth, ancestors, run, trail, inheritedMode) {
    const n = nodes.get(id);
    const key = JSON.stringify(trail);
    const branchMode = directBranches.has(key) ? 'calls' : inheritedMode;
    const wraps = make('div', 'node-wrap');
    const row = make('div', 'node-row');
    const card = button('node-card', 'Inspect ' + nodeName(n) + (n.path ? ' and open ' + siteText(n) : ''), () => {
      selectNode(n, card, key, inheritedMode);
      const closed = row.querySelector('[aria-expanded="false"]');
      if (closed) closed.click();
    });
    if (selection?.type === 'node' && selection.key === key) {
      row.classList.add('is-selected');
      selectionTrigger = card;
    }
    card.classList.add('kind-' + (kindNames[n.kind] ? n.kind : 'function'));
    const symbol = make('span', 'node-symbol');
    symbol.append(icon(n.kind));
    const copy = make('span', 'node-copy');
    const cycle = ancestors.has(id);
    const shared = !cycle && run.expanded.has(id);
    let kind = kindName(n);
    if (cycle) kind += ' · Cycle';
    if (shared) kind += ' · Shared target';
    copy.append(make('span', 'node-kind', kind), make('span', 'node-name', nodeName(n)));
    if (n.path) {
      const source = make('span', 'node-source', shortSite(n));
      source.title = siteText(n);
      copy.append(source);
    }
    card.append(symbol, copy);
    row.append(card);
    wraps.append(row);
    run.total++;
    if (!(outgoing.get(id) || []).length) return wraps;

    const children = connections(id, branchMode);
    const count = children.items.length;
    if (!count) return wraps;
    const limited = cycle || depth >= 12;
    const opened = !limited && (overrides.get(key) ?? (!shared && depth < (branchMode === 'overview' ? 1 : 2)));
    const controls = make('div', 'node-actions');
    const action = limited ? 'Start flow here' : opened ? 'Collapse' : 'Expand';
    const toggle = button('', action + ' ' + nodeName(n) + ' (' + count + ' outgoing)', () => {
      if (limited) { changeRoot(id, mode); return; }
      overrides.set(key, !opened);
      focusAfterRender = key;
      render();
    });
    if (!limited) toggle.setAttribute('aria-expanded', String(opened));
    toggle.append(icon(limited ? 'loop' : opened ? 'down' : 'right'));
    if (!limited) toggle.append(make('span', '', count));
    controls.append(toggle);
    row.append(controls);
    if (key === focusAfterRender) run.focus = toggle;
    if (!opened) return wraps;
    run.expanded.add(id);
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(id);
    const list = make('ul', 'branch-list');
    const allowance = pageSizes.get(key) || (branchMode === 'overview' ? 4 : pageSize);
    let drawn = 0;
    for (const c of children.items.slice(0, allowance)) {
      if (run.total >= visibleLimit) { run.clipped = true; break; }
      const branch = make('li', 'branch');
      const edge = c.edge;
      const childTrail = trail.concat(c.path);
      branch.append(connectionRow(c, childTrail, depth, nextAncestors, run, branchMode),
        buildNode(edge.to, depth + 1, nextAncestors, run, childTrail, branchMode));
      list.append(branch);
      drawn++;
    }
    wraps.append(list);
    if (drawn === allowance && count > drawn) {
      const more = button('branch-more', 'Show more connections from ' + nodeName(n), () => {
        pageSizes.set(key, allowance + pageSize);
        focusAfterRender = key;
        render();
      });
      more.textContent = 'Show ' + Math.min(pageSize, count - drawn) + ' more connections';
      wraps.append(more);
    }
    if (children.clipped) wraps.append(make('p', 'branch-note', 'Drill Down reached its traversal limit. Open Overview to browse individual connections.'));
    return wraps;
  }

  function connectionRow(connection, trail, depth, ancestors, run, branchMode) {
    const key = JSON.stringify(trail);
    const edge = connection.edge;
    const target = nodes.get(edge.to);
    const row = make('div', 'connection');
    const actions = make('div', 'edge-actions');
    const label = edgeName(edge);
    const link = button('edge-button', label + ' → ' + nodeName(target) + ' · ' + siteText(edge), () => {
      if (trace) setTrace(true);
      selectEdge(edge, link, key);
    });
    link.append(icon('arrow'), make('span', 'edge-label', label));
    if (edgeType(edge) === 'Configuration') link.append(make('span', 'edge-extra', '· config'));
    if (selection?.type === 'edge' && selection.key === key) {
      link.classList.add('is-selected');
      selectionTrigger = link;
    }
    actions.append(link);
    row.append(actions);
    let trace, steps;
    function setTrace(open) {
      if (open) openTraces.add(key);
      else openTraces.delete(key);
      trace.setAttribute('aria-expanded', String(open));
      if (open && !steps) {
        steps = make('ol', 'trace-steps');
        for (const id of connection.path) {
          const hop = edges.get(id);
          const name = hop.operation || nodeName(nodes.get(hop.to));
          const li = make('li');
          const stepKey = key + ':' + id;
          const step = button('trace-step', 'Open ' + name + ' at ' + siteText(hop), () => selectEdge(hop, step, stepKey));
          step.append(make('span', 'step-name', name), make('span', 'step-site', shortSite(hop)));
          if (selection?.type === 'edge' && selection.key === stepKey) {
            step.classList.add('is-selected');
            selectionTrigger = step;
          }
          li.append(step);
          const condition = hop.condition && make('div', 'step-condition', 'when ' + hop.condition);
          const target = nodes.get(hop.to);
          if (id !== edge.id && target.kind === 'function' && outgoing.has(target.id)) {
            const expanded = traceCalls.get(key) === id;
            // Keep the traced copy distinct from the destination and its normal children.
            const callTrail = trail.concat([['trace', id]]);
            const callKey = JSON.stringify(callTrail);
            const drill = button('step-calls', 'Explore calls from ' + name, () => {
              if (expanded) traceCalls.delete(key);
              else {
                traceCalls.set(key, id);
                overrides.set(callKey, true);
              }
              focusAfterRender = stepKey;
              render();
            });
            drill.setAttribute('aria-expanded', String(expanded));
            drill.append(icon('right'), make('span', '', 'Calls'));
            li.append(drill);
            if (focusAfterRender === stepKey) run.focus = drill;
            if (condition) li.append(condition);
            if (expanded && run.total < visibleLimit) {
              li.append(buildNode(target.id, depth + 1, ancestors, run, callTrail, 'calls'));
            } else if (!expanded && target.id === edge.from) {
              const helpers = companionCalls(target.id, edge);
              if (helpers) li.append(helpers);
            }
          } else if (condition) li.append(condition);
          steps.append(li);
        }
        row.append(steps);
      }
      if (steps) steps.hidden = !open;
    }
    if (connection.path.length > 1) {
      const via = nodeName(nodes.get(edge.from));
      trace = button('trace-toggle', 'Trace ' + via + ' to ' + nodeName(target), () => setTrace(!openTraces.has(key)));
      trace.append(icon('right'), make('span', '', 'Trace ' + via));
      actions.append(trace);
      setTrace(openTraces.has(key));
    } else if (edge.operation) {
      link.append(make('span', 'step-site', edge.operation));
      if (branchMode === 'overview') {
        const helpers = companionCalls(edge.from, edge);
        if (helpers) row.append(helpers);
      }
    }
    return row;
  }

  // A path to a service omits calls that return to the function performing the operation.
  // Keep these beside that function, separate from the numbered path to the destination.
  function companionCalls(owner, operation) {
    const callees = new Map();
    for (const e of outgoing.get(owner) || []) {
      if (!['calls', 'constructs'].includes(edgeName(e).toLowerCase()) ||
          e.to === owner || e.to === operation.to || callees.has(e.to)) continue;
      callees.set(e.to, nodes.get(e.to));
    }
    if (!callees.size) return;
    const group = make('div', 'companion-calls');
    group.append(make('span', 'step-site', 'Also calls'));
    function addLink(node) {
      const label = nodeName(node);
      const open = button('helper-link', 'Open definition of ' + label + ' at ' + siteText(node),
        () => postSource('openNode', node.id));
      open.textContent = label;
      group.append(open);
    }
    const helpers = [...callees.values()];
    helpers.slice(0, 4).forEach(addLink);
    if (callees.size > 4) {
      const more = button('helper-link', 'Show remaining helper definitions', () => {
        more.remove();
        const previous = group.lastElementChild;
        helpers.slice(4).forEach(addLink);
        previous.nextElementSibling.focus();
      });
      more.textContent = '+' + (callees.size - 4) + ' more';
      group.append(more);
    }
    return group;
  }

  function prepareInspector(label, selectionValue, trigger) {
    selection = selectionValue;
    selectionTrigger = trigger;
    const old = $('graph-content').querySelectorAll('.is-selected');
    for (const el of old) el.classList.remove('is-selected');
    if (trigger) (selection.type === 'node' ? (trigger.closest('.node-row') || trigger) : trigger).classList.add('is-selected');
    $('inspector').hidden = false;
    $('inspect-type').textContent = label;
    $('inspect-content').replaceChildren();
    say(label + ' selected.');
    return $('inspect-content');
  }

  function sourceLink(record, type, caption) {
    const link = button('source-link', 'Open ' + siteText(record), () => postSource(type, record.id));
    link.append(icon('external'), make('span', '', caption || siteText(record)));
    return link;
  }

  function selectNode(n, trigger, key, inheritedMode) {
    const body = prepareInspector(kindName(n) + ' source', { type: 'node', id: n.id, key }, trigger);
    body.append(make('h3', 'inspect-title', nodeName(n)));
    if (n.detail) body.append(make('p', 'inspect-description', n.detail));
    const actions = make('div', 'inspect-actions');
    if (n.path) actions.append(sourceLink(n, 'openNode'));
    if (n.id !== entry) {
      const start = button('inspect-action', 'Use this node as entry point', () => changeRoot(n.id, mode));
      start.textContent = 'Start here';
      actions.append(start);
    }
    if (inheritedMode === 'archify' && outgoing.has(n.id)) {
      const drill = button('inspect-action', 'Explore calls from ' + nodeName(n), () => changeRoot(n.id, 'calls'));
      drill.textContent = 'Explore calls';
      actions.append(drill);
    }
    if (inheritedMode === 'overview' && outgoing.has(n.id)) {
      const calls = button('inspect-action', 'Change connections shown for ' + nodeName(n), () => {
        if (key === '[]') { changeRoot(entry, 'calls', false); return; }
        if (directBranches.has(key)) directBranches.delete(key);
        else directBranches.add(key);
        calls.textContent = directBranches.has(key) ? 'Return to Drill Down' : 'Explore calls';
        overrides.set(key, true);
        render();
      });
      calls.textContent = directBranches.has(key) ? 'Return to Drill Down' : 'Explore calls';
      actions.append(calls);
    }
    body.append(actions);
    if (n.path) postSource('openNode', n.id);
  }

  function selectEdge(edge, trigger, key) {
    const body = prepareInspector(edgeType(edge) + ' source', { type: 'edge', id: edge.id, key }, trigger);
    body.append(make('h3', 'inspect-title', nodeName(nodes.get(edge.from)) + ' → ' + nodeName(nodes.get(edge.to))));
    if (edge.detail) body.append(make('p', 'inspect-description', edge.detail));
    if (edge.path) body.append(sourceLink(edge, 'openEdge'));
    if (edge.path) postSource('openEdge', edge.id);
  }

  function closeInspector() {
    $('inspector').hidden = true;
    selection = undefined;
    for (const el of $('graph-content').querySelectorAll('.is-selected')) el.classList.remove('is-selected');
    (selectionTrigger?.isConnected ? selectionTrigger : $('canvas')).focus({ preventScroll: true });
  }

  $('entry').addEventListener('click', () => vscode.postMessage({ type: 'pickEntry' }));
  $('archify').addEventListener('click', () => { if (mode !== 'archify') changeRoot(entry, 'archify', false); });
  $('overview').addEventListener('click', () => { if (mode !== 'overview') changeRoot(entry, 'overview', false); });
  $('calls').addEventListener('click', () => { if (mode !== 'calls') changeRoot(entry, 'calls', false); });
  $('refresh').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
  $('close-inspector').addEventListener('click', closeInspector);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !$('inspector').hidden) closeInspector();
  });
  window.addEventListener('message', event => {
    const data = event.data || {};
    if (data.type === 'archifyResult') showMap(data);
    else if (data.type === 'graph') loadGraph(data);
    else if (data.type === 'chosenEntry') changeRoot(data.id, mode);
    else if (data.type === 'loading' || data.type === 'error') {
      mapScene = undefined;
      $('archify').disabled = true;
      const scanning = data.type === 'loading';
      const message = scanning ? 'Scanning workspace…' : String(data.message || 'Unable to scan this workspace.');
      $('refresh').disabled = scanning;
      $('canvas').setAttribute('aria-busy', String(scanning));
      $('graph-content').replaceChildren(make('p', 'empty', message));
      $('entry').disabled = true;
      $('calls').disabled = true;
      $('overview').disabled = true;
      $('warnings').hidden = true;
      $('inspector').hidden = true;
      say(message);
    }
  });
  vscode.postMessage({ type: 'ready' });
})();
