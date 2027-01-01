// The transition loader: shown only if a wait outlasts SHOW_AFTER, for at least MIN_VISIBLE, and never past GIVE_UP.
const SHOW_AFTER = 650, MIN_VISIBLE = 500, GIVE_UP = 12000;
const root = document.documentElement;
let shownAt = 0;
let pending: ReturnType<typeof setTimeout> | undefined;
let safety: ReturnType<typeof setTimeout> | undefined;

const text = (message?: string) => {
    const el = document.getElementById('loader-text');
    if (el && message) el.textContent = message;
};

function reveal() {
    root.classList.add('is-loading');
    shownAt = Date.now();
    clearTimeout(safety);
    safety = setTimeout(hideLoader, GIVE_UP);
}

// Changes what the loader says without changing whether or when it shows.
export const loaderText = (message: string) => text(message);

// Shows the loader if the wait lasts; returns the function that ends it.
export function showLoader(message: string, delay = SHOW_AFTER) {
    text(message);
    clearTimeout(pending);
    if (delay <= 0) reveal(); else pending = setTimeout(reveal, delay);
    return hideLoader;
}

export function hideLoader() {
    clearTimeout(pending);
    // A page that held the loader through its own start-up lets it go here too.
    root.classList.remove('is-booting');
    delete root.dataset.hold;
    if (!root.classList.contains('is-loading')) return;
    const wait = Math.max(0, MIN_VISIBLE - (Date.now() - shownAt));
    setTimeout(() => { root.classList.remove('is-loading'); clearTimeout(safety); }, wait);
}

// For a page change that will take a moment: show the loader now, and have the next page keep it up until it is ready.
export function leaveWithLoader(url: string, message: string, replace = false) {
    showLoader(message, 0);
    try { sessionStorage.setItem('flow_loader', message); } catch { /* the next page simply starts without it */ }
    if (replace) location.replace(url); else location.href = url;
}

// Ends a loader once the page has loaded, unless the page holds it and ends it itself, as the room page does.
export function releaseWhenLoaded() {
    if (root.classList.contains('is-loading')) { shownAt = Date.now(); safety = setTimeout(hideLoader, GIVE_UP); }
    if (root.dataset.hold) { safety = setTimeout(hideLoader, GIVE_UP); return; }
    if (document.readyState === 'complete') hideLoader();
    else addEventListener('load', hideLoader, { once: true });
}
