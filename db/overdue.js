'use strict';
// Overdue payments (Dashboard): sales orders whose planned payment date
// ("План. дата оплаты" on the order in MoySklad) has passed and that are not
// fully paid. Straight from the MoySklad API — the field isn't synced — using
// the same queued, retrying calls and cache as db/inventory.js.
//
// Outstanding = order sum − paid − returned (sales returns on its shipments).
// A due date of today isn't overdue yet; it's counted separately as due today.

const { swr, msGet, msAllRows } = require('./inventory');

const DUE_FIELD = 'План. дата оплаты';
const NOT_COUNTED = /(draft|declin|cancel|черновик|отмен)/i;
const idOf = href => (href || '').split('/').pop().split('?')[0];
const num = n => Number(n) || 0;
// MoySklad's moments are Moscow time (UTC+3)
const today = () => new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
const daysBetween = (from, to) => Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000);

function overduePayments() {
  return swr('overdue_payments', 5 * 60 * 1000, 60 * 60 * 1000, loadOverduePayments);
}

async function loadOverduePayments() {
  const meta = await msGet('/entity/customerorder/metadata/attributes', 'order fields');
  const field = (meta.rows || []).find(a => a.name === DUE_FIELD);
  if (!field) throw new Error(`The "${DUE_FIELD}" field was not found on sales orders`);
  const day = today();
  // Orders whose planned payment date is today or earlier; shipments expanded for their dates
  const filter = encodeURIComponent(`${field.meta.href}<=${day} 23:59:59`);
  const orders = await msAllRows(`/entity/customerorder?filter=${filter}&expand=state,agent,owner,demands`, 'sales orders', 100);

  const open = orders.filter(o => num(o.payedSum) < num(o.sum) && !NOT_COUNTED.test((o.state && o.state.name) || ''));

  // Sales returns made against these orders' shipments reduce what is owed
  const returnIds = [...new Set(open.flatMap(o => (o.demands || []).flatMap(d => (d.returns || []).map(r => idOf(r.meta && r.meta.href)))))].filter(Boolean);
  const returnSum = {};
  for (const id of returnIds) {
    try { const r = await msGet(`/entity/salesreturn/${id}`, 'sales return'); returnSum[id] = num(r.sum); } catch (_) { /* skip */ }
  }

  const rows = [];
  for (const o of open) {
    const att = (o.attributes || []).find(a => a.id === field.id);
    const due = att && att.value ? String(att.value).slice(0, 10) : null;
    if (!due) continue;
    const demands = (o.demands || []).filter(d => d && d.moment);
    const returned = demands.reduce((a, d) => a + (d.returns || []).reduce((b, r) => b + (returnSum[idOf(r.meta && r.meta.href)] || 0), 0), 0);
    const outstanding = num(o.sum) - num(o.payedSum) - returned;
    if (outstanding <= 0.5) continue;   // kopecks
    const shipped = demands.map(d => String(d.moment).slice(0, 10)).sort();
    rows.push({
      order: o.name || '—', link: (o.meta && o.meta.uuidHref) || null,
      customer: (o.agent && o.agent.name) || '—', salesman: (o.owner && o.owner.name) || '—',
      status: (o.state && o.state.name) || '—',
      ordered: String(o.moment || '').slice(0, 10), shipped: shipped[0] || null, shipments: shipped.length,
      due, daysLate: daysBetween(due, day),
      total: num(o.sum) / 100, paid: num(o.payedSum) / 100, returned: returned / 100, outstanding: outstanding / 100,
    });
  }
  rows.sort((a, b) => b.daysLate - a.daysLate || b.outstanding - a.outstanding);

  const overdue = rows.filter(r => r.daysLate > 0), dueToday = rows.filter(r => r.daysLate === 0);
  const sum = list => list.reduce((a, r) => a + r.outstanding, 0);
  const buckets = [
    { label: '1–7 days late', min: 1, max: 7 }, { label: '8–30 days late', min: 8, max: 30 }, { label: 'Over 30 days late', min: 31, max: Infinity },
  ].map(b => { const l = overdue.filter(r => r.daysLate >= b.min && r.daysLate <= b.max); return { label: b.label, orders: l.length, amount: sum(l) }; });
  const byCustomer = {};
  overdue.forEach(r => {
    const c = (byCustomer[r.customer] = byCustomer[r.customer] || { customer: r.customer, orders: 0, outstanding: 0, maxDaysLate: 0 });
    c.orders++; c.outstanding += r.outstanding; c.maxDaysLate = Math.max(c.maxDaysLate, r.daysLate);
  });
  return {
    at: new Date().toISOString(), today: day,
    overdue, dueToday, buckets,
    customers: Object.values(byCustomer).sort((a, b) => b.outstanding - a.outstanding),
    totals: { orders: overdue.length, outstanding: sum(overdue), customers: Object.keys(byCustomer).length,
              maxDaysLate: overdue.length ? overdue[0].daysLate : 0, dueTodayOrders: dueToday.length, dueTodayAmount: sum(dueToday) },
  };
}

module.exports = { overduePayments };
