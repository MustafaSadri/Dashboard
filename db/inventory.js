'use strict';
// Inventory page + chatbot stock data, straight from the MoySklad API:
//   • stock per flavour and per warehouse — on hand (stock), committed
//     (reserve), in transit and available; the synced ms_stock table keeps
//     only one figure per flavour, so it can't show these
//   • stock movements (every document that moved stock in or out), from
//     /report/turnover/byoperations. That report only filters by parent
//     product, so a model's whole history is loaded and split by flavour.
//     Summing a flavour's movements per warehouse gives its on-hand stock.
// Everything is cached and refreshed in the background (warmCaches), so pages
// don't wait on MoySklad.

const MS_BASE = 'https://api.moysklad.ru/api/remap/1.2';

// Cached value: used as is while fresh; up to staleMs the last copy is
// returned at once and refreshed in the background; older than that the
// request waits. Concurrent loads of one key share one request.
const _swr = {};
function swr(key, freshMs, staleMs, load) {
  const e = (_swr[key] = _swr[key] || {});
  const age = e.at ? Date.now() - e.at : Infinity;
  const refresh = () => e.pending || (e.pending = load()
    .then(v => { e.value = v; e.at = Date.now(); return v; })
    .finally(() => { e.pending = null; }));
  if (age < freshMs) return Promise.resolve(e.value);
  if (age < staleMs) { refresh().catch(() => {}); return Promise.resolve(e.value); }
  return refresh().catch(err => { if (e.at) return e.value; throw err; });
}

// At most MS_PARALLEL MoySklad calls at a time (the token is shared with the
// sync), retrying a 429, a 5xx or a dropped/timed-out connection after a short wait.
const MS_PARALLEL = 2;
const MS_RETRIES = 6;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let _msActive = 0;
const _msQueue = [];
async function msSlot(fn) {
  if (_msActive >= MS_PARALLEL) await new Promise(r => _msQueue.push(r));
  else _msActive++;
  try { return await fn(); }
  finally { const next = _msQueue.shift(); if (next) next(); else _msActive--; }
}
async function msGet(path, what) {
  const headers = { Authorization: 'Bearer ' + process.env.TOKEN, Accept: 'application/json;charset=utf-8' };
  for (let attempt = 0; ; attempt++) {
    let r;
    try {
      r = await msSlot(() => fetch(MS_BASE + path, { headers, signal: AbortSignal.timeout(30000) }));
    } catch (e) {
      if (attempt >= MS_RETRIES) throw new Error(`MoySklad ${what}: ${e.message}`);
      await sleep(Math.min(1000 * 2 ** attempt, 8000));
      continue;
    }
    if (r.ok) return r.json();
    if ((r.status === 429 || r.status >= 500) && attempt < MS_RETRIES) {
      const asked = Number(r.headers.get('x-lognex-retry-after')) || 0;
      await sleep(Math.min(Math.max(asked, 500 * 2 ** attempt), 8000));
      continue;
    }
    throw new Error(`MoySklad ${what}: HTTP ${r.status}`);
  }
}
async function msAllRows(path, what, pageSize = 1000) {
  const rows = [];
  const sep = path.includes('?') ? '&' : '?';
  for (let offset = 0; ; offset += pageSize) {
    const d = await msGet(`${path}${sep}limit=${pageSize}&offset=${offset}`, what);
    rows.push(...(d.rows || []));
    if ((d.rows || []).length < pageSize) return rows;
  }
}

const idOf = href => (href || '').split('/').pop().split('?')[0];
const cleanStore = name => String(name || '—').replace(/\s+/g, ' ').trim();
const num = n => Number(n) || 0;

// Same rule as everywhere else in the app: the model is the name without its
// trailing "(flavour)", paren-depth aware.
function baseNameOf(name) {
  const s = (name || '').trim();
  if (!s.endsWith(')')) return s;
  let depth = 0;
  for (let i = s.length - 1; i >= 0; i--) {
    if (s[i] === ')') depth++;
    else if (s[i] === '(') { depth--; if (depth === 0) return s.slice(0, i).trim() || s; }
  }
  return s;
}
function flavourOf(name, model) {
  const rest = String(name || '').slice(model.length).trim();
  return rest.replace(/^\(/, '').replace(/\)$/, '').trim() || null;
}

