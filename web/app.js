const DATA_BASE_CANDIDATES = ['../data/', '/data/', 'data/'];
let entities = [];
let relationships = [];
let facets = {};
let metadata = {};
let visible = [];
let selected = { categories: new Set(), topics: new Set(), people: new Set(), places: new Set() };
let focusedQid = null;
let selectedQid = null;
let exploreAEntity = null;
let exploreBEntity = null;
let exploreNodes = new Map();
let exploreEdges = [];
let exploreSelectedQid = null;
let exploreSimulation = null;
let explorePanelShownQids = new Set();
let graphState = null;
let exploreGraphState = null;
let fallbackZoomScale = 1;
let graphFocusHistory = [];
let exploreHistory = [];
let mixTopicA = null;
let mixTopicB = null;
let mixResult = null;
let mixSimulation = null;
let mixGraphState = null;
let mixSelectedQid = null;

const TOPIC_FACET_LIMIT = 50;
const MIX_COLORS = { A: '#4477AA', B: '#CC6677', bridge: '#EE7733' };
const MIX_TAG_WEIGHT = 3;
const MIX_MAX_BRIDGES = 40;
const MIX_MAX_SIDE = 40;

const byQid = new Map();
const relByQid = new Map();
const PID_LABEL = { P101:'field of work', P463:'member of', P17:'country',
  P361:'part of', P131:'location', P159:'headquarters location',
  P1416:'affiliation', P108:'employer', P276:'location' };
const CATEGORY_COLORS = {
  person:       '#CC6677',
  publication:  '#117733',
  dataset:      '#4499CC',
  software:     '#332288',
  hardware:     '#AA8800',
  project:      '#AA4499',
  organization: '#882255',
  place:        '#44AA99',
  event:        '#999933',
  unknown:      '#6B7280'
};

const GRAPH_MOTION = {
  panDurationMs: 820,
  zoomDurationMs: 520,
  simulationAlphaStart: 0.45,
  simulationAlphaDecay: 0.012,
  simulationVelocityDecay: 0.46,
  linkStrength: 0.28,
  chargeStrength: -320,
  collisionIterations: 4
};

function $(id) { return document.getElementById(id); }

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function norm(s) { return String(s ?? '').toLowerCase().normalize('NFKD'); }

function scoreEntity(entity, query) {
  if (!query.trim()) return 1;
  const terms = norm(query).split(/\s+/).filter(Boolean);
  if (!terms.length) return 1;
  const label = norm(entity.label);
  const desc = norm(entity.description);
  const aliases = norm((entity.aliases || []).join(' '));
  const text = norm(entity.search_text || '');
  let score = 0;
  for (const t of terms) {
    if (label.includes(t)) score += 8;
    if (aliases.includes(t)) score += 5;
    if (desc.includes(t)) score += 3;
    if (text.includes(t)) score += 1;
  }
  return score;
}

function hasAny(values, set) {
  if (!set || set.size === 0) return true;
  return (values || []).some(v => set.has(v));
}

function passesFilters(entity) {
  const q = $('q').value;
  if (scoreEntity(entity, q) <= 0) return false;
  if (!hasAny(entity.categories || [], selected.categories)) return false;
  const fl = entity.facets_labels || {};
  if (!hasAny(fl.topics || [], selected.topics)) return false;
  if (!hasAny(fl.people || [], selected.people)) return false;
  if (!hasAny(fl.places || [], selected.places)) return false;
  const ymin = $('yearMin').value ? Number($('yearMin').value) : null;
  const ymax = $('yearMax').value ? Number($('yearMax').value) : null;
  if (ymin !== null || ymax !== null) {
    const years = entity.years || [];
    if (!years.length) return false;
    if (ymin !== null && !years.some(y => y >= ymin)) return false;
    if (ymax !== null && !years.some(y => y <= ymax)) return false;
  }
  return true;
}

function renderFacet(containerId, values, selectedSet, limit=40) {
  const el = $(containerId);
  el.innerHTML = '';
  (values || []).slice(0, limit).forEach(item => {
    const id = `${containerId}-${btoa(unescape(encodeURIComponent(item.label))).replace(/=+$/, '')}`;
    const label = document.createElement('label');
    label.innerHTML = `<input type="checkbox" id="${id}"> <span>${escapeHtml(item.label)}</span> <small>${item.count}</small>`;
    const input = label.querySelector('input');
    input.checked = selectedSet.has(item.label);
    input.addEventListener('change', () => {
      selectedQid = null;
      input.checked ? selectedSet.add(item.label) : selectedSet.delete(item.label);
      render();
    });
    el.appendChild(label);
  });
}

function renderFacets() {
  renderFacet('categoryFilters', facets.categories || [], selected.categories, 80);
  renderFacet('topicFilters', facets.topics || [], selected.topics, TOPIC_FACET_LIMIT);
  renderFacet('peopleFilters', facets.people || [], selected.people, 50);
  renderFacet('placeFilters', facets.places || [], selected.places, 50);
}

function chip(label) { return `<span class="chip">${escapeHtml(label)}</span>`; }

function card(entity) {
  const activeClass = entity.qid === selectedQid || entity.qid === focusedQid ? ' active-card' : '';
  const categories = (entity.categories || []).map(chip).join('');
  const types = (entity.type_labels || []).slice(0, 3).map(chip).join('');
  const topics = ((entity.facets_labels || {}).topics || []).slice(0, 4).map(chip).join('');
  const year = entity.first_year ? `<span class="chip">${entity.first_year}</span>` : '';
  return `<article class="card${activeClass}" onmouseenter="this.classList.add('hover-card'); focusGraphOnEntity('${entity.qid}')" onmouseleave="this.classList.remove('hover-card')" onfocus="focusGraphOnEntity('${entity.qid}')">  
    <h2><button data-qid="${entity.qid}">${escapeHtml(entity.label || entity.qid)}</button></h2>
    <p class="desc">${escapeHtml(entity.description || 'No description available.')}</p>
    <div class="chips">${categories}${types}${year}</div>
    <div class="chips">${topics}</div>
  </article>`;
}

function buildDefaultGraphData() {
  const limit = 220;
  const nodes = visible.slice(0, limit).map(e => ({ id: e.qid, label: e.label, category: e.categories?.[0] || 'unknown', center: false, visible: true }));
  const nodeIds = new Set(nodes.map(n => n.id));
  const links = relationships
    .filter(r => nodeIds.has(r.source_qid) && nodeIds.has(r.target_qid))
    .slice(0, 520)
    .map(r => ({ source: r.source_qid, target: r.target_qid, ...r }));
  return { nodes, links };
}

function buildFocusedGraphData(centerQid) {
  const center = visible.find(e => e.qid === centerQid);
  if (!center) return buildDefaultGraphData();

  const nodes = new Map();
  const addNode = (qid, entity, isCenter = false) => {
    if (!nodes.has(qid)) {
      const e = entity || byQid.get(qid);
      if (e) nodes.set(qid, { id: qid, label: e.label, category: e.categories?.[0] || 'unknown', center: isCenter, visible: visible.some(v => v.qid === qid) });
    }
  };

  addNode(centerQid, center, true);
  const centerRels = relationships.filter(r => r.source_qid === centerQid || r.target_qid === centerQid);
  const neighborQids = new Set();
  centerRels.forEach(r => {
    const other = r.source_qid === centerQid ? r.target_qid : r.source_qid;
    neighborQids.add(other);
    addNode(other, null, false);
  });

  const links = [];
  const seenPairs = new Set();
  centerRels.slice(0, 180).forEach(r => {
    const key = [r.source_qid, r.target_qid].sort().join('-');
    if (!seenPairs.has(key)) {
      links.push({ source: r.source_qid, target: r.target_qid, ...r });
      seenPairs.add(key);
    }
  });

  const contextRels = relationships.filter(r =>
    (neighborQids.has(r.source_qid) && neighborQids.has(r.target_qid)) &&
    !(r.source_qid === centerQid || r.target_qid === centerQid)
  );
  contextRels.slice(0, 50).forEach(r => {
    const key = [r.source_qid, r.target_qid].sort().join('-');
    if (!seenPairs.has(key)) {
      links.push({ source: r.source_qid, target: r.target_qid, hiddenNeighbor: true, ...r });
      seenPairs.add(key);
    }
  });

  return { nodes: Array.from(nodes.values()), links };
}

