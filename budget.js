// budget.js — the monthly budget shown at the top of the home page. Only reads.
// Change the amounts here. Instalments, rent, fuel and nursery are fixed costs, so they are not counted.
const BUDGET = {
    from: '2027-01',               // first month the budget applies to
    groceries: 700,
    groceriesWeek: 160,            // Monday to Sunday
    outabout: 100,
    shopping: 100,
    unexpected: 105,               // one-off transport costs (repairs, taxis…) plus anything over the budgets above
};

const round2 = n => Math.round(n * 100) / 100;

async function budgetStatus(db, today) {
    const month = today.slice(0, 7);
    const d = new Date(today + 'T00:00:00Z');
    const iso = x => x.toISOString().slice(0, 10);
    const monday = new Date(d - ((d.getUTCDay() + 6) % 7) * 864e5);
    const sunday = new Date(+monday + 6 * 864e5);
    const daysInMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();

    // A receipt is stored as several rows, so its total is counted once.
    const spent = async (table, from, to) => parseFloat((await db.query(
        `SELECT COALESCE(SUM(t), 0) AS s FROM (SELECT MAX(receipt_total)::numeric(10,2) AS t FROM ${table}
         WHERE date::text >= $1 AND date::text <= $2 GROUP BY created_at) x`, [from, to])).rows[0].s);
    const [a, b] = [month + '-01', `${month}-${daysInMonth}`];
    const [groceries, week, outabout, shopping, oneoff] = await Promise.all([
        spent('items', a, b), spent('items', iso(monday), iso(sunday)), spent('outing_items', a, b), spent('shopping_items', a, b),
        db.query(`SELECT COALESCE(SUM(amount), 0) AS s FROM expense_log WHERE category = 'transport' AND date >= $1 AND date <= $2`, [a, b])
            .then(r => parseFloat(r.rows[0].s)),
    ]);
    const over = (v, limit) => Math.max(0, v - limit);
    const unexpected = oneoff + over(groceries, BUDGET.groceries) + over(outabout, BUDGET.outabout) + over(shopping, BUDGET.shopping);
    return {
        started: month >= BUDGET.from, from: BUDGET.from, month, daysLeft: daysInMonth - d.getUTCDate(),
        rows: [
            { key: 'week', spent: round2(week), limit: BUDGET.groceriesWeek },
            { key: 'groceries', spent: round2(groceries), limit: BUDGET.groceries },
            { key: 'outabout', spent: round2(outabout), limit: BUDGET.outabout },
            { key: 'shopping', spent: round2(shopping), limit: BUDGET.shopping },
            { key: 'unexpected', spent: round2(unexpected), limit: BUDGET.unexpected },
        ],
    };
}

module.exports = { BUDGET, budgetStatus };
