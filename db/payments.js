'use strict';
// Payments (Dashboard card): money received and paid out in a date range,
// straight from MoySklad — incoming (paymentin = bank, cashin = cash) and
// outgoing (paymentout, cashout) — with the "Select Office" field, comment,
// payment purpose, expense item and owner (who entered it), as in MoySklad.
// Uses the queued, retrying calls and cache of db/inventory.js.

const { swr, msAllRows } = require('./inventory');

const ENTITIES = [
  { entity: 'paymentin',  dir: 'in',  kind: 'Bank' },
  { entity: 'cashin',     dir: 'in',  kind: 'Cash' },
  { entity: 'paymentout', dir: 'out', kind: 'Bank' },
  { entity: 'cashout',    dir: 'out', kind: 'Cash' },
];
const OFFICES = ['Berlin Office', 'Babylon Office'];
const NO_OFFICE = 'No office';
const num = n => Number(n) || 0;
const isDay = d => /^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) && !isNaN(Date.parse(d + 'T00:00:00Z'));
const nextDay = d => new Date(Date.parse(d + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);

// from / to: YYYY-MM-DD, both days included (Moscow time, as MoySklad stores it)
function getPayments(from, to) {
  if (!isDay(from) || !isDay(to) || from > to) throw new Error('Pick a valid date range');
  if ((Date.parse(to) - Date.parse(from)) / 86400000 > 400) throw new Error('Pick a range of 400 days or less');
  return swr(`payments_${from}_${to}`, 3 * 60 * 1000, 30 * 60 * 1000, () => loadPayments(from, to));
}

async function loadPayments(from, to) {
  const filter = encodeURIComponent(`moment>=${from} 00:00:00;moment<${nextDay(to)} 00:00:00`);
  const lists = await Promise.all(ENTITIES.map(async e => {
    const rows = await msAllRows(`/entity/${e.entity}?filter=${filter}&expand=agent,owner,expenseItem&order=moment,desc`, 'payments', 100);
    return rows.map(p => {
      const office = (p.attributes || []).find(a => a.name === 'Select Office');
      return {
        dir: e.dir, kind: e.kind, no: p.name || '—',
        date: String(p.moment || '').slice(0, 16),
        office: (office && office.value && office.value.name) || NO_OFFICE,
        counterparty: (p.agent && p.agent.name) || '—',
        amount: num(p.sum) / 100,
        comment: p.description || '', purpose: p.paymentPurpose || '',
        expenseItem: (p.expenseItem && p.expenseItem.name) || null,
        owner: (p.owner && p.owner.name) || '—',
        linked: (p.operations || []).length,
        link: (p.meta && p.meta.uuidHref) || null,
      };
    });
  }));
  const rows = lists.flat().sort((a, b) => b.date.localeCompare(a.date) || b.no.localeCompare(a.no));

  const add = (t, r) => { if (r.dir === 'in') { t.in += r.amount; t.inCount++; } else { t.out += r.amount; t.outCount++; } };
  const blank = () => ({ in: 0, out: 0, inCount: 0, outCount: 0 });
  const totals = blank(), offices = {}, days = {};
  [...OFFICES, NO_OFFICE].forEach(o => { offices[o] = { office: o, ...blank() }; });
  rows.forEach(r => {
    add(totals, r);
    add(offices[r.office] = offices[r.office] || { office: r.office, ...blank() }, r);
    add(days[r.date.slice(0, 10)] = days[r.date.slice(0, 10)] || { date: r.date.slice(0, 10), ...blank() }, r);
  });
  const withNet = o => ({ ...o, net: o.in - o.out });
  return {
    at: new Date().toISOString(), from, to,
    totals: withNet(totals),
    offices: Object.values(offices).filter(o => OFFICES.includes(o.office) || o.inCount || o.outCount).map(withNet),
    days: Object.values(days).sort((a, b) => b.date.localeCompare(a.date)).map(withNet),
    payments: rows,
  };
}

module.exports = { getPayments };