// Catalogue (fresh 6 h): variant id → { name, parent product id }, product id → name.
function catalog() {
  return swr('catalog', 6 * 60 * 60 * 1000, 7 * 24 * 60 * 60 * 1000, async () => {
    const [variants, products] = await Promise.all([msAllRows('/entity/variant', 'variants'), msAllRows('/entity/product', 'products')]);
    return {
      variants: Object.fromEntries(variants.map(v => [v.id, { name: v.name, product: idOf(v.product && v.product.meta && v.product.meta.href) }])),
      products: Object.fromEntries(products.map(p => [p.id, p.name])),
    };
  });
}

// Every flavour/product with its stock, overall and per warehouse (fresh 2 min).
function stockSnapshot() {
  return swr('stock_snapshot', 2 * 60 * 1000, 60 * 60 * 1000, loadStockSnapshot);
}
async function loadStockSnapshot() {
  const [all, byStore, cat] = await Promise.all([
    msAllRows('/report/stock/all', 'stock'),
    msAllRows('/report/stock/bystore', 'stock by warehouse'),
    catalog(),
  ]);
  // The stock report leaves out flavours with nothing in any warehouse; the
  // by-warehouse report still lists them — add them back at zero (out of stock).
  const listed = new Set(all.map(r => r.meta && idOf(r.meta.href)));
  byStore.forEach(r => {
    const id = idOf(r.meta && r.meta.href), type = r.meta && r.meta.type;
    if (!id || listed.has(id)) return;
    const name = type === 'variant' ? (cat.variants[id] || {}).name : cat.products[id];
    if (name) all.push({ meta: r.meta, name, stock: 0, reserve: 0, inTransit: 0, quantity: 0 });
  });
  const storesById = {};
  byStore.forEach(r => { storesById[idOf(r.meta.href)] = r.stockByStore || []; });
  const warehouses = new Set();
  const items = all.filter(r => r.meta && r.name).map(r => {
    const id = idOf(r.meta.href), type = r.meta.type;
    const model = baseNameOf(r.name);
    const stores = (storesById[id] || []).map(s => {
      const w = { name: cleanStore(s.name), onHand: num(s.stock), reserve: num(s.reserve), inTransit: num(s.inTransit) };
      w.available = w.onHand - w.reserve + w.inTransit;
      warehouses.add(w.name);
      return w;
    });
    return {
      id, type, name: r.name, model, flavour: type === 'variant' ? flavourOf(r.name, model) : null,
      productId: type === 'variant' ? ((cat.variants[id] || {}).product || null) : id,
      code: r.code || null, folder: (r.folder && (r.folder.pathName || r.folder.name)) || null,
      onHand: num(r.stock), reserve: num(r.reserve), inTransit: num(r.inTransit), available: num(r.quantity),
      stores,
    };
  });
  return { at: new Date().toISOString(), items, warehouses: [...warehouses].sort() };
}

const OP_LABELS = {
  supply: 'Purchase receipt', enter: 'Stock-in', demand: 'Shipment', loss: 'Write-off',
  move: 'Transfer', salesreturn: 'Sales return', purchasereturn: 'Purchase return',
  retaildemand: 'Retail sale', retailsalesreturn: 'Retail return', processing: 'Production',
  inventory: 'Stock count',
};