function graphColorFor(node) {
  return CATEGORY_COLORS[node.category] || CATEGORY_COLORS.unknown;
}

function graphNodeRadius(node) {
  return node.center ? 8 : (node.visible ? 5 : 3);
}

function centerGraphOnNode(qid, animate = true) {
  if (!graphState || !graphState.svg || !qid) return;
  const target = graphState.nodes.find(n => n.id === qid);
  if (!target || typeof target.x !== 'number' || typeof target.y !== 'number') return;

  const width = graphState.host.clientWidth;
  const height = graphState.host.clientHeight;
  const current = graphState.currentTransform || d3.zoomIdentity;
  const k = current.k || 1;
  const transform = d3.zoomIdentity
    .translate((width / 2) - (k * target.x), (height / 2) - (k * target.y))
    .scale(k);

  const selection = animate ? graphState.svg.transition().duration(GRAPH_MOTION.panDurationMs) : graphState.svg;
  selection.call(graphState.zoom.transform, transform);
}

function graphZoomIn() {
  if (!graphState?.zoom || !graphState?.svg) return;
  graphState.zoom.scaleBy(graphState.svg, 1.4);
}

function graphZoomOut() {
  if (!graphState?.zoom || !graphState?.svg) return;
  graphState.zoom.scaleBy(graphState.svg, 1 / 1.4);
}

function exploreZoomIn() {
  if (!exploreGraphState?.zoom || !exploreGraphState?.svg) return;
  exploreGraphState.svg.transition().duration(250).call(exploreGraphState.zoom.scaleBy, 1.4);
}

function exploreZoomOut() {
  if (!exploreGraphState?.zoom || !exploreGraphState?.svg) return;
  exploreGraphState.svg.transition().duration(250).call(exploreGraphState.zoom.scaleBy, 1 / 1.4);
}

function updateBackButtons() {
  const gb = $('graphBackBtn');
  const eb = $('exploreBackBtn');
  if (gb) gb.disabled = graphFocusHistory.length === 0;
  if (eb) eb.disabled = exploreHistory.length === 0;
}

function graphBack() {
  if (!graphFocusHistory.length) return;
  focusedQid = graphFocusHistory.pop();
  renderGraph();
  if (focusedQid) setTimeout(() => centerGraphOnNode(focusedQid, true), 50);
  updateBackButtons();
}

function saveExploreSnapshot() {
  if (exploreHistory.length >= 40) exploreHistory.shift();
  exploreHistory.push({
    nodes: new Map(exploreNodes),
    edges: [...exploreEdges],
    selectedQid: exploreSelectedQid
  });
  updateBackButtons();
}

function exploreBack() {
  if (!exploreHistory.length) return;
  const snap = exploreHistory.pop();
  exploreNodes = new Map(snap.nodes);
  exploreEdges = [...snap.edges];
  exploreSelectedQid = snap.selectedQid;
  renderExploreGraph();
  const panel = $('exploreNodePanel');
  if (exploreSelectedQid && exploreNodes.has(exploreSelectedQid)) {
    panel.hidden = false;
    renderExploreNodePanel(exploreSelectedQid);
  } else {
    panel.hidden = true;
  }
  updateBackButtons();
}

function focusGraphOnEntity(qid, options = {}) {
  focusedQid = qid;
  renderGraph();
  if (!options.noCenter) setTimeout(() => centerGraphOnNode(qid, true), 50);
}

function renderGraph() {
  const host = $('graph');
  if (!host) return;

  if (focusedQid && visible.find(e => e.qid === focusedQid)) {
    const data = buildFocusedGraphData(focusedQid);
    if (data.nodes.length === 0) {
      host.innerHTML = '<p style="padding: 1rem; color: #666;">No relationships to display.</p>';
      return;
    }
    if (typeof d3 === 'undefined') {
      renderGraphFallback(data);
    } else {
      renderGraphD3(data);
    }
  } else {
    const data = buildDefaultGraphData();
    if (data.nodes.length === 0) {
      host.innerHTML = '<p style="padding: 1rem; color: #666;">No resources to display.</p>';
      return;
    }
    if (typeof d3 === 'undefined') {
      renderGraphFallback(data);
    } else {
      renderGraphD3(data);
    }
  }
}

