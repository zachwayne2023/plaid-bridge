// Pulls balances and new transactions from Plaid and folds them into the tracker:
//  - matches each bank account to a debt (or marks it as cash / ignore)
//  - copies real balances, credit limits, APRs and last-4 digits onto debts
//  - logs payments made toward debts
//  - logs purchases into matching budgets (Groceries, Eating Out, Gas, ...)
// Only transactions on or after the day automatic sync was switched on are logged,
// so nothing that was already entered by hand gets counted twice.
const { plaid, redis, ITEMS_KEY } = require('./shared');
const store = require('./store');

const TZ = 'America/New_York';
const todayStr = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ });
const daysAgo = n => new Date(Date.now() - n * 864e5).toLocaleDateString('en-CA', { timeZone: TZ });
const num = v => (typeof v === 'number' && isFinite(v) ? v : null);
const round = v => Math.round(v * 100) / 100;
const norm = s => String(s || '').toLowerCase();

// Words that identify a lender/card, keyed by what usually appears in a debt's name.
const ALIASES = [
  [/amex|american express/, ['american express', 'amex']],
  [/apple/, ['apple', 'goldman', 'gs bank']],
  [/discover/, ['discover']],
  [/chase/, ['chase']],
  [/capital one|capitalone/, ['capital one']],
  [/citi/, ['citi']],
  [/nissan/, ['nissan', 'ally']],
  [/ally/, ['ally']],
  [/student/, ['student', 'navient', 'nelnet', 'sallie', 'mohela', 'aidvantage']],
];
function debtKeywords(d) {
  const n = norm(d.n);
  const words = new Set(n.split(/[^a-z0-9]+/).filter(w => w.length > 2 && !['card', 'loan', 'the', 'credit', 'debt'].includes(w)));
  for (const [re, al] of ALIASES) if (re.test(n)) al.forEach(a => words.add(a));
  return [...words];
}
function accountText(inst, a) { return norm([inst, a.name, a.official_name, a.subtype].join(' ')); }

function matchDebt(debts, taken, inst, a) {
  const text = accountText(inst, a);
  let best = null, bestScore = 0, tie = false;
  for (const [id, d] of Object.entries(debts)) {
    if (taken.has(id)) continue;
    const isLoanName = /loan|dad|mom|family|friend/i.test(d.n || '');
    if (a.type === 'credit' && !(d.card || !isLoanName)) continue;
    if (a.type === 'loan' && d.card) continue;
    if (a.type === 'loan' && a.subtype === 'student' && !/student/i.test(d.n)) continue;
    if (a.type === 'loan' && a.subtype === 'auto' && !/auto|car|nissan|toyota|honda|ford|bmw|vehicle/i.test(d.n)) continue;
    if (/dad|mom|family|friend/i.test(d.n || '')) continue; // personal loans never come from a bank
    let s = 0;
    for (const w of debtKeywords(d)) if (text.includes(w)) s += w.length;
    if (s > bestScore) { best = id; bestScore = s; tie = false; } else if (s && s === bestScore) tie = true;
  }
  return bestScore > 0 && !tie ? best : null;
}

// Which budget (a bill with budget:true) a purchase belongs to, using Plaid's categories.
const BUDGET_RULES = [
  [/grocer|supermarket/, t => t.detail === 'FOOD_AND_DRINK_GROCERIES'],
  [/coffee/, t => t.detail === 'FOOD_AND_DRINK_COFFEE'],
  [/eat|restaurant|dining|food|takeout|fast/, t => t.category === 'FOOD_AND_DRINK' && t.detail !== 'FOOD_AND_DRINK_GROCERIES'],
  [/gas|fuel/, t => t.detail === 'TRANSPORTATION_GAS'],
  [/uber|lyft|ride|transport|parking|toll/, t => t.category === 'TRANSPORTATION' && t.detail !== 'TRANSPORTATION_GAS'],
  [/shop|amazon|clothes|clothing/, t => t.category === 'GENERAL_MERCHANDISE'],
  [/fun|entertain|movie|game/, t => t.category === 'ENTERTAINMENT'],
  [/travel|trip|vacation/, t => t.category === 'TRAVEL'],
  [/personal|haircut|barber|gym|fitness/, t => t.category === 'PERSONAL_CARE'],
  [/health|medical|pharm/, t => t.category === 'MEDICAL'],
  [/pet/, t => /PET/.test(t.detail || '')],
  [/gift|donat/, t => t.category === 'GOVERNMENT_AND_NON_PROFIT' || /GIFT/.test(t.detail || '')],
];
function budgetFor(budgets, t) {
  // A more specific budget name wins (e.g. "Coffee" before "Eating Out").
  for (const [re, test] of BUDGET_RULES) {
    if (!test(t)) continue;
    const b = budgets.find(b => re.test(norm(b.n)));
    if (b) return b.id;
  }
  return null;
}

