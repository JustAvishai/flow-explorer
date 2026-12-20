'use strict';

// Shared by the webview (selection) and extension host (validation and rendering).
const ArchifyMap = (() => {
  const maxNodes = 12, maxRoutes = 18, maxDepth = 4, maxBranches = 4;
  const types = { endpoint: 'frontend', topic: 'messagebus', event: 'messagebus', service: 'cloud',
    table: 'database', file: 'external', module: 'external' };

  function sceneFor(entry, connections) {
    const ids = [entry], routes = [], depths = new Map([[entry, 0]]);
    let limited = false;
    for (const from of ids) {
      const depth = depths.get(from);
      const { items, clipped } = connections(from);
      limited ||= clipped;
      const targets = new Set();
      for (const { edge, path } of items) {
        const to = edge.to;
        if (depth >= maxDepth || to === from || targets.has(to) || targets.size >= maxBranches ||
            routes.length >= maxRoutes || (!depths.has(to) && ids.length >= maxNodes)) {
          limited = true;
          continue;
        }
        if (!depths.has(to)) {
          ids.push(to);
          depths.set(to, depth + 1);
        }
        targets.add(to);
        routes.push({ from, path });
      }
    }
    return { ids, routes, limited };
  }

  function short(value, limit) {
    const text = String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    return text.length <= limit ? text : text.slice(0, limit - 1) + '…';
  }

  function diagramFor(scene, nodes, edges) {
    const { ids, routes } = scene;
    if (!Array.isArray(ids) || !ids.length || ids.length > maxNodes ||
        new Set(ids).size !== ids.length || !Array.isArray(routes) || routes.length > maxRoutes) {
      throw Error('Invalid diagram selection.');
    }
    const aliases = new Map(ids.map((id, i) => [id, 'n' + i]));
    const components = ids.map(id => {
      const n = nodes.get(id);
      if (!n) throw Error('This diagram selection is out of date.');
      const kind = short(n.kind || 'Symbol', 20);
      const site = n.path && n.path.split(/[/\\]/).pop() + (n.line ? ':' + n.line : '');
      return { id: aliases.get(id), type: types[n.kind] || 'backend', label: short(n.label || n.id, 36),
        sublabel: short([kind.charAt(0).toUpperCase() + kind.slice(1), site].filter(Boolean).join(' · '), 38) };
    });
    const connections = routes.map(({ from, path }, i) => {
      if (!aliases.has(from) || !Array.isArray(path) || !path.length || path.length > 30) throw Error('Invalid diagram route.');
      let end = from, edge;
      for (const id of path) {
        edge = edges.get(id);
        if (!edge || edge.from !== end) throw Error('This diagram route is out of date.');
        end = edge.to;
      }
      if (!aliases.has(end)) throw Error('Missing diagram destination.');
      return { id: 'e' + i, from: aliases.get(from), to: aliases.get(end), label: short(edge.label || 'calls', 36) };
    });
    positionNarrowFlow(components, connections);
    return { schema_version: 1, diagram_type: 'architecture', meta: { locale: 'en', title: components[0].label,
      visual_preset: 'signal-flow', legend: { mode: 'hidden' } }, layout: { mode: 'auto' }, components, connections };
  }

  // Two branches fit side by side in a split editor. Wide neighborhoods use Archify's automatic layout.
  function positionNarrowFlow(components, connections) {
    const depths = new Map([[components[0].id, 0]]);
    for (const [from, depth] of depths) {
      for (const edge of connections) {
        if (edge.from === from && !depths.has(edge.to)) depths.set(edge.to, depth + 1);
      }
    }
    if (depths.size !== components.length) return;
    const rows = [];
    for (const c of components) (rows[depths.get(c.id)] ??= []).push(c);
    const lanes = Math.max(...rows.map(row => row.length));
    if (lanes > 2) return;
    const width = 260, pitch = width + 54;
    rows.forEach((row, depth) => row.forEach((c, i) => {
      c.pos = [20 + ((lanes - row.length) / 2 + i) * pitch, 24 + depth * 132];
      c.size = [width, 62];
    }));
  }

  // Import only diagram geometry and text. Styles and all resource loading stay in the extension.
  function readSvg(markup) {
    const ns = 'http://www.w3.org/2000/svg';
    const parsed = new DOMParser().parseFromString(markup.trim().replace(/^<svg /, '<svg xmlns="' + ns + '" '), 'image/svg+xml');
    if (parsed.documentElement.localName !== 'svg') throw Error('Unable to read the diagram.');
    const tags = new Set('svg title desc defs marker polygon polyline circle ellipse g rect text tspan path line'.split(' '));
    const attrs = new Set(('viewBox id class x y x1 y1 x2 y2 dx dy rx ry cx cy r width height d points transform ' +
      'markerWidth markerHeight markerUnits refX refY orient stroke-width text-anchor font-size font-weight ' +
      'textLength lengthAdjust data-node-id data-edge-id data-node-kind data-graph-role aria-hidden').split(' '));
    function copy(source) {
      const tag = source.localName;
      if (!tags.has(tag) || source.namespaceURI !== ns) return;
      if (tag === 'rect' && source.getAttribute('fill') === 'url(#grid)') return;
      const el = document.createElementNS(ns, tag);
      for (const {name, value} of source.attributes) {
        if (attrs.has(name) || (['marker-start', 'marker-end'].includes(name) && /^url\(#[a-z-]+\)$/.test(value))) {
          el.setAttribute(name, value);
        }
      }
      for (const child of source.childNodes) {
        if (child.nodeType === Node.ELEMENT_NODE) {
          const safe = copy(child);
          if (safe) el.append(safe);
        } else if (child.nodeType === Node.TEXT_NODE && ['text', 'tspan', 'title', 'desc'].includes(tag)) {
          el.append(document.createTextNode(child.textContent));
        }
      }
      return el;
    }
    return copy(parsed.documentElement);
  }

  // For a returning arrow Archify sometimes places the caption over a neighboring card.
  // Move only that caption, to the nearest free part of its own routed path.
  function clearLabelOverlaps(svg) {
    const cards = [...svg.querySelectorAll('[data-node-id] > .c-mask')].map(el => el.getBBox());
    const labels = [...svg.querySelectorAll('g[data-edge-id]')].map(el => ({el, box: el.getBBox()}));
    const bounds = svg.viewBox.baseVal;
    const intersects = (a, b) => a.x < b.x + b.width + 2 && b.x < a.x + a.width + 2 &&
      a.y < b.y + b.height + 2 && b.y < a.y + a.height + 2;
    for (const label of labels) {
      const box = label.box;
      const obstacles = cards.concat(labels.filter(item => item !== label).map(item => item.box));
      if (!obstacles.some(other => intersects(box, other))) continue;
      const path = svg.querySelector('path[data-edge-id="' + label.el.dataset.edgeId + '"]');
      if (!path) continue;
      const length = path.getTotalLength();
      const steps = Math.min(160, Math.ceil(length / 7));
      let best, distance = Infinity;
      for (let i = 1; i < steps; i++) {
        const p = path.getPointAtLength(length * i / steps);
        const candidate = {x: p.x - box.width / 2, y: p.y - box.height / 2, width: box.width, height: box.height};
        const offset = Math.hypot(candidate.x - box.x, candidate.y - box.y);
        if (offset >= distance || candidate.x < 2 || candidate.y < 2 ||
            candidate.x + box.width > bounds.width - 2 || candidate.y + box.height > bounds.height - 2 ||
            obstacles.some(other => intersects(candidate, other))) continue;
        best = candidate;
        distance = offset;
      }
      if (best) {
        label.el.setAttribute('transform', 'translate(' + (best.x - box.x) + ' ' + (best.y - box.y) + ')');
        label.box = best;
      }
    }
  }

  return { sceneFor, diagramFor, readSvg, clearLabelOverlaps };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = ArchifyMap;