function selectEntityFromGraph(qid) {
  if (graphFocusHistory.length >= 40) graphFocusHistory.shift();
  graphFocusHistory.push(focusedQid);
  updateBackButtons();
  focusGraphOnEntity(qid);
  selectedQid = qid;
  $('cards').innerHTML = visible.map(card).join('');
  document.querySelectorAll('button[data-qid]').forEach(btn => btn.addEventListener('click', () => openDetail(btn.dataset.qid)));
  requestAnimationFrame(() => {
    const activeCard = $('cards').querySelector('article.active-card');
    if (activeCard) {
      activeCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  });
}

function renderGraphD3(data) {
  const host = $('graph');
  host.innerHTML = '';

  const width = host.clientWidth;
  const height = host.clientHeight;
  const svg = d3.select(host).append('svg').attr('viewBox', [0, 0, width, height]);

  const zoom = d3.zoom()
    .scaleExtent([0.5, 8])
    .on('zoom', (e) => {
      graphState.currentTransform = e.transform;
      container.attr('transform', e.transform);
    });

  svg.call(zoom);
  const container = svg.append('g');
  const linkLayer = container.append('g').attr('class', 'graph-links');
  const nodeLayer = container.append('g').attr('class', 'graph-nodes');
  const labelLayer = container.append('g').attr('class', 'graph-labels');

  const links = linkLayer
    .selectAll('line')
    .data(data.links, (d, i) => i)
    .join('line')
    .attr('class', d => `graph-link${d.hiddenNeighbor ? ' hidden-neighbor' : ''}${d.focusLink ? ' focus-link' : ''}`);

  const nodes = nodeLayer
    .selectAll('circle')
    .data(data.nodes, d => d.id)
    .join('circle')
    .attr('class', d => `graph-node${!d.visible ? ' hidden-node' : ''}${d.center ? ' center-node' : ''}`)
    .attr('r', d => graphNodeRadius(d))
    .attr('fill', d => graphColorFor(d))
    .style('cursor', 'pointer');

  nodes.selectAll('title').remove();
  nodes.append('title').text(d => `${d.label}${d.visible ? '' : ' (filtered out)'}`);
  nodes.on('click', (_, d) => selectEntityFromGraph(d.id));

  const labels = labelLayer
    .selectAll('text')
    .data(data.nodes.filter(d => d.center || d.visible), d => d.id)
    .join('text')
    .attr('class', 'graph-label')
    .text(d => d.center ? d.label : (d.label.length > 26 ? `${d.label.slice(0, 24)}…` : d.label));

  labels.on('click', (_, d) => selectEntityFromGraph(d.id));

  const simulation = d3.forceSimulation(data.nodes)
    .force('link', d3.forceLink(data.links)
      .id(d => d.id)
      .distance(d => d.hiddenNeighbor ? 125 : 160)
      .strength(GRAPH_MOTION.linkStrength))
    .force('charge', d3.forceManyBody().strength(GRAPH_MOTION.chargeStrength))
    .force('collide', d3.forceCollide().radius(d => graphNodeRadius(d) + 9))
    .force('center', d3.forceCenter(width / 2, height / 2));

  simulation
    .alpha(GRAPH_MOTION.simulationAlphaStart)
    .alphaDecay(GRAPH_MOTION.simulationAlphaDecay)
    .velocityDecay(GRAPH_MOTION.simulationVelocityDecay)
    .on('tick', () => {
      links
        .attr('x1', d => d.source.x)
        .attr('y1', d => d.source.y)
        .attr('x2', d => d.target.x)
        .attr('y2', d => d.target.y);

      nodes
        .attr('cx', d => d.x)
        .attr('cy', d => d.y);

      labels
        .attr('x', d => d.x + 8)
        .attr('y', d => d.y - 8);

      if (focusedQid) {
        centerGraphOnNode(focusedQid, false);
      }
    });

  graphState = { svg, simulation, host, nodes: data.nodes, linkLayer, nodeLayer, labelLayer, zoom, currentTransform: null };
}

function renderGraphFallback(data) {
  const host = $('graph');
  host.innerHTML = '';

  const width = host.clientWidth;
  const height = host.clientHeight;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('width', width);
  svg.setAttribute('height', height);

  let wheelZoom = d3.zoom().scaleExtent([0.5, 8]).on('zoom', e => {
    g.setAttribute('transform', `translate(${e.transform.x},${e.transform.y}) scale(${e.transform.k})`);
  });

  if (typeof d3 !== 'undefined') {
    d3.select(svg).call(wheelZoom);
  }

  const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  svg.appendChild(g);

  const n = data.nodes.length;
  const maxRadius = Math.sqrt(n / Math.PI) * 80 + 40;
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));

  const nodes = data.nodes.map((node, i) => {
    const angle = i * goldenAngle;
    const radius = Math.sqrt(i / n) * maxRadius;
    return { ...node, x: radius * Math.cos(angle), y: radius * Math.sin(angle) };
  });

  for (let iter = 0; iter < 30; iter++) {
    nodes.forEach((node, i) => {
      for (let j = i + 1; j < nodes.length; j++) {
        const other = nodes[j];
        const dx = other.x - node.x;
        const dy = other.y - node.y;
        const dist = Math.sqrt(dx * dx + dy * dy);
        const minDist = graphNodeRadius(node) + graphNodeRadius(other) + 12;
        if (dist < minDist && dist > 0) {
          const factor = (minDist - dist) / dist * 0.08;
          node.x -= dx * factor;
          node.y -= dy * factor;
          other.x += dx * factor;
          other.y += dy * factor;
        }
      }
    });
  }

  if (data.nodes.find(n => n.center)) {
    const center = data.nodes.find(n => n.center);
    const centerNode = nodes.find(n => n.id === center.id);
    const offsetX = centerNode.x;
    const offsetY = centerNode.y;
    nodes.forEach(node => {
      node.x -= offsetX;
      node.y -= offsetY;
    });
  }

  const pos = new Map(nodes.map(n => [n.id, n]));

  data.links.forEach(link => {
    const sourceId = link.source;
    const targetId = link.target;
    const s = pos.get(sourceId);
    const t = pos.get(targetId);
    if (!s || !t) return;

    const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    line.setAttribute('x1', String(s.x));
    line.setAttribute('y1', String(s.y));
    line.setAttribute('x2', String(t.x));
    line.setAttribute('y2', String(t.y));
    line.setAttribute('class', `graph-link${link.hiddenNeighbor ? ' hidden-neighbor' : ''}${link.focusLink ? ' focus-link' : ''}`);
    g.appendChild(line);
  });

  nodes.forEach(node => {
    const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    const classes = ['graph-node'];
    if (!node.visible) classes.push('hidden-node');
    if (node.center) classes.push('center-node');
    circle.setAttribute('class', classes.join(' '));
    circle.setAttribute('cx', String(node.x));
    circle.setAttribute('cy', String(node.y));
    circle.setAttribute('r', String(graphNodeRadius(node)));
    circle.setAttribute('fill', graphColorFor(node));
    circle.style.cursor = 'pointer';
    circle.addEventListener('click', () => selectEntityFromGraph(node.id));

    const tip = document.createElementNS('http://www.w3.org/2000/svg', 'title');
    tip.textContent = `${node.label}${node.visible ? '' : ' (filtered out)'}`;
    circle.appendChild(tip);
    g.appendChild(circle);

    if (node.center || node.visible) {
      const label = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      label.setAttribute('class', 'graph-label');
      label.setAttribute('x', String(node.x + 8));
      label.setAttribute('y', String(node.y - 8));
      label.textContent = node.center ? node.label : (node.label.length > 26 ? `${node.label.slice(0, 24)}…` : node.label);
      label.style.cursor = 'pointer';
      label.addEventListener('click', () => selectEntityFromGraph(node.id));
      g.appendChild(label);
    }
  });

  host.appendChild(svg);
  graphState = { host, nodes: data.nodes };
}

function render() {
  const q = $('q').value;
  visible = entities
    .filter(passesFilters)
    .map(e => ({ entity: e, score: scoreEntity(e, q) }))
    .sort((a, b) => (b.score - a.score) || (a.entity.depth - b.entity.depth) || a.entity.label.localeCompare(b.entity.label))
    .map(x => x.entity);
  $('summary').textContent = `${visible.length.toLocaleString()} of ${entities.length.toLocaleString()} resources shown.`;
  $('cards').innerHTML = visible.map(card).join('');
  document.querySelectorAll('button[data-qid]').forEach(btn => btn.addEventListener('click', () => {
    openDetail(btn.dataset.qid);
  }));
  renderGraph();
}

function formatFacetBlock(title, vals) {
  if (!vals || !vals.length) return '';
  return `<div class="detail-section"><h3>${escapeHtml(title)}</h3><div class="chips">${vals.map(chip).join('')}</div></div>`;
}

function formatLinks(urls) {
  const rows = [];
  Object.entries(urls || {}).forEach(([pid, vals]) => vals.forEach(url => rows.push(`<li><a href="${escapeHtml(url)}" target="_blank" rel="noreferrer">${escapeHtml(url)}</a></li>`)));
  return rows.length ? `<div class="detail-section"><h3>Links</h3><ul>${rows.join('')}</ul></div>` : '';
}

function explainRel(rel, entity) {
  const src = byQid.get(rel.source_qid)?.label || rel.source_qid;
  const tgt = byQid.get(rel.target_qid)?.label || rel.target_qid;
  const text = (rel.explanation_template || '{source} — related to → {target}')
    .replaceAll('{source}', src)
    .replaceAll('{target}', tgt);
  const otherQid = rel.source_qid === entity.qid ? rel.target_qid : rel.source_qid;
  const other = byQid.get(otherQid);
  return `<div class="rel"><strong>${escapeHtml(rel.relation_label || rel.property_label || 'related')}</strong><br>
    ${escapeHtml(text)}<br>
    ${other ? `<button class="button secondary" data-qid="${other.qid}">Open ${escapeHtml(other.label)}</button>` : ''}
  </div>`;
}