async function fetchItem(client, token, start, end) {
  const out = { accounts: [], liabilities: null, transactions: [], errors: [] };
  try {
    const r = await client.accountsGet({ access_token: token });
    out.accounts = r.data.accounts;
  } catch (e) { out.errors.push(errText('accounts', e)); return out; }
  try {
    const r = await client.liabilitiesGet({ access_token: token });
    out.liabilities = r.data.liabilities || null;
  } catch (e) {
    const code = e && e.response && e.response.data && e.response.data.error_code;
    if (!['PRODUCTS_NOT_SUPPORTED', 'NO_LIABILITY_ACCOUNTS', 'PRODUCT_NOT_READY', 'ADDITIONAL_CONSENT_REQUIRED'].includes(code)) out.errors.push(errText('liabilities', e));
  }
  try {
    let offset = 0, total = 1;
    while (offset < total && offset < 2000) {
      const r = await client.transactionsGet({ access_token: token, start_date: start, end_date: end, options: { count: 500, offset } });
      total = r.data.total_transactions;
      out.transactions.push(...r.data.transactions);
      offset += r.data.transactions.length;
      if (!r.data.transactions.length) break;
    }
  } catch (e) {
    const code = e && e.response && e.response.data && e.response.data.error_code;
    if (code !== 'PRODUCT_NOT_READY') out.errors.push(errText('transactions', e));
  }
  return out;
}
function errText(what, e) {
  const d = e && e.response && e.response.data;
  return what + ': ' + (d ? (d.error_code + (d.error_message ? ' – ' + d.error_message : '')) : (e && e.message) || 'error');
}