// All movements of one parent product (all its flavours), oldest first (fresh 10 min).
function productMovements(productId) {
  return swr('moves_' + productId, 10 * 60 * 1000, 24 * 60 * 60 * 1000, async () => {
    const to = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const rows = await msAllRows(
      `/report/turnover/byoperations?filter=product=${MS_BASE}/entity/product/${productId}` +
      `&momentFrom=${encodeURIComponent('2020-01-01 00:00:00')}&momentTo=${encodeURIComponent(to + ' 00:00:00')}`,
      'stock movements');
    return rows.map(o => {
      const op = o.operation || {}, type = (op.meta && op.meta.type) || '';
      return {
        itemId: idOf(o.assortment && o.assortment.meta && o.assortment.meta.href),
        date: String(op.moment || '').slice(0, 16), type, label: OP_LABELS[type] || type,
        doc: op.name || '—', link: (op.meta && op.meta.uuidHref) || null,
        agent: (op.agent && op.agent.name) || null,
        warehouse: cleanStore(o.store && o.store.name), qty: num(o.quantity),
      };
    }).sort((a, b) => a.date.localeCompare(b.date));
  });
}

function sumStores(items) {
  const m = {};
  items.forEach(it => it.stores.forEach(s => {
    const w = (m[s.name] = m[s.name] || { name: s.name, onHand: 0, reserve: 0, inTransit: 0, available: 0 });
    w.onHand += s.onHand; w.reserve += s.reserve; w.inTransit += s.inTransit; w.available += s.available;
  }));
  return Object.values(m).sort((a, b) => b.onHand - a.onHand || a.name.localeCompare(b.name));
}
const totalsOf = items => items.reduce((t, it) => {
  t.onHand += it.onHand; t.reserve += it.reserve; t.inTransit += it.inTransit; t.available += it.available; return t;
}, { onHand: 0, reserve: 0, inTransit: 0, available: 0 });

// Movements for some items: running on-hand balance over all warehouses
// (computed on the full history), then filtered to the date range / warehouse,
// newest first, capped.
async function movementsFor(items, { from, to, warehouse, limit = 1500 } = {}) {
  const ids = new Set(items.map(i => i.id));
  const products = [...new Set(items.map(i => i.productId).filter(Boolean))];
  const lists = await Promise.all(products.map(productMovements));
  const all = lists.flat().filter(m => ids.has(m.itemId)).sort((a, b) => a.date.localeCompare(b.date));
  const nameById = Object.fromEntries(items.map(i => [i.id, i.flavour || i.name]));
  let balance = 0;
  const withBal = all.map(m => { balance += m.qty; return { ...m, item: nameById[m.itemId], balance }; });
  const months = [...new Set(withBal.map(m => m.date.slice(0, 7)).filter(Boolean))].sort().reverse();
  const rows = withBal.filter(m =>
    (!from || m.date.slice(0, 10) >= from) && (!to || m.date.slice(0, 10) <= to) &&
    (!warehouse || m.warehouse === warehouse));
  const summary = {};
  rows.forEach(m => {
    const s = (summary[m.label] = summary[m.label] || { label: m.label, in: 0, out: 0, count: 0 });
    if (m.qty >= 0) s.in += m.qty; else s.out += -m.qty;
    s.count++;
  });
  return {
    months, count: rows.length, totalIn: rows.reduce((a, m) => a + Math.max(m.qty, 0), 0),
    totalOut: rows.reduce((a, m) => a + Math.max(-m.qty, 0), 0),
    byType: Object.values(summary).sort((a, b) => (b.in + b.out) - (a.in + a.out)),
    rows: rows.reverse().slice(0, limit), truncated: rows.length > limit,
  };
}

async function itemDetail(id, opts) {
  const snap = await stockSnapshot();
  const it = snap.items.find(i => i.id === id);
  if (!it) return null;
  return { kind: 'flavour', name: it.name, model: it.model, flavour: it.flavour, totals: totalsOf([it]),
           warehouses: sumStores([it]), history: await movementsFor([it], opts) };
}
async function modelDetail(model, opts) {
  const snap = await stockSnapshot();
  const items = snap.items.filter(i => i.model === model);
  if (!items.length) return null;
  return {
    kind: 'model', name: model, totals: totalsOf(items), warehouses: sumStores(items),
    flavours: items.map(i => ({ id: i.id, name: i.flavour || i.name, onHand: i.onHand, reserve: i.reserve, inTransit: i.inTransit, available: i.available }))
      .sort((a, b) => b.onHand - a.onHand || a.name.localeCompare(b.name)),
    history: await movementsFor(items, opts),
  };
}