function openDetail(qid) {
  selectedQid = qid;
  render();
  
  // Scroll the active card into view
  const activeCard = $('cards').querySelector('article.active-card');
  if (activeCard) {
    activeCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  
  const e = byQid.get(qid);
  if (!e) return;
  const fl = e.facets_labels || {};
  const rels = (relByQid.get(qid) || []).slice(0, 80);
  const relHtml = rels.length ? `<div class="detail-section"><h3>Related resources</h3>${rels.map(r => explainRel(r, e)).join('')}</div>` : '';
  $('detail').innerHTML = `<h2>${escapeHtml(e.label || e.qid)}</h2>
    <div class="qid"><a href="${e.wikidata_url}" target="_blank" rel="noreferrer">${e.qid}</a> · depth ${e.depth}${e.seed ? ' · seed' : ''}</div>
    <p>${escapeHtml(e.description || '')}</p>
    <div class="detail-grid">
      <div>
        ${formatFacetBlock('Categories', e.categories || [])}
        ${formatFacetBlock('Types', e.type_labels || [])}
        ${formatFacetBlock('Topics', fl.topics || [])}
        ${formatFacetBlock('People', fl.people || [])}
      </div>
      <div>
        ${formatFacetBlock('Organizations', fl.organizations || [])}
        ${formatFacetBlock('Places', fl.places || [])}
        ${formatFacetBlock('Licenses', fl.licenses || [])}
        ${formatLinks(e.urls)}
      </div>
    </div>
    ${relHtml}`;
  $('detailDialog').showModal();
  document.querySelectorAll('#detail button[data-qid]').forEach(btn => btn.addEventListener('click', () => openDetail(btn.dataset.qid)));
}

function exportVisibleCsv() {
  const cols = ['qid','label','description','categories','type_labels','first_year','depth','wikidata_url'];
  const rows = visible.map(e => cols.map(c => {
    const v = Array.isArray(e[c]) ? e[c].join('; ') : (e[c] ?? '');
    return '"' + String(v).replaceAll('"', '""') + '"';
  }).join(','));
  const csv = cols.join(',') + '\n' + rows.join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'resource-hub-visible.csv';
  a.click();
  URL.revokeObjectURL(url);
}

async function load() {
  const files = ['entities.json', 'relationships.json', 'facets.json', 'metadata.json'];
  let loaded = false;

  for (const base of DATA_BASE_CANDIDATES) {
    try {
      [entities, relationships, facets, metadata] = await Promise.all(
        files.map(f => fetch(base + f).then(r => {
          if (!r.ok) throw new Error(`${r.status}`);
          return r.json();
        }))
      );
      loaded = true;
      break;
    } catch (err) {
      continue;
    }
  }

  if (!loaded) {
    $('summary').textContent = 'Could not load data files. Run scripts/build.py first, then serve this folder over HTTP.';
    return;
  }

  entities.forEach(e => byQid.set(e.qid, e));
  relationships.forEach(r => {
    if (!relByQid.has(r.source_qid)) relByQid.set(r.source_qid, []);
    if (!relByQid.has(r.target_qid)) relByQid.set(r.target_qid, []);
    relByQid.get(r.source_qid).push(r);
    relByQid.get(r.target_qid).push(r);
  });
  const allow = metadata.property_allowlist || {};
  const allowCount = allow.property_count || allow.outgoing_property_count || 0;
  const allowText = allowCount ? `<br>${allowCount} allow-listed properties` : '';
  $('meta').innerHTML = `${metadata.entity_count || entities.length} entities<br>${metadata.explicit_relationship_count || 0} explicit + ${metadata.derived_relationship_count || 0} derived relations${allowText}<br>${escapeHtml(metadata.generated_at || '')}`;
  renderFacets();
  populateMixTopics();
  render();
}

$('q').addEventListener('input', () => {
  selectedQid = null;
  render();
});
$('yearMin').addEventListener('input', () => {
  selectedQid = null;
  render();
});
$('yearMax').addEventListener('input', () => {
  selectedQid = null;
  render();
});
$('clear').addEventListener('click', () => {
  selectedQid = null;
  $('q').value = '';
  $('yearMin').value = '';
  $('yearMax').value = '';
  Object.values(selected).forEach(s => s.clear());
  renderFacets();
  render();
});
$('exportCsv').addEventListener('click', exportVisibleCsv);

function clearCardHighlightsAfterDialogClose() {
  selectedQid = null;
  focusedQid = null;
  render();
}

$('closeDialog').addEventListener('click', () => {
  const dialog = $('detailDialog');
  if (dialog && dialog.open) dialog.close();
});

$('detailDialog').addEventListener('close', clearCardHighlightsAfterDialogClose);

$('infoBtn').addEventListener('click', () => {
  $('infoDialog').showModal();
});

$('closeInfoDialog').addEventListener('click', () => {
  const dialog = $('infoDialog');
  if (dialog && dialog.open) dialog.close();
});

$('closeMixInfoDialog').addEventListener('click', () => {
  const dialog = $('mixInfoDialog');
  if (dialog && dialog.open) dialog.close();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const dialog = $('detailDialog');
    if (dialog && dialog.open) {
      dialog.close();
      return;
    }
  }
  if (!graphState) return;
  if (e.shiftKey && e.key === '+') {
    fallbackZoomScale *= 1.2;
  } else if (e.shiftKey && e.key === '_') {
    fallbackZoomScale /= 1.2;
  }
});

function switchTab(tabName) {
  document.querySelectorAll('.tab').forEach(btn => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('tab--active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  $('tab-graph').hidden = tabName !== 'graph';
  $('tab-explore').hidden = tabName !== 'explore';
  $('tab-mixing').hidden = tabName !== 'mixing';
  if (tabName === 'graph') requestAnimationFrame(() => renderGraph());
  if (tabName === 'mixing' && mixResult) requestAnimationFrame(() => renderMixingGraph());
}

function setupContentResizer() {
  const resizer = $('contentResizer');
  const graphPanel = document.querySelector('.graph-panel');
  const content = document.querySelector('.content');
  if (!resizer || !graphPanel || !content) return;

  const MIN_GRAPH_HEIGHT = 160;
  const MIN_CARDS_HEIGHT = 120;

  resizer.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    resizer.setPointerCapture(e.pointerId);
    resizer.classList.add('dragging');
    const startY = e.clientY;
    const startHeight = graphPanel.getBoundingClientRect().height;
    const maxHeight = content.getBoundingClientRect().height - resizer.getBoundingClientRect().height - MIN_CARDS_HEIGHT;

    const onMove = (moveEvt) => {
      const proposed = startHeight + (moveEvt.clientY - startY);
      const clamped = Math.min(Math.max(proposed, MIN_GRAPH_HEIGHT), Math.max(maxHeight, MIN_GRAPH_HEIGHT));
      graphPanel.style.flex = `0 0 ${clamped}px`;
    };
    const onUp = (upEvt) => {
      resizer.releasePointerCapture(upEvt.pointerId);
      resizer.classList.remove('dragging');
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      renderGraph();
    };
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
  });

  resizer.addEventListener('keydown', (e) => {
    const step = 24;
    let delta = 0;
    if (e.key === 'ArrowUp') delta = -step;
    else if (e.key === 'ArrowDown') delta = step;
    else return;
    e.preventDefault();
    const startHeight = graphPanel.getBoundingClientRect().height;
    const maxHeight = content.getBoundingClientRect().height - resizer.getBoundingClientRect().height - MIN_CARDS_HEIGHT;
    const clamped = Math.min(Math.max(startHeight + delta, MIN_GRAPH_HEIGHT), Math.max(maxHeight, MIN_GRAPH_HEIGHT));
    graphPanel.style.flex = `0 0 ${clamped}px`;
    renderGraph();
  });
}

function removeExploreNode(qid) {
  saveExploreSnapshot();
  exploreNodes.delete(qid);
  exploreEdges = exploreEdges.filter(e => e.sourceQid !== qid && e.targetQid !== qid);
  if (exploreSelectedQid === qid) {
    exploreSelectedQid = null;
    $('exploreNodePanel').hidden = true;
  }
  renderExploreGraph();
}

function addExploreNode(qid) {
  if (!byQid.has(qid)) return;
  if (!exploreNodes.has(qid)) {
    saveExploreSnapshot();
    const e = byQid.get(qid);
    exploreNodes.set(qid, { qid, label: e.label, category: e.categories?.[0] || 'unknown' });
    linkToExistingExploreNodes(qid);
  }
  renderExploreGraph();
  selectExploreNode(qid);
}

function addExploreEdge(sourceQid, targetQid, relLabel) {
  if (!exploreNodes.has(sourceQid) || !exploreNodes.has(targetQid)) return;
  const dup = exploreEdges.some(e =>
    (e.sourceQid === sourceQid && e.targetQid === targetQid) ||
    (e.sourceQid === targetQid && e.targetQid === sourceQid)
  );
  if (!dup) exploreEdges.push({ sourceQid, targetQid, relLabel });
}

