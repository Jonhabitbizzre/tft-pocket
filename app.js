'use strict';
// TFT Pocket: a fast, offline-first viewer for TFT Academy's public data.
// Data comes live from tftacademy.com's JSON API (CORS-enabled); the last copy
// is kept in Cache Storage so the app opens instantly and works offline.

const API = 'https://tftacademy.com/api/';
const ASSETS = 'https://assets.tftacademy.com/';
const DATA_CACHE = 'tft-data-v1';
const TIERS = ['S', 'A', 'B', 'C', 'X'];
const DEFAULT_SET = 19;

const $ = (s, el = document) => el.querySelector(s);
const state = {
  set: +localStorage.getItem('tft.set') || DEFAULT_SET,
  tab: localStorage.getItem('tft.tab') || 'comps',
  filter: {},
  q: '',
  d: null,
};

// ---------- helpers ----------
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function rich(s) {
  return esc(s)
    .replace(/&lt;stat type=&quot;([a-z]+)&quot;&gt;([\s\S]*?)&lt;\/stat&gt;/g, '<span class="stat $1">$2</span>')
    .replace(/&lt;\/?[a-zA-Z][^&]*?&gt;/g, '')
    .replace(/\n/g, '<br>');
}
const champImg = a => `${ASSETS}champions/champion_icons/${a}.webp`;
const itemImg = a => `${ASSETS}items/${a}.webp`;
const augImg = a => `${ASSETS}augments/${a}.webp`;
const img = (src, cls = '', alt = '', fallback = '') =>
  `<img src="${esc(src)}" class="${cls}" alt="${esc(alt)}" loading="lazy" decoding="async" onerror="${fallback ? `this.onerror=null;this.src='${esc(fallback)}'` : "this.style.visibility='hidden'"}">`;
// Some augments have no icon on TFT Academy's server; use their placeholder for that rarity.
const augFallback = a => `${ASSETS}augments/missing-t${state.d?.augs[a]?.tier || 1}.webp`;
const stars = n => (n > 1 ? `<span class="st">${'★'.repeat(n)}</span>` : '');
function ago(iso) {
  const t = Date.parse(String(iso).replace(' ', 'T'));
  if (!t) return '';
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 60) return `${m}m ago`;
  if (m < 1440) return `${Math.round(m / 60)}h ago`;
  return `${Math.round(m / 1440)}d ago`;
}
function status(msg, err) {
  const el = $('#status');
  el.hidden = !msg;
  el.textContent = msg || '';
  el.classList.toggle('err', !!err);
}

// ---------- data ----------
const urls = set => ({
  comps: `${API}tierlist/comps?set=${set}`,
  champions: `${API}assets/champions?set=${set}`,
  traits: `${API}assets/traits?set=${set}`,
  items: `${API}assets/items?set=${set}`,
  augments: `${API}assets/augments?set=${set}`,
  augTier: `${API}tierlist/augments?set=${set}`,
  itemTier: `${API}tierlist/items?set=${set}`,
});

async function readCached(set) {
  if (!('caches' in window)) return null;
  const c = await caches.open(DATA_CACHE);
  const out = {};
  for (const [k, u] of Object.entries(urls(set))) {
    const r = await c.match(u);
    if (!r) return null;
    out[k] = await r.json();
  }
  return out;
}

async function fetchFresh(set) {
  const entries = Object.entries(urls(set));
  const res = await Promise.all(entries.map(([, u]) => fetch(u, { cache: 'no-store' })));
  if (res.some(r => !r.ok)) throw new Error('TFT Academy returned an error');
  const out = {};
  const c = 'caches' in window ? await caches.open(DATA_CACHE) : null;
  await Promise.all(res.map(async (r, i) => {
    const [k, u] = entries[i];
    if (c) await c.put(u, r.clone());
    out[k] = await r.json();
  }));
  return out;
}

