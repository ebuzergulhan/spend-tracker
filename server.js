require('dotenv').config();

const express = require('express');
const app = express();
const path = require('path');
const multer = require('multer');
const upload = multer({ dest: 'uploads/receipts-tmp/' });
const debtDocUpload = multer({ dest: 'uploads/debt-docs/' });
const paymentReceiptUpload = multer({ dest: 'uploads/debt-receipts/' });
const loanReceiptUpload = multer({ dest: 'uploads/loan-receipts/' });
const PORT = process.env.PORT || 3001;

const Anthropic = require('@anthropic-ai/sdk');
const { Pool } = require('pg');
const { summarize, CATEGORIES } = require('./turkey-logic');
const receiptLogic = require('./receipt-logic');
const scanStore = require('./scan-store');
const receiptEdit = require('./receipt-edit');
const budget = require('./budget');
const reportLogic = require('./public/report-logic');
const createAuth = require('./auth');
const fs = require('fs');
if (!fs.existsSync('uploads/debt-docs')) fs.mkdirSync('uploads/debt-docs', { recursive: true });
if (!fs.existsSync('uploads/debt-receipts')) fs.mkdirSync('uploads/debt-receipts', { recursive: true });
if (!fs.existsSync('uploads/receipts')) fs.mkdirSync('uploads/receipts', { recursive: true });
if (!fs.existsSync('uploads/receipts-tmp')) fs.mkdirSync('uploads/receipts-tmp', { recursive: true });
if (!fs.existsSync('uploads/loan-receipts')) fs.mkdirSync('uploads/loan-receipts', { recursive: true });

const anthropic = new Anthropic();

const db = new Pool({
    connectionString: process.env.DATABASE_URL
});

// Behind nginx: trust X-Forwarded-* only when the request comes from localhost.
app.set('trust proxy', 'loopback');

// Login gate — must stay before every route and the static files.
const auth = createAuth({
    username: process.env.APP_USERNAME,
    password: process.env.APP_PASSWORD,
    secret: process.env.SESSION_SECRET,
});
app.use(auth.middleware);

