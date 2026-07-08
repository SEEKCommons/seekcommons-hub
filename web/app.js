const DATA_BASE = '../data/';
const DATA_VERSION = 'semantic-20260708';
let entities = [];
let relationships = [];
let facets = {};
let metadata = {};
let visible = [];
let selected = { categories: new Set(), semanticCategories: new Set(), tags: new Set(), topics: new Set(), people: new Set(), places: new Set() };

const byQid = new Map();
const relByQid = new Map();

function $(id) { return document.getElementById(id); }

function dataUrl(file) {
  return `${DATA_BASE}${file}?v=${DATA_VERSION}`;
}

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

function semanticLabels(entity) {
  if (Array.isArray(entity.semantic_category_labels) && entity.semantic_category_labels.length) {
    return entity.semantic_category_labels;
  }
  return (entity.semantic_categories || [])
    .map(item => typeof item === 'string' ? item : item.label)
    .filter(Boolean);
}

function passesFilters(entity) {
  const q = $('q').value;
  if (scoreEntity(entity, q) <= 0) return false;
  if (!hasAny(entity.categories || [], selected.categories)) return false;
  if (!hasAny(semanticLabels(entity), selected.semanticCategories)) return false;
  if (!hasAny(entity.tags || [], selected.tags)) return false;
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
      input.checked ? selectedSet.add(item.label) : selectedSet.delete(item.label);
      render();
    });
    el.appendChild(label);
  });
}

function renderFacets() {
  renderFacet('categoryFilters', facets.categories || [], selected.categories, 80);
  renderFacet('semanticCategoryFilters', facets.semantic_categories || [], selected.semanticCategories, 80);
  renderFacet('tagFilters', facets.tags || [], selected.tags, 80);
  renderFacet('topicFilters', facets.topics || [], selected.topics, 50);
  renderFacet('peopleFilters', facets.people || [], selected.people, 50);
  renderFacet('placeFilters', facets.places || [], selected.places, 50);
}

function chip(label) { return `<span class="chip">${escapeHtml(label)}</span>`; }

function card(entity) {
  const semantic = semanticLabels(entity).slice(0, 3).map(chip).join('');
  const categories = (entity.categories || []).map(chip).join('');
  const types = (entity.type_labels || []).slice(0, 3).map(chip).join('');
  const topics = ((entity.facets_labels || {}).topics || []).slice(0, 4).map(chip).join('');
  const year = entity.first_year ? `<span class="chip">${entity.first_year}</span>` : '';
  return `<article class="card">
    <h2><button data-qid="${entity.qid}">${escapeHtml(entity.label || entity.qid)}</button></h2>
    <div class="qid">${entity.qid}${entity.seed ? ' · seed' : ''} · depth ${entity.depth}</div>
    <p class="desc">${escapeHtml(entity.description || 'No description available.')}</p>
    <div class="chips">${semantic}</div>
    <div class="chips">${categories}${types}${year}</div>
    <div class="chips">${topics}</div>
  </article>`;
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
  document.querySelectorAll('button[data-qid]').forEach(btn => btn.addEventListener('click', () => openDetail(btn.dataset.qid)));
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
        ${formatFacetBlock('Semantic categories', semanticLabels(e))}
        ${formatFacetBlock('Tags', e.tags || [])}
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
  const cols = ['qid','label','description','categories','semantic_categories','tags','type_labels','first_year','depth','wikidata_url'];
  const rows = visible.map(e => cols.map(c => {
    const raw = c === 'semantic_categories' ? semanticLabels(e) : e[c];
    const v = Array.isArray(raw) ? raw.join('; ') : (raw ?? '');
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
  [entities, relationships, facets, metadata] = await Promise.all([
    fetch(dataUrl('entities.json')).then(r => r.json()),
    fetch(dataUrl('relationships.json')).then(r => r.json()),
    fetch(dataUrl('facets.json')).then(r => r.json()),
    fetch(dataUrl('metadata.json')).then(r => r.json())
  ]);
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

$('q').addEventListener('input', render);
$('yearMin').addEventListener('input', render);
$('yearMax').addEventListener('input', render);
$('clear').addEventListener('click', () => {
  $('q').value = '';
  $('yearMin').value = '';
  $('yearMax').value = '';
  Object.values(selected).forEach(s => s.clear());
  renderFacets();
  render();
});
$('exportCsv').addEventListener('click', exportVisibleCsv);
$('closeDialog').addEventListener('click', () => $('detailDialog').close());

load().catch(err => {
  console.error(err);
  $('summary').textContent = 'Could not load data files. Run scripts/build.py first, then serve this folder over HTTP.';
});