function index(raw) {
  const traitsById = {}, traitsByApi = {};
  for (const t of raw.traits.traits) { traitsById[t.id] = t; traitsByApi[t.apiName] = t; }
  const champs = {};
  for (const c of raw.champions.champions) {
    c.traitList = (c.traits || []).map(id => traitsById[id]).filter(Boolean);
    champs[c.apiName] = c;
  }
  const items = {};
  for (const i of raw.items.items) items[i.apiName] = i;
  const augs = {};
  for (const a of raw.augments.augments) augs[a.apiName] = a;
  const comps = raw.comps.guides.filter(g => g.isPublic);
  const updated = comps.reduce((m, g) => (g.updated > m ? g.updated : m), '');
  // Augment tier lists: one per augment rarity (1-3) and stage (All, 2-1, 3-2, 4-2).
  const augTier = {};
  for (const t of raw.augTier.augments_tierlists || []) augTier[`${t.augmenttier}|${t.stage}`] = t;
  // Item tier lists: keep the most recently updated non-empty list per item type.
  const itemTier = {};
  for (const t of raw.itemTier.items_tierlists || []) {
    if (!Object.values(t.tier || {}).some(l => l.length)) continue;
    if (!itemTier[t.type] || t.updated > itemTier[t.type].updated) itemTier[t.type] = t;
  }
  return { champs, items, augs, traitsByApi, comps, updated, augTier, itemTier, raw };
}

async function load(force) {
  const btn = $('#refresh');
  if (!force && !state.d) {
    const cached = await readCached(state.set).catch(() => null);
    if (cached) { state.d = index(cached); render(); }
  }
  btn.classList.add('spin');
  if (!state.d) status('Loading from TFT Academy…');
  try {
    const fresh = await fetchFresh(state.set);
    state.d = index(fresh);
    status('');
    render();
    detectNewSet();
  } catch (e) {
    if (state.d) status(navigator.onLine ? 'Could not refresh. Showing saved data.' : 'Offline. Showing saved data.');
    else status('Could not reach TFT Academy. Check your connection and tap ↻.', true);
  } finally {
    btn.classList.remove('spin');
  }
}

// When a new set launches, TFT Academy starts publishing comps under the next set number.
async function detectNewSet() {
  try {
    const r = await fetch(`${API}tierlist/comps?set=${state.set + 1}`, { cache: 'no-store' });
    if (!r.ok) return;
    const j = await r.json();
    if (j.guides && j.guides.filter(g => g.isPublic).length >= 5) {
      state.set += 1;
      localStorage.setItem('tft.set', state.set);
      state.d = null;
      load(true);
    }
  } catch {}
}

// ---------- components ----------
function unit(u, small) {
  const c = state.d.champs[u.apiName];
  const items = (u.items || []).map(a => img(itemImg(a), '', state.d.items[a]?.name)).join('');
  return `<div class="u">${stars(u.stars)}${img(champImg(u.apiName), `ci cost${c?.cost || 1}`, c?.name)}${items && !small ? `<div class="its">${items}</div>` : ''}</div>`;
}
const byCost = list => [...list].sort((a, b) => (state.d.champs[a.apiName]?.cost || 0) - (state.d.champs[b.apiName]?.cost || 0));
const compName = g => g.metaTitle || g.title;

function activeTraits(units) {
  const { champs, items, traitsByApi } = state.d;
  const count = {};
  const seen = new Set();
  for (const u of units) {
    const c = champs[u.apiName];
    if (c && !seen.has(u.apiName)) {
      seen.add(u.apiName);
      for (const [t, n] of Object.entries(c.traitContributions || {})) count[t] = (count[t] || 0) + n;
    }
    for (const a of u.items || []) { const t = items[a]?.trait; if (t) count[t] = (count[t] || 0) + 1; }
  }
  return Object.entries(count).map(([api, n]) => {
    const t = traitsByApi[api];
    if (!t) return null;
    let lvl = 0;
    (t.breakpoints || []).forEach((b, i) => { if (n >= b) lvl = t.colors?.[i] ?? i + 1; });
    return { name: t.name, n, lvl, next: (t.breakpoints || []).find(b => b > n) };
  }).filter(Boolean).sort((a, b) => b.lvl - a.lvl || b.n - a.n);
}
const traitChips = ts => `<div class="traits">${ts.map(t => `<span class="tr k${Math.min(t.lvl, 5)}"><b>${t.n}</b>${esc(t.name)}</span>`).join('')}</div>`;