function linkToExistingExploreNodes(qid) {
  for (const rel of (relByQid.get(qid) || [])) {
    if (rel.shared_qid) continue;
    if ((rel.relation_label || '').startsWith('shares ')) continue;
    const otherQid = rel.source_qid === qid ? rel.target_qid : rel.source_qid;
    if (exploreNodes.has(otherQid)) {
      addExploreEdge(qid, otherQid, rel.relation_label || rel.property_label || 'related');
    }
  }
}

function addExploreConnection(targetQid, relLabel) {
  saveExploreSnapshot();
  const fromQid = exploreSelectedQid;
  if (!exploreNodes.has(targetQid)) {
    const e = byQid.get(targetQid);
    if (!e) return;
    exploreNodes.set(targetQid, { qid: targetQid, label: e.label, category: e.categories?.[0] || 'unknown' });
    linkToExistingExploreNodes(targetQid);
  }
  if (fromQid && fromQid !== targetQid) addExploreEdge(fromQid, targetQid, relLabel);
  renderExploreGraph();
  selectExploreNode(targetQid);
}

function addPathToExploreGraph(path) {
  saveExploreSnapshot();
  // Expand any "shares X" step into source → shared_entity → target
  const expanded = [path[0]];
  for (let i = 1; i < path.length; i++) {
    const step = path[i];
    const rel = step.rel;
    if (rel?.shared_qid) {
      if (byQid.has(rel.shared_qid)) {
        const edgeLabel = PID_LABEL[rel.property_pid] || rel.property_label || 'related';
        expanded.push({ qid: rel.shared_qid, rel: { relation_label: edgeLabel } });
        expanded.push({ qid: step.qid,       rel: { relation_label: edgeLabel } });
      } else {
        expanded.push({ qid: step.qid, noEdge: true });
      }
    } else {
      expanded.push(step);
    }
  }
  expanded.forEach(step => {
    if (!exploreNodes.has(step.qid)) {
      const e = byQid.get(step.qid);
      if (e) {
        exploreNodes.set(step.qid, { qid: step.qid, label: e.label, category: e.categories?.[0] || 'unknown' });
        linkToExistingExploreNodes(step.qid);
      }
    }
  });
  expanded.forEach((step, i) => {
    if (i > 0 && !step.noEdge) addExploreEdge(expanded[i - 1].qid, step.qid, step.rel?.relation_label || '');
  });
  renderExploreGraph();
  if (expanded.length) selectExploreNode(expanded[expanded.length - 1].qid);
}

function addPeerToExploreGraph(fromQid, targetQid) {
  const path = findPath(fromQid, targetQid, 2);
  if (path) addPathToExploreGraph(path);
  else addExploreNode(targetQid);
}

function renderExploreGraph() {
  const host = $('exploreGraphCanvas');
  if (!host) return;
  if (exploreNodes.size === 0) {
    if (exploreSimulation) { exploreSimulation.stop(); exploreSimulation = null; }
    host.innerHTML = '<p class="explore-empty">Add an entity above to start building your graph.</p>';
    return;
  }
  if (typeof d3 === 'undefined') { host.innerHTML = '<p class="explore-empty">Graph unavailable.</p>'; return; }

  const W = host.clientWidth || 800;
  const H = host.clientHeight || 500;

  const prevPos = new Map();
  if (exploreSimulation) {
    exploreSimulation.nodes().forEach(n => prevPos.set(n.qid, { x: n.x, y: n.y }));
    exploreSimulation.stop();
  }

  const nodes = [...exploreNodes.values()].map(n => ({
    ...n,
    x: prevPos.get(n.qid)?.x ?? W / 2 + (Math.random() - 0.5) * 100,
    y: prevPos.get(n.qid)?.y ?? H / 2 + (Math.random() - 0.5) * 100,
  }));
  const links = exploreEdges.map(e => ({ source: e.sourceQid, target: e.targetQid, label: e.relLabel }));

  host.innerHTML = '';
  const svg = d3.select(host).append('svg').attr('width', W).attr('height', H);
  const g = svg.append('g');
  const exploreZoom = d3.zoom().scaleExtent([0.25, 5]).on('zoom', evt => g.attr('transform', evt.transform));
  svg.call(exploreZoom);
  exploreGraphState = { svg, zoom: exploreZoom };

  const linkEl = g.append('g').selectAll('line').data(links).enter().append('line')
    .attr('stroke', '#7f8fa1').attr('stroke-opacity', 0.5).attr('stroke-width', 1.5);
  const linkLabelEl = g.append('g').selectAll('text').data(links).enter().append('text')
    .attr('font-size', '10px').attr('fill', '#666b73').attr('text-anchor', 'middle')
    .attr('paint-order', 'stroke').attr('stroke', 'rgba(255,255,255,.85)').attr('stroke-width', 3);

  const nodeG = g.append('g').selectAll('g').data(nodes).enter().append('g')
    .attr('class', 'explore-node').attr('cursor', 'pointer')
    .on('click', (evt, d) => selectExploreNode(d.qid))
    .call(d3.drag()
      .on('start', (evt, d) => { if (!evt.active) sim.alphaTarget(0.15).restart(); d.fx = d.x; d.fy = d.y; })
      .on('drag',  (evt, d) => { d.fx = evt.x; d.fy = evt.y; })
      .on('end',   (evt, d) => { if (!evt.active) sim.alphaTarget(0); d.fx = null; d.fy = null; }));

  nodeG.append('circle')
    .attr('r', 9)
    .attr('fill', d => CATEGORY_COLORS[d.category] || CATEGORY_COLORS.unknown)
    .attr('stroke', d => d.qid === exploreSelectedQid ? '#0b57d0' : '#fff')
    .attr('stroke-width', d => d.qid === exploreSelectedQid ? 2.5 : 1.5);

  nodeG.append('text')
    .attr('font-size', '11px').attr('dy', '-1em').attr('text-anchor', 'middle')
    .attr('fill', '#28323a').attr('paint-order', 'stroke')
    .attr('stroke', 'rgba(255,255,255,.9)').attr('stroke-width', 3)
    .text(d => d.label.length > 24 ? d.label.slice(0, 22) + '…' : d.label);

  const sim = d3.forceSimulation(nodes)
    .force('link', d3.forceLink(links).id(d => d.qid).distance(160).strength(0.5))
    .force('charge', d3.forceManyBody().strength(-350))
    .force('center', d3.forceCenter(W / 2, H / 2).strength(0.05))
    .velocityDecay(0.65)
    .alphaDecay(0.05)
    .on('tick', () => {
      linkEl.attr('x1', d => d.source.x).attr('y1', d => d.source.y)
            .attr('x2', d => d.target.x).attr('y2', d => d.target.y);
      linkLabelEl.attr('x', d => (d.source.x + d.target.x) / 2)
                 .attr('y', d => (d.source.y + d.target.y) / 2 - 4).text(d => d.label);
      nodeG.attr('transform', d => `translate(${d.x},${d.y})`);
    });

  exploreSimulation = sim;
}

function selectExploreNode(qid) {
  exploreSelectedQid = qid;
  d3.select('#exploreGraphCanvas').selectAll('.explore-node circle')
    .attr('stroke', d => d.qid === qid ? '#0b57d0' : '#fff')
    .attr('stroke-width', d => d.qid === qid ? 2.5 : 1.5);
  renderExploreNodePanel(qid);
}