app.get('/', (req, res) => res.redirect('/home.html'));
app.use(express.static('public'));
// Serve debt docs with original filename so browser can display/download correctly
const MIME = { '.pdf':'application/pdf', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.png':'image/png', '.doc':'application/msword', '.docx':'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
app.get('/uploads/debt-docs/:filename', async (req, res) => {
    try {
        const row = await db.query(`SELECT original_name FROM debt_documents WHERE filename=$1`, [req.params.filename]);
        const name = row.rows[0]?.original_name || req.params.filename;
        const ext  = path.extname(name).toLowerCase();
        res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
        res.setHeader('Content-Disposition', `inline; filename="${name}"`);
        res.sendFile(path.resolve('uploads/debt-docs', req.params.filename));
    } catch { res.status(404).send('Not found'); }
});
app.get('/uploads/debt-receipts/:filename', async (req, res) => {
    try {
        const fn = req.params.filename;
        const r1 = await db.query(`SELECT receipt_original_name FROM debt_actual_payments WHERE receipt_filename=$1`, [fn]);
        const r2 = r1.rows[0] ? r1 : await db.query(`SELECT receipt_original_name FROM debt_payment_schedule WHERE receipt_filename=$1`, [fn]);
        const name = r2.rows[0]?.receipt_original_name || fn;
        const ext  = path.extname(name).toLowerCase();
        res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
        res.setHeader('Content-Disposition', `inline; filename="${name}"`);
        res.sendFile(path.resolve('uploads/debt-receipts', fn));
    } catch { res.status(404).send('Not found'); }
});
app.get('/uploads/loan-receipts/:filename', async (req, res) => {
    try {
        const row = await db.query(`SELECT original_name FROM loan_transfer_receipts WHERE filename=$1`, [req.params.filename]);
        const name = row.rows[0]?.original_name || req.params.filename;
        const ext  = path.extname(name).toLowerCase();
        res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
        res.setHeader('Content-Disposition', `inline; filename="${name}"`);
        res.sendFile(path.resolve('uploads/loan-receipts', req.params.filename));
    } catch { res.status(404).send('Not found'); }
});

app.get('/uploads/receipts/:filename', (req, res) => {
    const fp = path.resolve('uploads/receipts', req.params.filename);
    if (!fs.existsSync(fp)) return res.status(404).send('Not found');
    const ext = path.extname(req.params.filename).toLowerCase();
    res.setHeader('Content-Type', MIME[ext] || 'image/jpeg');
    res.setHeader('Content-Disposition', `inline; filename="${req.params.filename}"`);
    res.sendFile(fp);
});
app.use(express.json({ limit: '12mb' })); // 12mb so receipt-scan images (base64) fit

// If the new shop name matches or contains an existing canonical name, use the canonical one.
// This merges "ALDI STORES Edgbaston Road Birmingham" → "ALDI STORES" automatically.
async function normalizeShopName(name) {
    const { rows } = await db.query('SELECT DISTINCT shop_name FROM items');
    const lower = name.toLowerCase().trim();

    // Exact case-insensitive match
    const exact = rows.find(r => r.shop_name.toLowerCase() === lower);
    if (exact) return exact.shop_name;

    // New name contains an existing name — pick the longest match to be most specific
    const match = rows
        .filter(r => r.shop_name.length >= 4 && lower.includes(r.shop_name.toLowerCase()))
        .sort((a, b) => b.shop_name.length - a.shop_name.length)[0];
    if (match) return match.shop_name;

    return name;
}

// Move an uploaded receipt photo into uploads/receipts so History can show it. Returns the file name (or null).
function keepReceiptPhoto(file, placeName) {
    try {
        const ext = (path.extname(file.originalname || '').toLowerCase().match(/^\.(jpe?g|png|gif|webp)$/) || ['.jpg'])[0];
        const safeName = String(placeName || 'receipt').replace(/[^a-z0-9]/gi, '_').toLowerCase().slice(0, 40);
        const filename = `${Date.now()}_${safeName}${ext}`;
        fs.renameSync(file.path, `uploads/receipts/${filename}`);
        return filename;
    } catch (e) {
        console.error('Could not keep receipt photo:', e.message);
        return null;
    }
}

// History → Edit for Groceries / Out & About / Shopping (see receipt-edit.js: one transaction, nothing lost on error).
async function editRoute(section, req, res) {
    try {
        res.json(await receiptEdit.editReceipt(db, section, req.params.created_at, req.body));
    } catch (error) {
        if (error.status) return res.status(error.status).json({ error: error.message });
        console.error(`Edit error (${section}):`, error.message);
        res.status(500).json({ error: 'Couldn’t save the changes. Nothing was changed — please try again.' });
    }
}

// The text of a model reply. It can start with a reasoning block, so never assume the text comes first.
function replyText(response) {
    const block = (response.content || []).find(b => b.type === 'text');
    if (!block) throw new Error('The AI gave no answer. Please try again.');
    return block.text;
}

// Read one receipt photo with the given model and return the cleaned-up result.
// smart: use the smart-scan prompt, which also picks the app section (Scan receipts page).
async function readReceiptWith(model, base64Image, mediaType, smart = false) {
    const response = await anthropic.messages.create({
        model,
        max_tokens: 16000,   // the model's thinking counts towards this too
        messages: [{
            role: 'user',
            content: [
                { type: 'image', source: { type: 'base64', media_type: mediaType, data: base64Image } },
                { type: 'text', text: smart ? receiptLogic.SMART_PROMPT : receiptLogic.RECEIPT_PROMPT },
            ],
        }],
    });
    // The models can reply with a reasoning block first, so find the text block.
    const block = response.content.find(b => b.type === 'text');
    const receipt = receiptLogic.normalizeReceipt(receiptLogic.parseReceiptText(block ? block.text : ''), undefined, { smart });
    receipt.model_used = model;
    return receipt;
}

// Fast model first; if its items don't add up to the receipt total, re-read with the stronger model.
async function scanReceipt(base64Image, mediaType, smart = false) {
    let first = null;
    try {
        first = await readReceiptWith(receiptLogic.SCAN_MODEL_FAST, base64Image, mediaType, smart);
        if (first.check.ok) {
            // The items add up; if only the date was unreadable, let the stronger model look for it.
            if (!first.date) {
                const again = await readReceiptWith(receiptLogic.SCAN_MODEL_STRONG, base64Image, mediaType, smart).catch(() => null);
                if (again && again.date) { first.date = again.date; console.log('Receipt scan: date read by the stronger model'); }
            }
            return first;
        }
        console.log(`Receipt scan: ${first.check.reason} — re-reading with ${receiptLogic.SCAN_MODEL_STRONG}`);
    } catch (e) {
        console.error('Fast receipt scan failed:', e.message);
    }
    try {
        return await readReceiptWith(receiptLogic.SCAN_MODEL_STRONG, base64Image, mediaType, smart);
    } catch (e) {
        if (first) return first;
        throw e;
    }
}

// Upload and scan a receipt
app.post('/upload', upload.single('receiptImage'), async (req, res) => {
    try {
        const imageData = fs.readFileSync(req.file.path);
        const base64Image = imageData.toString('base64');
        const allowedTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
        const mediaType = allowedTypes.includes(req.file.mimetype) ? req.file.mimetype : 'image/jpeg';

        const receipt = await scanReceipt(base64Image, mediaType);
        receipt.shop_name = await normalizeShopName(receipt.shop_name);

        // Move to permanent receipts folder with a readable name
        const ext = path.extname(req.file.originalname || '.jpg').toLowerCase() || '.jpg';
        const safeName = receipt.shop_name.replace(/[^a-z0-9]/gi, '_').toLowerCase();
        const receiptFilename = `${Date.now()}_${safeName}${ext}`;
        fs.renameSync(req.file.path, `uploads/receipts/${receiptFilename}`);
        receipt.image_filename = receiptFilename;

        res.json(receipt);

    } catch (error) {
        console.error('Upload error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// Save a reviewed/confirmed receipt to the database
app.post('/receipts/confirm', async (req, res) => {
    try {
        const { shop_name, date, total, items, image_filename } = req.body;
        const receiptDate = receiptLogic.validReceiptDate(date);
        const receiptTotal = parseFloat(total) || 0;
        const normalizedShop = await normalizeShopName(shop_name);

        const duplicate = await db.query(
            `SELECT id FROM items WHERE shop_name = $1 AND date = $2 AND receipt_total = $3 LIMIT 1`,
            [normalizedShop, receiptDate, receiptTotal]
        );
        if (duplicate.rows.length > 0) {
            if (image_filename && fs.existsSync(`uploads/receipts/${image_filename}`)) {
                fs.unlinkSync(`uploads/receipts/${image_filename}`);
            }
            return res.status(409).json({ error: 'This receipt has already been saved.' });
        }

        const createdAt = new Date().toISOString();
        for (const item of items) {
            const qty = parseFloat(item.quantity) || 1;
            const linePrice = parseFloat(item.price) || 0;
            await db.query(
                `INSERT INTO items (date, shop_name, category, item_name, item_price, quantity, unit_price, receipt_total, created_at, receipt_image)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
                [receiptDate, normalizedShop, item.category, item.name, linePrice, qty, qty > 0 ? linePrice / qty : linePrice, receiptTotal, createdAt, image_filename || null]
            );
        }

        res.json({ success: true, shop_name: normalizedShop, item_count: items.length });
    } catch (error) {
        console.error('Confirm save error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// ─── Smart scan (Scan receipts page) & trips ─────────────────────────────────

// Section names and category lists, so the page's dropdowns match what the server accepts.
app.get('/scan/sections', (req, res) => {
    res.json({ sections: receiptLogic.SECTIONS, aliases: receiptLogic.CATEGORY_ALIASES });
});

// Read one receipt and suggest its section. Nothing is saved until /scan/save.
app.post('/scan', upload.single('receiptImage'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'No image received.' });
        const allowedTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
        const mediaType = allowedTypes.includes(req.file.mimetype) ? req.file.mimetype : 'image/jpeg';
        const receipt = await scanReceipt(fs.readFileSync(req.file.path).toString('base64'), mediaType, true);

        const ext = path.extname(req.file.originalname || '.jpg').toLowerCase() || '.jpg';
        const safeName = receipt.shop_name.replace(/[^a-z0-9]/gi, '_').toLowerCase();
        const receiptFilename = `${Date.now()}_${safeName}${ext}`;
        fs.renameSync(req.file.path, `uploads/receipts/${receiptFilename}`);
        receipt.image_filename = receiptFilename;
        res.json(receipt);
    } catch (error) {
        console.error('Smart scan error:', error.message);
        if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        res.status(500).json({ error: 'Couldn’t read this receipt. Try a clearer photo.' });
    }
});

// Save one reviewed receipt into its section (all-or-nothing; duplicates are skipped, not saved twice).
app.post('/scan/save', async (req, res) => {
    try {
        res.json(await scanStore.saveReceipt(db, req.body, { normalizeShopName }));
    } catch (error) {
        if (error.status === 400) return res.status(400).json({ error: error.message });
        console.error('Scan save error:', error.message);
        res.status(500).json({ error: 'Couldn’t save this receipt. Nothing was saved — please try again.' });
    }
});

// All trips across sections, with totals per section and their receipts.
app.get('/trips', async (req, res) => {
    try {
        res.json(await scanStore.listTrips(db));
    } catch (error) {
        console.error('Trips error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// Spending by shop — sum receipt_total once per receipt, not item prices
app.get('/stats/shops', async (req, res) => {
    const { from, to } = req.query;
    const f = from && to;
    const result = await db.query(`
        SELECT shop_name,
               ROUND(SUM(receipt_total)::numeric, 2) as total_spent,
               SUM(item_count) as item_count
        FROM (
            SELECT shop_name, created_at,
                   MAX(receipt_total) as receipt_total,
                   COUNT(*) as item_count
            FROM items
            ${f ? 'WHERE date >= $1 AND date <= $2' : ''}
            GROUP BY shop_name, created_at
        ) t
        GROUP BY shop_name
        ORDER BY total_spent DESC
    `, f ? [from, to] : []);
    res.json(result.rows);
});

// Spending by category
app.get('/stats/categories', async (req, res) => {
    const { from, to } = req.query;
    const f = from && to;
    const result = await db.query(`
        SELECT category, ROUND(SUM(item_price)::numeric, 2) as total_spent, COUNT(*) as item_count
        FROM items
        ${f ? 'WHERE date >= $1 AND date <= $2' : ''}
        GROUP BY category
        ORDER BY total_spent DESC
    `, f ? [from, to] : []);
    res.json(result.rows);
});

// Items breakdown for a single category
app.get('/stats/categories/:category/items', async (req, res) => {
    const { from, to } = req.query;
    const f = from && to;
    const result = await db.query(`
        SELECT item_name,
               COUNT(*) as times_bought,
               ROUND(AVG(item_price)::numeric, 2) as avg_price,
               ROUND(SUM(item_price)::numeric, 2) as total_spent
        FROM items
        WHERE category = $1
        ${f ? 'AND date >= $2 AND date <= $3' : ''}
        GROUP BY item_name
        ORDER BY total_spent DESC
    `, f ? [req.params.category, from, to] : [req.params.category]);
    res.json(result.rows);
});

// Most frequently bought items
app.get('/stats/frequent-items', async (req, res) => {
    const { from, to } = req.query;
    const f = from && to;
    const result = await db.query(`
        SELECT item_name, category, COUNT(*) as times_bought, ROUND(SUM(item_price)::numeric, 2) as total_spent
        FROM items
        ${f ? 'WHERE date >= $1 AND date <= $2' : ''}
        GROUP BY item_name, category
        ORDER BY times_bought DESC
        LIMIT 20
    `, f ? [from, to] : []);
    res.json(result.rows);
});

// Spending by month — sum receipt_total once per receipt
app.get('/stats/monthly', async (req, res) => {
    const { from, to } = req.query;
    const f = from && to;
    const result = await db.query(`
        SELECT month, ROUND(SUM(receipt_total)::numeric, 2) as total_spent
        FROM (
            SELECT TO_CHAR(date::date, 'YYYY-MM') as month,
                   created_at, MAX(receipt_total) as receipt_total
            FROM items
            WHERE date IS NOT NULL AND date != 'null'
            ${f ? 'AND date >= $1 AND date <= $2' : ''}
            GROUP BY month, created_at
        ) t
        GROUP BY month
        ORDER BY month DESC
    `, f ? [from, to] : []);
    res.json(result.rows);
});

// All receipts grouped for history display
app.get('/receipts', async (req, res) => {
    const { from, to } = req.query;
    const f = from && to;
    const result = await db.query(`
        SELECT created_at, shop_name, date, receipt_total, MAX(receipt_image) AS receipt_image, MAX(trip_name) AS trip_name
        FROM items
        ${f ? 'WHERE date >= $1 AND date <= $2' : ''}
        GROUP BY created_at, shop_name, date, receipt_total
        ORDER BY date DESC NULLS LAST, created_at DESC
    `, f ? [from, to] : []);
    res.json(result.rows);
});

// Get all items for a single receipt
app.get('/receipts/:created_at/items', async (req, res) => {
    const result = await db.query(
        `SELECT id, item_name, item_price, quantity, unit_price, category, receipt_image FROM items WHERE created_at = $1 ORDER BY id`,
        [req.params.created_at]
    );
    res.json(result.rows);
});

// Edit a receipt (History → Edit). All-or-nothing; keeps the photo and trip.
app.put('/receipts/:created_at', (req, res) => editRoute('groceries', req, res));

// Rename a shop across all items
app.put('/shops/rename', async (req, res) => {
    const { old_name, new_name } = req.body;
    if (!old_name || !new_name) return res.status(400).json({ error: 'Missing names' });
    await db.query('UPDATE items SET shop_name = $1 WHERE shop_name = $2', [new_name.trim(), old_name]);
    res.json({ success: true });
});

// Export one row per receipt (summary)
app.get('/export/receipts/csv', async (req, res) => {
    const result = await db.query(`
        SELECT date, shop_name, receipt_total, COUNT(*) as item_count, created_at
        FROM items
        GROUP BY date, shop_name, receipt_total, created_at
        ORDER BY date DESC NULLS LAST, created_at DESC
    `);

    const escape = v => `"${String(v || '').replace(/"/g, '""')}"`;
    const headers = ['Date', 'Shop', 'Total (£)', 'Items', 'Added'];
    const rows = result.rows.map(r => [
        r.date || '',
        escape(r.shop_name),
        r.receipt_total,
        r.item_count,
        r.created_at ? r.created_at.split('T')[0] : ''
    ].join(','));

    const csv = [headers.join(','), ...rows].join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="receipts-summary.csv"');
    res.send(csv);
});

// Export all items as CSV
app.get('/export/csv', async (req, res) => {
    const result = await db.query(`
        SELECT date, shop_name, category, item_name, item_price, receipt_total, created_at
        FROM items
        ORDER BY date DESC NULLS LAST, created_at DESC
    `);

    const escape = v => `"${String(v || '').replace(/"/g, '""')}"`;
    const headers = ['Date', 'Shop', 'Category', 'Item', 'Price (£)', 'Receipt Total (£)', 'Added'];
    const rows = result.rows.map(r => [
        r.date || '',
        escape(r.shop_name),
        escape(r.category),
        escape(r.item_name),
        r.item_price,
        r.receipt_total,
        r.created_at ? r.created_at.split('T')[0] : ''
    ].join(','));

    const csv = [headers.join(','), ...rows].join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="spend-tracker.csv"');
    res.send(csv);
});

// Delete a receipt by created_at
app.delete('/receipts/:created_at', async (req, res) => {
    const imgRow = await db.query(`SELECT receipt_image FROM items WHERE created_at = $1 LIMIT 1`, [req.params.created_at]);
    const imageFile = imgRow.rows[0]?.receipt_image;
    if (imageFile) {
        const fp = `uploads/receipts/${imageFile}`;
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
    }
    await db.query(`DELETE FROM items WHERE created_at = $1`, [req.params.created_at]);
    res.json({ success: true });
});

// Manual entry
app.post('/manual', async (req, res) => {
    try {
        const { shop_name, date, items } = req.body;
        const createdAt = new Date().toISOString();
        const receiptTotal = items.reduce((sum, item) => sum + parseFloat(item.price), 0);

        for (const item of items) {
            await db.query(
                `INSERT INTO items (date, shop_name, category, item_name, item_price, quantity, receipt_total, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
                [date, shop_name, item.category, item.name, parseFloat(item.price) || 0, parseFloat(item.quantity) || 1, receiptTotal, createdAt]
            );
        }
        res.json({ success: true });
    } catch (error) {
        console.error('Manual entry error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// ─── New Finance Sections ────────────────────────────────────────────────────

// Create tables on startup
(async () => {
    await db.query(`
        CREATE TABLE IF NOT EXISTS turkey_expenses (
            id SERIAL PRIMARY KEY,
            date DATE,
            description TEXT NOT NULL,
            category TEXT NOT NULL,
            amount NUMERIC(12,2) NOT NULL,
            currency TEXT NOT NULL DEFAULT 'TRY',
            source TEXT NOT NULL DEFAULT 'manual',
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS recurring_expenses (
            id SERIAL PRIMARY KEY,
            name TEXT NOT NULL,
            category TEXT NOT NULL,
            amount NUMERIC(10,2) NOT NULL,
            frequency TEXT NOT NULL DEFAULT 'monthly',
            start_date DATE,
            notes TEXT,
            total_installments INTEGER,
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);
    await db.query(`ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS total_installments INTEGER`);
    await db.query(`ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS link TEXT`);
    await db.query(`ALTER TABLE expense_log ADD COLUMN IF NOT EXISTS litres NUMERIC(8,2)`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS debts (
            id SERIAL PRIMARY KEY,
            name TEXT NOT NULL,
            total_amount NUMERIC(10,2) NOT NULL,
            monthly_payment NUMERIC(10,2) NOT NULL,
            start_date DATE NOT NULL,
            notes TEXT,
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);
    await db.query(`ALTER TABLE debts ADD COLUMN IF NOT EXISTS payment_currency TEXT DEFAULT 'GBP'`);
    await db.query(`ALTER TABLE debts ADD COLUMN IF NOT EXISTS monthly_payment_foreign NUMERIC(10,2)`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS debt_actual_payments (
            id SERIAL PRIMARY KEY,
            debt_id INTEGER REFERENCES debts(id) ON DELETE CASCADE,
            payment_date DATE NOT NULL,
            amount_try NUMERIC(12,2),
            amount_gbp NUMERIC(10,2) NOT NULL,
            notes TEXT,
            receipt_filename TEXT,
            receipt_original_name TEXT,
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS debt_payment_schedule (
            id SERIAL PRIMARY KEY,
            debt_id INTEGER REFERENCES debts(id) ON DELETE CASCADE,
            seq INTEGER NOT NULL,
            due_date DATE NOT NULL,
            amount_gbp NUMERIC(10,2) NOT NULL,
            is_paid BOOLEAN DEFAULT FALSE,
            receipt_filename TEXT,
            receipt_original_name TEXT,
            paid_at TIMESTAMPTZ
        )
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS debt_documents (
            id SERIAL PRIMARY KEY,
            debt_id INTEGER REFERENCES debts(id) ON DELETE CASCADE,
            filename TEXT NOT NULL,
            original_name TEXT NOT NULL,
            uploaded_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS shopping_items (
            id SERIAL PRIMARY KEY,
            date DATE,
            place_name TEXT NOT NULL,
            category TEXT NOT NULL,
            item_name TEXT NOT NULL,
            item_price NUMERIC(10,2) DEFAULT 0,
            receipt_total NUMERIC(10,2) DEFAULT 0,
            created_at TIMESTAMPTZ NOT NULL
        )
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS outing_items (
            id SERIAL PRIMARY KEY,
            date DATE,
            place_name TEXT NOT NULL,
            category TEXT NOT NULL,
            item_name TEXT NOT NULL,
            item_price NUMERIC(10,2) DEFAULT 0,
            receipt_total NUMERIC(10,2) DEFAULT 0,
            created_at TIMESTAMPTZ NOT NULL
        )
    `);
    await db.query(`ALTER TABLE outing_items ADD COLUMN IF NOT EXISTS trip_name TEXT`);
    await db.query(`ALTER TABLE items ADD COLUMN IF NOT EXISTS quantity NUMERIC(8,3) DEFAULT 1`);
    await db.query(`ALTER TABLE outing_items ADD COLUMN IF NOT EXISTS quantity NUMERIC(8,3) DEFAULT 1`);
    await db.query(`ALTER TABLE shopping_items ADD COLUMN IF NOT EXISTS quantity NUMERIC(8,3) DEFAULT 1`);
    await db.query(`ALTER TABLE items ADD COLUMN IF NOT EXISTS unit_price NUMERIC(10,4)`);
    await db.query(`ALTER TABLE items ADD COLUMN IF NOT EXISTS receipt_image TEXT`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS expense_log (
            id SERIAL PRIMARY KEY,
            category TEXT NOT NULL,
            name TEXT NOT NULL,
            amount NUMERIC(10,2) NOT NULL,
            date DATE NOT NULL,
            notes TEXT,
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);
    // Trips: an optional label on any receipt (outing_items already has it). Existing rows stay untouched (NULL).
    await db.query(`ALTER TABLE items ADD COLUMN IF NOT EXISTS trip_name TEXT`);
    await db.query(`ALTER TABLE shopping_items ADD COLUMN IF NOT EXISTS trip_name TEXT`);
    await db.query(`ALTER TABLE expense_log ADD COLUMN IF NOT EXISTS trip_name TEXT`);
    // Unit prices for Out & About and Shopping items (items already has one). Existing rows stay NULL.
    await db.query(`ALTER TABLE outing_items ADD COLUMN IF NOT EXISTS unit_price NUMERIC(10,4)`);
    await db.query(`ALTER TABLE shopping_items ADD COLUMN IF NOT EXISTS unit_price NUMERIC(10,4)`);
    // Receipt photos for Out & About and Shopping (groceries already has one). Existing rows stay NULL.
    await db.query(`ALTER TABLE outing_items ADD COLUMN IF NOT EXISTS receipt_image TEXT`);
    await db.query(`ALTER TABLE shopping_items ADD COLUMN IF NOT EXISTS receipt_image TEXT`);
    // Receipt photos for fuel, transport and bills. Existing rows stay NULL.
    await db.query(`ALTER TABLE expense_log ADD COLUMN IF NOT EXISTS receipt_image TEXT`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS loans (
            id SERIAL PRIMARY KEY,
            name TEXT NOT NULL,
            original_amount NUMERIC(12,2) NOT NULL,
            monthly_payment NUMERIC(10,2) NOT NULL,
            start_date DATE NOT NULL,
            end_date DATE,
            total_installments INTEGER,
            annual_rate NUMERIC(8,4),
            monthly_rate NUMERIC(8,4),
            daily_rate NUMERIC(12,10),
            notes TEXT,
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);
    await db.query(`ALTER TABLE loans ADD COLUMN IF NOT EXISTS annual_rate NUMERIC(8,4)`);
    await db.query(`ALTER TABLE loans ADD COLUMN IF NOT EXISTS monthly_rate NUMERIC(8,4)`);
    await db.query(`ALTER TABLE loans ADD COLUMN IF NOT EXISTS daily_rate NUMERIC(12,10)`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS loan_schedule (
            id SERIAL PRIMARY KEY,
            loan_id INTEGER REFERENCES loans(id) ON DELETE CASCADE,
            installment_no INTEGER NOT NULL,
            due_date DATE NOT NULL,
            opening_balance NUMERIC(12,2),
            interest NUMERIC(10,2),
            total_owed NUMERIC(12,2),
            payment NUMERIC(10,2) DEFAULT 0,
            closing_balance NUMERIC(12,2),
            notes TEXT
        )
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS loan_transfers (
            id SERIAL PRIMARY KEY,
            loan_id INTEGER REFERENCES loans(id) ON DELETE CASCADE,
            transfer_date DATE NOT NULL,
            try_amount NUMERIC(14,2) NOT NULL,
            google_rate NUMERIC(10,4),
            actual_rate NUMERIC(10,4),
            kambiyo_rate NUMERIC(6,4) DEFAULT 0.002,
            kambiyo_amount NUMERIC(14,2),
            try_after_tax NUMERIC(14,2),
            gbp_amount NUMERIC(10,2) NOT NULL,
            notes TEXT,
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS loan_transfer_receipts (
            id SERIAL PRIMARY KEY,
            transfer_id INTEGER REFERENCES loan_transfers(id) ON DELETE CASCADE,
            filename TEXT NOT NULL,
            original_name TEXT NOT NULL,
            uploaded_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);
})();

// Recurring expenses (fixed costs + subscriptions)
app.get('/recurring', async (req, res) => {
    const { category } = req.query;
    const result = category
        ? await db.query('SELECT * FROM recurring_expenses WHERE category = $1 ORDER BY name', [category])
        : await db.query('SELECT * FROM recurring_expenses ORDER BY category, name');
    res.json(result.rows);
});

app.post('/recurring', async (req, res) => {
    try {
        const { name, category, amount, frequency, start_date, notes, total_installments, link } = req.body;
        const result = await db.query(
            `INSERT INTO recurring_expenses (name, category, amount, frequency, start_date, notes, total_installments, link)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
            [name, category, parseFloat(amount) || 0, frequency || 'monthly', start_date || null, notes || null,
             total_installments ? parseInt(total_installments) : null, link || null]
        );
        res.json(result.rows[0]);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.put('/recurring/:id', async (req, res) => {
    try {
        const { name, category, amount, frequency, start_date, notes, total_installments, link } = req.body;
        const result = await db.query(
            `UPDATE recurring_expenses SET name=$1, category=$2, amount=$3, frequency=$4, start_date=$5, notes=$6, total_installments=$7, link=$8
             WHERE id=$9 RETURNING *`,
            [name, category, parseFloat(amount) || 0, frequency || 'monthly', start_date || null, notes || null,
             total_installments ? parseInt(total_installments) : null, link || null, req.params.id]
        );
        res.json(result.rows[0]);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.delete('/recurring/:id', async (req, res) => {
    await db.query('DELETE FROM recurring_expenses WHERE id = $1', [req.params.id]);
    res.json({ success: true });
});

// Expense log (bills, fuel, transport one-off payments)
app.get('/expense-log', async (req, res) => {
    const { category, from, to } = req.query;
    let where = [];
    let params = [];
    if (category) { params.push(category); where.push(`category = $${params.length}`); }
    if (from)     { params.push(from);     where.push(`date >= $${params.length}`); }
    if (to)       { params.push(to);       where.push(`date <= $${params.length}`); }
    const whereClause = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const result = await db.query(
        `SELECT * FROM expense_log ${whereClause} ORDER BY date DESC, created_at DESC`,
        params
    );
    res.json(result.rows);
});

app.post('/expense-log', async (req, res) => {
    try {
        const { category, name, amount, date, notes, litres } = req.body;
        const result = await db.query(
            `INSERT INTO expense_log (category, name, amount, date, notes, litres)
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
            [category, name, parseFloat(amount) || 0, date, notes || null, litres ? parseFloat(litres) : null]
        );
        res.json(result.rows[0]);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.put('/expense-log/:id', async (req, res) => {
    try {
        const { category, name, amount, date, notes, litres } = req.body;
        const result = await db.query(
            `UPDATE expense_log SET category=$1, name=$2, amount=$3, date=$4, notes=$5, litres=$6
             WHERE id=$7 RETURNING *`,
            [category, name, parseFloat(amount) || 0, date, notes || null,
             litres ? parseFloat(litres) : null, req.params.id]
        );
        res.json(result.rows[0]);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Attach a receipt photo to a fuel / transport / bill entry that doesn't have one yet.
app.post('/expense-log/:id/photo', upload.single('receiptImage'), async (req, res) => {
    const discard = () => { if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path); };
    try {
        if (!req.file) return res.status(400).json({ error: 'No photo received.' });
        if (!['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(req.file.mimetype)) {
            discard();
            return res.status(400).json({ error: 'Please choose a photo (JPEG or PNG).' });
        }
        const id = parseInt(req.params.id, 10);
        const row = (await db.query('SELECT name, receipt_image FROM expense_log WHERE id = $1', [id])).rows[0];
        if (!row) { discard(); return res.status(404).json({ error: 'That entry wasn’t found — refresh the page.' }); }
        if (row.receipt_image) { discard(); return res.status(409).json({ error: 'This entry already has a photo.' }); }
        const filename = keepReceiptPhoto(req.file, row.name);
        if (!filename) throw new Error('photo could not be stored');
        await db.query('UPDATE expense_log SET receipt_image = $1 WHERE id = $2 AND receipt_image IS NULL', [filename, id]);
        res.json({ success: true, receipt_image: filename });
    } catch (error) {
        discard();
        console.error('Expense photo error:', error.message);
        res.status(500).json({ error: 'Couldn’t save the photo. Please try again.' });
    }
});

app.delete('/expense-log/:id', async (req, res) => {
    await db.query('DELETE FROM expense_log WHERE id = $1', [req.params.id]);
    res.json({ success: true });
});

// Home page budget bars (amounts are set in budget.js)
app.get('/summary/budget', async (req, res) => {
    try {
        res.json(await budget.budgetStatus(db, receiptLogic.londonToday()));
    } catch (error) {
        console.error('Budget error:', error.message);
        res.status(500).json({ error: 'Couldn’t load the budget.' });
    }
});

// Home summary — this month totals per section
app.get('/summary/home', async (req, res) => {
    const now = new Date();
    const monthStart = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
    const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0).toISOString().split('T')[0];

    const [groceries, outabout, shopping, logs, allRecurring] = await Promise.all([
        db.query(`
            SELECT ROUND(SUM(receipt_total)::numeric, 2) as total
            FROM (
                SELECT created_at, MAX(receipt_total) as receipt_total
                FROM items
                WHERE date >= $1 AND date <= $2
                GROUP BY created_at
            ) t
        `, [monthStart, monthEnd]),
        db.query(`
            SELECT ROUND(SUM(receipt_total)::numeric, 2) as total
            FROM (
                SELECT created_at, MAX(receipt_total) as receipt_total
                FROM outing_items
                WHERE date >= $1 AND date <= $2
                GROUP BY created_at
            ) t
        `, [monthStart, monthEnd]),
        db.query(`
            SELECT ROUND(SUM(receipt_total)::numeric, 2) as total
            FROM (
                SELECT created_at, MAX(receipt_total) as receipt_total
                FROM shopping_items
                WHERE date >= $1 AND date <= $2
                GROUP BY created_at
            ) t
        `, [monthStart, monthEnd]),
        db.query(`
            SELECT category, ROUND(SUM(amount)::numeric, 2) as total
            FROM expense_log
            WHERE date >= $1 AND date <= $2
            GROUP BY category
        `, [monthStart, monthEnd]),
        db.query(`SELECT * FROM recurring_expenses`)
    ]);

    // Monthly equivalent per recurring item, skipping finished installments
    function toMonthly(amount, freq) {
        if (freq === 'annual')    return amount / 12;
        if (freq === 'weekly')    return amount * 52 / 12;
        if (freq === 'quarterly') return amount / 3;
        return amount;
    }
    function freqMonths(freq) {
        if (freq === 'annual')    return 12;
        if (freq === 'quarterly') return 3;
        if (freq === 'weekly')    return 1 / 4.33;
        return 1;
    }

    const recurringMap = {};
    allRecurring.rows.forEach(r => {
        if (r.total_installments) {
            const start = new Date(r.start_date);
            const monthsElapsed = (now.getFullYear() - start.getFullYear()) * 12 + (now.getMonth() - start.getMonth());
            const paid = Math.floor(monthsElapsed / freqMonths(r.frequency)) + 1;
            if (paid > parseInt(r.total_installments)) return; // finished, skip (the last payment month still counts)
        }
        recurringMap[r.category] = (recurringMap[r.category] || 0) + toMonthly(parseFloat(r.amount), r.frequency);
    });

    const logMap = {};
    logs.rows.forEach(r => { logMap[r.category] = parseFloat(r.total) || 0; });

    res.json({
        month: now.toLocaleString('en-GB', { month: 'long', year: 'numeric' }),
        groceries: parseFloat(groceries.rows[0]?.total) || 0,
        outabout: parseFloat(outabout.rows[0]?.total) || 0,
        shopping: (parseFloat(shopping.rows[0]?.total) || 0) + (recurringMap['shopping'] || 0),
        bills: (logMap['bill'] || 0) + (recurringMap['bills'] || 0),
        transport: (recurringMap['transport'] || 0) + (logMap['transport'] || 0) + (logMap['fuel'] || 0),
        fixed: recurringMap['fixed'] || 0,
        subscriptions: recurringMap['subscription'] || 0
    });
});

// ─── Debts ───────────────────────────────────────────────────────────────────

app.get('/debts', async (req, res) => {
    const result = await db.query(`
        SELECT d.*,
            COALESCE(s.schedule_count, 0) AS schedule_count,
            COALESCE(s.total_scheduled, 0) AS total_scheduled,
            s.last_due_date,
            COALESCE(ap.actual_payment_count, 0) AS actual_payment_count,
            COALESCE(ap.actual_paid_gbp, 0) AS actual_paid_gbp
        FROM debts d
        LEFT JOIN (
            SELECT debt_id,
                COUNT(*)::int AS schedule_count,
                SUM(amount_gbp) AS total_scheduled,
                MAX(due_date) AS last_due_date
            FROM debt_payment_schedule GROUP BY debt_id
        ) s ON s.debt_id = d.id
        LEFT JOIN (
            SELECT debt_id,
                COUNT(*)::int AS actual_payment_count,
                SUM(amount_gbp) AS actual_paid_gbp
            FROM debt_actual_payments GROUP BY debt_id
        ) ap ON ap.debt_id = d.id
        ORDER BY d.created_at DESC
    `);
    res.json(result.rows);
});

app.post('/debts', async (req, res) => {
    try {
        const { name, total_amount, monthly_payment, start_date, notes, payment_currency, monthly_payment_foreign } = req.body;
        const result = await db.query(
            `INSERT INTO debts (name, total_amount, monthly_payment, start_date, notes, payment_currency, monthly_payment_foreign)
             VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
            [name, parseFloat(total_amount), parseFloat(monthly_payment), start_date, notes || null,
             payment_currency || 'GBP', monthly_payment_foreign ? parseFloat(monthly_payment_foreign) : null]
        );
        res.json(result.rows[0]);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.put('/debts/:id', async (req, res) => {
    try {
        const { name, total_amount, monthly_payment, start_date, notes, payment_currency, monthly_payment_foreign } = req.body;
        const result = await db.query(
            `UPDATE debts SET name=$1, total_amount=$2, monthly_payment=$3, start_date=$4, notes=$5,
             payment_currency=$6, monthly_payment_foreign=$7 WHERE id=$8 RETURNING *`,
            [name, parseFloat(total_amount), parseFloat(monthly_payment), start_date, notes || null,
             payment_currency || 'GBP', monthly_payment_foreign ? parseFloat(monthly_payment_foreign) : null, req.params.id]
        );
        res.json(result.rows[0]);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.delete('/debts/:id', async (req, res) => {
    await db.query('DELETE FROM debts WHERE id = $1', [req.params.id]);
    res.json({ success: true });
});

app.post('/debts/:id/upload', debtDocUpload.single('document'), async (req, res) => {
    try {
        const result = await db.query(
            `INSERT INTO debt_documents (debt_id, filename, original_name) VALUES ($1, $2, $3) RETURNING *`,
            [req.params.id, req.file.filename, req.file.originalname]
        );
        res.json(result.rows[0]);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/debts/:id/documents', async (req, res) => {
    const result = await db.query(
        `SELECT * FROM debt_documents WHERE debt_id = $1 ORDER BY uploaded_at DESC`, [req.params.id]
    );
    res.json(result.rows);
});

app.delete('/debt-documents/:id', async (req, res) => {
    try {
        const doc = await db.query(`SELECT filename FROM debt_documents WHERE id = $1`, [req.params.id]);
        if (doc.rows[0]) {
            const fp = `uploads/debt-docs/${doc.rows[0].filename}`;
            if (fs.existsSync(fp)) fs.unlinkSync(fp);
        }
        await db.query(`DELETE FROM debt_documents WHERE id = $1`, [req.params.id]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Exchange Rate (TCMB only) ───────────────────────────────────────────────
// Resolves to the latest TCMB business day — skips weekends/future dates back to Friday.
// Returns: { inverse: TRY per foreign (e.g. 61.23), rate: foreign per TRY, source, date }
// ForexSelling is used because the user is buying foreign currency with TRY.

app.get('/api/exchange-rate', async (req, res) => {
    const to        = (req.query.to || 'GBP').toUpperCase();
    const dateParam = req.query.date; // YYYY-MM-DD, optional

    function tcmbUrl(dateStr) {
        const d = new Date(dateStr + 'T12:00:00');
        const now = new Date();
        if (d > now) d.setTime(now.getTime());
        while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() - 1);
        const dd   = String(d.getDate()).padStart(2, '0');
        const mm   = String(d.getMonth() + 1).padStart(2, '0');
        const yyyy = d.getFullYear();
        return `https://www.tcmb.gov.tr/kurlar/${yyyy}${mm}/${dd}${mm}${yyyy}.xml`;
    }

    // Always build a date-specific URL so weekend/holiday handling is consistent
    const refDate = dateParam || new Date().toISOString().split('T')[0];
    const url = tcmbUrl(refDate);

    try {
        const xml = await fetch(url).then(r => r.text());
        const re  = new RegExp(`<Currency[^>]*CurrencyCode="${to}"[^>]*>[\\s\\S]*?<ForexSelling>([\\d.]+)<\\/ForexSelling>`, 'i');
        const match = xml.match(re);
        if (!match) return res.status(422).json({ error: `${to} not found in TCMB data for ${refDate}` });
        const xmlDate = xml.match(/Date="(\d{2})\/(\d{2})\/(\d{4})"/);
        const rateDate = xmlDate ? `${xmlDate[3]}-${xmlDate[2]}-${xmlDate[1]}` : refDate;
        const tryPerForeign = parseFloat(match[1]);
        res.json({ inverse: tryPerForeign, rate: 1 / tryPerForeign, source: 'TCMB', date: rateDate });
    } catch (err) {
        res.status(503).json({ error: `TCMB rate unavailable: ${err.message}. Enter the rate manually.` });
    }
});

// ─── Debt Actual Payments ────────────────────────────────────────────────────

app.get('/debts/:id/actual-payments', async (req, res) => {
    const result = await db.query(
        `SELECT * FROM debt_actual_payments WHERE debt_id = $1 ORDER BY payment_date DESC, created_at DESC`,
        [req.params.id]
    );
    res.json(result.rows);
});

app.post('/debts/:id/actual-payments', paymentReceiptUpload.single('receipt'), async (req, res) => {
    try {
        const { payment_date, amount_try, amount_gbp, notes } = req.body;
        let receiptOriginalName = null;
        if (req.file) {
            const debtRow = await db.query(`SELECT payment_currency FROM debts WHERE id = $1`, [req.params.id]);
            const currency = debtRow.rows[0]?.payment_currency || 'GBP';
            const ext = path.extname(req.file.originalname).toLowerCase();
            receiptOriginalName = `${payment_date}_${currency}_receipt${ext}`;
        }
        const result = await db.query(
            `INSERT INTO debt_actual_payments (debt_id, payment_date, amount_try, amount_gbp, notes, receipt_filename, receipt_original_name)
             VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
            [req.params.id, payment_date,
             amount_try ? parseFloat(amount_try) : null,
             parseFloat(amount_gbp),
             notes || null,
             req.file ? req.file.filename : null,
             receiptOriginalName]
        );
        res.json(result.rows[0]);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/debt-actual-payments/:id', paymentReceiptUpload.single('receipt'), async (req, res) => {
    try {
        const { payment_date, amount_try, amount_gbp, notes, remove_file } = req.body;
        const existing = await db.query(`SELECT * FROM debt_actual_payments WHERE id = $1`, [req.params.id]);
        if (!existing.rows[0]) return res.status(404).json({ error: 'Not found' });

        let receiptFilename = existing.rows[0].receipt_filename;
        let receiptOriginalName = existing.rows[0].receipt_original_name;

        if ((remove_file === 'true' || req.file) && receiptFilename) {
            const fp = `uploads/debt-receipts/${receiptFilename}`;
            if (fs.existsSync(fp)) fs.unlinkSync(fp);
            receiptFilename = null;
            receiptOriginalName = null;
        }

        if (req.file) {
            const debtRow = await db.query(`SELECT payment_currency FROM debts WHERE id = (SELECT debt_id FROM debt_actual_payments WHERE id = $1)`, [req.params.id]);
            const currency = debtRow.rows[0]?.payment_currency || 'GBP';
            const ext = path.extname(req.file.originalname).toLowerCase();
            receiptFilename = req.file.filename;
            receiptOriginalName = `${payment_date}_${currency}_receipt${ext}`;
        }

        const result = await db.query(
            `UPDATE debt_actual_payments SET payment_date=$1, amount_try=$2, amount_gbp=$3, notes=$4, receipt_filename=$5, receipt_original_name=$6 WHERE id=$7 RETURNING *`,
            [payment_date, amount_try ? parseFloat(amount_try) : null, parseFloat(amount_gbp), notes || null, receiptFilename, receiptOriginalName, req.params.id]
        );
        res.json(result.rows[0]);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/debt-actual-payments/:id', async (req, res) => {
    try {
        const row = await db.query(`SELECT receipt_filename FROM debt_actual_payments WHERE id = $1`, [req.params.id]);
        if (row.rows[0]?.receipt_filename) {
            const fp = `uploads/debt-receipts/${row.rows[0].receipt_filename}`;
            if (fs.existsSync(fp)) fs.unlinkSync(fp);
        }
        await db.query(`DELETE FROM debt_actual_payments WHERE id = $1`, [req.params.id]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Debt Payment Schedule ───────────────────────────────────────────────────

app.post('/debts/:id/payment-schedule', async (req, res) => {
    try {
        const { payments } = req.body; // [{seq, due_date, amount_gbp}]
        await db.query(`DELETE FROM debt_payment_schedule WHERE debt_id = $1`, [req.params.id]);
        for (const p of payments) {
            await db.query(
                `INSERT INTO debt_payment_schedule (debt_id, seq, due_date, amount_gbp) VALUES ($1, $2, $3, $4)`,
                [req.params.id, p.seq, p.due_date, parseFloat(p.amount_gbp)]
            );
        }
        const total = payments.reduce((s, p) => s + parseFloat(p.amount_gbp), 0);
        await db.query(`UPDATE debts SET total_amount = $1 WHERE id = $2`, [Math.round(total * 100) / 100, req.params.id]);
        res.json({ success: true, count: payments.length });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/debts/:id/payment-schedule', async (req, res) => {
    const result = await db.query(
        `SELECT * FROM debt_payment_schedule WHERE debt_id = $1 ORDER BY seq`,
        [req.params.id]
    );
    res.json(result.rows);
});

app.patch('/debt-payment-schedule/:id/paid', async (req, res) => {
    try {
        const row = await db.query(`SELECT is_paid FROM debt_payment_schedule WHERE id = $1`, [req.params.id]);
        const current = row.rows[0]?.is_paid;
        const result = await db.query(
            `UPDATE debt_payment_schedule SET is_paid = $1, paid_at = $2 WHERE id = $3 RETURNING *`,
            [!current, !current ? new Date() : null, req.params.id]
        );
        res.json(result.rows[0]);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/debt-payment-schedule/:id/receipt', paymentReceiptUpload.single('receipt'), async (req, res) => {
    try {
        const result = await db.query(
            `UPDATE debt_payment_schedule SET receipt_filename=$1, receipt_original_name=$2 WHERE id=$3 RETURNING *`,
            [req.file.filename, req.file.originalname, req.params.id]
        );
        res.json(result.rows[0]);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/debt-payment-schedule/:id/receipt', async (req, res) => {
    try {
        const row = await db.query(`SELECT receipt_filename FROM debt_payment_schedule WHERE id = $1`, [req.params.id]);
        if (row.rows[0]?.receipt_filename) {
            const fp = `uploads/debt-receipts/${row.rows[0].receipt_filename}`;
            if (fs.existsSync(fp)) fs.unlinkSync(fp);
        }
        const result = await db.query(
            `UPDATE debt_payment_schedule SET receipt_filename=NULL, receipt_original_name=NULL WHERE id=$1 RETURNING *`,
            [req.params.id]
        );
        res.json(result.rows[0]);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Shopping ────────────────────────────────────────────────────────────────

app.post('/upload/shopping', upload.single('receiptImage'), async (req, res) => {
    try {
        const imageData = fs.readFileSync(req.file.path);
        const base64Image = imageData.toString('base64');
        const response = await anthropic.messages.create({
            model: receiptLogic.SCAN_MODEL_FAST,
            max_tokens: 16000,
            messages: [{
                role: 'user',
                content: [
                    { type: 'image', source: { type: 'base64', media_type: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(req.file.mimetype) ? req.file.mimetype : 'image/jpeg', data: base64Image } },
                    { type: 'text', text: `Extract the receipt details and return ONLY a valid JSON object:
{
  "place_name": "shop or website name",
  "date": "YYYY-MM-DD or null",
  "total": 0.00,
  "items": [
    { "name": "item name", "price": 0.00, "quantity": 1, "category": "one of: Amazon, IKEA, Clothing, Electronics, Books, Sports, Home & Garden, Health & Beauty, Toys & Games, Food & Drink, Other" }
  ]
}
Total and price must be plain numbers only. No currency symbols. quantity is the number of units purchased (default 1). price is the line total for all units (quantity × unit price), as printed on the right of the line.` }
                ]
            }]
        });
        const receipt = JSON.parse(replyText(response).replace(/```json\n?|\n?```/g, '').trim());
        receipt.total = parseFloat(receipt.total) || 0;
        const createdAt = new Date().toISOString();
        const today = new Date().toISOString().split('T')[0];
        const receiptDate = (receipt.date && receipt.date !== 'null' && receipt.date <= today) ? receipt.date : null;

        const dup = await db.query(`SELECT id FROM shopping_items WHERE place_name=$1 AND date=$2 AND receipt_total=$3 LIMIT 1`,
            [receipt.place_name, receiptDate, receipt.total]);
        if (dup.rows.length > 0) { fs.unlinkSync(req.file.path); return res.status(409).json({ error: 'Already scanned.' }); }

        const imageFile = keepReceiptPhoto(req.file, receipt.place_name);
        for (const item of receipt.items) {
            const qty = parseFloat(item.quantity) > 0 ? parseFloat(item.quantity) : 1;
            const price = parseFloat(item.price) || 0;
            await db.query(`INSERT INTO shopping_items (date,place_name,category,item_name,item_price,quantity,unit_price,receipt_total,created_at,receipt_image) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
                [receiptDate, receipt.place_name, item.category, item.name, price, qty, price / qty, receipt.total, createdAt, imageFile]);
        }
        res.json(receipt);
    } catch (error) { console.error('Shopping upload error:', error.message); res.status(500).json({ error: error.message }); }
});

app.post('/shopping/manual', async (req, res) => {
    try {
        const { place_name, amount, category, date, trip_name } = req.body || {};
        const place = String(place_name || '').trim();
        const total = Math.round((parseFloat(amount) || 0) * 100) / 100;
        if (!place || !(total > 0)) return res.status(400).json({ error: 'Add a shop name and an amount.' });
        await db.query(
            `INSERT INTO shopping_items (date, place_name, category, item_name, item_price, quantity, unit_price, receipt_total, created_at, trip_name)
             VALUES ($1, $2, $3, $2, $4, 1, $4, $4, $5, $6)`,
            [receiptLogic.validReceiptDate(date) || null, place, category || 'Other', total, new Date().toISOString(), receiptLogic.normalizeTripName(trip_name)]
        );
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/shopping', async (req, res) => {
    const result = await db.query(`SELECT created_at,place_name,date::text AS date,receipt_total,MAX(trip_name) AS trip_name,MAX(receipt_image) AS receipt_image FROM shopping_items GROUP BY created_at,place_name,date,receipt_total ORDER BY date DESC NULLS LAST, created_at DESC`);
    res.json(result.rows);
});
app.get('/shopping/:created_at/items', async (req, res) => {
    const result = await db.query(`SELECT item_name,item_price,quantity,unit_price,category FROM shopping_items WHERE created_at=$1 ORDER BY id`, [req.params.created_at]);
    res.json(result.rows);
});
app.put('/shopping/:created_at', (req, res) => editRoute('shopping', req, res));
app.delete('/shopping/:created_at', async (req, res) => {
    await db.query(`DELETE FROM shopping_items WHERE created_at=$1`, [req.params.created_at]);
    res.json({ success: true });
});
app.get('/stats/shopping/categories', async (req, res) => {
    const { from, to } = req.query; const f = from && to;
    const result = await db.query(`SELECT category, ROUND(SUM(item_price)::numeric,2) as total_spent, COUNT(*) as item_count FROM shopping_items ${f?'WHERE date>=$1 AND date<=$2':''} GROUP BY category ORDER BY total_spent DESC`, f?[from,to]:[]);
    res.json(result.rows);
});
app.get('/stats/shopping/places', async (req, res) => {
    const { from, to } = req.query; const f = from && to;
    const result = await db.query(`SELECT place_name, ROUND(SUM(receipt_total)::numeric,2) as total_spent, COUNT(*) as order_count FROM (SELECT place_name,created_at,MAX(receipt_total) as receipt_total FROM shopping_items ${f?'WHERE date>=$1 AND date<=$2':''} GROUP BY place_name,created_at) t GROUP BY place_name ORDER BY total_spent DESC`, f?[from,to]:[]);
    res.json(result.rows);
});

// ─── Reports ──────────────────────────────────────────────────────────────────

// Spending data for the Reports page (?section omitted) and the section dashboards (?section=groceries|outabout|shopping).
// Only SELECTs. Receipts are grouped here; weeks / months / years are worked out in the browser (public/report-logic.js).
// Dates are read as text so an odd legacy value can never break the query.
app.get('/report/data', async (req, res) => {
    try {
        const only = req.query.section;
        const want = s => !only || only === s;
        const receiptRows = (table, place) =>
            db.query(`SELECT created_at::text AS rid, date::text AS date, ${place} AS place, category, item_price, receipt_total FROM ${table}`);
        const [groc, out, shop, log, recur] = await Promise.all([
            want('groceries') ? receiptRows('items', 'shop_name') : { rows: [] },
            want('outabout') ? receiptRows('outing_items', 'place_name') : { rows: [] },
            want('shopping') ? receiptRows('shopping_items', 'place_name') : { rows: [] },
            only ? { rows: [] } : db.query(`SELECT category, amount, date::text AS date FROM expense_log`),
            !only || only === 'shopping'
                ? db.query(`SELECT category, amount, frequency, start_date::text AS start_date, total_installments, created_at::text AS created_at FROM recurring_expenses`)
                : { rows: [] },
        ]);
        res.json({
            today: receiptLogic.londonToday(),
            receipts: {
                groceries: reportLogic.groupReceipts(groc.rows),
                outabout: reportLogic.groupReceipts(out.rows),
                shopping: reportLogic.groupReceipts(shop.rows),
            },
            expenses: log.rows.map(r => ({ category: r.category, amount: parseFloat(r.amount) || 0, date: r.date })),
            recurring: recur.rows,
        });
    } catch (error) {
        console.error('Report data error:', error.message);
        res.status(500).json({ error: 'Couldn’t load the report.' });
    }
});

// ─── Monthly Report ───────────────────────────────────────────────────────────

app.get('/report/monthly', async (req, res) => {
    const [grocRows, outRows, shopRows, logRows, recurRows] = await Promise.all([
        db.query(`SELECT TO_CHAR(date::date,'YYYY-MM') m, created_at, MAX(receipt_total) t FROM items WHERE date IS NOT NULL GROUP BY m,created_at`),
        db.query(`SELECT TO_CHAR(date::date,'YYYY-MM') m, created_at, MAX(receipt_total) t FROM outing_items WHERE date IS NOT NULL GROUP BY m,created_at`),
        db.query(`SELECT TO_CHAR(date::date,'YYYY-MM') m, created_at, MAX(receipt_total) t FROM shopping_items WHERE date IS NOT NULL GROUP BY m,created_at`),
        db.query(`SELECT TO_CHAR(date::date,'YYYY-MM') m, category, SUM(amount) t FROM expense_log WHERE date IS NOT NULL GROUP BY m,category`),
        db.query(`SELECT * FROM recurring_expenses`)
    ]);

    function toMonthly(amount, freq) {
        if (freq==='annual') return amount/12; if (freq==='weekly') return amount*52/12;
        if (freq==='quarterly') return amount/3; return amount;
    }
    function freqMonths(freq) {
        if (freq==='annual') return 12; if (freq==='quarterly') return 3;
        if (freq==='weekly') return 1/4.33; return 1;
    }

    // Collect all months
    const months = new Set();
    [...grocRows.rows,...outRows.rows,...shopRows.rows].forEach(r => months.add(r.m));
    logRows.rows.forEach(r => months.add(r.m));

    // Sum receipt-based tables by month
    const sumByMonth = (rows) => {
        const map = {};
        rows.forEach(r => { map[r.m] = (map[r.m]||0) + parseFloat(r.t); });
        return map;
    };
    const groc = sumByMonth(grocRows.rows);
    const out  = sumByMonth(outRows.rows);
    const shop = sumByMonth(shopRows.rows);

    // Sum expense_log by month+category
    const logMap = {};
    logRows.rows.forEach(r => {
        if (!logMap[r.m]) logMap[r.m] = {};
        logMap[r.m][r.category] = (logMap[r.m][r.category]||0) + parseFloat(r.t);
    });

    // Recurring monthly equivalent per month (check if installment was active)
    const now = new Date();
    const recurByCategory = {};
    recurRows.rows.forEach(r => {
        if (r.total_installments) {
            const start = new Date(r.start_date);
            const endMonth = new Date(start);
            endMonth.setMonth(endMonth.getMonth() + parseInt(r.total_installments) - 1);
            // Add to every month it was active
            const cur = new Date(start.getFullYear(), start.getMonth(), 1);
            while (cur <= endMonth && cur <= now) {
                const key = `${cur.getFullYear()}-${String(cur.getMonth()+1).padStart(2,'0')}`;
                months.add(key);
                if (!recurByCategory[key]) recurByCategory[key] = {};
                recurByCategory[key][r.category] = (recurByCategory[key][r.category]||0) + toMonthly(parseFloat(r.amount), r.frequency);
                cur.setMonth(cur.getMonth()+1);
            }
        } else {
            // Ongoing — add from start_date (or creation) to now
            const start = r.start_date ? new Date(r.start_date) : new Date(r.created_at);
            const cur = new Date(start.getFullYear(), start.getMonth(), 1);
            while (cur <= now) {
                const key = `${cur.getFullYear()}-${String(cur.getMonth()+1).padStart(2,'0')}`;
                months.add(key);
                if (!recurByCategory[key]) recurByCategory[key] = {};
                recurByCategory[key][r.category] = (recurByCategory[key][r.category]||0) + toMonthly(parseFloat(r.amount), r.frequency);
                cur.setMonth(cur.getMonth()+1);
            }
        }
    });

    const sorted = [...months].sort().reverse();
    const report = sorted.map(m => {
        const log = logMap[m] || {};
        const rec = recurByCategory[m] || {};
        return {
            month: m,
            groceries:     Math.round((groc[m]||0)*100)/100,
            outabout:      Math.round((out[m]||0)*100)/100,
            shopping:      Math.round(((shop[m]||0)+(rec.shopping||0))*100)/100,
            bills: Math.round(((log.bill||0) + (rec.bills||0))*100)/100,
            fuel:          Math.round((log.fuel||0)*100)/100,
            transport:     Math.round(((log.transport||0)+(rec.transport||0))*100)/100,
            fixed:         Math.round((rec.fixed||0)*100)/100,
            subscriptions: Math.round((rec.subscription||0)*100)/100,
        };
    });
    res.json(report);
});

// ─── Out & About ─────────────────────────────────────────────────────────────

app.post('/upload/outing', upload.single('receiptImage'), async (req, res) => {
    try {
        const imageData = fs.readFileSync(req.file.path);
        const base64Image = imageData.toString('base64');

        const response = await anthropic.messages.create({
            model: receiptLogic.SCAN_MODEL_FAST,
            max_tokens: 16000,
            messages: [{
                role: 'user',
                content: [
                    {
                        type: 'image',
                        source: { type: 'base64', media_type: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(req.file.mimetype) ? req.file.mimetype : 'image/jpeg', data: base64Image }
                    },
                    {
                        type: 'text',
                        text: `Extract the receipt details and return ONLY a valid JSON object with this exact structure:
{
  "place_name": "name of the place",
  "date": "YYYY-MM-DD or null if not visible",
  "total": 0.00,
  "items": [
    { "name": "item name", "price": 0.00, "quantity": 1, "category": "one of: Restaurant, Fast Food, Coffee & Drinks, Parking, Entertainment, Shopping, Health & Beauty, Hotel, Transport, Other" }
  ]
}
Total and price must be plain numbers only. No currency symbols. quantity is the number of units purchased (default 1). price is the line total for all units (quantity × unit price), as printed on the right of the line.`
                    }
                ]
            }]
        });

        const rawText = replyText(response);
        const cleanText = rawText.replace(/```json\n?|\n?```/g, '').trim();
        const receipt = JSON.parse(cleanText);

        receipt.total = parseFloat(receipt.total) || 0;
        const createdAt = new Date().toISOString();
        const today = new Date().toISOString().split('T')[0];
        const receiptDate = (receipt.date && receipt.date !== 'null' && receipt.date <= today) ? receipt.date : null;

        const duplicate = await db.query(
            `SELECT id FROM outing_items WHERE place_name = $1 AND date = $2 AND receipt_total = $3 LIMIT 1`,
            [receipt.place_name, receiptDate, receipt.total]
        );
        if (duplicate.rows.length > 0) {
            fs.unlinkSync(req.file.path);
            return res.status(409).json({ error: 'This receipt has already been scanned.' });
        }

        const tripName = (req.body.trip_name || '').trim() || null;
        const imageFile = keepReceiptPhoto(req.file, receipt.place_name);
        for (const item of receipt.items) {
            const qty = parseFloat(item.quantity) > 0 ? parseFloat(item.quantity) : 1;
            const price = parseFloat(item.price) || 0;
            await db.query(
                `INSERT INTO outing_items (date, place_name, category, item_name, item_price, quantity, unit_price, receipt_total, created_at, trip_name, receipt_image)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
                [receiptDate, receipt.place_name, item.category, item.name, price, qty, price / qty, receipt.total, createdAt, tripName, imageFile]
            );
        }

        res.json(receipt);
    } catch (error) {
        console.error('Outing upload error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

app.post('/outings/manual', async (req, res) => {
    try {
        const { place_name, amount, category, date, trip_name } = req.body;
        const createdAt = new Date().toISOString();
        await db.query(
            `INSERT INTO outing_items (date, place_name, category, item_name, item_price, receipt_total, created_at, trip_name)
             VALUES ($1, $2, $3, $4, $5, $5, $6, $7)`,
            [date || null, place_name, category, place_name, parseFloat(amount) || 0, createdAt, (trip_name || '').trim() || null]
        );
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/outings', async (req, res) => {
    const result = await db.query(`
        SELECT created_at, place_name, date::text AS date, receipt_total, trip_name, MAX(receipt_image) AS receipt_image
        FROM outing_items
        GROUP BY created_at, place_name, date, receipt_total, trip_name
        ORDER BY date DESC NULLS LAST, created_at DESC
    `);
    res.json(result.rows);
});

app.get('/outings/:created_at/items', async (req, res) => {
    const result = await db.query(
        `SELECT item_name, item_price, quantity, unit_price, category FROM outing_items WHERE created_at = $1 ORDER BY id`,
        [req.params.created_at]
    );
    res.json(result.rows);
});

app.put('/outings/:created_at', (req, res) => editRoute('outabout', req, res));

app.delete('/outings/:created_at', async (req, res) => {
    await db.query(`DELETE FROM outing_items WHERE created_at = $1`, [req.params.created_at]);
    res.json({ success: true });
});

app.get('/stats/outings/categories', async (req, res) => {
    const { from, to } = req.query;
    const f = from && to;
    const result = await db.query(`
        SELECT category, ROUND(SUM(item_price)::numeric, 2) as total_spent, COUNT(*) as item_count
        FROM outing_items
        ${f ? 'WHERE date >= $1 AND date <= $2' : ''}
        GROUP BY category ORDER BY total_spent DESC
    `, f ? [from, to] : []);
    res.json(result.rows);
});

app.get('/stats/outings/places', async (req, res) => {
    const { from, to } = req.query;
    const f = from && to;
    const result = await db.query(`
        SELECT place_name, ROUND(SUM(receipt_total)::numeric, 2) as total_spent, COUNT(*) as visit_count
        FROM (
            SELECT place_name, created_at, MAX(receipt_total) as receipt_total
            FROM outing_items
            ${f ? 'WHERE date >= $1 AND date <= $2' : ''}
            GROUP BY place_name, created_at
        ) t
        GROUP BY place_name ORDER BY total_spent DESC
    `, f ? [from, to] : []);
    res.json(result.rows);
});

app.get('/stats/outings/monthly', async (req, res) => {
    const result = await db.query(`
        SELECT month, ROUND(SUM(receipt_total)::numeric, 2) as total_spent
        FROM (
            SELECT TO_CHAR(date::date, 'YYYY-MM') as month, created_at, MAX(receipt_total) as receipt_total
            FROM outing_items
            WHERE date IS NOT NULL
            GROUP BY month, created_at
        ) t
        GROUP BY month ORDER BY month DESC
    `);
    res.json(result.rows);
});

// ─── Loan Tracker ──────────────────────────────────────────────────────────

app.get('/loans', async (req, res) => {
    const result = await db.query('SELECT * FROM loans ORDER BY created_at DESC');
    res.json(result.rows);
});

app.post('/loans', async (req, res) => {
    try {
        const { name, original_amount, monthly_payment, start_date, end_date, total_installments, annual_rate, monthly_rate, daily_rate, notes } = req.body;
        const result = await db.query(
            `INSERT INTO loans (name, original_amount, monthly_payment, start_date, end_date, total_installments, annual_rate, monthly_rate, daily_rate, notes)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
            [name, parseFloat(original_amount), parseFloat(monthly_payment), start_date, end_date || null,
             total_installments ? parseInt(total_installments) : null,
             annual_rate ? parseFloat(annual_rate) : null, monthly_rate ? parseFloat(monthly_rate) : null,
             daily_rate ? parseFloat(daily_rate) : null, notes || null]
        );
        res.json(result.rows[0]);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/loans/:id', async (req, res) => {
    try {
        const { name, original_amount, monthly_payment, start_date, end_date, total_installments, annual_rate, monthly_rate, daily_rate, notes } = req.body;
        const result = await db.query(
            `UPDATE loans SET name=$1, original_amount=$2, monthly_payment=$3, start_date=$4, end_date=$5, total_installments=$6, annual_rate=$7, monthly_rate=$8, daily_rate=$9, notes=$10 WHERE id=$11 RETURNING *`,
            [name, parseFloat(original_amount), parseFloat(monthly_payment), start_date, end_date || null,
             total_installments ? parseInt(total_installments) : null,
             annual_rate ? parseFloat(annual_rate) : null, monthly_rate ? parseFloat(monthly_rate) : null,
             daily_rate ? parseFloat(daily_rate) : null, notes || null, req.params.id]
        );
        res.json(result.rows[0]);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/loans/:id', async (req, res) => {
    try {
        await db.query('DELETE FROM loans WHERE id = $1', [req.params.id]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/loans/:id/schedule', async (req, res) => {
    const result = await db.query(
        'SELECT * FROM loan_schedule WHERE loan_id = $1 ORDER BY installment_no', [req.params.id]
    );
    res.json(result.rows);
});

app.post('/loans/:id/schedule/bulk', async (req, res) => {
    try {
        const { rows } = req.body;
        const loanId = parseInt(req.params.id);
        await db.query('DELETE FROM loan_schedule WHERE loan_id = $1', [loanId]);
        for (const r of rows) {
            await db.query(
                `INSERT INTO loan_schedule (loan_id, installment_no, due_date, opening_balance, interest, total_owed, payment, closing_balance, notes)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
                [loanId, r.installment_no, r.due_date, r.opening_balance, r.interest, r.total_owed, r.payment || 0, r.closing_balance, r.notes || null]
            );
        }
        res.json({ success: true, count: rows.length });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/loans/:id/transfers', async (req, res) => {
    const result = await db.query(
        `SELECT t.*, COUNT(r.id)::int AS receipt_count
         FROM loan_transfers t
         LEFT JOIN loan_transfer_receipts r ON r.transfer_id = t.id
         WHERE t.loan_id = $1
         GROUP BY t.id
         ORDER BY t.transfer_date DESC`, [req.params.id]
    );
    res.json(result.rows);
});

app.post('/loans/:id/transfers', async (req, res) => {
    try {
        const { transfer_date, try_amount, google_rate, actual_rate, kambiyo_rate, kambiyo_amount, try_after_tax, gbp_amount, notes } = req.body;
        const result = await db.query(
            `INSERT INTO loan_transfers (loan_id, transfer_date, try_amount, google_rate, actual_rate, kambiyo_rate, kambiyo_amount, try_after_tax, gbp_amount, notes)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
            [req.params.id, transfer_date, parseFloat(try_amount), google_rate ? parseFloat(google_rate) : null,
             actual_rate ? parseFloat(actual_rate) : null, kambiyo_rate != null ? parseFloat(kambiyo_rate) : 0.002,
             kambiyo_amount ? parseFloat(kambiyo_amount) : null, try_after_tax ? parseFloat(try_after_tax) : null,
             parseFloat(gbp_amount), notes || null]
        );
        res.json(result.rows[0]);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/loans/:id/transfers/bulk', async (req, res) => {
    try {
        const { rows } = req.body;
        const loanId = parseInt(req.params.id);
        for (const r of rows) {
            await db.query(
                `INSERT INTO loan_transfers (loan_id, transfer_date, try_amount, google_rate, actual_rate, kambiyo_rate, kambiyo_amount, try_after_tax, gbp_amount, notes)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
                [loanId, r.transfer_date, parseFloat(r.try_amount), r.google_rate ? parseFloat(r.google_rate) : null,
                 r.actual_rate ? parseFloat(r.actual_rate) : null, r.kambiyo_rate != null ? parseFloat(r.kambiyo_rate) : 0.002,
                 r.kambiyo_amount ? parseFloat(r.kambiyo_amount) : null, r.try_after_tax ? parseFloat(r.try_after_tax) : null,
                 parseFloat(r.gbp_amount), r.notes || null]
            );
        }
        res.json({ success: true, count: rows.length });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/loan-transfers/:id', async (req, res) => {
    try {
        const { transfer_date, try_amount, google_rate, actual_rate, kambiyo_rate, kambiyo_amount, try_after_tax, gbp_amount, notes } = req.body;
        const result = await db.query(
            `UPDATE loan_transfers SET transfer_date=$1, try_amount=$2, google_rate=$3, actual_rate=$4, kambiyo_rate=$5, kambiyo_amount=$6, try_after_tax=$7, gbp_amount=$8, notes=$9 WHERE id=$10 RETURNING *`,
            [transfer_date, parseFloat(try_amount), google_rate ? parseFloat(google_rate) : null,
             actual_rate ? parseFloat(actual_rate) : null, kambiyo_rate != null ? parseFloat(kambiyo_rate) : 0.002,
             kambiyo_amount ? parseFloat(kambiyo_amount) : null, try_after_tax ? parseFloat(try_after_tax) : null,
             parseFloat(gbp_amount), notes || null, req.params.id]
        );
        res.json(result.rows[0]);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/loan-transfers/:id', async (req, res) => {
    try {
        const receipts = await db.query(`SELECT filename FROM loan_transfer_receipts WHERE transfer_id = $1`, [req.params.id]);
        for (const r of receipts.rows) {
            const fp = `uploads/loan-receipts/${r.filename}`;
            if (fs.existsSync(fp)) fs.unlinkSync(fp);
        }
        await db.query('DELETE FROM loan_transfers WHERE id = $1', [req.params.id]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Loan Transfer Receipts ──────────────────────────────────────────────────

app.get('/loan-transfers/:id/receipts', async (req, res) => {
    const result = await db.query(
        `SELECT * FROM loan_transfer_receipts WHERE transfer_id = $1 ORDER BY uploaded_at`, [req.params.id]
    );
    res.json(result.rows);
});

app.post('/loan-transfers/:id/receipts', loanReceiptUpload.array('receipts', 10), async (req, res) => {
    try {
        const files = req.files || [];
        const rows = [];
        for (const file of files) {
            const result = await db.query(
                `INSERT INTO loan_transfer_receipts (transfer_id, filename, original_name) VALUES ($1, $2, $3) RETURNING *`,
                [req.params.id, file.filename, file.originalname]
            );
            rows.push(result.rows[0]);
        }
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/loan-transfer-receipts/:id', async (req, res) => {
    try {
        const row = await db.query(`SELECT filename FROM loan_transfer_receipts WHERE id = $1`, [req.params.id]);
        if (row.rows[0]) {
            const fp = `uploads/loan-receipts/${row.rows[0].filename}`;
            if (fs.existsSync(fp)) fs.unlinkSync(fp);
        }
        await db.query(`DELETE FROM loan_transfer_receipts WHERE id = $1`, [req.params.id]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});


// ─── Turkey Trip ─────────────────────────────────────────────────────────────
// Spend logged during a trip to Turkey — stored in the currency actually paid
// (TRY or GBP), shown totalled in Lira with a live GBP (£) equivalent from TCMB.
// Mirrors the local test server (turkey-local.js); shared maths in ./turkey-logic.js.

const TURKEY_CATS = CATEGORIES;

async function turkeyRate() {
    function tcmbUrl(dateStr) {
        const d = new Date(dateStr + 'T12:00:00');
        const now = new Date();
        if (d > now) d.setTime(now.getTime());
        while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() - 1);
        const dd = String(d.getDate()).padStart(2, '0');
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const yyyy = d.getFullYear();
        return `https://www.tcmb.gov.tr/kurlar/${yyyy}${mm}/${dd}${mm}${yyyy}.xml`;
    }
    const refDate = new Date().toISOString().split('T')[0];
    try {
        const xml = await fetch(tcmbUrl(refDate)).then(r => r.text());
        const m = xml.match(/<Currency[^>]*CurrencyCode="GBP"[^>]*>[\s\S]*?<ForexSelling>([\d.]+)<\/ForexSelling>/i);
        if (!m) throw new Error('GBP not found');
        const xd = xml.match(/Date="(\d{2})\/(\d{2})\/(\d{4})"/);
        const date = xd ? `${xd[3]}-${xd[1]}-${xd[2]}` : refDate; // TCMB's Date attr is mm/dd/yyyy
        return { tryPerGbp: parseFloat(m[1]), date, source: 'TCMB' };
    } catch (e) {
        return { tryPerGbp: 45.0, date: refDate, source: 'fallback' };
    }
}

function turkeyPromptRules(today) {
    return `Return ONLY a valid JSON object (no markdown, no code fences) with exactly this shape:\n`
        + `{"amount": 0, "currency": "TRY", "category": "Food & Drink", "date": "YYYY-MM-DD", "description": "short label"}\n`
        + `Rules: amount is a plain number with no symbol. currency is "TRY" (Turkish Lira) by default, "GBP" only if clearly pounds/£/GBP. `
        + `category must be exactly one of: ${TURKEY_CATS.join(' | ')}. date is YYYY-MM-DD, defaulting to today (${today}); resolve "yesterday" relative to today. description is a short human label.`;
}

function turkeyParseJson(response, today, fallbackDesc, source) {
    const block = (response.content || []).find(b => b.type === 'text') || response.content[0];
    const clean = String(block.text || '').replace(/```json\n?|\n?```/g, '').trim();
    const parsed = JSON.parse(clean);
    parsed.amount = parseFloat(parsed.amount) || 0;
    parsed.currency = parsed.currency === 'GBP' ? 'GBP' : 'TRY';
    if (TURKEY_CATS.indexOf(parsed.category) < 0) parsed.category = 'Other';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(parsed.date || '')) parsed.date = today;
    parsed.description = String(parsed.description || '').trim() || fallbackDesc;
    parsed.source = source;
    return parsed;
}

async function turkeyParseText(text) {
    const today = new Date().toISOString().slice(0, 10);
    const response = await anthropic.messages.create({
        model: receiptLogic.SCAN_MODEL_FAST, max_tokens: 4000,
        messages: [{ role: 'user', content: `A note about money spent in Turkey: "${text}".\n\n${turkeyPromptRules(today)}` }],
    });
    return turkeyParseJson(response, today, text.slice(0, 60), 'chat');
}

async function turkeyParseReceipt(base64Image, mediaType) {
    const today = new Date().toISOString().slice(0, 10);
    const response = await anthropic.messages.create({
        model: receiptLogic.SCAN_MODEL_FAST, max_tokens: 4000,
        messages: [{ role: 'user', content: [
            { type: 'image', source: { type: 'base64', media_type: mediaType, data: base64Image } },
            { type: 'text', text: `This is a shop receipt (usually Turkish, in Turkish Lira ₺). Summarise the WHOLE receipt as ONE expense: amount = the grand TOTAL, description = the shop/business name.\n\n${turkeyPromptRules(today)}` },
        ] }],
    });
    return turkeyParseJson(response, today, 'Receipt', 'receipt');
}

function normalizeTurkeyExpense(b) {
    const amount = parseFloat(b.amount);
    if (!(amount > 0)) return null;
    const description = String(b.description || '').trim();
    if (!description) return null;
    const currency = b.currency === 'GBP' ? 'GBP' : 'TRY';
    const category = TURKEY_CATS.indexOf(b.category) >= 0 ? b.category : 'Other';
    const today = new Date().toISOString().slice(0, 10);
    const date = /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : today;
    const source = ['receipt', 'manual', 'chat'].indexOf(b.source) >= 0 ? b.source : 'manual';
    return { date, description, category, amount, currency, source };
}

app.get('/turkey/summary', async (req, res) => {
    try {
        const { rows } = await db.query(
            `SELECT id, to_char(date, 'YYYY-MM-DD') AS date, description, category,
                    amount::float8 AS amount, currency, source, created_at::text AS created_at
             FROM turkey_expenses ORDER BY date DESC NULLS LAST, created_at DESC`
        );
        let rate;
        const override = parseFloat(req.query.rate);
        if (override > 0) rate = { tryPerGbp: override, source: 'manual', date: new Date().toISOString().slice(0, 10) };
        else rate = await turkeyRate();
        res.json({ rate, summary: summarize(rows, rate.tryPerGbp) });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/turkey/chat', async (req, res) => {
    try {
        const text = String(req.body.text || '').trim();
        if (!text) return res.status(400).json({ error: 'Type what you spent first.' });
        res.json({ expense: await turkeyParseText(text) });
    } catch (e) { res.status(502).json({ error: 'Couldn’t read that automatically — try the form below.', detail: e.message }); }
});

app.post('/turkey/scan', async (req, res) => {
    try {
        const image = String(req.body.image || '');
        const allowed = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
        const mediaType = allowed.indexOf(req.body.media_type) >= 0 ? req.body.media_type : 'image/jpeg';
        if (!image) return res.status(400).json({ error: 'No image received.' });
        res.json({ expense: await turkeyParseReceipt(image, mediaType) });
    } catch (e) { res.status(502).json({ error: 'Couldn’t read that receipt — try again or use the form.', detail: e.message }); }
});

app.post('/turkey/expenses', async (req, res) => {
    try {
        const exp = normalizeTurkeyExpense(req.body);
        if (!exp) return res.status(400).json({ error: 'Need a description and an amount greater than zero.' });
        const { rows } = await db.query(
            `INSERT INTO turkey_expenses (date, description, category, amount, currency, source)
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
            [exp.date, exp.description, exp.category, exp.amount, exp.currency, exp.source]
        );
        res.json({ saved: rows[0] });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/turkey/expenses/:id', async (req, res) => {
    try {
        await db.query(`DELETE FROM turkey_expenses WHERE id = $1`, [req.params.id]);
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});


app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
});