function board(units) {
  const at = {};
  for (const u of units) if (u.boardIndex != null) at[u.boardIndex] = u;
  let h = '<div class="board">';
  for (let r = 0; r < 4; r++) {
    if (r % 2) h += '<div class="off"></div>';
    for (let c = 0; c < 7; c++) {
      const u = at[r * 7 + c];
      if (!u) { h += '<div class="hex"><div class="hx"></div></div>'; continue; }
      const ch = state.d.champs[u.apiName];
      const its = (u.items || []).map(a => img(itemImg(a))).join('');
      h += `<div class="hex f">${stars(u.stars)}<div class="hx" style="background:var(--c${Math.min(ch?.cost || 1, 6)})">${img(champImg(u.apiName), '', ch?.name)}</div>${its ? `<div class="its">${its}</div>` : ''}</div>`;
    }
    if (!(r % 2)) h += '<div class="off"></div>';
  }
  return h + '</div>';
}
const iconRow = (list, srcFn, lookup) =>
  `<div class="icons">${list.map(a => `<div class="ico">${img(srcFn(a), '', lookup[a]?.name, srcFn === augImg ? augFallback(a) : '')}${esc(lookup[a]?.name || a)}</div>`).join('')}</div>`;

// ---------- tabs ----------
function chips(key, opts) {
  const cur = state.filter[key] ?? 'all';
  return `<div class="chips">${opts.map(([v, l]) => `<button class="chip${cur === v ? ' on' : ''}" data-f="${key}" data-v="${esc(v)}">${esc(l)}</button>`).join('')}</div>`;
}
const match = (...fields) => {
  const q = state.q.trim().toLowerCase();
  return !q || fields.some(f => String(f || '').toLowerCase().includes(q));
};

function viewComps() {
  const { comps, champs } = state.d;
  const styles = [...new Set(comps.map(g => g.style).filter(Boolean))].sort();
  const f = state.filter.style ?? 'all';
  const list = comps.filter(g => (f === 'all' || g.style === f) &&
    match(compName(g), g.title, g.style, ...g.finalComp.map(u => champs[u.apiName]?.name)));
  let h = chips('style', [['all', 'All'], ...styles.map(s => [s, s])]);
  for (const t of TIERS) {
    const tier = list.filter(g => g.tier === t).sort((a, b) => a.displayIndex - b.displayIndex);
    if (!tier.length) continue;
    h += `<h2 class="tier"><span class="tbadge" style="background:var(--${t})">${t}</span><span class="muted">${tier.length} comps</span></h2>`;
    for (const g of tier) {
      h += `<button class="comp" data-comp="${esc(g.id)}"><div class="comp-h"><span class="comp-t">${esc(compName(g))}</span>${g.style ? `<span class="tag">${esc(g.style)}</span>` : ''}${g.difficulty ? `<span class="tag">${esc(g.difficulty.toLowerCase())}</span>` : ''}</div><div class="units">${byCost(g.finalComp).map(u => unit(u)).join('')}</div></button>`;
    }
  }
  return list.length ? h : h + '<div class="empty">No comps match.</div>';
}

function viewItems() {
  const { items } = state.d;
  const types = [['all', 'All'], ['components', 'Components'], ['craftables', 'Craftable'], ['emblems', 'Emblems'], ['radiants', 'Radiant'], ['ornns', 'Artifacts'], ['supports', 'Support'], ['others', 'Other']];
  const f = state.filter.itype ?? 'craftables';
  state.filter.itype = f;
  const list = Object.values(items).filter(i => (f === 'all' || i.type === f) && match(i.name, i.description))
    .sort((a, b) => a.name.localeCompare(b.name));
  return chips('itype', types) + `<div class="list">${list.map(i => `<div class="row">${img(itemImg(i.apiName), '', i.name)}<div><div class="nm">${esc(i.name)}</div><div class="ds">${rich(i.description)}</div>${i.composition?.length ? `<div class="recipe">${i.composition.map(c => img(itemImg(c), '', items[c]?.name)).join('+')}</div>` : ''}</div></div>`).join('')}</div>` || '<div class="empty">No items match.</div>';
}