function renderExploreNodePanel(qid) {
  const panel = $('exploreNodePanel');
  const e = byQid.get(qid);
  if (!e) { panel.hidden = true; return; }
  panel.hidden = false;

  const groups = new Map();
  for (const r of (relByQid.get(qid) || [])) {
    const otherQid = r.source_qid === qid ? r.target_qid : r.source_qid;
    const other = byQid.get(otherQid);
    if (!other) continue;
    if (r.shared_qid) {
      // Derived "shares X" relationship — only show when the shared entity is in the catalog.
      if (!byQid.has(r.shared_qid)) continue;
      const groupLabel = PID_LABEL[r.property_pid] || r.property_label || 'related';
      if (!groups.has(groupLabel)) groups.set(groupLabel, []);
      const sharedEntity = byQid.get(r.shared_qid);
      if (!groups.get(groupLabel).some(e => e.qid === r.shared_qid)) {
        groups.get(groupLabel).push(sharedEntity);
      }
    } else {
      const label = r.relation_label || r.property_label || 'related';
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(other);
    }
  }

  explorePanelShownQids = new Set([...groups.values()].flatMap(arr => arr.map(en => en.qid)));

  const relHtml = groups.size
    ? `<div class="explore-rel-groups">${[...groups.entries()].map(([label, others]) =>
        `<div class="explore-rel-group">
          <span class="explore-rel-group-label">${escapeHtml(label)}</span>
          <div class="explore-rel-chips">${others.map(other => {
            const added = exploreNodes.has(other.qid);
            return `<button class="explore-follow${added ? ' explore-follow--added' : ''}" onclick="addExploreConnection('${other.qid}','${escapeHtml(label)}')" ${added ? 'disabled' : ''}>${added ? '✓' : '→'} ${escapeHtml(other.label)}</button>`;
          }).join('')}</div>
        </div>`
      ).join('')}</div>`
    : '<p class="explore-empty">No connections in catalog.</p>';

  const defaultCategory = e.categories?.[0];
  const peers = findSameTypePeers(qid, defaultCategory).filter(p => !explorePanelShownQids.has(p.qid));
  const categoryOptions = Object.keys(CATEGORY_COLORS).filter(c => c !== 'unknown').sort()
    .map(c => `<option value="${c}"${c === defaultCategory ? ' selected' : ''}>${c}</option>`).join('');
  const peersContent = `<div class="explore-peers">
      <select class="explore-peers-select" onchange="onExplorePeerCategoryChange('${qid}',this)">${categoryOptions}</select>
      <div class="explore-peers-chips">${peers.length
        ? peers.map(other => {
            const added = exploreNodes.has(other.qid);
            return `<button class="explore-follow${added ? ' explore-follow--added' : ''}" onclick="addPeerToExploreGraph('${qid}','${other.qid}')" ${added ? 'disabled' : ''}>${added ? '✓' : '→'} ${escapeHtml(other.label)}</button>`;
          }).join('')
        : `<span class="explore-empty-inline">None within 2 hops</span>`
      }</div>
    </div>`;

  panel.innerHTML = `
    <div class="explore-panel-header">
      <div class="explore-panel-header-top">
        <h3 class="explore-node-title"><button onclick="openDetail('${qid}')">${escapeHtml(e.label || e.qid)}</button></h3>
        <button class="explore-remove-btn" onclick="removeExploreNode('${qid}')" title="Remove from graph">Remove</button>
      </div>
      <div class="qid">${e.qid}</div>
      <p class="explore-node-desc">${escapeHtml(e.description || '')}</p>
    </div>
    <div class="explore-panel-tabs" role="tablist">
      <button class="explore-panel-tab explore-panel-tab--active" role="tab" aria-selected="true" data-panel="connections">Connections</button>
      <button class="explore-panel-tab" role="tab" aria-selected="false" data-panel="nearby">Nearby</button>
    </div>
    <div class="explore-panel-body">
      <div class="explore-tab-panel" data-panel="connections">${relHtml}</div>
      <div class="explore-tab-panel" data-panel="nearby" hidden>${peersContent}</div>
    </div>`;

  panel.querySelectorAll('.explore-panel-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      const target = tab.dataset.panel;
      panel.querySelectorAll('.explore-panel-tab').forEach(t => {
        t.classList.toggle('explore-panel-tab--active', t.dataset.panel === target);
        t.setAttribute('aria-selected', t.dataset.panel === target);
      });
      panel.querySelectorAll('.explore-tab-panel').forEach(p => {
        p.hidden = p.dataset.panel !== target;
      });
    });
  });
}

function setupAutocomplete(inputId, dropdownId, onSelect) {
  const input = $(inputId);
  const dropdown = $(dropdownId);

  function renderDropdown(results) {
    if (!results.length) { dropdown.hidden = true; return; }
    dropdown.innerHTML = results.map(e =>
      `<li data-qid="${e.qid}">${escapeHtml(e.label)}<span class="ac-desc">${escapeHtml(e.description || '')}</span></li>`
    ).join('');
    dropdown.hidden = false;
    dropdown.querySelectorAll('li').forEach(li => {
      li.addEventListener('mousedown', evt => {
        evt.preventDefault();
        const entity = byQid.get(li.dataset.qid);
        input.value = entity.label;
        dropdown.hidden = true;
        onSelect(entity);
      });
    });
  }

  input.addEventListener('input', () => {
    const q = input.value.trim();
    if (!q) { dropdown.hidden = true; onSelect(null); return; }
    const results = entities
      .map(e => ({ e, s: scoreEntity(e, q) }))
      .filter(x => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 8)
      .map(x => x.e);
    renderDropdown(results);
  });
  input.addEventListener('blur', () => setTimeout(() => { dropdown.hidden = true; }, 150));
  input.addEventListener('focus', () => { if (input.value.trim()) input.dispatchEvent(new Event('input')); });
}

function findPath(startQid, endQid, maxHops = 5) {
  const SKIP_LABELS = new Set(['instance of', 'subclass of']);
  if (startQid === endQid) return [{ qid: startQid, rel: null }];
  const visited = new Set([startQid]);
  const queue = [{ qid: startQid, path: [{ qid: startQid, rel: null }] }];
  while (queue.length) {
    const { qid: cur, path } = queue.shift();
    if (path.length - 1 >= maxHops) continue;
    for (const rel of (relByQid.get(cur) || [])) {
      if (SKIP_LABELS.has(rel.relation_label)) continue;
      const next = rel.source_qid === cur ? rel.target_qid : rel.source_qid;
      if (visited.has(next)) continue;
      visited.add(next);
      const newPath = [...path, { qid: next, rel }];
      if (next === endQid) return newPath;
      queue.push({ qid: next, path: newPath });
    }
  }
  return null;
}

function findSameTypePeers(qid, category, maxHops = 2) {
  if (!category) return [];
  const SKIP_LABELS = new Set(['instance of', 'subclass of']);
  const visited = new Set([qid]);
  const peers = [];
  let frontier = [qid];
  for (let hop = 1; hop <= maxHops; hop++) {
    const next = [];
    for (const cur of frontier) {
      for (const rel of (relByQid.get(cur) || [])) {
        if (SKIP_LABELS.has(rel.relation_label)) continue;
        const nqid = rel.source_qid === cur ? rel.target_qid : rel.source_qid;
        if (visited.has(nqid)) continue;
        visited.add(nqid);
        next.push(nqid);
        const ne = byQid.get(nqid);
        if (ne && ne.categories?.[0] === category) peers.push(ne);
      }
    }
    frontier = next;
  }
  return peers.sort((a, b) => a.label.localeCompare(b.label)).slice(0, 30);
}

function onExplorePeerCategoryChange(qid, selectEl) {
  const category = selectEl.value;
  const peers = findSameTypePeers(qid, category).filter(p => !explorePanelShownQids.has(p.qid));
  const chips = selectEl.closest('.explore-peers').querySelector('.explore-peers-chips');
  chips.innerHTML = peers.length
    ? peers.map(other => {
        const added = exploreNodes.has(other.qid);
        return `<button class="explore-follow${added ? ' explore-follow--added' : ''}" onclick="addPeerToExploreGraph('${qid}','${other.qid}')" ${added ? 'disabled' : ''}>${added ? '✓' : '→'} ${escapeHtml(other.label)}</button>`;
      }).join('')
    : `<span class="explore-empty-inline">None within 2 hops</span>`;
}

