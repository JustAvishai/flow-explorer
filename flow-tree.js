'use strict';

const icons = {endpoint:'radio-tower', entry:'run', function:'symbol-method', module:'symbol-module',
  file:'file-code', service:'server', topic:'broadcast', table:'database'};
const PAGE = 50;

class FlowTree {
  constructor(vscode) {
    this.vscode = vscode;
    this.changed = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.changed.event;
    this.revision = 0;
    this.reset();
  }

  reset(graph) {
    this.revision++;
    this.graph = graph;
    this.nodes = new Map((graph?.nodes || []).map(n => [n.id, n]));
    this.outgoing = new Map();
    for (const edge of graph?.edges || []) {
      if (!this.nodes.has(edge.to)) continue;
      if (!this.outgoing.has(edge.from)) this.outgoing.set(edge.from, new Map());
      const children = this.outgoing.get(edge.from);
      if (!children.has(edge.to)) children.set(edge.to, edge);
    }
    this.current = graph?.preferredEntry;
    this.changed.fire();
  }

  setCurrent(id) {
    if (this.current === id || !this.nodes.has(id)) return;
    this.current = id;
    this.changed.fire();
  }

  getChildren(parent) {
    if (!this.graph) return [];
    if (!parent) {
      const roots = new Set(this.graph.suggestedEntries);
      if (this.nodes.has(this.current)) roots.add(this.current);
      return [...roots].map(id => ({revision:this.revision, path:[id]}));
    }
    if (parent.revision !== this.revision || parent.cycle) return [];
    const path = parent.path;
    const edges = Array.from(this.outgoing.get(path.at(-1))?.values() || []);
    const offset = parent.offset || 0;
    const items = edges.slice(offset, offset + PAGE).map(edge => ({
      revision:this.revision, path:[...path, edge.to], relation:edge.label, cycle:path.includes(edge.to)
    }));
    if (offset + PAGE < edges.length) items.push({revision:this.revision, path, offset:offset + PAGE});
    return items;
  }

  getTreeItem(item) {
    const vscode = this.vscode;
    const node = this.nodes.get(item.path.at(-1));
    if (!node) return new vscode.TreeItem('Unavailable');
    const branch = !!item.offset || (!item.cycle && this.outgoing.has(node.id));
    const row = new vscode.TreeItem(item.offset ? 'More connections…' : node.label,
      branch ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    row.id = JSON.stringify([item.path, item.offset || 0]);
    if (item.offset) return row;
    const root = item.path.length === 1;
    const location = node.path + ':' + node.line;
    row.description = item.cycle ? 'Cycle' : root && node.id === this.current ? 'Current' : root ? node.path : node.path.split('/').pop();
    row.tooltip = [node.label, item.relation, location].filter(Boolean).join('\n');
    row.iconPath = new vscode.ThemeIcon(icons[node.kind] || 'symbol-misc');
    row.command = {command:'flowExplorer.navigateTree', title:root ? 'Show flow' : 'Open definition', arguments:[item]};
    return row;
  }

  dispose() { this.changed.dispose(); }
}

module.exports = {FlowTree};