function viewAugments() {
  const f = state.filter.atier ?? 'all';
  const list = Object.values(state.d.augs).filter(a => !a.disabled && (f === 'all' || String(a.tier) === f) && match(a.name, a.description))
    .sort((a, b) => a.tier - b.tier || a.name.localeCompare(b.name));
  return chips('atier', [['all', 'All'], ['1', 'Silver'], ['2', 'Gold'], ['3', 'Prismatic']]) +
    `<div class="list">${list.map(a => `<div class="row">${img(augImg(a.apiName), `aug-t${a.tier}`, a.name, augFallback(a.apiName))}<div><div class="nm">${esc(a.name)}</div><div class="ds">${rich(a.description)}</div></div></div>`).join('')}</div>` +
    (list.length ? '' : '<div class="empty">No augments match.</div>');
}

function viewChampions() {
  const f = state.filter.cost ?? 'all';
  const list = Object.values(state.d.champs).filter(c => c.traitList.length && (f === 'all' || String(c.cost) === f) &&
    match(c.name, c.abilityName, ...c.traitList.map(t => t.name)))
    .sort((a, b) => a.cost - b.cost || a.name.localeCompare(b.name));
  const costs = [...new Set(Object.values(state.d.champs).filter(c => c.traitList.length).map(c => c.cost))].sort();
  return chips('cost', [['all', 'All'], ...costs.map(c => [String(c), `${c}-cost`])]) +
    `<div class="list">${list.map(c => `<button class="row" data-champ="${esc(c.apiName)}">${img(champImg(c.apiName), `cost${c.cost}`, c.name)}<div><div class="nm">${esc(c.name)} <span class="muted">${c.cost}g · ${esc(c.role || '')}</span></div><div class="ds">${c.traitList.map(t => esc(t.name)).join(' · ')}</div></div></button>`).join('')}</div>` +
    (list.length ? '' : '<div class="empty">No champions match.</div>');
}

// ---------- tier lists ----------
function tierGroups(tiers, render) {
  let h = '';
  for (const t of TIERS) {
    const list = (tiers[t] || []).map(render).filter(Boolean);
    if (!list.length) continue;
    h += `<h2 class="tier"><span class="tbadge" style="background:var(--${t})">${t}</span><span class="muted">${list.length}</span></h2><div class="tgrid">${list.join('')}</div>`;
  }
  return h || '<div class="empty">Nothing matches.</div>';
}
const tcell = (src, name, attr, cls = '', fb = '') =>
  `<button class="tcell" ${attr}>${img(src, cls, name, fb)}<span>${esc(name)}</span></button>`;

function viewTierlist() {
  const kind = state.filter.tlkind ??= 'augments';
  let h = chips('tlkind', [['augments', 'Augments'], ['items', 'Items'], ['champions', 'Champions']]);
  if (kind === 'champions') {
    h += `<div class="muted" style="margin:-2px 0 4px">Ranked by the best TFT Academy comp each champion carries.</div>`;
    h += tierGroups(champTiers(), a => {
      const c = state.d.champs[a];
      if (!c || !match(c.name, ...c.traitList.map(t => t.name))) return '';
      return tcell(champImg(a), c.name, `data-champ="${esc(a)}"`, `cost${c.cost} ccell`);
    });
  } else if (kind === 'augments') {
    const rar = state.filter.tlrar ??= '2';
    const stages = [...new Set(Object.values(state.d.augTier).map(t => t.stage))]
      .sort((a, b) => (a === 'All' ? -1 : b === 'All' ? 1 : a.localeCompare(b)));
    const stage = state.filter.tlstage = stages.includes(state.filter.tlstage) ? state.filter.tlstage : stages[0];
    h += chips('tlrar', [['1', 'Silver'], ['2', 'Gold'], ['3', 'Prismatic']]);
    if (stages.length) h += chips('tlstage', stages.map(s => [s, s === 'All' ? 'All stages' : `Stage ${s}`]));
    const t = state.d.augTier[`${rar}|${stage}`];
    if (!t) return h + '<div class="empty">No tier list for this yet.</div>';
    h += `<div class="muted" style="margin:-2px 0 4px">Updated ${ago(t.updated)}</div>`;
    h += tierGroups(t.tier, a => {
      const aug = state.d.augs[a];
      if (!aug || !match(aug.name, aug.description)) return '';
      return tcell(augImg(a), aug.name, `data-aug="${esc(a)}"`, `aug-t${aug.tier}`, augFallback(a));
    });
  } else {
    const types = [['craftables', 'Craftable'], ['radiants', 'Radiant'], ['ornns', 'Artifacts'], ['emblems', 'Emblems'], ['supports', 'Support']]
      .filter(([k]) => state.d.itemTier[k]);
    const type = state.filter.tltype = state.d.itemTier[state.filter.tltype] ? state.filter.tltype : types[0]?.[0];
    h += chips('tltype', types);
    const t = state.d.itemTier[type];
    if (!t) return h + '<div class="empty">No item tier list yet.</div>';
    h += `<div class="muted" style="margin:-2px 0 4px">Updated ${ago(t.updated)}</div>`;
    h += tierGroups(t.tier, a => {
      const it = state.d.items[a];
      if (!it || !match(it.name, it.description)) return '';
      return tcell(itemImg(a), it.name, `data-item="${esc(a)}"`);
    });
  }
  return h;
}