// ── Chatbot ────────────────────────────────────────────────────────────────
const norm = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
function matchItems(items, search) {
  const words = norm(search).split(' ').filter(Boolean);
  return words.length ? items.filter(i => { const n = norm(i.name); return words.every(w => n.includes(w)); }) : items;
}
function matchWarehouse(snap, warehouse) {
  if (!warehouse) return null;
  const w = norm(warehouse);
  return snap.warehouses.find(n => norm(n) === w) || snap.warehouses.find(n => norm(n).includes(w)) || warehouse;
}

async function chatStock({ search, warehouse } = {}) {
  const snap = await stockSnapshot();
  const wh = matchWarehouse(snap, warehouse);
  const items = matchItems(snap.items, search);
  const view = items.map(i => {
    const s = wh ? (i.stores.find(x => x.name === wh) || { onHand: 0, reserve: 0, inTransit: 0, available: 0 }) : i;
    return { item: i.name, model: i.model, on_hand: s.onHand, committed: s.reserve, in_transit: s.inTransit, available: s.available,
             ...(wh ? {} : { by_warehouse: i.stores.filter(x => x.onHand || x.reserve || x.inTransit).map(x => ({ warehouse: x.name, on_hand: x.onHand, committed: x.reserve, in_transit: x.inTransit })) }) };
  });
  const models = {};
  view.forEach(v => {
    const m = (models[v.model] = models[v.model] || { model: v.model, flavours: 0, on_hand: 0, committed: 0, in_transit: 0, available: 0 });
    m.flavours++; m.on_hand += v.on_hand; m.committed += v.committed; m.in_transit += v.in_transit; m.available += v.available;
  });
  return {
    source: 'MoySklad live stock', as_of: snap.at, warehouse: wh || 'all warehouses', warehouses: snap.warehouses,
    note: 'on_hand = physically in the warehouse; in_transit = ordered/on the way, not on hand; available = on_hand - committed + in_transit',
    matched_items: view.length,
    models: Object.values(models).sort((a, b) => b.on_hand - a.on_hand),
    warehouse_totals: wh ? undefined : sumStores(items).map(w => ({ warehouse: w.name, on_hand: w.onHand, committed: w.reserve, in_transit: w.inTransit })),
    items: view.slice(0, 80), truncated: view.length > 80,
  };
}

async function chatMovements({ search, from, to, warehouse, type } = {}) {
  const snap = await stockSnapshot();
  const items = matchItems(snap.items, search);
  if (!search || !items.length) return { error: 'Name a model or flavour to search, e.g. "GH23000" or "GH23000 Cucumber Lime".' };
  const products = new Set(items.map(i => i.productId).filter(Boolean));
  if (products.size > 6) return { error: `"${search}" matches ${products.size} models — name one model (and flavour).`, models: [...new Set(items.map(i => i.model))].slice(0, 30) };
  const wh = matchWarehouse(snap, warehouse);
  const h = await movementsFor(items, { from, to, warehouse: wh, limit: 5000 });
  const t = norm(type);
  const rows = h.rows.filter(m => !t || (t === 'in' ? m.qty > 0 : t === 'out' ? m.qty < 0 : norm(m.label).includes(t) || m.type === t));
  return {
    source: 'MoySklad stock movements', items_matched: items.length, warehouse: wh || 'all warehouses',
    period: { from: from || 'start', to: to || 'today' },
    total_in: rows.reduce((a, m) => a + Math.max(m.qty, 0), 0), total_out: rows.reduce((a, m) => a + Math.max(-m.qty, 0), 0),
    by_type: h.byType, movements: rows.slice(0, 150).map(m => ({ date: m.date, type: m.label, document: m.doc, item: m.item, warehouse: m.warehouse, counterparty: m.agent, qty: m.qty, balance_after: m.balance })),
    truncated: rows.length > 150,
  };
}