function populateMixTopics() {
  const opts = '<option value="">Topic %s…</option>' +
    (facets.topics || []).slice(0, TOPIC_FACET_LIMIT).map(t =>
      `<option value="${escapeHtml(t.label)}">${escapeHtml(t.label)} (${t.count})</option>`
    ).join('');
  $('mixTopicA').innerHTML = opts.replace('%s', 'A');
  $('mixTopicB').innerHTML = opts.replace('%s', 'B');
}

const MIX_SKIP_LABELS = new Set(['instance of', 'subclass of']);

function computeBridges(topicA, topicB) {
  const inTopic = (e, t) => ((e.facets_labels || {}).topics || []).includes(t);
  const setA = new Set();
  const setB = new Set();
  entities.forEach(e => {
    if (inTopic(e, topicA)) setA.add(e.qid);
    if (inTopic(e, topicB)) setB.add(e.qid);
  });

  // For each neighbor of a topic group, count how many distinct group members reach it.
  const reach = (memberSet) => {
    const counts = new Map();
    memberSet.forEach(qid => {
      const seen = new Set();
      for (const r of (relByQid.get(qid) || [])) {
        if (MIX_SKIP_LABELS.has(r.relation_label)) continue;
        const n = r.source_qid === qid ? r.target_qid : r.source_qid;
        if (n === qid || seen.has(n)) continue;
        seen.add(n);
        counts.set(n, (counts.get(n) || 0) + 1);
      }
    });
    return counts;
  };
  const linksToA = reach(setA);
  const linksToB = reach(setB);

  const candidates = new Set();
  setA.forEach(q => { if (setB.has(q)) candidates.add(q); });         // tagged with both topics
  linksToA.forEach((_c, q) => { if (linksToB.has(q)) candidates.add(q); }); // links into both groups

  const bridges = [];
  candidates.forEach(qid => {
    if (!byQid.has(qid)) return;
    const taggedBoth = setA.has(qid) && setB.has(qid);
    const aLinks = linksToA.get(qid) || 0;
    const bLinks = linksToB.get(qid) || 0;
    const score = (taggedBoth ? MIX_TAG_WEIGHT : 0) + Math.sqrt(aLinks * bLinks);
    if (score <= 0) return;
    bridges.push({ qid, score, taggedBoth, aLinks, bLinks });
  });
  bridges.sort((a, b) => b.score - a.score);
  return { setA, setB, bridges: bridges.slice(0, MIX_MAX_BRIDGES) };
}

function buildMixGraphData(result) {
  const bridgeSet = new Set(result.bridges.map(b => b.qid));
  const scoreByQid = new Map(result.bridges.map(b => [b.qid, b.score]));
  const aSide = new Set();
  const bSide = new Set();

  // Pull in the topic-group members that actually connect to a bridge node.
  bridgeSet.forEach(bq => {
    for (const r of (relByQid.get(bq) || [])) {
      if (MIX_SKIP_LABELS.has(r.relation_label)) continue;
      const n = r.source_qid === bq ? r.target_qid : r.source_qid;
      if (bridgeSet.has(n) || !byQid.has(n)) continue;
      if (result.setA.has(n) && aSide.size < MIX_MAX_SIDE) aSide.add(n);
      else if (result.setB.has(n) && bSide.size < MIX_MAX_SIDE) bSide.add(n);
    }
  });
  bSide.forEach(q => { if (aSide.has(q)) bSide.delete(q); });

  const included = new Set([...bridgeSet, ...aSide, ...bSide]);
  const sideOf = (qid) => bridgeSet.has(qid) ? 'bridge' : (aSide.has(qid) ? 'A' : 'B');
  const maxScore = result.bridges.length ? result.bridges[0].score : 1;

  const nodes = [...included].map(qid => {
    const e = byQid.get(qid);
    const side = sideOf(qid);
    return {
      qid, label: e.label || qid, side,
      score: scoreByQid.get(qid) || 0,
      norm: side === 'bridge' ? (scoreByQid.get(qid) || 0) / (maxScore || 1) : 0,
    };
  });
  const links = relationships
    .filter(r => included.has(r.source_qid) && included.has(r.target_qid) && !MIX_SKIP_LABELS.has(r.relation_label))
    .map(r => ({ source: r.source_qid, target: r.target_qid }));
  return { nodes, links };
}

function renderMixLegend() {
  const list = $('mixLegendList');
  if (!list) return;
  const items = [
    [MIX_COLORS.A, mixTopicA ? `Topic A · ${mixTopicA}` : 'Topic A'],
    [MIX_COLORS.B, mixTopicB ? `Topic B · ${mixTopicB}` : 'Topic B'],
    [MIX_COLORS.bridge, 'Bridge (size = strength)'],
  ];
  list.innerHTML = items.map(([color, label]) =>
    `<li><span class="graph-legend-dot" style="background:${color}"></span>${escapeHtml(label)}</li>`
  ).join('');
}

function renderMixingGraph() {
  const host = $('mixGraphCanvas');
  if (!host) return;
  renderMixLegend();
  if (!mixResult || !mixResult.bridges.length) {
    if (mixSimulation) { mixSimulation.stop(); mixSimulation = null; }
    host.innerHTML = `<p class="explore-empty">${mixResult
      ? 'No bridging resources found for these two topics.'
      : 'Pick two topics above to find the resources that bridge them.'}</p>`;
    return;
  }
  if (typeof d3 === 'undefined') { host.innerHTML = '<p class="explore-empty">Graph unavailable.</p>'; return; }

  const W = host.clientWidth || 800;
  const H = host.clientHeight || 500;
  const data = buildMixGraphData(mixResult);

  const prevPos = new Map();
  if (mixSimulation) {
    mixSimulation.nodes().forEach(n => prevPos.set(n.qid, { x: n.x, y: n.y }));
    mixSimulation.stop();
  }

  const targetX = s => s === 'A' ? W * 0.2 : s === 'B' ? W * 0.8 : W * 0.5;
  const nodes = data.nodes.map(n => ({
    ...n,
    x: prevPos.get(n.qid)?.x ?? targetX(n.side) + (Math.random() - 0.5) * 60,
    y: prevPos.get(n.qid)?.y ?? H / 2 + (Math.random() - 0.5) * 120,
  }));
  const links = data.links;
  const radius = d => d.side === 'bridge' ? 7 + 12 * d.norm : 6;

  host.innerHTML = '';
  const svg = d3.select(host).append('svg').attr('width', W).attr('height', H);
  const g = svg.append('g');
  const zoom = d3.zoom().scaleExtent([0.25, 5]).on('zoom', evt => g.attr('transform', evt.transform));
  svg.call(zoom);
  mixGraphState = { svg, zoom };

  const linkEl = g.append('g').selectAll('line').data(links).enter().append('line')
    .attr('stroke', '#7f8fa1').attr('stroke-opacity', 0.4).attr('stroke-width', 1.2);

  const nodeG = g.append('g').selectAll('g').data(nodes).enter().append('g')
    .attr('class', 'mix-node').attr('cursor', 'pointer')
    .on('click', (evt, d) => selectMixNode(d.qid))
    .call(d3.drag()
      .on('start', (evt, d) => { if (!evt.active) sim.alphaTarget(0.15).restart(); d.fx = d.x; d.fy = d.y; })
      .on('drag',  (evt, d) => { d.fx = evt.x; d.fy = evt.y; })
      .on('end',   (evt, d) => { if (!evt.active) sim.alphaTarget(0); d.fx = null; d.fy = null; }));

  nodeG.append('circle')
    .attr('r', radius)
    .attr('fill', d => MIX_COLORS[d.side] || MIX_COLORS.A)
    .attr('stroke', d => d.qid === mixSelectedQid ? '#0b57d0' : (d.side === 'bridge' ? '#b34700' : '#fff'))
    .attr('stroke-width', d => d.qid === mixSelectedQid ? 3 : (d.side === 'bridge' ? 2 : 1.5));

  nodeG.append('text')
    .attr('font-size', d => d.side === 'bridge' ? '11px' : '10px')
    .attr('dy', d => -radius(d) - 3).attr('text-anchor', 'middle')
    .attr('fill', '#28323a').attr('paint-order', 'stroke')
    .attr('stroke', 'rgba(255,255,255,.9)').attr('stroke-width', 3)
    .attr('opacity', d => d.side === 'bridge' ? 1 : 0.7)
    .text(d => d.label.length > 24 ? d.label.slice(0, 22) + '…' : d.label);

  const sim = d3.forceSimulation(nodes)
    .force('link', d3.forceLink(links).id(d => d.qid).distance(90).strength(0.3))
    .force('charge', d3.forceManyBody().strength(-260))
    .force('collide', d3.forceCollide().radius(d => radius(d) + 6))
    .force('x', d3.forceX(d => targetX(d.side)).strength(0.18))
    .force('y', d3.forceY(H / 2).strength(0.05))
    .velocityDecay(0.6)
    .alphaDecay(0.045)
    .on('tick', () => {
      linkEl.attr('x1', d => d.source.x).attr('y1', d => d.source.y)
            .attr('x2', d => d.target.x).attr('y2', d => d.target.y);
      nodeG.attr('transform', d => `translate(${d.x},${d.y})`);
    });
  mixSimulation = sim;
}