// A champion's tier = best tier among public comps where it is a carry
// (the comp's main champion, or a final-board unit holding 3 items).
function champTiers() {
  const best = {};
  for (const g of state.d.comps) {
    const rank = TIERS.indexOf(g.tier);
    if (rank < 0) continue;
    const carries = new Set(g.finalComp.filter(u => (u.items || []).length >= 3).map(u => u.apiName));
    if (g.mainChampion?.apiName) carries.add(g.mainChampion.apiName);
    for (const a of carries) {
      const cur = best[a] ?? (best[a] = { rank, n: 0 });
      cur.rank = Math.min(cur.rank, rank);
      cur.n++;
    }
  }
  const tiers = {};
  Object.entries(best)
    .sort(([a, x], [b, y]) => x.rank - y.rank || y.n - x.n || (state.d.champs[a]?.cost || 0) - (state.d.champs[b]?.cost || 0))
    .forEach(([a, { rank }]) => (tiers[TIERS[rank]] ??= []).push(a));
  return tiers;
}

function showAug(api) {
  const a = state.d.augs[api];
  if (!a) return;
  const rar = ['', 'Silver', 'Gold', 'Prismatic'][a.tier] || '';
  const ranks = Object.values(state.d.augTier).filter(t => t.augmenttier === a.tier)
    .map(t => [t.stage, TIERS.find(k => (t.tier[k] || []).includes(api))]).filter(([, k]) => k)
    .sort((x, y) => (x[0] === 'All' ? -1 : y[0] === 'All' ? 1 : x[0].localeCompare(y[0])));
  let h = `<div class="row" style="background:none;padding:0">${img(augImg(api), `aug-t${a.tier}`, a.name, augFallback(api))}<div><div class="nm">${esc(a.name)}</div><div class="ds">${rar} augment</div></div></div>`;
  h += `<div class="tip">${rich(a.description)}</div>`;
  if (ranks.length) h += `<div class="sec">Tier by stage</div><div class="traits">${ranks.map(([s, k]) => `<span class="tr"><b style="background:var(--${k})">${k}</b>${s === 'All' ? 'Overall' : esc(s)}</span>`).join('')}</div>`;
  const inComps = state.d.comps.filter(g => (g.augments || []).some(x => x.apiName === api && !x.disabled));
  if (inComps.length) h += `<div class="sec">Recommended in</div>${inComps.map(g => `<button class="comp" data-comp="${esc(g.id)}"><div class="comp-h"><span class="tbadge" style="background:var(--${g.tier})">${g.tier}</span><span class="comp-t">${esc(compName(g))}</span></div></button>`).join('')}`;
  openSheet(a.name, h, `#aug/${api}`);
}