// ── Upcoming stock (Dashboard) ─────────────────────────────────────────────
// Purchase orders still to arrive: every order is listed until its status is
// RECEIVED *and* a receiving is linked to it. Pcs still to come per line =
// ordered − already received. Orders with no status whose goods are all
// received (old orders from before statuses were set up) are left out.
// Fresh 3 min, refreshed in the background.
function upcomingStock() {
  return swr('upcoming_stock', 3 * 60 * 1000, 60 * 60 * 1000, loadUpcomingStock);
}
async function loadUpcomingStock() {
  const orders = await msAllRows('/entity/purchaseorder?expand=state,agent,store&order=moment,desc', 'purchase orders', 100);
  const open = orders.filter(o => !((o.state && o.state.name === 'RECEIVED') && (o.supplies || []).length));
  const list = [];
  for (const o of open) {
    const positions = await msAllRows(`/entity/purchaseorder/${o.id}/positions?expand=assortment`, 'purchase order lines');
    const lines = positions.map(p => {
      const name = (p.assortment && p.assortment.name) || '—';
      const model = baseNameOf(name);
      return { name, model, flavour: flavourOf(name, model), ordered: num(p.quantity), received: num(p.shipped),
               pending: Math.max(num(p.quantity) - num(p.shipped), 0) };
    });
    const ordered = lines.reduce((a, l) => a + l.ordered, 0), received = lines.reduce((a, l) => a + l.received, 0);
    const pending = lines.reduce((a, l) => a + l.pending, 0);
    const status = (o.state && o.state.name) || null;
    if (!status && pending === 0) continue;
    const models = {};
    lines.forEach(l => {
      const m = (models[l.model] = models[l.model] || { model: l.model, ordered: 0, received: 0, pending: 0, flavours: [] });
      m.ordered += l.ordered; m.received += l.received; m.pending += l.pending;
      m.flavours.push({ name: l.flavour || l.name, ordered: l.ordered, received: l.received, pending: l.pending });
    });
    list.push({
      id: o.id, name: o.name || '—', date: String(o.moment || '').slice(0, 10),
      expected: o.deliveryPlannedMoment ? String(o.deliveryPlannedMoment).slice(0, 10) : null,
      supplier: (o.agent && o.agent.name) || '—', warehouse: cleanStore(o.store && o.store.name),
      status, receivings: (o.supplies || []).length, link: (o.meta && o.meta.uuidHref) || null,
      ordered, received, pending,
      models: Object.values(models).map(m => ({ ...m, flavours: m.flavours.sort((a, b) => b.pending - a.pending) }))
        .sort((a, b) => b.pending - a.pending),
    });
  }
  list.sort((a, b) => (a.expected || '9999').localeCompare(b.expected || '9999') || a.name.localeCompare(b.name));
  const byModel = {};
  list.forEach(o => o.models.forEach(m => { byModel[m.model] = (byModel[m.model] || 0) + m.pending; }));
  return {
    at: new Date().toISOString(), orders: list,
    totalPending: list.reduce((a, o) => a + o.pending, 0),
    models: Object.entries(byModel).map(([model, pending]) => ({ model, pending })).sort((a, b) => b.pending - a.pending),
  };
}

// Keeps the stock snapshot warm (every call) and the movement history of
// every model warm (each refreshes itself once older than 10 min).
let _warming = false;
async function warmCaches() {
  if (_warming) return;
  _warming = true;
  try {
    await upcomingStock().catch(e => console.error('[inventory] warm-up:', e.message));
    const snap = await stockSnapshot();
    const products = [...new Set(snap.items.map(i => i.productId).filter(Boolean))];
    for (const p of products) {
      try { await productMovements(p); } catch (e) { console.error('[inventory] warm-up:', e.message); }
    }
  } catch (e) { console.error('[inventory] warm-up:', e.message); }
  finally { _warming = false; }
}

module.exports = { stockSnapshot, itemDetail, modelDetail, chatStock, chatMovements, upcomingStock, warmCaches, baseNameOf,
  // shared MoySklad helpers (queue + retry, cache) — used by db/overdue.js
  swr, msGet, msAllRows };
