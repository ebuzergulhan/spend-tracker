// Shared utilities for all pages

// PWA: register service worker + inject meta tags on every page
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}
(function() {
    const H = document.head;
    [
        ['link', { rel: 'manifest', href: '/manifest.json' }],
        ['meta', { name: 'theme-color', content: '#667eea' }],
        ['meta', { name: 'apple-mobile-web-app-capable', content: 'yes' }],
        ['meta', { name: 'apple-mobile-web-app-status-bar-style', content: 'black-translucent' }],
        ['meta', { name: 'apple-mobile-web-app-title', content: 'Spend Tracker' }],
        ['link', { rel: 'apple-touch-icon', href: '/icon.svg' }],
    ].forEach(([tag, attrs]) => {
        const el = document.createElement(tag);
        Object.entries(attrs).forEach(([k, v]) => el.setAttribute(k, v));
        H.appendChild(el);
    });
})();

function formatDate(dateStr) {
    if (!dateStr) return '';
    const d = new Date(dateStr.split('T')[0] + 'T12:00:00');
    return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
}

function fmt(amount) {
    return '£' + parseFloat(amount || 0).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Custom modal (replaces alert/confirm/prompt)
function showModal({ title = '', message = '', type = 'alert', inputDefault = '', confirmLabel = 'OK', cancelLabel = 'Cancel' } = {}) {
    return new Promise(resolve => {
        document.getElementById('modal-title').textContent = title;
        document.getElementById('modal-message').textContent = message;
        const inputWrap = document.getElementById('modal-input-wrap');
        const input = document.getElementById('modal-input');
        const buttons = document.getElementById('modal-buttons');
        const overlay = document.getElementById('modal-overlay');

        inputWrap.classList.toggle('hidden', type !== 'prompt');
        if (type === 'prompt') { input.value = inputDefault; }

        buttons.innerHTML = '';

        if (type === 'confirm' || type === 'prompt') {
            const cancel = document.createElement('button');
            cancel.textContent = cancelLabel;
            cancel.className = 'flex-1 sp-btn-ghost';
            cancel.onclick = () => { overlay.classList.add('hidden'); resolve(null); };
            buttons.appendChild(cancel);
        }

        const ok = document.createElement('button');
        ok.textContent = confirmLabel;
        ok.className = 'flex-1 sp-btn-primary';
        ok.onclick = () => {
            overlay.classList.add('hidden');
            resolve(type === 'prompt' ? input.value : true);
        };
        buttons.appendChild(ok);

        overlay.classList.remove('hidden');
        if (type === 'prompt') setTimeout(() => input.focus(), 50);
    });
}

// Inject shared nav and modal HTML into the page
// Hide scrollbar on nav (still scrollable, just invisible)
const _navStyle = document.createElement('style');
_navStyle.textContent = '#shared-nav::-webkit-scrollbar{display:none}#shared-nav{-ms-overflow-style:none;scrollbar-width:none}';
document.head.appendChild(_navStyle);

function initSharedPage(activePage) {
    const navLinks = [
        { id: 'home',          href: 'home.html',          label: 'Home' },
        { id: 'upcoming',      href: 'upcoming.html',      label: 'Upcoming' },
        { id: 'groceries',     href: 'index.html',         label: 'Groceries' },
        { id: 'outabout',      href: 'outabout.html',      label: 'Out & About' },
        { id: 'fixed',         href: 'fixed.html',         label: 'Home Costs' },
        { id: 'bills',         href: 'bills.html',         label: 'Bills' },
        { id: 'transport',     href: 'transport.html',     label: 'Transport' },
        { id: 'subscriptions', href: 'subscriptions.html', label: 'Subscriptions' },
        { id: 'shopping',      href: 'shopping.html',      label: 'Shopping' },
        { id: 'debts',         href: 'debts.html',         label: 'Debts' },
        { id: 'loan',          href: 'loan.html',          label: 'Loan' },
    ];

    const navHtml = navLinks.map(l =>
        `<a href="${l.href}" class="nav-btn px-3 py-1.5 rounded-full text-xs font-medium whitespace-nowrap${l.id === activePage ? ' active' : ''}">${l.label}</a>`
    ).join('');

    const navContainer = document.getElementById('shared-nav');
    if (navContainer) navContainer.innerHTML = navHtml;

    // Inject modal HTML if not present
    if (!document.getElementById('modal-overlay')) {
        document.body.insertAdjacentHTML('beforeend', `
            <div id="modal-overlay" class="hidden fixed inset-0 bg-black/40 backdrop-blur-sm flex items-center justify-center z-50 p-4">
                <div id="modal-card" class="bg-white rounded-2xl shadow-xl p-6 w-full max-w-sm modal-animate">
                    <p id="modal-title" class="font-semibold text-gray-800 mb-1"></p>
                    <p id="modal-message" class="text-gray-500 text-sm mb-5"></p>
                    <div id="modal-input-wrap" class="hidden mb-5">
                        <input id="modal-input" class="w-full border border-gray-200 rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:border-purple-400"/>
                    </div>
                    <div id="modal-buttons" class="flex gap-2"></div>
                </div>
            </div>
        `);
    }
}

// Shrink phone photos before upload (keeps them under the AI's 5 MB limit and converts iPhone HEIC to JPEG).
function shrinkImage(file, maxDim) {
    return new Promise(resolve => {
        if (!file || !file.type || !file.type.startsWith('image/')) return resolve(file);
        const img = new Image();
        const url = URL.createObjectURL(file);
        img.onload = () => {
            const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
            const canvas = document.createElement('canvas');
            canvas.width = Math.round(img.width * scale);
            canvas.height = Math.round(img.height * scale);
            canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
            URL.revokeObjectURL(url);
            canvas.toBlob(blob => resolve(blob ? new File([blob], 'receipt.jpg', { type: 'image/jpeg' }) : file), 'image/jpeg', 0.85);
        };
        img.onerror = () => { URL.revokeObjectURL(url); resolve(file); };
        img.src = url;
    });
}

// ── Receipt photos (used by every page that lists receipts) ──────────────────
// receiptPhotoLink(file)  → "View photo" button, or '' when there is no photo
// expensePhotoLink(entry) → the same for fuel / transport / bills, or "Add photo" when there is none
// uploadExpensePhoto(id, file) → attaches a photo to an entry. Pages reload on the 'expense-photo-saved' event.
function openReceiptPhoto(filename) {
    const o = document.createElement('div');
    o.style.cssText = 'position:fixed;inset:0;z-index:70;background:rgba(0,0,0,.82);display:flex;align-items:center;justify-content:center;padding:16px;';
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = 'Close';
    close.style.cssText = 'position:absolute;top:max(14px, env(safe-area-inset-top));right:16px;font:inherit;font-size:14px;color:#fff;background:rgba(255,255,255,.15);border:0;border-radius:999px;padding:8px 14px;cursor:pointer;';
    const img = document.createElement('img');
    img.alt = 'Receipt photo';
    img.style.cssText = 'max-width:100%;max-height:88vh;border-radius:12px;background:#fff;object-fit:contain;';
    img.onerror = () => {
        const p = document.createElement('p');
        p.textContent = 'This photo couldn’t be loaded.';
        p.style.color = '#fff';
        img.replaceWith(p);
    };
    img.src = '/uploads/receipts/' + encodeURIComponent(filename);
    o.append(close, img);
    o.addEventListener('click', e => { if (e.target === o || e.target === close) o.remove(); });
    document.body.appendChild(o);
}
const PHOTO_LINK_STYLE = 'font:inherit;font-size:12px;font-weight:600;color:inherit;background:none;border:0;padding:4px 0;text-decoration:underline;cursor:pointer;white-space:nowrap;';
function receiptPhotoLink(filename) {
    return filename ? `<button type="button" data-receipt-photo="${encodeURIComponent(filename)}" style="${PHOTO_LINK_STYLE}">View photo</button>` : '';
}
function expensePhotoLink(entry) {
    if (entry.receipt_image) return receiptPhotoLink(entry.receipt_image);
    return `<label style="${PHOTO_LINK_STYLE}font-weight:400;opacity:.6;">Add photo<input type="file" accept="image/*" data-expense-photo="${Number(entry.id)}" style="display:none"></label>`;
}
async function uploadExpensePhoto(id, file) {
    try {
        const fd = new FormData();
        fd.append('receiptImage', await shrinkImage(file, 2000));
        const res = await fetch('/expense-log/' + id + '/photo', { method: 'POST', body: fd });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Couldn’t save the photo. Please try again.');
        return true;
    } catch (e) {
        await showModal({ title: 'Photo not saved', message: e.message + ' The entry itself is saved.', type: 'alert' });
        return false;
    }
}
// Used by the "Add" forms: attach the chosen photo (if any) to the entry that was just created.
async function attachPhotoFromInput(res, inputId) {
    const file = document.getElementById(inputId).files[0];
    if (!file) return;
    const entry = await res.json().catch(() => ({}));
    if (entry.id) await uploadExpensePhoto(entry.id, file);
}
document.addEventListener('click', e => {
    const b = e.target.closest('[data-receipt-photo]');
    if (b) openReceiptPhoto(decodeURIComponent(b.dataset.receiptPhoto));
});
document.addEventListener('change', async e => {
    const t = e.target;
    if (!t.matches || !t.matches('[data-expense-photo]') || !t.files[0]) return;
    if (await uploadExpensePhoto(t.dataset.expensePhoto, t.files[0])) document.dispatchEvent(new CustomEvent('expense-photo-saved'));
});