function showItem(api) {
  const it = state.d.items[api];
  if (!it) return;
  const t = state.d.itemTier[it.type];
  const k = t && TIERS.find(x => (t.tier[x] || []).includes(api));
  let h = `<div class="row" style="background:none;padding:0">${img(itemImg(api), '', it.name)}<div><div class="nm">${esc(it.name)}</div>${k ? `<div class="ds"><span class="tbadge" style="background:var(--${k});width:20px;height:20px;font-size:12px">${k}</span></div>` : ''}</div></div>`;
  h += `<div class="tip">${rich(it.description)}</div>`;
  if (it.composition?.length) h += `<div class="sec">Recipe</div>${iconRow(it.composition, itemImg, state.d.items)}`;
  const holders = Object.values(state.d.champs).filter(c => (c.recommendedItems || []).includes(api));
  if (holders.length) h += `<div class="sec">Good on</div><div class="units">${holders.map(c => `<button data-champ="${esc(c.apiName)}" class="u">${img(champImg(c.apiName), `ci cost${c.cost}`, c.name)}</button>`).join('')}</div>`;
  openSheet(it.name, h, `#item/${api}`);
}

const VIEWS = { comps: viewComps, items: viewItems, augments: viewAugments, champions: viewChampions, tierlist: viewTierlist };

function render() {
  if (!state.d) return;
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === state.tab));
  $('#patch').textContent = `Set ${state.set}${state.d.updated ? ` · updated ${ago(state.d.updated)}` : ''}`;
  $('#view').innerHTML = VIEWS[state.tab]() +
    `<div class="foot">Data &amp; icons from <a href="https://tftacademy.com" target="_blank" rel="noopener">TFT Academy</a>. Unofficial viewer.</div>`;
}

// ---------- detail sheets ----------
function openSheet(title, body, hash) {
  $('#sheet-title').textContent = title;
  $('#sheet-body').innerHTML = body;
  $('#sheet').hidden = false;
  $('#sheet').scrollTop = 0;
  if (location.hash !== hash) history.pushState({ sheet: 1 }, '', hash);
}
function closeSheet() { $('#sheet').hidden = true; }

function showComp(id) {
  const g = state.d.comps.find(x => x.id === id);
  if (!g) return;
  const { items, augs } = state.d;
  let h = `<div class="comp-h"><span class="tbadge" style="background:var(--${g.tier})">${g.tier}</span>${g.style ? `<span class="tag">${esc(g.style)}</span>` : ''}${g.difficulty ? `<span class="tag">${esc(g.difficulty.toLowerCase())}</span>` : ''}<span class="tag">updated ${ago(g.updated)}</span></div>`;
  h += `<div class="sec">Final board</div>${board(g.finalComp)}`;
  h += `<div class="sec">Traits</div>${traitChips(activeTraits(g.finalComp))}`;
  if (g.carousel?.length) h += `<div class="sec">Carousel / item priority</div>${iconRow(g.carousel.map(c => c.apiName), itemImg, items)}`;
  const aug = (g.augments || []).filter(a => !a.disabled).map(a => a.apiName);
  if (aug.length) h += `<div class="sec">Augments${g.augmentTypes?.length ? ` · ${esc(g.augmentTypes.join(', ').toLowerCase())}` : ''}</div>${iconRow(aug, augImg, augs)}`;
  if (g.augmentsTip) h += `<div class="tip">${rich(g.augmentsTip)}</div>`;
  if (g.earlyComp?.length) h += `<div class="sec">Early game</div><div class="units">${byCost(g.earlyComp).map(u => unit(u)).join('')}</div>`;
  if (g.altBuilds?.length) h += `<div class="sec">Alternative builds</div><div class="units">${g.altBuilds.map(u => unit(u)).join('')}</div>`;
  if (g.maxCap?.length) h += `<div class="sec">Max cap / late swaps</div><div class="units">${g.maxCap.map(u => unit(u)).join('')}</div>`;
  if (g.tips?.length) h += `<div class="sec">Game plan</div>${g.tips.map(t => `<div class="tip"><b>${esc(t.stage)}</b>${rich(t.tip)}</div>`).join('')}`;
  if (g.compSlug) h += `<p class="foot"><a href="https://tftacademy.com/tierlist/comps/${encodeURIComponent(g.compSlug)}" target="_blank" rel="noopener">Open full guide on TFT Academy ↗</a></p>`;
  openSheet(compName(g), h, `#comp/${id}`);
}