function selectMixNode(qid) {
  mixSelectedQid = qid;
  d3.select('#mixGraphCanvas').selectAll('.mix-node circle')
    .attr('stroke', d => d.qid === qid ? '#0b57d0' : (d.side === 'bridge' ? '#b34700' : '#fff'))
    .attr('stroke-width', d => d.qid === qid ? 3 : (d.side === 'bridge' ? 2 : 1.5));
  renderMixingList();
}

function renderMixingList() {
  const panel = $('mixNodePanel');
  if (!panel) return;
  if (!mixResult || !mixResult.bridges.length) { panel.hidden = true; return; }
  panel.hidden = false;
  const rows = mixResult.bridges.map((b, i) => {
    const e = byQid.get(b.qid);
    const active = b.qid === mixSelectedQid ? ' mix-rank-row--active' : '';
    return `<li class="mix-rank-row${active}" onclick="selectMixNode('${b.qid}')">
      <span class="mix-rank-num">${i + 1}</span>
      <span class="mix-rank-body">
        <button class="mix-rank-label" onclick="event.stopPropagation();openDetail('${b.qid}')">${escapeHtml(e.label || b.qid)}</button>
        <span class="mix-rank-meta">score ${b.score.toFixed(1)} · →A ${b.aLinks} · →B ${b.bLinks}${b.taggedBoth ? ' · tagged both' : ''}</span>
      </span>
    </li>`;
  }).join('');
  panel.innerHTML = `<div class="explore-panel-header">
      <h3 class="explore-node-title">Bridging resources</h3>
      <p class="explore-node-desc">${mixResult.bridges.length} resources connecting <strong>${escapeHtml(mixTopicA)}</strong> and <strong>${escapeHtml(mixTopicB)}</strong>.<button class="mix-info-btn icon-button" type="button" aria-haspopup="dialog" aria-label="How bridges are scored" title="How bridges are scored" onclick="$('mixInfoDialog').showModal()">i</button></p>
    </div>
    <ol class="mix-rank-list">${rows}</ol>`;
}

function runMixing() {
  if (!mixTopicA || !mixTopicB || mixTopicA === mixTopicB) return;
  mixResult = computeBridges(mixTopicA, mixTopicB);
  mixSelectedQid = null;
  renderMixingGraph();
  renderMixingList();
}

function clearMixing() {
  mixTopicA = null;
  mixTopicB = null;
  mixResult = null;
  mixSelectedQid = null;
  $('mixTopicA').selectedIndex = 0;
  $('mixTopicB').selectedIndex = 0;
  $('mixRunBtn').disabled = true;
  if (mixSimulation) { mixSimulation.stop(); mixSimulation = null; }
  $('mixNodePanel').hidden = true;
  renderMixingGraph();
}

function mixZoomIn() {
  if (!mixGraphState?.zoom || !mixGraphState?.svg) return;
  mixGraphState.svg.transition().duration(250).call(mixGraphState.zoom.scaleBy, 1.4);
}

function mixZoomOut() {
  if (!mixGraphState?.zoom || !mixGraphState?.svg) return;
  mixGraphState.svg.transition().duration(250).call(mixGraphState.zoom.scaleBy, 1 / 1.4);
}

document.querySelectorAll('.tab').forEach(btn =>
  btn.addEventListener('click', () => switchTab(btn.dataset.tab))
);

function updateMixRunState() {
  $('mixRunBtn').disabled = !(mixTopicA && mixTopicB && mixTopicA !== mixTopicB);
}
$('mixTopicA').addEventListener('change', e => { mixTopicA = e.target.value || null; updateMixRunState(); });
$('mixTopicB').addEventListener('change', e => { mixTopicB = e.target.value || null; updateMixRunState(); });
$('mixRunBtn').addEventListener('click', runMixing);
$('mixClearBtn').addEventListener('click', clearMixing);

setupAutocomplete('exploreB', 'exploreB-dropdown', entity => {
  exploreBEntity = entity;
  $('exploreAddBtn').disabled = !exploreAEntity || !!entity;
  $('exploreMapBtn').disabled = !(exploreAEntity && entity);
});

setupAutocomplete('exploreA', 'exploreA-dropdown', entity => {
  exploreAEntity = entity;
  $('exploreAddBtn').disabled = !entity || !!exploreBEntity;
  $('exploreMapBtn').disabled = !(entity && exploreBEntity);
});

$('exploreAddBtn').addEventListener('click', () => {
  if (exploreAEntity) addExploreNode(exploreAEntity.qid);
});

$('exploreMapBtn').addEventListener('click', () => {
  if (!exploreAEntity || !exploreBEntity) return;
  const path = findPath(exploreAEntity.qid, exploreBEntity.qid, 5);
  if (path) {
    addPathToExploreGraph(path);
  } else {
    $('exploreNodePanel').hidden = false;
    $('exploreNodePanel').innerHTML = '<p class="explore-empty">No connection found within 5 hops.</p>';
  }
});

$('exploreClearBtn').addEventListener('click', () => {
  if (exploreNodes.size > 0) saveExploreSnapshot();
  exploreNodes.clear();
  exploreEdges = [];
  exploreSelectedQid = null;
  if (exploreSimulation) { exploreSimulation.stop(); exploreSimulation = null; }
  $('exploreNodePanel').hidden = true;
  renderExploreGraph();
});

function buildLegend(listId) {
  const list = $(listId);
  if (!list) return;
  list.innerHTML = Object.entries(CATEGORY_COLORS).map(([cat, color]) =>
    `<li><span class="graph-legend-dot" style="background:${color}"></span>${cat[0].toUpperCase() + cat.slice(1)}</li>`
  ).join('');
  const legend = list.closest('details');
  if (legend) {
    const hiddenParent = legend.closest('[hidden]');
    if (hiddenParent) hiddenParent.removeAttribute('hidden');
    legend.open = true;
    legend.style.minWidth = legend.offsetWidth + 'px';
    legend.open = false;
    if (hiddenParent) hiddenParent.setAttribute('hidden', '');
  }
}
buildLegend('graphLegendList');
buildLegend('exploreLegendList');
renderMixLegend();
setupContentResizer();

load();