async function runSync({ force = false } = {}) {
  const r = redis();
  const settingsAll = await store.getCol('settings');
  const settings = settingsAll.main || {};
  const last = settings.lastSync ? Date.parse(settings.lastSync) : 0;
  const itemsRaw = (await r.hgetall(ITEMS_KEY)) || {};
  const items = Object.entries(itemsRaw).map(([id, v]) => [id, store.parse(v)]).filter(([, v]) => v && v.access_token);
  const knownBanks = settings.lastSyncSummary && settings.lastSyncSummary.banks;
  // Always run right away when a bank was added since the last update.
  if (!force && knownBanks === items.length && Date.now() - last < 20 * 60e3) return { skipped: 'recent', lastSync: settings.lastSync };
  const got = await r.set('t:lock', '1', { nx: true, ex: 120 });
  if (!got) return { skipped: 'busy' };
  try {
    const summary = { banks: items.length, balances: 0, payments: 0, spending: 0, newLinks: 0, errors: [] };
    if (!items.length) {
      await store.apply([{ op: 'put', col: 'settings', id: 'main', val: { ...settings, lastSync: new Date().toISOString(), lastSyncSummary: summary } }]);
      return summary;
    }
    const autoStart = settings.autoStart || todayStr();
    const [debts, bills, linksRaw, seenList] = await Promise.all([
      store.getCol('debts'), store.getCol('bills'), r.hgetall('t:links'), r.smembers('t:seen'),
    ]);
    const links = {};
    for (const [id, v] of Object.entries(linksRaw || {})) { const o = store.parse(v); if (o) links[id] = o; }
    const seen = new Set(seenList || []);
    const budgets = Object.entries(bills).filter(([, b]) => b.budget).map(([id, b]) => ({ id, ...b }));
    const start = daysAgo(90); // 90 days so the plan can see your pay and extra income; logging still starts at autoStart
    const end = todayStr();
    const client = plaid();

    const ops = [], newSeen = [], accountsOut = {}, linkOps = {};
    const debtNext = {}; // id -> updated debt
    const D = id => debtNext[id] || debts[id];
    const linkedDebtIds = () => new Set(Object.values({ ...links, ...linkOps }).filter(l => l && l.kind === 'debt').map(l => l.id));

    const fetched = [];
    for (const [itemId, it] of items) {
      const f = await fetchItem(client, it.access_token, start, end);
      f.errors.forEach(e => summary.errors.push(it.institution + ' ' + e));
      fetched.push({ itemId, it, f });
    }

    // 1) accounts: link + balances
    for (const { it, f } of fetched) {
      const L = f.liabilities || {};
      const credit = Object.fromEntries((L.credit || []).map(c => [c.account_id, c]));
      const student = Object.fromEntries((L.student || []).map(s => [s.account_id, s]));
      // payments that are still "pending" (made in the last day or two) aren't in Plaid's current balance yet
      const pendingPaid = {};
      for (const tx of f.transactions || []) if (tx.pending && tx.amount < 0) pendingPaid[tx.account_id] = (pendingPaid[tx.account_id] || 0) + -tx.amount;
      for (const a of f.accounts) {
        let bal = num(a.balances.current);
        const avail = num(a.balances.available), limit = num(a.balances.limit);
        if (a.type === 'credit' && bal != null) {
          if (limit != null && limit > 0 && avail != null && avail >= 0 && avail <= limit) bal = limit - avail; // what the card's own app shows, pending included
          else if (pendingPaid[a.account_id]) bal = Math.max(0, bal - pendingPaid[a.account_id]);
        }
        accountsOut[a.account_id] = { institution: it.institution, name: a.name, official_name: a.official_name || '', mask: a.mask || '', type: a.type, subtype: a.subtype || '', balance: bal, available: avail, limit, updated: new Date().toISOString() };
        let link = linkOps[a.account_id] || links[a.account_id];
        if (link && link.kind === 'unlinked') link = null; // try matching again (e.g. debts were added since)
        if (!link) {
          if (a.type === 'depository') link = { kind: 'cash', as: /saving|money market|cd|hsa/.test(norm(a.subtype)) ? 'savings' : 'checking' };
          else if (a.type === 'investment' || a.type === 'brokerage') link = { kind: 'invest' };
          else if (a.type === 'credit' || a.type === 'loan') {
            const id = matchDebt(debts, linkedDebtIds(), it.institution, a);
            link = id ? { kind: 'debt', id, auto: true } : { kind: 'unlinked' };
          } else link = { kind: 'ignore' };
          const was = links[a.account_id];
          if (!was || JSON.stringify(was) !== JSON.stringify(link)) { linkOps[a.account_id] = link; if (link.kind !== 'unlinked') summary.newLinks++; }
        }
        if (link.kind === 'debt' && D(link.id) && bal != null) {
          const d = { ...D(link.id) };
          const before = JSON.stringify(d);
          d.bal = round(Math.abs(bal));
          if (a.type === 'credit') { d.card = true; if (limit != null) d.limit = round(limit); }
          if (a.mask) d.last4 = String(a.mask).slice(-4);
          const c = credit[a.account_id];
          if (c) {
            const purchase = (c.aprs || []).find(x => x.apr_type === 'purchase_apr') || (c.aprs || [])[0];
            if (purchase && num(purchase.apr_percentage) != null) d.apr = round(purchase.apr_percentage);
            if (num(c.minimum_payment_amount) != null) d.minPay = round(c.minimum_payment_amount);
            if (c.next_payment_due_date) d.nextDue = c.next_payment_due_date;
          }
          const s = student[a.account_id];
          if (s) {
            if (num(s.interest_rate_percentage) != null) d.apr = round(s.interest_rate_percentage);
            if (num(s.minimum_payment_amount) != null) d.minPay = round(s.minimum_payment_amount);
            if (s.next_payment_due_date) d.nextDue = s.next_payment_due_date;
          }
          const changed = JSON.stringify(d) !== before;
          d.synced = new Date().toISOString();
          debtNext[link.id] = d;
          if (changed) summary.balances++;
        }
      }
    }

    // 2) transactions
    const linkFor = id => linkOps[id] || links[id];
    const linkedIds = linkedDebtIds();
    const ready = Object.keys(debts).length > 0 || Object.keys(bills).length > 0; // wait until your data is imported
    for (const { f } of ready ? fetched : []) {
      for (const tx of f.transactions) {
        if (tx.pending || tx.date < autoStart || seen.has(tx.transaction_id)) continue;
        const link = linkFor(tx.account_id);
        if (!link || link.kind === 'unlinked') continue; // wait until it's matched, then pick it up
        newSeen.push(tx.transaction_id);
        if (link.kind === 'ignore' || link.kind === 'invest') continue;
        const t = {
          id: tx.transaction_id, date: tx.date, amount: tx.amount,
          name: tx.merchant_name || tx.name || '',
          category: tx.personal_finance_category ? tx.personal_finance_category.primary : '',
          detail: tx.personal_finance_category ? tx.personal_finance_category.detailed : '',
          raw: norm(tx.name + ' ' + (tx.merchant_name || '')),
        };
        const pid = 'bx' + t.id.replace(/[^\w-]/g, '').slice(0, 60);
        if (link.kind === 'debt') {
          if (t.amount < 0 && (t.category === 'LOAN_PAYMENTS' || t.category === 'TRANSFER_IN' || /payment|thank you|autopay|pymt/.test(t.raw))) {
            ops.push({ op: 'put', col: 'pays', id: pid, val: { debt: link.id, amt: round(-t.amount), d: t.date, note: 'From bank', auto: true, at: Date.now() } });
            summary.payments++;
            continue;
          }
          if (t.amount > 0) {
            const b = budgetFor(budgets, t);
            if (b) { ops.push({ op: 'put', col: 'spend', id: pid, val: { amt: round(t.amount), n: t.name.slice(0, 60), b, d: t.date, auto: true, at: Date.now() } }); summary.spending++; }
          }
          continue;
        }
        if (link.kind === 'cash' && t.amount > 0) {
          if (t.category === 'LOAN_PAYMENTS' || /payment|pymt|autopay|epay/.test(t.raw)) {
            // A payment from checking toward a debt the bank isn't connected for (e.g. Apple Card).
            let target = null, score = 0;
            for (const [id, d] of Object.entries(debts)) {
              if (linkedIds.has(id)) continue;
              let s = 0;
              for (const w of debtKeywords(d)) if (t.raw.includes(w)) s += w.length;
              if (s > score) { score = s; target = id; }
            }
            if (target) {
              ops.push({ op: 'put', col: 'pays', id: pid, val: { debt: target, amt: round(t.amount), d: t.date, note: 'From checking', auto: true, at: Date.now() } });
              const d = { ...D(target) };
              if (num(d.bal) != null) {
                // Only the part of the payment above this month's interest lowers the balance.
                const interest = num(d.apr) != null ? d.bal * d.apr / 100 / 12 : 0;
                d.bal = Math.max(0, round(d.bal - Math.max(0, t.amount - interest)));
                debtNext[target] = d;
              }
              summary.payments++;
            }
            continue;
          }
          if (t.category === 'TRANSFER_OUT' || t.category === 'TRANSFER_IN' || t.category === 'INCOME') continue;
          const b = budgetFor(budgets, t);
          if (b) { ops.push({ op: 'put', col: 'spend', id: pid, val: { amt: round(t.amount), n: t.name.slice(0, 60), b, d: t.date, auto: true, at: Date.now() } }); summary.spending++; }
        }
      }
    }

    // money coming in (last 90 days) for the Debt-free plan: paychecks vs. extra income
    const income = [];
    for (const { it, f } of fetched) {
      const dep = new Set(f.accounts.filter(a => a.type === 'depository').map(a => a.account_id));
      for (const tx of f.transactions || []) {
        if (!dep.has(tx.account_id) || tx.pending || !(tx.amount < 0)) continue;
        const l = links[tx.account_id] || linkOps[tx.account_id];
        if (l && l.kind === 'ignore') continue;
        const name = (tx.merchant_name || tx.name || '').slice(0, 60);
        const raw = norm((tx.name || '') + ' ' + (tx.merchant_name || '') + ' ' + (tx.original_description || ''));
        const cat = tx.personal_finance_category ? tx.personal_finance_category.primary : '';
        const det = tx.personal_finance_category ? tx.personal_finance_category.detailed : '';
        let kind;
        if (det === 'INCOME_WAGES' || /payroll|direct dep|dir dep|vossen|adp|gusto|paychex/.test(raw)) kind = 'pay';
        else if (/zelle|venmo|cash app|cashapp|square|stripe|paypal|shopify|upwork|fiverr/.test(raw)) kind = 'extra';
        else if (cat === 'INCOME') kind = /interest/.test(raw) || det === 'INCOME_INTEREST_EARNED' ? 'interest' : 'extra';
        else if (cat === 'TRANSFER_IN') kind = 'own';
        else kind = 'refund';
        income.push({ id: tx.transaction_id.slice(0, 60), d: tx.date, amt: round(-tx.amount), n: name, kind, bank: it.institution });
      }
    }
    if (fetched.length) ops.push({ op: 'put', col: 'settings', id: 'income', val: { updated: new Date().toISOString(), items: income.filter(x => x.kind === 'pay' || x.kind === 'extra').sort((a, b) => b.d.localeCompare(a.d)).slice(0, 200) } });

    for (const [id, d] of Object.entries(debtNext)) ops.push({ op: 'put', col: 'debts', id, val: d });
    ops.push({ op: 'put', col: 'settings', id: 'main', val: { ...settings, autoStart, lastSync: new Date().toISOString(), lastSyncSummary: { ...summary, errors: summary.errors.slice(0, 5) } } });
    await store.apply(ops);
    const p = r.pipeline();
    let n = 0;
    if (Object.keys(accountsOut).length) { p.hset('t:accounts', Object.fromEntries(Object.entries(accountsOut).map(([k, v]) => [k, JSON.stringify(v)]))); n++; }
    if (Object.keys(linkOps).length) { p.hset('t:links', Object.fromEntries(Object.entries(linkOps).map(([k, v]) => [k, JSON.stringify(v)]))); n++; }
    if (newSeen.length) { p.sadd('t:seen', ...newSeen); n++; }
    if (n) await p.exec();
    return summary;
  } finally {
    await r.del('t:lock');
  }
}

module.exports = { runSync, matchDebt, budgetFor, debtKeywords };