function showChamp(api) {
  const c = state.d.champs[api];
  if (!c) return;
  const s = c.stats || {};
  let h = `<div class="row" style="background:none;padding:0">${img(champImg(api), `cost${c.cost}`, c.name)}<div><div class="nm">${esc(c.name)} <span class="muted">${c.cost}g · ${esc(c.role || '')}</span></div><div class="ds">${c.traitList.map(t => esc(t.name)).join(' · ')}</div></div></div>`;
  const ct = Object.entries(champTiers()).find(([, l]) => l.includes(api))?.[0];
  if (ct) h += `<div class="traits" style="margin-top:8px"><span class="tr"><b style="background:var(--${ct})">${ct}</b>Carry tier</span></div>`;
  h += `<div class="sec">${esc(c.abilityName || 'Ability')}</div><div class="tip">${rich(c.ability)}</div>`;
  h += `<div class="sec">Stats</div><div class="tip">HP ${s.hp ?? '–'} · AD ${s.ad ?? '–'} · AS ${s.as ?? '–'} · Armor ${s.ar ?? '–'} · MR ${s.mr ?? '–'} · Mana ${s.manaStart ?? 0}/${s.mana ?? '–'}</div>`;
  if (c.recommendedItems?.length) h += `<div class="sec">Recommended items</div>${iconRow(c.recommendedItems, itemImg, state.d.items)}`;
  const inComps = state.d.comps.filter(g => g.finalComp.some(u => u.apiName === api));
  if (inComps.length) h += `<div class="sec">Played in</div>${inComps.map(g => `<button class="comp" data-comp="${esc(g.id)}"><div class="comp-h"><span class="tbadge" style="background:var(--${g.tier})">${g.tier}</span><span class="comp-t">${esc(compName(g))}</span></div></button>`).join('')}`;
  openSheet(c.name, h, `#champ/${api}`);
}

function route() {
  const [kind, id] = location.hash.slice(1).split('/');
  if (!state.d) return;
  if (kind === 'comp') showComp(id);
  else if (kind === 'champ') showChamp(id);
  else if (kind === 'aug') showAug(id);
  else if (kind === 'item') showItem(id);
  else closeSheet();
}

// ---------- events ----------
document.addEventListener('click', e => {
  const t = e.target.closest('[data-tab],[data-f],[data-comp],[data-champ],[data-aug],[data-item]');
  if (!t) return;
  if (t.dataset.tab) {
    state.tab = t.dataset.tab; localStorage.setItem('tft.tab', state.tab);
    render(); window.scrollTo(0, 0);
  } else if (t.dataset.f) {
    state.filter[t.dataset.f] = t.dataset.v; render();
  } else if (t.dataset.comp) showComp(t.dataset.comp);
  else if (t.dataset.champ) showChamp(t.dataset.champ);
  else if (t.dataset.aug) showAug(t.dataset.aug);
  else if (t.dataset.item) showItem(t.dataset.item);
});
$('#back').addEventListener('click', () => (history.state?.sheet ? history.back() : (closeSheet(), history.replaceState(null, '', location.pathname + location.search))));
window.addEventListener('popstate', route);
let qt;
$('#q').addEventListener('input', e => { clearTimeout(qt); qt = setTimeout(() => { state.q = e.target.value; render(); }, 120); });
$('#refresh').addEventListener('click', () => load(true));
document.addEventListener('visibilitychange', () => {
  // Refresh in the background when the app comes back after a while.
  if (document.visibilityState === 'visible' && Date.now() - (state.lastLoad || 0) > 15 * 60e3) { state.lastLoad = Date.now(); load(true); }
});

// Real install (not a browser shortcut) via Chrome's install prompt.
let installEvt = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; $('#install').hidden = false; });
window.addEventListener('appinstalled', () => { installEvt = null; $('#install').hidden = true; });
$('#install').addEventListener('click', async () => {
  if (!installEvt) return;
  installEvt.prompt();
  await installEvt.userChoice;
  installEvt = null; $('#install').hidden = true;
});

if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
state.lastLoad = Date.now();
load().then(route);
