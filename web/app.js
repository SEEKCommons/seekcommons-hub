const DATA_BASE_CANDIDATES = ['../data/', '/data/', 'data/'];
let entities = [];
let relationships = [];
let facets = {};
let metadata = {};
let visible = [];
let selected = { categories: new Set(), topics: new Set(), people: new Set(), places: new Set() };
let focusedQid = null;
let selectedQid = null;
let graphState = null;
let fallbackZoomScale = 1;

const byQid = new Map();
const relByQid = new Map();
const CATEGORY_COLORS = {
  person: '#d1495b',
  publication: '#2e7d32',
  dataset: '#006d77',
  software: '#3f51b5',
  hardware: '#8d6e63',
  project: '#ff8f00',
  organization: '#5e35b1',
  place: '#00838f',
  event: '#6d4c41',
  unknown: '#607d8b'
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
  renderFacet('topicFilters', facets.topics || [], selected.topics, 50);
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
    <div class="qid">${entity.qid}${entity.seed ? ' · seed' : ''} · depth ${entity.depth}</div>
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

  // Add click handlers to node circles
  nodes.each(function(d) {
    d3.select(this).on('click', () => {
      focusGraphOnEntity(d.id);
      selectedQid = d.id;
      // Re-render cards to highlight the selection
      $('cards').innerHTML = visible.map(card).join('');
      document.querySelectorAll('button[data-qid]').forEach(btn => btn.addEventListener('click', () => openDetail(btn.dataset.qid)));
      // Scroll to highlighted card
      requestAnimationFrame(() => {
        const activeCard = $('cards').querySelector('article.active-card');
        if (activeCard) {
          activeCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      });
    });
  });

  const labels = labelLayer
    .selectAll('text')
    .data(data.nodes.filter(d => d.center || d.visible), d => d.id)
    .join('text')
    .attr('class', 'graph-label')
    .text(d => d.center ? d.label : (d.label.length > 26 ? `${d.label.slice(0, 24)}…` : d.label));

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
    circle.addEventListener('click', () => {
      focusGraphOnEntity(node.id);
      selectedQid = node.id;
      // Re-render cards to highlight the selection
      $('cards').innerHTML = visible.map(card).join('');
      document.querySelectorAll('button[data-qid]').forEach(btn => btn.addEventListener('click', () => openDetail(btn.dataset.qid)));
      // Scroll to highlighted card
      requestAnimationFrame(() => {
        const activeCard = $('cards').querySelector('article.active-card');
        if (activeCard) {
          activeCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      });
    });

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
  $('summary').textContent = `${visible.length.toLocaleString()} of ${entities.length.toLocaleString()} resources shown`;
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

load();
