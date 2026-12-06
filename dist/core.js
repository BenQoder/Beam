import { withBootstrappedSocket } from './connection-bootstrap';
import { newWebSocketRpcSession } from 'capnweb';
import { beamReactivity } from './reactivity';
import { notifyBehaviorContentChanged } from './behaviors';
import { BEAM_VERSION } from './version';
// ============ BEAM - capnweb RPC Client ============
//
// Uses capnweb for:
// - Promise pipelining (multiple calls in one round-trip)
// - Bidirectional RPC (server can call client callbacks)
// - Automatic reconnection
// - Type-safe method calls
//
// SECURITY: Implements in-band authentication pattern
// - WebSocket connections start unauthenticated (PublicApi)
// - Client must call authenticate(token) to get AuthenticatedApi
// - Token is obtained from same-origin page (prevents CSWSH attacks)
// Get endpoint from meta tag or default to /beam
// Usage: <meta name="beam-endpoint" content="/custom-endpoint">
function getEndpoint() {
    const meta = document.querySelector('meta[name="beam-endpoint"]');
    return meta?.getAttribute('content') ?? '/beam';
}
// Get auth token from meta tag
// Usage: <meta name="beam-token" content="...">
function getAuthToken() {
    const meta = document.querySelector('meta[name="beam-token"]');
    return meta?.getAttribute('content') ?? '';
}
function setAuthToken(token) {
    const meta = document.querySelector('meta[name="beam-token"]');
    if (meta)
        meta.setAttribute('content', token);
}
/** Same-origin refresh path derived from the WS endpoint (`/beam` → `/beam-token`). */
function tokenRefreshUrl() {
    return `${getEndpoint().replace(/\/+$/, '')}-token`;
}
const TOKEN_REFRESH_SKEW_MS = 15_000;
const TOKEN_REFRESH_INTERVAL_MS = 60_000;
let tokenRefreshTimer;
function parseAuthTokenExpiry(token) {
    try {
        const [data] = token.split('.');
        if (!data)
            return null;
        const payload = JSON.parse(atob(data));
        return typeof payload.exp === 'number' ? payload.exp : null;
    }
    catch {
        return null;
    }
}
/** Opaque/test tokens without an exp claim stay usable; signed tokens refresh near expiry. */
function shouldRefreshAuthToken(token) {
    if (!token)
        return true;
    const exp = parseAuthTokenExpiry(token);
    if (exp === null)
        return false;
    return exp - Date.now() <= TOKEN_REFRESH_SKEW_MS;
}
async function fetchAuthToken() {
    try {
        const response = await fetch(tokenRefreshUrl(), {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' },
        });
        if (!response.ok)
            return null;
        const body = await response.json();
        return typeof body.token === 'string' && body.token ? body.token : null;
    }
    catch {
        return null;
    }
}
async function resolveAuthToken() {
    const current = getAuthToken();
    if (!shouldRefreshAuthToken(current) && current)
        return current;
    const next = await fetchAuthToken();
    if (next) {
        setAuthToken(next);
        return next;
    }
    return current;
}
function startAuthTokenRefreshLoop() {
    if (tokenRefreshTimer != null)
        return;
    tokenRefreshTimer = window.setInterval(() => {
        if (document.visibilityState === 'visible' && shouldRefreshAuthToken(getAuthToken())) {
            void fetchAuthToken().then((token) => {
                if (token)
                    setAuthToken(token);
            });
        }
    }, TOKEN_REFRESH_INTERVAL_MS);
}
function parseBooleanFlag(value) {
    if (!value)
        return null;
    const normalized = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized))
        return true;
    if (['0', 'false', 'no', 'off'].includes(normalized))
        return false;
    return null;
}
function isDocumentVisible() {
    return typeof document.visibilityState !== 'string' || document.visibilityState === 'visible';
}
function shouldAutoConnect() {
    const globals = globalThis;
    if (globals.__BEAM_DISABLE_AUTO_CONNECT__)
        return false;
    if (typeof globals.__BEAM_AUTO_CONNECT__ === 'boolean') {
        return globals.__BEAM_AUTO_CONNECT__;
    }
    const meta = document.querySelector('meta[name="beam-auto-connect"]');
    return parseBooleanFlag(meta?.getAttribute('content')) ?? false;
}
// Usage: <meta name="beam-reconnect-interval" content="5000">
function getReconnectInterval() {
    const meta = document.querySelector('meta[name="beam-reconnect-interval"]');
    const val = parseInt(meta?.getAttribute('content') || '', 10);
    return isNaN(val) || val < 1000 ? 5000 : val;
}
let isOnline = navigator.onLine;
let rpcSession = null;
let connectingPromise = null;
let wsConnected = false;
let reconnectAttempts = 0;
let suppressReconnect = !isDocumentVisible();
const RECONNECT_BACKOFF_STEPS = [250, 1000, 3000]; // 0.25s, 1s, 3s, then fixed interval
function canReconnect() {
    return !suppressReconnect && isOnline && isDocumentVisible();
}
function maybeConnect(reason) {
    if (!shouldAutoConnect() || !canReconnect() || rpcSession || connectingPromise) {
        return;
    }
    connect().catch((error) => {
        console.error(`[beam] Auto-connect failed (${reason}):`, error);
    });
}
// Client callback handler for server-initiated updates
function handleServerEvent(event, data) {
    // Dispatch custom event for app to handle
    window.dispatchEvent(new CustomEvent('beam:server-event', { detail: { event, data } }));
    // Built-in handlers
    if (event === 'toast') {
        const { message, type } = data;
        showToast(message, type || 'success');
    }
    else if (event === 'refresh') {
        const { selector } = data;
        // Could trigger a refresh of specific elements
        window.dispatchEvent(new CustomEvent('beam:refresh', { detail: { selector } }));
    }
}
// True while the page is unloading (navigation, reload, tab close). Stream and
// socket errors in that window are expected and must not surface as failures.
let pageLeaving = false;
let pageLeavingTimer = null;
const PAGE_LEAVING_EXPIRY = 10_000;
function setPageLeaving(value) {
    pageLeaving = value;
    if (pageLeavingTimer) {
        clearTimeout(pageLeavingTimer);
        pageLeavingTimer = null;
    }
    // A navigation can start and never commit (download, 204, aborted load);
    // don't let that suppress real errors forever.
    if (value)
        pageLeavingTimer = setTimeout(() => setPageLeaving(false), PAGE_LEAVING_EXPIRY);
}
window.addEventListener('beforeunload', (e) => {
    // Other listeners (beam-warn-unsaved) may cancel the unload after this one
    // runs, so decide once they have had their say.
    setPageLeaving(true);
    setTimeout(() => {
        if (e.defaultPrevented)
            setPageLeaving(false);
    }, 0);
});
window.addEventListener('pagehide', () => setPageLeaving(true));
// bfcache restore: the page is live again
window.addEventListener('pageshow', (e) => {
    setPageLeaving(false);
    if (e.persisted) {
        // A page restored from the back/forward cache still shows the overlay it was left with.
        dismissOverlaysForVisit();
        maybeConnect('pageshow');
    }
});
// Handle WebSocket disconnection
function handleWsDisconnect(error) {
    if (pageLeaving) {
        wsConnected = false;
        rpcSession = null;
        connectingPromise = null;
        return;
    }
    const reconnect = canReconnect();
    if (reconnect) {
        console.warn('[beam] WebSocket disconnected:', error);
    }
    wsConnected = false;
    rpcSession = null;
    connectingPromise = null;
    // Dispatch event for app to handle
    window.dispatchEvent(new CustomEvent('beam:disconnected', { detail: { error, reconnecting: reconnect } }));
    if (!reconnect) {
        document.body.classList.remove('beam-disconnected');
        return;
    }
    document.body.classList.add('beam-disconnected');
    // Show any disconnect indicators
    document.querySelectorAll('[beam-disconnected]').forEach((el) => {
        el.style.display = '';
    });
    // Auto-reconnect: stepped backoff (1s, 3s, 5s), then fixed interval forever
    const delay = reconnectAttempts < RECONNECT_BACKOFF_STEPS.length
        ? RECONNECT_BACKOFF_STEPS[reconnectAttempts]
        : getReconnectInterval();
    reconnectAttempts++;
    console.log(`[beam] Reconnecting in ${delay}ms (attempt ${reconnectAttempts})`);
    setTimeout(() => {
        if (!canReconnect()) {
            return;
        }
        connect().then(() => {
            console.log('[beam] Reconnected');
            document.body.classList.remove('beam-disconnected');
            document.querySelectorAll('[beam-disconnected]').forEach((el) => {
                el.style.display = 'none';
            });
            window.dispatchEvent(new CustomEvent('beam:reconnected'));
        }).catch((err) => {
            console.error('[beam] Reconnect failed:', err);
            handleWsDisconnect(err);
        });
    }, delay);
}
function connect() {
    if (connectingPromise) {
        return connectingPromise;
    }
    if (rpcSession) {
        return Promise.resolve(rpcSession);
    }
    connectingPromise = (async () => {
        try {
            const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
            const endpoint = getEndpoint();
            const url = `${protocol}//${location.host}${endpoint}`;
            // Refresh the short-lived page token from the same-origin cookie session
            // before authenticate(). Reconnects after expiry or a worker restart
            // must not keep sending the original <meta> value.
            const token = await resolveAuthToken();
            if (!token) {
                throw new Error('No auth token found. Ensure <meta name="beam-token" content="..."> is set.');
            }
            // Create capnweb RPC session - starts with PublicBeamServer
            const publicSession = withBootstrappedSocket(url, token, (transport) => newWebSocketRpcSession(transport));
            // Authenticate to get the full BeamServer API
            // This is the capnweb in-band authentication pattern
            const authenticatedSession = await publicSession.authenticate(token);
            // Register client callback for bidirectional communication
            authenticatedSession.registerCallback?.(handleServerEvent)?.catch?.(() => {
                // Server may not support callbacks, that's ok
            });
            // Handle connection broken (WebSocket disconnect)
            const breakableSession = authenticatedSession;
            if (typeof breakableSession.onRpcBroken === 'function') {
                breakableSession.onRpcBroken(handleWsDisconnect);
            }
            rpcSession = authenticatedSession;
            connectingPromise = null;
            wsConnected = true;
            reconnectAttempts = 0;
            startAuthTokenRefreshLoop();
            startSessionKeepAlive();
            window.dispatchEvent(new CustomEvent('beam:connected'));
            return authenticatedSession;
        }
        catch (err) {
            connectingPromise = null;
            throw err;
        }
    })();
    return connectingPromise;
}
// Keep-alive: one whole browsing session runs over one WebSocket, and idle sockets are
// dropped silently by proxies (Cloudflare sheds them about 60s after the last message).
// A click sent into a dead socket hangs. So while the page is visible, make a tiny round
// trip every 25s, and at once when the tab comes back; no answer in 8s means the socket
// is dead: drop it and reconnect now instead of letting the next click hang.
const SESSION_KEEPALIVE_MS = 25000;
const SESSION_KEEPALIVE_TIMEOUT_MS = 8000;
let sessionKeepAliveTimer = null;
let sessionKeepAliveInFlight = false;
function dropDeadSession(session, error) {
    if (rpcSession !== session)
        return;
    try {
        session[Symbol.dispose]?.();
    }
    catch {
        // already broken
    }
    if (rpcSession !== session)
        return;
    reconnectAttempts = 0;
    handleWsDisconnect(error);
}
function checkSessionAlive() {
    const session = rpcSession;
    if (!session || sessionKeepAliveInFlight || !isDocumentVisible() || typeof session.ping !== 'function')
        return;
    sessionKeepAliveInFlight = true;
    let settled = false;
    const finish = () => {
        settled = true;
        sessionKeepAliveInFlight = false;
        clearTimeout(deadline);
    };
    const deadline = setTimeout(() => {
        if (settled)
            return;
        finish();
        dropDeadSession(session, new Error('Beam keep-alive timed out'));
    }, SESSION_KEEPALIVE_TIMEOUT_MS);
    Promise.resolve().then(() => session.ping()).then(() => {
        if (!settled)
            finish();
    }, (error) => {
        if (settled)
            return;
        finish();
        dropDeadSession(session, error);
    });
}
function startSessionKeepAlive() {
    if (sessionKeepAliveTimer != null)
        return;
    sessionKeepAliveTimer = setInterval(checkSessionAlive, SESSION_KEEPALIVE_MS);
    document.addEventListener('visibilitychange', () => { if (isDocumentVisible())
        checkSessionAlive(); });
    window.addEventListener('focus', checkSessionAlive);
}
async function ensureConnected() {
    if (rpcSession) {
        return rpcSession;
    }
    return connect();
}
/**
 * Execute a script string safely
 */
function executeScript(code) {
    try {
        new Function(code)();
    }
    catch (err) {
        console.error('[beam] Script execution error:', err);
    }
}
// API wrapper that ensures connection before calls
const api = {
    async call(action, data = {}) {
        const session = await ensureConnected();
        return session.call(action, data);
    },
    async visit(url, options = {}) {
        const session = await ensureConnected();
        return session.visit(url, options);
    },
    // Direct access to RPC session for advanced usage (promise pipelining, etc.)
    async getSession() {
        return ensureConnected();
    },
};
// ============ DOM HELPERS ============
let activeModal = null;
let activeDrawer = null;
function $(selector) {
    return document.querySelector(selector);
}
function $$(selector) {
    return document.querySelectorAll(selector);
}
function getElementIdentitySelector(el, options = {}) {
    if (!el)
        return null;
    const beamId = el.getAttribute('beam-id');
    if (beamId)
        return `[beam-id="${escapeCss(beamId)}"]`;
    const beamItemId = el.getAttribute('beam-item-id');
    if (beamItemId)
        return `[beam-item-id="${escapeCss(beamItemId)}"]`;
    if (el instanceof HTMLElement && el.id) {
        return `#${escapeCss(el.id)}`;
    }
    if (options.allowNameFallback && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement)) {
        const name = el.getAttribute('name');
        if (name) {
            const selector = `${el.tagName.toLowerCase()}[name="${escapeCss(name)}"]`;
            const root = options.root || document;
            return countSelectorMatches(root, selector) === 1 ? selector : null;
        }
    }
    return null;
}
function getMatchingWrapper(target, html) {
    const temp = document.createElement('div');
    temp.innerHTML = html.trim();
    // If server sent a wrapper that matches the target element, unwrap it.
    // This avoids nesting <div beam-id="x"> inside <div beam-id="x"> and matches
    // the intuitive expectation: targeting an element updates its *inner* content.
    if (temp.childElementCount !== 1)
        return null;
    const root = temp.firstElementChild;
    if (!root)
        return null;
    const targetId = target instanceof HTMLElement ? target.id : '';
    const rootId = root instanceof HTMLElement ? root.id : '';
    if (targetId && rootId && targetId === rootId)
        return { root, innerHtml: root.innerHTML };
    const targetBeamId = target.getAttribute('beam-id');
    const rootBeamId = root.getAttribute('beam-id');
    if (targetBeamId && rootBeamId && targetBeamId === rootBeamId)
        return { root, innerHtml: root.innerHTML };
    const targetBeamItemId = target.getAttribute('beam-item-id');
    const rootBeamItemId = root.getAttribute('beam-item-id');
    if (targetBeamItemId && rootBeamItemId && targetBeamItemId === rootBeamItemId)
        return { root, innerHtml: root.innerHTML };
    return null;
}
function syncWrapperAttributes(target, wrapper) {
    if (!(target instanceof HTMLElement) || !(wrapper instanceof HTMLElement))
        return;
    const nextAttrs = new Map();
    for (const attr of Array.from(wrapper.attributes)) {
        nextAttrs.set(attr.name, attr.value);
    }
    for (const attr of Array.from(target.attributes)) {
        if (!nextAttrs.has(attr.name)) {
            target.removeAttribute(attr.name);
        }
    }
    for (const [name, value] of nextAttrs.entries()) {
        target.setAttribute(name, value);
    }
    // Force Beam reactivity to rebuild scope state from the refreshed wrapper attrs.
    target.removeAttribute('beam-state-init');
    target.removeAttribute('beam-ref-init');
}
function normalizeHtmlForTarget(target, html) {
    const match = getMatchingWrapper(target, html);
    if (match) {
        syncWrapperAttributes(target, match.root);
        return match.innerHtml;
    }
    return html;
}
function applyHtml(target, html, options) {
    const keepSelectors = options?.keepElements || [];
    const applyStyle = options?.style || 'innerHTML';
    // Lightweight, dependency-free implementation:
    // - Replaces innerHTML/outerHTML (no DOM diff)
    // - Reinserts elements marked with [beam-keep] (matched by identity)
    // - Restores focused input caret/selection when possible
    const preserved = collectPreservedNodes(target, keepSelectors);
    const active = document.activeElement;
    const activeState = (() => {
        if (!(active instanceof HTMLElement))
            return null;
        if (!target.contains(active))
            return null;
        const selector = getPreserveSelector(active, target);
        if (!selector)
            return null;
        if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
            return {
                selector,
                selectionStart: active.selectionStart,
                selectionEnd: active.selectionEnd,
                selectionDirection: active.selectionDirection,
                scrollLeft: active.scrollLeft,
            };
        }
        return { selector };
    })();
    const htmlToApply = applyStyle === 'innerHTML' ? normalizeHtmlForTarget(target, html) : html;
    let nextTarget = target;
    if (applyStyle === 'innerHTML') {
        target.innerHTML = htmlToApply;
    }
    else {
        const temp = document.createElement('div');
        temp.innerHTML = htmlToApply.trim();
        const replacement = temp.firstElementChild;
        if (!replacement)
            return;
        target.replaceWith(replacement);
        nextTarget = replacement;
    }
    // Reinsert preserved nodes where placeholders exist
    restorePreservedNodes(nextTarget, preserved);
    // Restore focus + caret when possible
    if (activeState) {
        const el = nextTarget.querySelector(activeState.selector);
        if (el instanceof HTMLElement) {
            el.focus?.();
            if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
                try {
                    if (typeof activeState.selectionStart === 'number' && typeof activeState.selectionEnd === 'number') {
                        el.setSelectionRange(activeState.selectionStart, activeState.selectionEnd, activeState.selectionDirection || undefined);
                    }
                    if (typeof activeState.scrollLeft === 'number')
                        el.scrollLeft = activeState.scrollLeft;
                }
                catch {
                    // Ignore selection restore failures
                }
            }
        }
    }
    beamReactivity.scan(nextTarget);
    notifyBehaviorContentChanged(nextTarget);
    updateLoadingIndicators();
}
function getParams(el) {
    // Start with beam-params JSON if present
    const params = JSON.parse(el.getAttribute('beam-params') || '{}');
    // Collect beam-data-* attributes
    for (const attr of el.attributes) {
        if (attr.name.startsWith('beam-data-')) {
            const key = attr.name.slice(10); // remove 'beam-data-'
            // Try to parse as JSON for numbers/booleans, fallback to string
            try {
                params[key] = JSON.parse(attr.value);
            }
            catch {
                params[key] = attr.value;
            }
        }
    }
    // Handle beam-include: collect values from referenced inputs
    const includeAttr = el.getAttribute('beam-include');
    if (includeAttr) {
        const ids = includeAttr.split(',').map(id => id.trim());
        for (const id of ids) {
            // Find element by beam-id, id, or name (priority order)
            const inputEl = document.querySelector(`[beam-id="${id}"]`) ||
                document.getElementById(id) ||
                document.querySelector(`[name="${id}"]`);
            if (inputEl) {
                params[id] = getIncludedInputValue(inputEl);
            }
        }
    }
    return params;
}
// Get value from an included input element with proper type conversion
function getIncludedInputValue(el) {
    if (el.tagName === 'INPUT') {
        const input = el;
        if (input.type === 'checkbox')
            return input.checked;
        if (input.type === 'radio')
            return input.checked ? input.value : '';
        if (input.type === 'number' || input.type === 'range') {
            const num = parseFloat(input.value);
            return isNaN(num) ? 0 : num;
        }
        return input.value;
    }
    if (el.tagName === 'TEXTAREA')
        return el.value;
    if (el.tagName === 'SELECT')
        return el.value;
    return '';
}
// ============ CONFIRMATION DIALOGS ============
// Usage: <button beam-action="delete" beam-confirm="Are you sure?">Delete</button>
// Usage: <button beam-action="delete" beam-confirm.prompt="Type DELETE to confirm|DELETE">Delete</button>
function checkConfirm(el) {
    const confirmMsg = el.getAttribute('beam-confirm');
    if (!confirmMsg)
        return true;
    // Check for .prompt modifier (e.g., beam-confirm.prompt="message|expected")
    if (el.hasAttribute('beam-confirm-prompt')) {
        const [message, expected] = (el.getAttribute('beam-confirm-prompt') || '').split('|');
        const input = prompt(message);
        return input === expected;
    }
    return confirm(confirmMsg);
}
// ============ LOADING INDICATORS ============
// Store active actions with their params: Map<action, Set<paramsJSON>>
const activeActions = new Map();
let activeVisitCount = 0;
// Store disabled elements during request
const disabledElements = new Map();
function setLoading(el, loading, action, params) {
    // Loading state on trigger element
    el.toggleAttribute('beam-loading', loading);
    // Handle beam-disable
    if (loading && el.hasAttribute('beam-disable')) {
        const disableSelector = el.getAttribute('beam-disable');
        let elementsToDisable;
        if (!disableSelector || disableSelector === '' || disableSelector === 'true') {
            // Disable the element itself and its children
            elementsToDisable = [el, ...Array.from(el.querySelectorAll('button, input, select, textarea'))];
        }
        else {
            // Disable specific elements by selector
            elementsToDisable = Array.from(document.querySelectorAll(disableSelector));
        }
        const originalStates = elementsToDisable.map((e) => e.disabled || false);
        elementsToDisable.forEach((e) => (e.disabled = true));
        disabledElements.set(el, { elements: elementsToDisable, originalStates });
    }
    else if (!loading && disabledElements.has(el)) {
        // Restore disabled state
        const { elements, originalStates } = disabledElements.get(el);
        elements.forEach((e, i) => (e.disabled = originalStates[i]));
        disabledElements.delete(el);
    }
    // Legacy: disable buttons inside if no beam-disable specified
    if (!el.hasAttribute('beam-disable')) {
        el.querySelectorAll('button, input[type="submit"]').forEach((child) => {
            child.disabled = loading;
        });
    }
    // Set .beam-active class on element during loading
    el.classList.toggle('beam-active', loading);
    // Broadcast to loading indicators
    if (action) {
        const paramsKey = JSON.stringify(params || {});
        if (loading) {
            if (!activeActions.has(action)) {
                activeActions.set(action, new Set());
            }
            activeActions.get(action).add(paramsKey);
        }
        else {
            activeActions.get(action)?.delete(paramsKey);
            if (activeActions.get(action)?.size === 0) {
                activeActions.delete(action);
            }
        }
        updateLoadingIndicators();
    }
}
function getLoadingParams(el) {
    // Start with beam-loading-params JSON if present
    const params = JSON.parse(el.getAttribute('beam-loading-params') || '{}');
    // Collect beam-loading-data-* attributes (override JSON params)
    for (const attr of el.attributes) {
        if (attr.name.startsWith('beam-loading-data-')) {
            const key = attr.name.slice(18); // remove 'beam-loading-data-'
            try {
                params[key] = JSON.parse(attr.value);
            }
            catch {
                params[key] = attr.value;
            }
        }
    }
    return params;
}
function matchesParams(required, activeParamsSet) {
    const requiredKeys = Object.keys(required);
    if (requiredKeys.length === 0)
        return true; // No params required, match any
    for (const paramsJson of activeParamsSet) {
        const params = JSON.parse(paramsJson);
        const matches = requiredKeys.every((key) => String(params[key]) === String(required[key]));
        if (matches)
            return true;
    }
    return false;
}
function updateLoadingIndicators() {
    document.querySelectorAll('[beam-loading-for]').forEach((el) => {
        const targets = el
            .getAttribute('beam-loading-for')
            .split(',')
            .map((s) => s.trim());
        const requiredParams = getLoadingParams(el);
        let isActive = false;
        if (targets.includes('*')) {
            // Match any Beam-managed loading, including boosted visits.
            isActive = activeActions.size > 0 || activeVisitCount > 0;
        }
        else if (targets.includes('visit') || targets.includes('$visit')) {
            isActive = activeVisitCount > 0;
        }
        else {
            // Match specific action(s) with optional params
            isActive = targets.some((action) => {
                const actionParams = activeActions.get(action);
                return actionParams && matchesParams(requiredParams, actionParams);
            });
        }
        // Show/hide
        if (el.hasAttribute('beam-loading-remove')) {
            el.style.display = isActive ? 'none' : '';
        }
        else if (!el.hasAttribute('beam-loading-class')) {
            el.style.display = isActive ? '' : 'none';
        }
        // Add/remove class
        const loadingClass = el.getAttribute('beam-loading-class');
        if (loadingClass) {
            el.classList.toggle(loadingClass, isActive);
        }
    });
}
function dispatchVisitEvent(name, detail) {
    window.dispatchEvent(new CustomEvent(name, { detail }));
}
function setVisitLoading(loading) {
    if (loading) {
        activeVisitCount++;
    }
    else {
        activeVisitCount = Math.max(0, activeVisitCount - 1);
    }
    updateLoadingIndicators();
}
// Hide loading indicators by default on page load
updateLoadingIndicators();
function optimistic(el) {
    const template = el.getAttribute('beam-optimistic');
    const targetSelector = el.getAttribute('beam-target');
    let snapshot = null;
    if (template && targetSelector) {
        const targetEl = $(targetSelector);
        if (targetEl) {
            snapshot = targetEl.innerHTML;
            const params = getParams(el);
            const html = template.replace(/\{\{(\w+)\}\}/g, (_, key) => String(params[key] ?? ''));
            applyHtml(targetEl, html);
        }
    }
    return {
        rollback() {
            if (snapshot && targetSelector) {
                const targetEl = $(targetSelector);
                if (targetEl)
                    applyHtml(targetEl, snapshot);
            }
        },
    };
}
function showPlaceholder(el) {
    const placeholder = el.getAttribute('beam-placeholder');
    const targetSelector = el.getAttribute('beam-target');
    let snapshot = null;
    if (placeholder && targetSelector) {
        const targetEl = $(targetSelector);
        if (targetEl) {
            snapshot = targetEl.innerHTML;
            // Check if placeholder is a selector (starts with # or .)
            if (placeholder.startsWith('#') || placeholder.startsWith('.')) {
                const tpl = document.querySelector(placeholder);
                if (tpl instanceof HTMLTemplateElement) {
                    targetEl.innerHTML = tpl.innerHTML;
                }
                else if (tpl) {
                    targetEl.innerHTML = tpl.innerHTML;
                }
            }
            else {
                targetEl.innerHTML = placeholder;
            }
        }
    }
    return {
        restore() {
            if (snapshot && targetSelector) {
                const targetEl = $(targetSelector);
                if (targetEl)
                    targetEl.innerHTML = snapshot;
            }
        },
    };
}
// ============ SWAP STRATEGIES ============
function escapeCss(value) {
    // CSS.escape is not available in some older browsers
    const cssEscape = window.CSS?.escape;
    if (cssEscape)
        return cssEscape(value);
    return value.replace(/[^a-zA-Z0-9_-]/g, '\\$&');
}
function countSelectorMatches(root, selector) {
    try {
        return root.querySelectorAll(selector).length;
    }
    catch {
        return 0;
    }
}
function getPreserveSelector(el, root = document) {
    return getElementIdentitySelector(el, { allowNameFallback: true, root });
}
function collectPreservedNodes(target, keepSelectors = []) {
    const nodes = [];
    const shouldPreserve = (el) => {
        if (el.hasAttribute('beam-keep'))
            return true;
        // React islands are client-owned: preserve them (and their React state)
        // across server swaps unless explicitly opted out.
        if (el.hasAttribute('beam-island') && !el.hasAttribute('beam-island-remount'))
            return true;
        for (const selector of keepSelectors) {
            try {
                if (el.matches(selector))
                    return true;
            }
            catch {
                // Ignore invalid selectors
            }
        }
        return false;
    };
    target.querySelectorAll('*').forEach((el) => {
        if (!shouldPreserve(el))
            return;
        const selector = getPreserveSelector(el, target);
        if (!selector)
            return;
        nodes.push({ selector, el });
    });
    return nodes;
}
function restorePreservedNodes(target, preserved) {
    for (const { selector, el } of preserved) {
        // If it was removed during swap, try to re-insert it where a matching placeholder exists.
        const placeholder = target.querySelector(selector);
        if (!placeholder)
            continue;
        if (placeholder === el)
            continue;
        if (el.hasAttribute('beam-island')) {
            // A renamed island is a different component — let it remount fresh.
            if (placeholder.getAttribute('beam-island') !== el.getAttribute('beam-island'))
                continue;
            // Adopt the fresh server props so the mounted React root re-renders with
            // them (local React state is preserved). Set after re-inserting: attribute
            // mutations on detached nodes are invisible to the island observer.
            const nextProps = placeholder.getAttribute('beam-props');
            placeholder.replaceWith(el);
            if (nextProps !== null && nextProps !== el.getAttribute('beam-props')) {
                el.setAttribute('beam-props', nextProps);
            }
            continue;
        }
        placeholder.replaceWith(el);
    }
}
function captureActiveElementState(target) {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement))
        return null;
    if (!target.contains(active))
        return null;
    const selector = getPreserveSelector(active, target);
    if (!selector)
        return null;
    if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
        return {
            selector,
            selectionStart: active.selectionStart,
            selectionEnd: active.selectionEnd,
            selectionDirection: active.selectionDirection,
            scrollLeft: active.scrollLeft,
        };
    }
    return { selector };
}
function restoreActiveElementState(target, state) {
    if (!state)
        return;
    const el = target.querySelector(state.selector);
    if (!(el instanceof HTMLElement))
        return;
    // Restore focus
    el.focus?.();
    // Restore caret / selection for inputs
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        try {
            if (typeof state.selectionStart === 'number' && typeof state.selectionEnd === 'number') {
                el.setSelectionRange(state.selectionStart, state.selectionEnd, state.selectionDirection || undefined);
            }
            if (typeof state.scrollLeft === 'number') {
                el.scrollLeft = state.scrollLeft;
            }
        }
        catch {
            // Ignore selection restore errors
        }
    }
}
function captureSwapScrollState(target) {
    if (target === document.body || target === document.documentElement) {
        return { kind: 'window', x: window.scrollX, y: window.scrollY };
    }
    if (target instanceof HTMLElement) {
        return { kind: 'element', el: target, x: target.scrollLeft, y: target.scrollTop };
    }
    return { kind: 'window', x: window.scrollX, y: window.scrollY };
}
function restoreSwapScrollState(state) {
    if (state.kind === 'window') {
        window.scrollTo(state.x, state.y);
        return;
    }
    if (state.kind === 'element') {
        state.el.scrollLeft = state.x;
        state.el.scrollTop = state.y;
    }
}
function runSwapTransition(target) {
    if (!(target instanceof HTMLElement))
        return;
    const mode = target.getAttribute('beam-swap-transition');
    if (!mode)
        return;
    // Snap to the from-state (.beam-swap-enter sets transition:none), commit it
    // with a forced reflow, then release so the base transition animates to the
    // natural state.
    target.classList.add('beam-swap-enter');
    void target.offsetHeight;
    requestAnimationFrame(() => {
        target.classList.remove('beam-swap-enter');
    });
}
function initAlpine(target) {
    // If Alpine is on the page, initialize any newly added DOM.
    // This does not preserve state for *replaced* nodes, but it keeps
    // state for nodes preserved via [beam-keep].
    const alpine = window.Alpine;
    if (alpine?.initTree && target instanceof HTMLElement) {
        try {
            alpine.initTree(target);
        }
        catch {
            // Ignore Alpine init errors
        }
    }
}
/**
 * Deduplicate items by beam-item-id before inserting.
 * - Updates existing items with fresh data (updates in place)
 * - Removes duplicates from incoming HTML (so they don't double-insert)
 */
function dedupeItems(target, html) {
    const temp = document.createElement('div');
    temp.innerHTML = html;
    // Collect existing item IDs
    const existingIds = new Set();
    target.querySelectorAll('[beam-item-id]').forEach((el) => {
        const id = el.getAttribute('beam-item-id');
        if (id)
            existingIds.add(id);
    });
    // Process incoming items
    temp.querySelectorAll('[beam-item-id]').forEach((el) => {
        const id = el.getAttribute('beam-item-id');
        if (id && existingIds.has(id)) {
            // Update existing item with fresh data
            const existing = target.querySelector(`[beam-item-id="${escapeCss(id)}"]`);
            if (existing) {
                applyHtml(existing, el.outerHTML, { style: 'outerHTML' });
            }
            // Remove from incoming HTML (already updated in place)
            el.remove();
        }
    });
    return temp.innerHTML;
}
// ============ ANIMATIONS ============
// Layer 1: View Transitions API — beam-transition="view" on a swap target
// wraps its DOM updates in document.startViewTransition (native cross-fade),
// and beam-transition-name enables shared-element morphs across swaps/visits.
// Layer 2: Alpine/Vue-style enter/leave classes on inserted/removed content
// (beam-enter / beam-enter-start / beam-enter-end, beam-leave*), with
// beam-enter-stagger on a parent for list choreography.
// Both respect prefers-reduced-motion.
function prefersReducedMotion() {
    try {
        return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    }
    catch {
        return false;
    }
}
/** beam-transition-name="x" → style view-transition-name (shared-element morphs) */
function applyTransitionNames(root) {
    const apply = (el) => {
        const name = el.getAttribute('beam-transition-name');
        if (name && el instanceof HTMLElement) {
            el.style.setProperty('view-transition-name', name);
        }
    };
    if (root instanceof Element && root.hasAttribute('beam-transition-name'))
        apply(root);
    root.querySelectorAll('[beam-transition-name]').forEach(apply);
}
function withViewTransition(target, mutate) {
    const startViewTransition = document.startViewTransition;
    if (target.getAttribute('beam-transition') !== 'view' ||
        typeof startViewTransition !== 'function' ||
        prefersReducedMotion()) {
        mutate();
        return;
    }
    startViewTransition.call(document, mutate);
}
function splitClasses(value) {
    return (value ?? '').split(/\s+/).filter(Boolean);
}
const ENTER_SELECTOR = '[beam-enter], [beam-enter-start], [beam-enter-end]';
function collectEnterElements(root) {
    const els = [];
    if (root instanceof HTMLElement && root.matches(ENTER_SELECTOR))
        els.push(root);
    root.querySelectorAll(ENTER_SELECTOR).forEach((el) => els.push(el));
    return els;
}
/** Remove transition classes when the animation settles (events + safety timeout). */
function finishTransition(el, classes, done) {
    let finished = false;
    const finish = () => {
        if (finished)
            return;
        finished = true;
        el.classList.remove(...classes);
        el.removeEventListener('transitionend', finish);
        el.removeEventListener('animationend', finish);
        done?.();
    };
    el.addEventListener('transitionend', finish);
    el.addEventListener('animationend', finish);
    setTimeout(finish, 1500);
}
/**
 * Run enter transitions on newly inserted content. Elements carrying
 * beam-enter classes get: enter+start applied pre-paint → start swapped for
 * end on the next frame → all classes removed when the transition settles.
 * A parent's beam-enter-stagger="80" spaces its children by 80ms each.
 */
function runEnterTransitions(root) {
    const els = collectEnterElements(root);
    if (!els.length || prefersReducedMotion())
        return;
    const staggerCount = new Map();
    for (const el of els) {
        const parent = el.parentElement;
        if (!parent || !parent.hasAttribute('beam-enter-stagger'))
            continue;
        const index = staggerCount.get(parent) ?? 0;
        staggerCount.set(parent, index + 1);
        const step = Number(parent.getAttribute('beam-enter-stagger')) || 50;
        el.style.transitionDelay = `${index * step}ms`;
        el.style.animationDelay = `${index * step}ms`;
    }
    for (const el of els) {
        const enter = splitClasses(el.getAttribute('beam-enter'));
        const start = splitClasses(el.getAttribute('beam-enter-start'));
        const end = splitClasses(el.getAttribute('beam-enter-end'));
        if (!enter.length && !start.length && !end.length)
            continue;
        el.classList.add(...enter, ...start);
        void el.offsetWidth;
        requestAnimationFrame(() => {
            el.classList.remove(...start);
            el.classList.add(...end);
            finishTransition(el, [...enter, ...end], () => {
                el.style.removeProperty('transition-delay');
                el.style.removeProperty('animation-delay');
            });
        });
    }
}
/**
 * Run leave transitions before an element is removed (beam-swap="delete",
 * ctx.removeIsland, ...). Resolves when the animation settles — or
 * immediately when the element has no beam-leave classes or reduced motion
 * is preferred.
 */
function runLeaveTransition(el) {
    return new Promise((resolve) => {
        const leave = splitClasses(el.getAttribute('beam-leave'));
        const start = splitClasses(el.getAttribute('beam-leave-start'));
        const end = splitClasses(el.getAttribute('beam-leave-end'));
        if (!(el instanceof HTMLElement) ||
            (!leave.length && !start.length && !end.length) ||
            prefersReducedMotion()) {
            resolve();
            return;
        }
        el.classList.add(...leave, ...start);
        void el.offsetWidth;
        requestAnimationFrame(() => {
            el.classList.remove(...start);
            el.classList.add(...end);
            finishTransition(el, [...leave, ...end], resolve);
        });
    });
}
function htmlToNodes(html) {
    const template = document.createElement('template');
    template.innerHTML = html;
    return Array.from(template.content.childNodes);
}
function afterInsert(nodes) {
    for (const node of nodes) {
        if (node instanceof Element) {
            applyTransitionNames(node);
            runEnterTransitions(node);
        }
    }
}
function swap(target, html, mode, trigger) {
    withViewTransition(target, () => performSwap(target, html, mode, trigger));
}
// Load-more / infinite sentinels replace themselves on append/prepend (the
// server returns a fresh sentinel). A plain beam-action button that just
// appends/prepends is not a sentinel and stays put.
function removeSentinelTrigger(trigger) {
    if (trigger?.hasAttribute('beam-load-more') || trigger?.hasAttribute('beam-infinite')) {
        trigger.remove();
    }
}
function performSwap(target, html, mode, trigger) {
    // Only allow known modes; everything else falls back to replace.
    if (mode !== 'append' && mode !== 'prepend' && mode !== 'replace' && mode !== 'delete') {
        mode = 'replace';
    }
    const { main, oob } = parseOobSwaps(html);
    const normalizedMain = normalizeHtmlForTarget(target, main);
    // For replace swaps, capture state for a smoother UX.
    const preserved = mode === 'replace' ? collectPreservedNodes(target) : [];
    const activeState = mode === 'replace' ? captureActiveElementState(target) : null;
    const scrollState = mode === 'replace' ? captureSwapScrollState(target) : null;
    switch (mode) {
        case 'append': {
            // Self-removing trigger is a load-more/infinite sentinel pattern (the
            // response carries a fresh sentinel). Plain append buttons persist.
            removeSentinelTrigger(trigger);
            const appended = htmlToNodes(dedupeItems(target, normalizedMain));
            for (const node of appended)
                target.appendChild(node);
            afterInsert(appended);
            notifyBehaviorContentChanged(target);
            break;
        }
        case 'prepend': {
            removeSentinelTrigger(trigger);
            const prepended = htmlToNodes(dedupeItems(target, normalizedMain));
            const anchor = target.firstChild;
            for (const node of prepended)
                target.insertBefore(node, anchor);
            afterInsert(prepended);
            notifyBehaviorContentChanged(target);
            break;
        }
        case 'replace':
            target.innerHTML = normalizedMain;
            restorePreservedNodes(target, preserved);
            restoreActiveElementState(target, activeState);
            if (scrollState)
                restoreSwapScrollState(scrollState);
            initAlpine(target);
            runSwapTransition(target);
            applyTransitionNames(target);
            runEnterTransitions(target);
            notifyBehaviorContentChanged(target);
            break;
        case 'delete':
            {
                const parent = target.parentElement;
                void runLeaveTransition(target).then(() => {
                    target.remove();
                    if (parent)
                        notifyBehaviorContentChanged(parent);
                });
            }
            break;
    }
    // Out-of-band swaps
    for (const { selector, content, swapMode } of oob) {
        const oobTarget = $(selector);
        if (oobTarget) {
            swap(oobTarget, content, swapMode || 'replace');
        }
    }
    // Process hungry elements - auto-update elements that match IDs in response
    processHungryElements(html);
    updateLoadingIndicators();
}
/**
 * Handle HTML response - supports both single string and array of HTML strings.
 * Target resolution order (server wins, frontend is fallback):
 * 1. Server target from comma-separated list (by index)
 *    - Use "!selector" to exclude that selector (blocks frontend fallback too)
 * 2. Frontend target (beam-target) as fallback for remaining items
 * 3. ID from HTML fragment's root element
 * 4. Skip if none found
 */
function handleHtmlResponse(response, frontendTarget, frontendSwap, trigger) {
    if (!response.html)
        return;
    const htmlArray = Array.isArray(response.html) ? response.html : [response.html];
    // Server targets take priority, collect exclusions
    const serverTargets = response.target ? response.target.split(',').map(s => s.trim()) : [];
    const excluded = new Set(serverTargets.filter(t => t.startsWith('!')).map(t => t.slice(1)));
    const swapMode = response.swap || frontendSwap;
    htmlArray.forEach((htmlItem, index) => {
        const serverTarget = serverTargets[index];
        // Skip if this is an exclusion marker
        if (serverTarget?.startsWith('!')) {
            return;
        }
        // Priority 1: Server target (by index)
        let explicitTarget = serverTarget;
        let autoTargetSelector = null;
        if (!explicitTarget) {
            // Priority 2: auto-detect by beam-id / beam-item-id / id / name on root element
            const temp = document.createElement('div');
            temp.innerHTML = htmlItem.trim();
            const rootEl = temp.firstElementChild;
            autoTargetSelector = getElementIdentitySelector(rootEl);
        }
        // Priority 3: Frontend target as fallback (only if no server or auto target was found and not excluded)
        if (!explicitTarget && !autoTargetSelector && frontendTarget && !excluded.has(frontendTarget)) {
            explicitTarget = frontendTarget;
        }
        if (explicitTarget) {
            // Explicit target provided - use normal swap
            const target = $(explicitTarget);
            if (target) {
                swap(target, htmlItem, swapMode, trigger);
            }
            else {
                console.warn(`[beam] Target "${explicitTarget}" not found on page, skipping`);
            }
        }
        else if (autoTargetSelector && !excluded.has(autoTargetSelector)) {
            const target = $(autoTargetSelector);
            if (target) {
                applyHtml(target, htmlItem.trim(), { style: 'outerHTML' });
            }
            else {
                if (frontendTarget && !excluded.has(frontendTarget)) {
                    const fallbackTarget = $(frontendTarget);
                    if (fallbackTarget) {
                        swap(fallbackTarget, htmlItem, swapMode, trigger);
                    }
                    else {
                        console.warn(`[beam] Target "${autoTargetSelector}" (from HTML) not found, and fallback target "${frontendTarget}" was also not found`);
                    }
                }
                else {
                    console.warn(`[beam] Target "${autoTargetSelector}" (from HTML) not found on page, skipping`);
                }
            }
        }
        else {
            // If no beam-id/beam-item-id target is found, allow the triggering element's frontend target as the last fallback.
            if (frontendTarget && !excluded.has(frontendTarget)) {
                const target = $(frontendTarget);
                if (target) {
                    swap(target, htmlItem, swapMode, trigger);
                }
                else {
                    console.warn(`[beam] Target "${frontendTarget}" not found on page, skipping`);
                }
            }
            // If no target found or all candidates are excluded, skip silently.
        }
    });
}
function parseOobSwaps(html) {
    const temp = document.createElement('div');
    temp.innerHTML = html;
    const oob = [];
    temp.querySelectorAll('template[beam-touch]').forEach((tpl) => {
        const selector = tpl.getAttribute('beam-touch');
        const swapMode = tpl.getAttribute('beam-swap') || 'replace';
        if (selector) {
            oob.push({ selector, content: tpl.innerHTML, swapMode });
        }
        tpl.remove();
    });
    return { main: temp.innerHTML, oob };
}
function applyStateResponse(stateUpdates) {
    beamReactivity.batch(() => {
        Object.entries(stateUpdates).forEach(([id, value]) => {
            beamReactivity.updateState(id, value);
        });
    });
}
/**
 * Apply server-driven React island props updates (ctx.island(id, props)).
 * Writing beam-props keeps the DOM as the source of truth; the react runtime
 * observes the attribute change and re-renders the mounted root.
 */
function applyIslandPropsResponse(updates) {
    Object.entries(updates).forEach(([id, props]) => {
        const el = document.querySelector(`[beam-island][beam-id="${escapeCss(id)}"]`);
        if (!el) {
            console.warn(`[beam] Island "${id}" not found on page, skipping props update`);
            return;
        }
        el.setAttribute('beam-props', JSON.stringify(props ?? {}));
    });
}
/**
 * Apply island upserts (ctx.island(id, props, options)): update props when the
 * island is already on the page, otherwise create its marker element in the
 * target — the islands runtime observes the insertion and mounts it.
 */
function applyIslandUpserts(upserts) {
    Object.entries(upserts).forEach(([id, spec]) => {
        const existing = document.querySelector(`[beam-island][beam-id="${escapeCss(id)}"]`);
        if (existing) {
            // Structural fields (component/src/target) are creation-only; changing
            // them on a live island requires removeIsland + a fresh upsert.
            existing.setAttribute('beam-props', JSON.stringify(spec.props ?? {}));
            return;
        }
        if (!spec.component && !spec.src) {
            console.warn(`[beam] Island upsert "${id}" needs a component or src to be created, skipping`);
            return;
        }
        if (!spec.target) {
            console.warn(`[beam] Island upsert "${id}" is not on the page and has no target, skipping`);
            return;
        }
        const target = $(spec.target);
        if (!target) {
            console.warn(`[beam] Island upsert "${id}": target "${spec.target}" not found, skipping`);
            return;
        }
        const el = document.createElement('div');
        el.setAttribute('beam-island', spec.component ?? id);
        el.setAttribute('beam-id', id);
        el.setAttribute('beam-props', JSON.stringify(spec.props ?? {}));
        if (spec.src)
            el.setAttribute('beam-island-src', spec.src);
        if (spec.load && spec.load !== 'eager')
            el.setAttribute('beam-island-load', spec.load);
        switch (spec.swap) {
            case 'prepend':
                target.insertBefore(el, target.firstChild);
                break;
            case 'replace':
                target.innerHTML = '';
                target.appendChild(el);
                break;
            default:
                target.appendChild(el);
        }
        applyTransitionNames(el);
        runEnterTransitions(el);
    });
}
/** Remove islands by beam-id — the islands runtime unmounts their roots. */
function applyIslandRemovals(ids) {
    ids.forEach((id) => {
        const el = document.querySelector(`[beam-island][beam-id="${escapeCss(id)}"]`);
        if (!el) {
            console.warn(`[beam] Island "${id}" not found on page, skipping removal`);
            return;
        }
        void runLeaveTransition(el).then(() => el.remove());
    });
}
// ============ RPC WRAPPER ============
// ============ DEBUG TRACING & ACTION ERRORS ============
const DEBUG_STORAGE_KEY = 'beam:debug';
let debugEnabled = null;
function isDebug() {
    if (debugEnabled === null) {
        try {
            debugEnabled = localStorage.getItem(DEBUG_STORAGE_KEY) === '1';
        }
        catch {
            debugEnabled = false;
        }
    }
    return debugEnabled;
}
/** Toggle beam call tracing (persisted). Call from the console: beam.debug(true) */
function setDebug(on = true) {
    debugEnabled = Boolean(on);
    try {
        if (debugEnabled)
            localStorage.setItem(DEBUG_STORAGE_KEY, '1');
        else
            localStorage.removeItem(DEBUG_STORAGE_KEY);
    }
    catch {
        // storage unavailable (private mode etc.) — runtime flag still applies
    }
    console.log(`[beam] debug tracing ${debugEnabled ? 'on' : 'off'}`);
    return debugEnabled;
}
function summarizeResponse(response) {
    const parts = [];
    if (response.html)
        parts.push(Array.isArray(response.html) ? `html×${response.html.length}` : 'html');
    if (response.state)
        parts.push(`state(${Object.keys(response.state).join(',')})`);
    if (response.islands)
        parts.push(`islands(${Object.keys(response.islands).join(',')})`);
    if (response.islandUpserts)
        parts.push(`upserts(${Object.keys(response.islandUpserts).join(',')})`);
    if (response.removeIslands)
        parts.push(`remove(${response.removeIslands.join(',')})`);
    if (response.event)
        parts.push(`event(${response.event.name})`);
    if (response.json !== undefined)
        parts.push('json');
    if (response.script)
        parts.push('script');
    if (response.redirect)
        parts.push(`redirect(${response.redirect})`);
    if (response.modal)
        parts.push('modal');
    if (response.drawer)
        parts.push('drawer');
    if (response.error)
        parts.push(`error(${response.error.message})`);
    return parts.join(' + ') || 'empty';
}
function traceAction(action, params) {
    if (!isDebug()) {
        return { chunk: () => { }, done: () => { } };
    }
    const startedAt = performance.now();
    let chunks = 0;
    console.log(`[beam] → ${action}`, params);
    return {
        chunk(response) {
            chunks++;
            console.log(`[beam] ← ${action} #${chunks}: ${summarizeResponse(response)}`);
        },
        done(error) {
            const ms = Math.round(performance.now() - startedAt);
            if (error) {
                console.log(`[beam] ✕ ${action} failed after ${ms}ms`, error);
            }
            else {
                console.log(`[beam] ✓ ${action} done in ${ms}ms (${chunks} chunk${chunks === 1 ? '' : 's'})`);
            }
        },
    };
}
/**
 * Surface an action failure: console + 'beam:action-error' window event
 * (rendered by the dev overlay in dev builds, loggable anywhere).
 */
function handleActionError(error) {
    console.error(`[beam] Action ${error.action ? `"${error.action}" ` : ''}failed: ${error.message}`, error.stack ? `\n${error.stack}` : '');
    window.dispatchEvent(new CustomEvent('beam:action-error', { detail: error }));
}
/**
 * Apply a single ActionResponse chunk to the DOM.
 * Returns true if the response was a redirect (caller should stop processing).
 */
function applyResponse(response, frontendTarget, frontendSwap, trigger) {
    if (response.error) {
        handleActionError(response.error);
    }
    if (response.redirect) {
        location.href = response.redirect;
        return true;
    }
    if (response.modal) {
        const modalData = typeof response.modal === 'string' ? { html: response.modal } : response.modal;
        openModal(modalData.html, modalData.size || 'medium', modalData.spacing);
    }
    if (response.drawer) {
        const drawerData = typeof response.drawer === 'string' ? { html: response.drawer } : response.drawer;
        openDrawer(drawerData.html, drawerData.position || 'right', drawerData.size || 'medium', drawerData.spacing);
    }
    if (response.state) {
        applyStateResponse(response.state);
    }
    if (response.islands) {
        applyIslandPropsResponse(response.islands);
    }
    if (response.islandUpserts) {
        applyIslandUpserts(response.islandUpserts);
    }
    if (response.removeIslands) {
        applyIslandRemovals(response.removeIslands);
    }
    if (response.event) {
        handleServerEvent(response.event.name, response.event.data);
    }
    handleHtmlResponse(response, frontendTarget, frontendSwap, trigger);
    if (response.script)
        executeScript(response.script);
    return false;
}
async function rpc(action, data, el) {
    const frontendTarget = el.getAttribute('beam-target');
    const frontendSwap = el.getAttribute('beam-swap') || 'replace';
    const opt = optimistic(el);
    const placeholder = showPlaceholder(el);
    setLoading(el, true, action, data);
    const trace = traceAction(action, data);
    try {
        const stream = await api.call(action, data);
        const reader = stream.getReader();
        let redirected = false;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done)
                    break;
                trace.chunk(value);
                if (applyResponse(value, frontendTarget, frontendSwap, el)) {
                    redirected = true;
                    break;
                }
            }
        }
        finally {
            reader.releaseLock();
        }
        trace.done();
        if (!redirected)
            handleHistory(el);
    }
    catch (err) {
        trace.done(err);
        const leaving = pageLeaving;
        if (!leaving) {
            opt.rollback();
            placeholder.restore();
            showToast('Something went wrong. Please try again.', 'error');
            console.error('RPC error:', err);
        }
        window.dispatchEvent(new CustomEvent('beam:action-error', {
            detail: { action, message: err instanceof Error ? err.message : String(err), leaving },
        }));
    }
    finally {
        setLoading(el, false, action, data);
    }
}
// ============ HISTORY MANAGEMENT ============
// Usage: <a beam-action="load" beam-push="/new-url">Link</a>
// Usage: <button beam-action="filter" beam-replace="?sort=name">Filter</button>
function handleHistory(el) {
    const pushUrl = el.getAttribute('beam-push');
    const replaceUrl = el.getAttribute('beam-replace');
    if (pushUrl) {
        history.pushState({ beamAction: true }, '', pushUrl);
    }
    else if (replaceUrl) {
        history.replaceState({ beamAction: true }, '', replaceUrl);
    }
}
// ============ BUTTON HANDLING ============
// Instant click - trigger on mousedown for faster response
document.addEventListener('mousedown', async (e) => {
    const target = e.target;
    if (!target?.closest)
        return;
    const btn = target.closest('[beam-action][beam-instant]:not(form):not([beam-load-more]):not([beam-infinite])');
    if (!btn || btn.tagName === 'FORM')
        return;
    // Skip if submit button inside a beam form
    if (btn.closest('form[beam-action]') && btn.getAttribute('type') === 'submit')
        return;
    e.preventDefault();
    // Check confirmation
    if (!checkConfirm(btn))
        return;
    const action = btn.getAttribute('beam-action');
    if (!action)
        return;
    const params = getParams(btn);
    await rpc(action, params, btn);
    if (btn.hasAttribute('beam-close')) {
        closeModal();
        closeDrawer();
    }
});
// Regular click handling
document.addEventListener('click', async (e) => {
    const target = e.target;
    if (!target?.closest)
        return;
    const btn = target.closest('[beam-action]:not(form):not([beam-instant]):not([beam-load-more]):not([beam-infinite]):not([beam-watch])');
    if (!btn || btn.tagName === 'FORM')
        return;
    // Skip if submit button inside a beam form
    if (btn.closest('form[beam-action]') && btn.getAttribute('type') === 'submit')
        return;
    e.preventDefault();
    // Check confirmation
    if (!checkConfirm(btn))
        return;
    const action = btn.getAttribute('beam-action');
    if (!action)
        return;
    const params = getParams(btn);
    await rpc(action, params, btn);
    if (btn.hasAttribute('beam-close')) {
        closeModal();
        closeDrawer();
    }
});
// ============ MODALS & DRAWERS ============
// beam-modal trigger - calls action and opens result in modal
document.addEventListener('click', async (e) => {
    const target = e.target;
    if (!target?.closest)
        return;
    const trigger = target.closest('[beam-modal]');
    if (trigger) {
        e.preventDefault();
        // Check confirmation
        if (!checkConfirm(trigger))
            return;
        const action = trigger.getAttribute('beam-modal');
        if (!action)
            return;
        const size = trigger.getAttribute('beam-size') || 'medium';
        const params = getParams(trigger);
        const placeholder = trigger.getAttribute('beam-placeholder');
        // Show placeholder modal while loading
        if (placeholder) {
            openModal(placeholder, size);
        }
        setLoading(trigger, true, action, params);
        try {
            const stream = await api.call(action, params);
            const reader = stream.getReader();
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done)
                        break;
                    if (value.modal) {
                        const modalData = typeof value.modal === 'string' ? { html: value.modal } : value.modal;
                        openModal(modalData.html, modalData.size || size, modalData.spacing);
                    }
                    else if (value.html) {
                        const htmlStr = Array.isArray(value.html) ? value.html[0] : value.html;
                        if (htmlStr)
                            openModal(htmlStr, size);
                    }
                    if (value.script)
                        executeScript(value.script);
                }
            }
            finally {
                reader.releaseLock();
            }
        }
        catch (err) {
            if (pageLeaving)
                return;
            closeModal();
            showToast('Failed to open modal.', 'error');
            console.error('Modal error:', err);
        }
        finally {
            setLoading(trigger, false, action, params);
        }
    }
});
// beam-drawer trigger - calls action and opens result in drawer
document.addEventListener('click', async (e) => {
    const target = e.target;
    if (!target?.closest)
        return;
    const trigger = target.closest('[beam-drawer]');
    if (trigger) {
        e.preventDefault();
        // Check confirmation
        if (!checkConfirm(trigger))
            return;
        const action = trigger.getAttribute('beam-drawer');
        if (!action)
            return;
        const position = trigger.getAttribute('beam-position') || 'right';
        const size = trigger.getAttribute('beam-size') || 'medium';
        const params = getParams(trigger);
        const placeholder = trigger.getAttribute('beam-placeholder');
        // Show placeholder drawer while loading
        if (placeholder) {
            openDrawer(placeholder, position, size);
        }
        setLoading(trigger, true, action, params);
        try {
            const stream = await api.call(action, params);
            const reader = stream.getReader();
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done)
                        break;
                    if (value.drawer) {
                        const drawerData = typeof value.drawer === 'string' ? { html: value.drawer } : value.drawer;
                        openDrawer(drawerData.html, drawerData.position || position, drawerData.size || size, drawerData.spacing);
                    }
                    else if (value.html) {
                        const htmlStr = Array.isArray(value.html) ? value.html[0] : value.html;
                        if (htmlStr)
                            openDrawer(htmlStr, position, size);
                    }
                    if (value.script)
                        executeScript(value.script);
                }
            }
            finally {
                reader.releaseLock();
            }
        }
        catch (err) {
            if (pageLeaving)
                return;
            closeDrawer();
            showToast('Failed to open drawer.', 'error');
            console.error('Drawer error:', err);
        }
        finally {
            setLoading(trigger, false, action, params);
        }
    }
});
// Close handlers
document.addEventListener('click', (e) => {
    const target = e.target;
    if (!target?.closest)
        return;
    // Close on backdrop click
    if (target.matches?.('#modal-backdrop')) {
        closeModal();
    }
    if (target.matches?.('#drawer-backdrop')) {
        closeDrawer();
    }
    // Close button (handles both modal and drawer)
    const closeBtn = target.closest('[beam-close]');
    if (closeBtn && !closeBtn.hasAttribute('beam-action')) {
        if (activeDrawer) {
            closeDrawer();
        }
        else {
            closeModal();
        }
    }
});
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        if (activeDrawer) {
            closeDrawer();
        }
        else if (activeModal) {
            closeModal();
        }
    }
});
// ============ OVERLAY ACCESSIBILITY ============
// A modal or drawer gets an accessible name from its heading, keeps Tab inside itself,
// and hands focus back to whatever opened it when it closes.
const OVERLAY_FOCUSABLE = [
    'a[href]',
    'button:not([disabled])',
    'input:not([disabled])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
].join(',');
let overlayGeneratedTitle = 0;
let overlayLauncher = null;
let lastPressed = null;
// Safari does not focus a button on click, so remember what was pressed as well.
document.addEventListener('pointerdown', (e) => {
    const el = e.target?.closest?.('button, a[href], [tabindex], [beam-modal], [beam-drawer]');
    lastPressed = el instanceof HTMLElement ? el : null;
}, true);
function rememberOverlayLauncher() {
    if (activeModal || activeDrawer)
        return; // switching overlays keeps the original launcher
    const focused = document.activeElement;
    overlayLauncher = focused instanceof HTMLElement && focused !== document.body ? focused : lastPressed;
}
let switchingOverlay = false;
function restoreOverlayLauncher() {
    if (switchingOverlay)
        return; // a modal replacing a drawer (or the other way) keeps the launcher
    const target = overlayLauncher;
    overlayLauncher = null;
    if (target?.isConnected)
        target.focus({ preventScroll: true });
}
function nameOverlay(dialog) {
    if (!dialog.hasAttribute('tabindex'))
        dialog.setAttribute('tabindex', '-1');
    if (dialog.hasAttribute('aria-label') || dialog.hasAttribute('aria-labelledby'))
        return;
    const heading = dialog.querySelector('[data-beam-modal-title], h1, h2, h3');
    if (!heading)
        return;
    if (!heading.id)
        heading.id = `beam-overlay-title-${++overlayGeneratedTitle}`;
    dialog.setAttribute('aria-labelledby', heading.id);
}
function overlayFocusable(dialog) {
    return Array.from(dialog.querySelectorAll(OVERLAY_FOCUSABLE)).filter((el) => {
        if (el.closest('[hidden], [inert], [aria-hidden="true"]'))
            return false;
        const style = getComputedStyle(el);
        return style.display !== 'none' && style.visibility !== 'hidden';
    });
}
document.addEventListener('keydown', (e) => {
    const dialog = activeModal ?? activeDrawer;
    if (e.key !== 'Tab' || !dialog?.isConnected)
        return;
    const focusable = overlayFocusable(dialog);
    if (focusable.length === 0) {
        e.preventDefault();
        dialog.focus();
        return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const current = document.activeElement;
    if (e.shiftKey && (current === first || !dialog.contains(current))) {
        e.preventDefault();
        last.focus();
    }
    else if (!e.shiftKey && (current === last || !dialog.contains(current))) {
        e.preventDefault();
        first.focus();
    }
}, true);
/** A visit replaces the page an overlay belonged to: drop it at once, with its body lock. */
function dismissOverlaysForVisit() {
    document.getElementById('modal-backdrop')?.remove();
    document.getElementById('drawer-backdrop')?.remove();
    document.body.classList.remove('modal-open', 'drawer-open');
    activeModal = null;
    activeDrawer = null;
    overlayLauncher = null;
}
function openModal(html, size = 'medium', spacing) {
    rememberOverlayLauncher();
    // Close any existing drawer first (modal takes priority)
    if (activeDrawer) {
        switchingOverlay = true;
        closeDrawer();
        switchingOverlay = false;
    }
    let backdrop = $('#modal-backdrop');
    if (!backdrop) {
        backdrop = document.createElement('div');
        backdrop.id = 'modal-backdrop';
        document.body.appendChild(backdrop);
    }
    if (spacing !== undefined) {
        backdrop.style.setProperty('--beam-modal-spacing', `${spacing}px`);
    }
    else {
        backdrop.style.removeProperty('--beam-modal-spacing');
    }
    backdrop.innerHTML = `
    <div id="modal-content" role="dialog" aria-modal="true" data-size="${size}">
      ${html}
    </div>
  `;
    backdrop.offsetHeight;
    backdrop.classList.add('open');
    document.body.classList.add('modal-open');
    activeModal = $('#modal-content');
    if (activeModal) {
        nameOverlay(activeModal);
        applyTransitionNames(activeModal);
        runEnterTransitions(activeModal);
    }
    const autoFocus = activeModal?.querySelector('[autofocus]');
    const firstInput = activeModal?.querySelector('input, button, textarea, select');
    (autoFocus || firstInput)?.focus();
}
function closeModal() {
    const backdrop = $('#modal-backdrop');
    if (backdrop) {
        backdrop.classList.remove('open');
        setTimeout(() => {
            backdrop.remove();
        }, 200);
    }
    document.body.classList.remove('modal-open');
    const wasOpen = activeModal !== null;
    activeModal = null;
    if (wasOpen && !activeDrawer)
        restoreOverlayLauncher();
}
// ============ DRAWERS ============
function openDrawer(html, position = 'right', size = 'medium', spacing) {
    rememberOverlayLauncher();
    // Close any existing modal first (drawer takes priority)
    if (activeModal) {
        switchingOverlay = true;
        closeModal();
        switchingOverlay = false;
    }
    let backdrop = $('#drawer-backdrop');
    if (!backdrop) {
        backdrop = document.createElement('div');
        backdrop.id = 'drawer-backdrop';
        document.body.appendChild(backdrop);
    }
    const style = spacing !== undefined ? `padding: ${spacing}px;` : '';
    backdrop.innerHTML = `
    <div id="drawer-content" role="dialog" aria-modal="true" data-position="${position}" data-size="${size}" style="${style}">
      ${html}
    </div>
  `;
    backdrop.offsetHeight; // Force reflow
    backdrop.classList.add('open');
    document.body.classList.add('drawer-open');
    activeDrawer = $('#drawer-content');
    if (activeDrawer) {
        nameOverlay(activeDrawer);
        applyTransitionNames(activeDrawer);
        runEnterTransitions(activeDrawer);
    }
    const autoFocus = activeDrawer?.querySelector('[autofocus]');
    const firstInput = activeDrawer?.querySelector('input, button, textarea, select');
    (autoFocus || firstInput)?.focus();
}
function closeDrawer() {
    const backdrop = $('#drawer-backdrop');
    if (backdrop) {
        backdrop.classList.remove('open');
        setTimeout(() => {
            backdrop.remove();
        }, 200);
    }
    document.body.classList.remove('drawer-open');
    const wasOpen = activeDrawer !== null;
    activeDrawer = null;
    if (wasOpen && !activeModal)
        restoreOverlayLauncher();
}
// ============ TOAST NOTIFICATIONS ============
function showToast(message, type = 'success') {
    let container = $('#toast-container');
    if (!container) {
        container = document.createElement('div');
        container.id = 'toast-container';
        document.body.appendChild(container);
    }
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.textContent = message;
    toast.setAttribute('role', 'alert');
    container.appendChild(toast);
    requestAnimationFrame(() => {
        toast.classList.add('show');
    });
    setTimeout(() => {
        toast.classList.remove('show');
        setTimeout(() => toast.remove(), 300);
    }, 3000);
}
// ============ OFFLINE DETECTION ============
// Usage: <div beam-offline>You are offline</div>
// Usage: <button beam-action="save" beam-offline-disable>Save</button>
function updateOfflineState() {
    isOnline = navigator.onLine;
    // Show/hide offline indicators
    document.querySelectorAll('[beam-offline]').forEach((el) => {
        const showClass = el.getAttribute('beam-offline-class');
        if (showClass) {
            el.classList.toggle(showClass, !isOnline);
        }
        else {
            el.style.display = isOnline ? 'none' : '';
        }
    });
    // Disable/enable elements when offline
    document.querySelectorAll('[beam-offline-disable]').forEach((el) => {
        ;
        el.disabled = !isOnline;
    });
    // Add/remove body class
    document.body.classList.toggle('beam-offline', !isOnline);
    if (isOnline) {
        maybeConnect('online');
    }
}
window.addEventListener('online', updateOfflineState);
window.addEventListener('offline', updateOfflineState);
window.addEventListener('visibilitychange', () => {
    suppressReconnect = !isDocumentVisible();
    if (!suppressReconnect) {
        maybeConnect('visibilitychange');
    }
});
window.addEventListener('pagehide', () => {
    suppressReconnect = true;
});
window.addEventListener('pageshow', () => {
    suppressReconnect = !isDocumentVisible();
    maybeConnect('pageshow');
});
// Initialize offline state
updateOfflineState();
// ============ NAVIGATION FEEDBACK ============
// Usage: <nav beam-nav><a href="/home">Home</a></nav>
// Links get .beam-current when they match current URL
function updateNavigation() {
    const currentPath = location.pathname;
    const currentUrl = location.href;
    document.querySelectorAll('[beam-nav] a, a[beam-nav]').forEach((link) => {
        const href = link.getAttribute('href');
        if (!href)
            return;
        // Check if link matches current path
        const linkUrl = new URL(href, location.origin);
        const isExact = linkUrl.pathname === currentPath;
        const isPartial = currentPath.startsWith(linkUrl.pathname) && linkUrl.pathname !== '/';
        // Exact match or partial match (for section highlighting)
        const isCurrent = link.hasAttribute('beam-nav-exact') ? isExact : isExact || isPartial;
        link.classList.toggle('beam-current', isCurrent);
        if (isCurrent) {
            link.setAttribute('aria-current', 'page');
        }
        else {
            link.removeAttribute('aria-current');
        }
    });
}
// Update navigation on page load and history changes
updateNavigation();
window.addEventListener('popstate', updateNavigation);
// ============ CONDITIONAL SHOW/HIDE (beam-switch) ============
// Usage: <select name="type" beam-switch=".type-options">
//          <option value="a">A</option>
//          <option value="b">B</option>
//        </select>
//        <div class="type-options" beam-show-for="a">Options for A</div>
//        <div class="type-options" beam-show-for="b">Options for B</div>
function setupSwitch(el) {
    const targetSelector = el.getAttribute('beam-switch');
    const event = el.getAttribute('beam-switch-event') || 'input';
    const updateTargets = () => {
        const value = el.value;
        // Find targets within the switch region or document
        const region = el.closest('[beam-switch-region]') || el.closest('form') || document;
        region.querySelectorAll(targetSelector).forEach((target) => {
            const showFor = target.getAttribute('beam-show-for');
            const hideFor = target.getAttribute('beam-hide-for');
            const enableFor = target.getAttribute('beam-enable-for');
            const disableFor = target.getAttribute('beam-disable-for');
            // Handle show/hide
            if (showFor !== null) {
                const values = showFor.split(',').map((v) => v.trim());
                const shouldShow = values.includes(value) || (showFor === '' && value !== '');
                target.style.display = shouldShow ? '' : 'none';
            }
            if (hideFor !== null) {
                const values = hideFor.split(',').map((v) => v.trim());
                const shouldHide = values.includes(value);
                target.style.display = shouldHide ? 'none' : '';
            }
            // Handle enable/disable
            if (enableFor !== null) {
                const values = enableFor.split(',').map((v) => v.trim());
                const shouldEnable = values.includes(value);
                target.disabled = !shouldEnable;
            }
            if (disableFor !== null) {
                const values = disableFor.split(',').map((v) => v.trim());
                const shouldDisable = values.includes(value);
                target.disabled = shouldDisable;
            }
        });
    };
    el.addEventListener(event, updateTargets);
    // Initial state
    updateTargets();
}
// Observe switch elements
const switchObserver = new MutationObserver(() => {
    document.querySelectorAll('[beam-switch]:not([beam-switch-observed])').forEach((el) => {
        el.setAttribute('beam-switch-observed', '');
        setupSwitch(el);
    });
});
switchObserver.observe(document.body, { childList: true, subtree: true });
// Initialize existing switch elements
document.querySelectorAll('[beam-switch]').forEach((el) => {
    el.setAttribute('beam-switch-observed', '');
    setupSwitch(el);
});
// ============ AUTO-SUBMIT FORMS ============
// Usage: <form beam-action="filter" beam-autosubmit beam-debounce="300">
function setupAutosubmit(form) {
    const debounce = parseInt(form.getAttribute('beam-debounce') || '300', 10);
    const event = form.getAttribute('beam-autosubmit-event') || 'input';
    let timeout;
    const submitForm = () => {
        clearTimeout(timeout);
        timeout = setTimeout(() => {
            form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        }, debounce);
    };
    form.querySelectorAll('input, select, textarea').forEach((input) => {
        input.addEventListener(event, submitForm);
        // Also listen to change for selects and checkboxes
        if (input.tagName === 'SELECT' || input.type === 'checkbox' || input.type === 'radio') {
            input.addEventListener('change', submitForm);
        }
    });
}
// Observe autosubmit forms
const autosubmitObserver = new MutationObserver(() => {
    document.querySelectorAll('form[beam-autosubmit]:not([beam-autosubmit-observed])').forEach((form) => {
        form.setAttribute('beam-autosubmit-observed', '');
        setupAutosubmit(form);
    });
});
autosubmitObserver.observe(document.body, { childList: true, subtree: true });
// Initialize existing autosubmit forms
document.querySelectorAll('form[beam-autosubmit]').forEach((form) => {
    form.setAttribute('beam-autosubmit-observed', '');
    setupAutosubmit(form);
});
const VISIT_CACHE_TTL = 30 * 1000;
const visitCache = new Map();
const visitPreloading = new Set();
// Hover preloads: at most this many at once (one mouse sweep used to start a page load per
// link it crossed), only after the pointer rests on a link, and their in-flight responses
// are remembered so a click can reuse one.
const VISIT_PRELOAD_LIMIT = 3;
const VISIT_PRELOAD_INTENT_MS = 60;
const visitPreloadResponses = new Map();
const pendingHeadAssets = new Map();
let activeVisitRequestId = 0;
function getVisitMode(link) {
    if (link.hasAttribute('beam-patch'))
        return 'patch';
    if (link.hasAttribute('beam-navigate'))
        return 'navigate';
    return 'visit';
}
function getVisitElementSelector(el) {
    if (!el)
        return null;
    if (el === document.body)
        return 'body';
    if (el instanceof HTMLElement && el.id) {
        return `#${escapeCss(el.id)}`;
    }
    const beamId = el.getAttribute('beam-id');
    if (beamId) {
        return `[beam-id="${escapeCss(beamId)}"]`;
    }
    return el.hasAttribute('beam-boost') ? '[beam-boost]' : null;
}
function getVisitTargetSelector(link) {
    const explicitTarget = link.getAttribute('beam-target');
    if (explicitTarget)
        return explicitTarget;
    const boostRoot = link.closest('[beam-boost]');
    if (!boostRoot || boostRoot === link)
        return 'body';
    return getVisitElementSelector(boostRoot) ?? 'body';
}
function isLocalHttpLink(link) {
    return link.origin === location.origin && (link.protocol === 'http:' || link.protocol === 'https:');
}
function isBeamVisitLink(link) {
    if (link.hasAttribute('beam-boost-off'))
        return false;
    return link.hasAttribute('beam-visit')
        || link.hasAttribute('beam-patch')
        || link.hasAttribute('beam-navigate')
        || !!link.closest('[beam-boost]')
        || link.hasAttribute('beam-boost');
}
function getVisitCacheKey(url, mode, target) {
    return `${mode}:${target}:${url}`;
}
function createRuntimeHeadAssetKey(asset) {
    return [asset.kind, asset.rel ?? '', asset.as ?? '', asset.url].join('|');
}
function extractRuntimeHeadAssets(root) {
    const assets = [];
    root.querySelectorAll('script[src]').forEach((node) => {
        const url = node.getAttribute('src')?.trim();
        if (!url)
            return;
        assets.push({
            kind: 'script',
            url,
            type: node.getAttribute('type'),
            crossorigin: node.getAttribute('crossorigin'),
            integrity: node.getAttribute('integrity'),
            referrerpolicy: node.getAttribute('referrerpolicy'),
            nonce: node.getAttribute('nonce'),
        });
    });
    root.querySelectorAll('link[rel="stylesheet"][href], link[rel="modulepreload"][href], link[rel="preload"][href][as="script"]').forEach((node) => {
        const url = node.getAttribute('href')?.trim();
        if (!url)
            return;
        assets.push({
            kind: 'link',
            url,
            rel: node.rel.toLowerCase(),
            as: node.getAttribute('as'),
            crossorigin: node.getAttribute('crossorigin'),
            integrity: node.getAttribute('integrity'),
            referrerpolicy: node.getAttribute('referrerpolicy'),
            nonce: node.getAttribute('nonce'),
            media: node.getAttribute('media'),
        });
    });
    return assets;
}
function getCurrentAssetSignature() {
    const assets = new Set(extractRuntimeHeadAssets(document.head).map((asset) => asset.url));
    return Array.from(assets).sort().join('|');
}
function setOptionalAttribute(el, name, value) {
    if (value == null || value === '')
        return;
    el.setAttribute(name, value);
}
function appendRuntimeHeadAsset(asset) {
    const key = createRuntimeHeadAssetKey(asset);
    const existingPromise = pendingHeadAssets.get(key);
    if (existingPromise)
        return existingPromise;
    const promise = new Promise((resolve, reject) => {
        if (asset.kind === 'script') {
            const script = document.createElement('script');
            script.src = asset.url;
            if (asset.type)
                script.type = asset.type;
            setOptionalAttribute(script, 'crossorigin', asset.crossorigin);
            setOptionalAttribute(script, 'integrity', asset.integrity);
            setOptionalAttribute(script, 'referrerpolicy', asset.referrerpolicy);
            setOptionalAttribute(script, 'nonce', asset.nonce);
            script.async = false;
            script.addEventListener('load', () => resolve(), { once: true });
            script.addEventListener('error', () => reject(new Error(`Failed to load script asset: ${asset.url}`)), { once: true });
            document.head.appendChild(script);
            return;
        }
        const link = document.createElement('link');
        link.rel = asset.rel ?? 'stylesheet';
        link.href = asset.url;
        setOptionalAttribute(link, 'as', asset.as);
        setOptionalAttribute(link, 'crossorigin', asset.crossorigin);
        setOptionalAttribute(link, 'integrity', asset.integrity);
        setOptionalAttribute(link, 'referrerpolicy', asset.referrerpolicy);
        setOptionalAttribute(link, 'nonce', asset.nonce);
        setOptionalAttribute(link, 'media', asset.media);
        if (link.rel === 'stylesheet') {
            link.addEventListener('load', () => resolve(), { once: true });
            link.addEventListener('error', () => reject(new Error(`Failed to load stylesheet asset: ${asset.url}`)), { once: true });
        }
        else {
            resolve();
        }
        document.head.appendChild(link);
    }).finally(() => {
        pendingHeadAssets.delete(key);
    });
    pendingHeadAssets.set(key, promise);
    return promise;
}
async function ensureVisitAssets(doc) {
    const currentAssets = new Set(extractRuntimeHeadAssets(document.head).map(createRuntimeHeadAssetKey));
    for (const asset of extractRuntimeHeadAssets(doc.head)) {
        const key = createRuntimeHeadAssetKey(asset);
        if (currentAssets.has(key))
            continue;
        await appendRuntimeHeadAsset(asset);
        currentAssets.add(key);
    }
}
function hardNavigate(url) {
    location.href = url;
}
function getManagedHeadKey(node) {
    if (node instanceof HTMLMetaElement) {
        const name = node.getAttribute('name');
        if (name)
            return `meta:name:${name}`;
        const property = node.getAttribute('property');
        if (property)
            return `meta:property:${property}`;
        return null;
    }
    if (node instanceof HTMLLinkElement && node.rel === 'canonical') {
        return 'link:canonical';
    }
    return null;
}
function syncManagedHead(doc) {
    const incoming = Array.from(doc.head.querySelectorAll('meta[name], meta[property], link[rel="canonical"]'));
    for (const node of incoming) {
        const key = getManagedHeadKey(node);
        if (!key)
            continue;
        let selector;
        if (node instanceof HTMLMetaElement) {
            const name = node.getAttribute('name');
            selector = name
                ? `meta[name="${escapeCss(name)}"]`
                : `meta[property="${escapeCss(node.getAttribute('property') || '')}"]`;
        }
        else {
            selector = 'link[rel="canonical"]';
        }
        const clone = node.cloneNode(true);
        const existing = document.head.querySelector(selector);
        if (existing) {
            existing.replaceWith(clone);
        }
        else {
            document.head.appendChild(clone);
        }
    }
}
function focusAfterVisit(targetSelector) {
    const autofocusEl = document.querySelector('[autofocus]');
    if (autofocusEl) {
        // Focus must not scroll: the visit has already set (or kept) the scroll position.
        autofocusEl.focus({ preventScroll: true });
        return;
    }
    const target = targetSelector === 'body'
        ? document.querySelector('main, [role="main"], body')
        : document.querySelector(targetSelector);
    if (!target)
        return;
    if (!target.hasAttribute('tabindex')) {
        target.setAttribute('tabindex', '-1');
    }
    target.focus({ preventScroll: true });
}
function applyVisitScroll(response) {
    if (response.scroll === 'preserve')
        return;
    if ('scrollRestoration' in history) {
        history.scrollRestoration = 'manual';
    }
    window.scrollTo(0, 0);
}
let currentVisitPath = location.pathname + location.search;
function getSavedHistoryScroll() {
    const y = history.state?.scrollY;
    return typeof y === 'number' ? y : undefined;
}
// Record where the user is on the current history entry so Back/Forward can return here.
function persistScrollPosition() {
    const state = history.state;
    if (!state?.beamVisit)
        return;
    if (state.scrollY === window.scrollY)
        return;
    try {
        history.replaceState({ ...state, scrollY: window.scrollY }, '');
    }
    catch {
        // Ignore: replaceState can throw in sandboxed contexts
    }
}
// Re-apply a Back/Forward entry: restore saved list state, else the saved scroll position.
function applyRestoredScroll() {
    const savedY = getSavedHistoryScroll();
    if (restoreScrollState(savedY))
        return;
    if ('scrollRestoration' in history) {
        history.scrollRestoration = 'manual';
    }
    window.scrollTo(0, savedY ?? 0);
}
async function applyVisitResponse(response, targetSelector, restore = false, revalidate = false) {
    if (response.redirect) {
        hardNavigate(response.redirect);
        return 'hard-navigate';
    }
    if (response.reload || !response.documentHtml) {
        hardNavigate(response.finalUrl || response.url);
        return 'hard-navigate';
    }
    const doc = new DOMParser().parseFromString(response.documentHtml, 'text/html');
    if (response.assetSignature) {
        try {
            await ensureVisitAssets(doc);
        }
        catch {
            hardNavigate(response.finalUrl || response.url);
            return 'hard-navigate';
        }
        const currentAssetKeys = new Set(extractRuntimeHeadAssets(document.head).map(createRuntimeHeadAssetKey));
        const missingAsset = extractRuntimeHeadAssets(doc.head).find((asset) => !currentAssetKeys.has(createRuntimeHeadAssetKey(asset)));
        if (missingAsset) {
            hardNavigate(response.finalUrl || response.url);
            return 'hard-navigate';
        }
    }
    const source = targetSelector === 'body' ? doc.body : doc.querySelector(targetSelector);
    const target = targetSelector === 'body' ? document.body : $(targetSelector);
    if (!source || !target) {
        hardNavigate(response.finalUrl || response.url);
        return 'hard-navigate';
    }
    // Revalidating a page already shown from the visit cache: the reader may have scrolled
    // or focused something since, so keep where they are instead of starting over.
    // If the preview's restored scroll is still waiting for its frame, that is where they are.
    const viewport = revalidate ? { x: window.scrollX, y: pendingRestoreScrollY ?? window.scrollY } : null;
    if (targetSelector === 'body')
        dismissOverlaysForVisit();
    document.title = response.title ?? doc.title ?? document.title;
    syncManagedHead(doc);
    swap(target, source.innerHTML, 'replace');
    updateNavigation();
    if (viewport) {
        // A Back/Forward response carries only the first page of a load-more list: put the
        // pages the preview restored back again, quietly, where the reader is now.
        if (!(restore && restoreScrollState(viewport.y, true))) {
            window.scrollTo(viewport.x, viewport.y);
        }
    }
    else if (restore) {
        applyRestoredScroll();
    }
    else {
        // A fresh visit starts from the server-rendered list, not a stale saved one: clear the
        // saved list of the page being visited (not the one being left, still in the address bar)
        clearSentinelScrollState(response.finalUrl || response.url);
        applyVisitScroll(response);
    }
    if (!viewport)
        focusAfterVisit(targetSelector);
    return 'applied';
}
function commitVisitHistory(url, mode, target, replace, keepScroll = false) {
    const state = { beamVisit: true, url, mode, target };
    if (keepScroll) {
        const scrollY = getSavedHistoryScroll();
        if (scrollY !== undefined)
            state.scrollY = scrollY;
    }
    if (replace) {
        history.replaceState(state, '', url);
    }
    else {
        history.pushState(state, '', url);
    }
    currentVisitPath = location.pathname + location.search;
}
async function prefetchVisit(link) {
    if (!isBeamVisitLink(link) || !isLocalHttpLink(link))
        return;
    const mode = getVisitMode(link);
    const target = getVisitTargetSelector(link);
    const key = getVisitCacheKey(link.href, mode, target);
    const cached = visitCache.get(key);
    if ((cached && cached.expires > Date.now()) || visitPreloading.has(key) || visitPreloading.size >= VISIT_PRELOAD_LIMIT)
        return;
    visitPreloading.add(key);
    const inflight = api.visit(link.href, { mode, target, replace: link.hasAttribute('beam-replace') })
        .then((response) => {
        visitCache.set(key, { response, expires: Date.now() + VISIT_CACHE_TTL });
        return response;
    }, () => null); // Intentionally swallow prefetch failures.
    visitPreloadResponses.set(key, inflight);
    try {
        await inflight;
    }
    finally {
        visitPreloading.delete(key);
        visitPreloadResponses.delete(key);
    }
}
async function performVisit(url, options) {
    const requestId = ++activeVisitRequestId;
    // Leaving a page via a normal visit: remember where the user was
    if (!options.restore)
        persistScrollPosition();
    const visitDetail = {
        url,
        mode: options.mode,
        target: options.target,
        replace: options.replace,
        preview: options.preview,
    };
    const cacheKey = getVisitCacheKey(url, options.mode, options.target);
    const cached = visitCache.get(cacheKey);
    let historyCommitted = false;
    let visitLoadingSettled = false;
    setVisitLoading(true);
    dispatchVisitEvent('beam:before-visit', visitDetail);
    // Leaving the page: an open modal or drawer belongs to it, so close it now rather than
    // leaving it over the page while the next one loads.
    if (options.target === 'body')
        dismissOverlaysForVisit();
    try {
        if (options.preview && cached && cached.expires > Date.now()) {
            if (await applyVisitResponse(cached.response, options.target, options.restore) === 'applied') {
                commitVisitHistory(cached.response.finalUrl || url, options.mode, options.target, options.replace, options.restore);
                historyCommitted = true;
                // The page is on screen now (from the visit cache); beam:after-visit waits for the fresh copy.
                dispatchVisitEvent('beam:visit-applied', { ...visitDetail, finalUrl: cached.response.finalUrl || url, cached: true });
            }
        }
        // A click on a link that is still preloading waits for that same response instead of
        // asking for the page twice. The preload is a fresh, live response too.
        const preloading = visitPreloadResponses.get(cacheKey);
        const response = (preloading ? await preloading : null) ?? await api.visit(url, {
            mode: options.mode,
            target: options.target,
            replace: options.replace,
        });
        if (requestId !== activeVisitRequestId)
            return;
        visitCache.set(cacheKey, { response, expires: Date.now() + VISIT_CACHE_TTL });
        const revalidate = historyCommitted && (response.finalUrl || url) === location.href;
        if (await applyVisitResponse(response, options.target, options.restore, revalidate) !== 'applied')
            return;
        commitVisitHistory(response.finalUrl || url, options.mode, options.target, historyCommitted || options.replace, options.restore);
        dispatchVisitEvent('beam:visit-applied', { ...visitDetail, finalUrl: response.finalUrl || url, cached: false });
        setVisitLoading(false);
        visitLoadingSettled = true;
        dispatchVisitEvent('beam:after-visit', {
            ...visitDetail,
            finalUrl: response.finalUrl || url,
            status: response.status,
            response,
        });
    }
    catch (err) {
        if (requestId !== activeVisitRequestId)
            return;
        console.error('Beam visit failed, falling back to hard navigation:', err);
        dispatchVisitEvent('beam:visit-error', { ...visitDetail, error: err });
        hardNavigate(url);
    }
    finally {
        if (!visitLoadingSettled) {
            setVisitLoading(false);
        }
    }
}
// Mark the page the user landed on as a Beam entry so Back to it is handled
// by the visit path instead of being ignored.
if (history.state == null) {
    try {
        history.replaceState({ beamVisit: true, url: location.href, mode: 'visit', target: 'body' }, '', location.href);
    }
    catch {
        // Ignore: replaceState can throw in sandboxed contexts
    }
}
// Remember scroll position on the current entry (debounced) for Back/Forward.
let scrollPersistTimer = null;
window.addEventListener('scroll', () => {
    if (scrollPersistTimer)
        clearTimeout(scrollPersistTimer);
    scrollPersistTimer = setTimeout(() => {
        scrollPersistTimer = null;
        persistScrollPosition();
    }, 100);
}, { passive: true });
// A popstate that only changes the hash is not a visit (see currentVisitPath).
window.addEventListener('popstate', (e) => {
    const path = location.pathname + location.search;
    const samePath = path === currentVisitPath;
    currentVisitPath = path;
    if (e.state?.beamVisit) {
        if (samePath)
            return;
        performVisit(location.href, {
            mode: e.state.mode || 'visit',
            target: e.state.target || 'body',
            replace: true,
            preview: true,
            restore: true,
        }).catch((err) => {
            console.error('Beam popstate visit failed:', err);
            hardNavigate(location.href);
        });
        return;
    }
    if (e.state?.beamAction || e.state?.beam) {
        location.reload();
    }
});
document.addEventListener('click', async (e) => {
    const target = e.target;
    if (!target?.closest)
        return;
    const link = target.closest('a[href]');
    if (!link)
        return;
    if (!isBeamVisitLink(link))
        return;
    if (!isLocalHttpLink(link))
        return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0)
        return;
    if (link.target === '_blank' || link.hasAttribute('download'))
        return;
    if (!checkConfirm(link))
        return;
    e.preventDefault();
    link.classList.add('beam-active');
    try {
        await performVisit(link.href, {
            mode: getVisitMode(link),
            target: getVisitTargetSelector(link),
            replace: link.hasAttribute('beam-replace'),
            preview: true,
        });
    }
    finally {
        link.classList.remove('beam-active');
    }
});
let visitPreloadIntent = null;
document.addEventListener('mouseenter', (e) => {
    const target = e.target;
    if (!target?.closest)
        return;
    const link = target.closest('a[href]');
    if (!link || visitPreloadIntent?.link === link)
        return;
    if (visitPreloadIntent)
        clearTimeout(visitPreloadIntent.timer);
    visitPreloadIntent = {
        link,
        timer: setTimeout(() => {
            visitPreloadIntent = null;
            void prefetchVisit(link);
        }, VISIT_PRELOAD_INTENT_MS),
    };
}, true);
document.addEventListener('mouseleave', (e) => {
    const link = e.target?.closest?.('a[href]');
    if (link && visitPreloadIntent?.link === link && !link.contains(e.relatedTarget)) {
        clearTimeout(visitPreloadIntent.timer);
        visitPreloadIntent = null;
    }
}, true);
// A press is a click, not a hover: never preload the page it is already opening.
document.addEventListener('pointerdown', () => {
    if (visitPreloadIntent)
        clearTimeout(visitPreloadIntent.timer);
    visitPreloadIntent = null;
}, true);
document.addEventListener('touchstart', (e) => {
    const target = e.target;
    if (!target?.closest)
        return;
    const link = target.closest('a[href]');
    if (link) {
        void prefetchVisit(link);
    }
}, { passive: true });
const SCROLL_STATE_KEY_PREFIX = 'beam_scroll_';
const SCROLL_STATE_TTL = 5 * 60 * 1000; // 5 minutes
// `path` defaults to the page on screen; a visit names the page it is applying, because
// history moves to the new address only after the new page is in place.
function getScrollStateKey(action, path = location.pathname + location.search) {
    return SCROLL_STATE_KEY_PREFIX + path + '_' + action;
}
function saveScrollState(targetSelector, action) {
    const target = $(targetSelector);
    if (!target)
        return;
    const state = {
        html: target.innerHTML,
        scrollY: window.scrollY,
        timestamp: Date.now(),
    };
    try {
        sessionStorage.setItem(getScrollStateKey(action), JSON.stringify(state));
    }
    catch (e) {
        // sessionStorage might be full or disabled
        console.warn('[beam] Could not save scroll state:', e);
    }
}
function clearSentinelScrollState(url) {
    const sentinel = document.querySelector('[beam-infinite], [beam-load-more]');
    const action = sentinel?.getAttribute('beam-action');
    if (!action)
        return;
    const { pathname, search } = new URL(url, location.href);
    try {
        sessionStorage.removeItem(getScrollStateKey(action, pathname + search));
    }
    catch {
        // sessionStorage might be disabled
    }
}
// The scroll position a list restore will apply on its next frame, until it does.
let pendingRestoreScrollY = null;
function restoreScrollState(scrollYOverride, quiet = false) {
    // Find infinite scroll or load more container
    const sentinel = document.querySelector('[beam-infinite], [beam-load-more]');
    if (!sentinel)
        return false;
    const action = sentinel.getAttribute('beam-action');
    const targetSelector = sentinel.getAttribute('beam-target');
    if (!action || !targetSelector)
        return false;
    const key = getScrollStateKey(action);
    const stored = sessionStorage.getItem(key);
    if (!stored)
        return false;
    try {
        const state = JSON.parse(stored);
        // Check if state is expired
        if (Date.now() - state.timestamp > SCROLL_STATE_TTL) {
            sessionStorage.removeItem(key);
            return false;
        }
        const target = $(targetSelector);
        if (!target)
            return false;
        // Disable browser's automatic scroll restoration
        if ('scrollRestoration' in history) {
            history.scrollRestoration = 'manual';
        }
        // Capture fresh server-rendered content before replacing
        const freshHtml = target.innerHTML;
        const freshContainer = document.createElement('div');
        freshContainer.innerHTML = freshHtml;
        // Hide content before restoring to prevent jump (not when quietly re-applying the
        // same pages over a revalidated response: the reader is already looking at them)
        if (!quiet) {
            target.style.opacity = '0';
            target.style.transition = 'opacity 0.15s ease-out';
        }
        // Restore cached content (has all pages)
        target.innerHTML = state.html;
        // Apply fresh server data over cached data (server takes precedence)
        // Match elements by beam-item-id attribute
        freshContainer.querySelectorAll('[beam-item-id]').forEach((freshEl) => {
            const itemId = freshEl.getAttribute('beam-item-id');
            if (!itemId)
                return;
            const cachedEl = target.querySelector(`[beam-item-id="${escapeCss(itemId)}"]`);
            if (cachedEl) {
                applyHtml(cachedEl, freshEl.outerHTML, { style: 'outerHTML' });
            }
        });
        // Also match by id attribute as fallback
        freshContainer.querySelectorAll('[id]').forEach((freshEl) => {
            const cachedEl = target.querySelector(`#${freshEl.id}`);
            if (cachedEl && !freshEl.hasAttribute('beam-item-id')) {
                applyHtml(cachedEl, freshEl.outerHTML, { style: 'outerHTML' });
            }
        });
        // Restore scroll position and fade in
        const restoreY = scrollYOverride ?? state.scrollY;
        pendingRestoreScrollY = restoreY;
        requestAnimationFrame(() => {
            if (pendingRestoreScrollY === restoreY)
                pendingRestoreScrollY = null;
            window.scrollTo(0, restoreY);
            requestAnimationFrame(() => {
                target.style.opacity = '1';
            });
        });
        // Observe the sentinels in restored content. The saved HTML was captured from the live
        // page, so its sentinel already carries beam-observed while this element is unobserved.
        target.querySelectorAll('[beam-infinite]').forEach((el) => {
            el.setAttribute('beam-observed', '');
            infiniteObserver.observe(el);
        });
        // Don't clear state here - it persists until refresh or new content is loaded
        // State is cleared in tryRestoreScrollState() when navType is not 'back_forward'
        return true;
    }
    catch (e) {
        console.warn('[beam] Could not restore scroll state:', e);
        sessionStorage.removeItem(key);
        return false;
    }
}
// Save scroll position when navigating away (for back button restoration)
window.addEventListener('pagehide', () => {
    // Find any infinite scroll or load more element to get the target and action
    const sentinel = document.querySelector('[beam-infinite], [beam-load-more]');
    if (!sentinel)
        return;
    const action = sentinel.getAttribute('beam-action');
    const targetSelector = sentinel.getAttribute('beam-target');
    if (!action || !targetSelector)
        return;
    // Update the saved state with current scroll position
    const key = getScrollStateKey(action);
    const stored = sessionStorage.getItem(key);
    if (!stored)
        return;
    try {
        const state = JSON.parse(stored);
        state.scrollY = window.scrollY;
        state.timestamp = Date.now();
        sessionStorage.setItem(key, JSON.stringify(state));
    }
    catch (e) {
        // Ignore errors
    }
});
// Track the target selector for saving state
let infiniteScrollTarget = null;
const infiniteObserver = new IntersectionObserver(async (entries) => {
    for (const entry of entries) {
        if (!entry.isIntersecting)
            continue;
        const sentinel = entry.target;
        if (sentinel.hasAttribute('beam-loading'))
            continue;
        const action = sentinel.getAttribute('beam-action');
        const targetSelector = sentinel.getAttribute('beam-target');
        const swapMode = sentinel.getAttribute('beam-swap') || 'append';
        if (!action || !targetSelector)
            continue;
        // Track target for state saving
        infiniteScrollTarget = targetSelector;
        // Check confirmation
        if (!checkConfirm(sentinel))
            continue;
        const params = getParams(sentinel);
        sentinel.setAttribute('beam-loading', '');
        sentinel.classList.add('loading');
        setLoading(sentinel, true, action, params);
        try {
            const stream = await api.call(action, params);
            const reader = stream.getReader();
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done)
                        break;
                    if (value.html) {
                        const target = $(targetSelector);
                        if (target) {
                            const htmlStr = Array.isArray(value.html) ? value.html.join('') : value.html;
                            swap(target, htmlStr, swapMode, sentinel);
                        }
                        requestAnimationFrame(() => { saveScrollState(targetSelector, action); });
                    }
                    if (value.script)
                        executeScript(value.script);
                }
            }
            finally {
                reader.releaseLock();
            }
        }
        catch (err) {
            console.error('Infinite scroll error:', err);
            sentinel.removeAttribute('beam-loading');
            sentinel.classList.remove('loading');
            sentinel.classList.add('error');
        }
        finally {
            setLoading(sentinel, false, action, params);
        }
    }
}, { rootMargin: '200px' });
// Observe sentinels (now and future)
new MutationObserver(() => {
    document.querySelectorAll('[beam-infinite]:not([beam-observed])').forEach((el) => {
        el.setAttribute('beam-observed', '');
        infiniteObserver.observe(el);
    });
}).observe(document.body, { childList: true, subtree: true });
document.querySelectorAll('[beam-infinite]').forEach((el) => {
    el.setAttribute('beam-observed', '');
    infiniteObserver.observe(el);
});
// ============ LOAD MORE (Click-based) ============
// Usage: <button beam-load-more beam-action="loadMore" beam-params='{"page":2}' beam-target="#list">Load More</button>
document.addEventListener('click', async (e) => {
    const target = e.target;
    if (!target?.closest)
        return;
    const trigger = target.closest('[beam-load-more]');
    if (!trigger)
        return;
    e.preventDefault();
    if (trigger.hasAttribute('beam-loading'))
        return;
    const action = trigger.getAttribute('beam-action');
    const targetSelector = trigger.getAttribute('beam-target');
    const swapMode = trigger.getAttribute('beam-swap') || 'append';
    if (!action || !targetSelector)
        return;
    // Check confirmation
    if (!checkConfirm(trigger))
        return;
    const params = getParams(trigger);
    trigger.setAttribute('beam-loading', '');
    trigger.classList.add('loading');
    setLoading(trigger, true, action, params);
    try {
        const stream = await api.call(action, params);
        const reader = stream.getReader();
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done)
                    break;
                if (value.html) {
                    const targetEl = $(targetSelector);
                    if (targetEl) {
                        const htmlStr = Array.isArray(value.html) ? value.html.join('') : value.html;
                        swap(targetEl, htmlStr, swapMode, trigger);
                    }
                    requestAnimationFrame(() => { saveScrollState(targetSelector, action); });
                }
                if (value.script)
                    executeScript(value.script);
            }
        }
        finally {
            reader.releaseLock();
        }
        handleHistory(trigger);
    }
    catch (err) {
        if (pageLeaving)
            return;
        console.error('Load more error:', err);
        trigger.removeAttribute('beam-loading');
        trigger.classList.remove('loading');
        trigger.classList.add('error');
        showToast('Failed to load more. Please try again.', 'error');
    }
    finally {
        setLoading(trigger, false, action, params);
    }
});
// Restore scroll state on page load (for back navigation only, not refresh)
function tryRestoreScrollState() {
    // Only restore on back/forward navigation, not on refresh or direct navigation
    const navEntry = performance.getEntriesByType('navigation')[0];
    const navType = navEntry?.type;
    // 'back_forward' = back/forward button, 'reload' = refresh, 'navigate' = direct navigation
    if (navType !== 'back_forward') {
        // Clear scroll state on refresh or direct navigation
        clearScrollState();
        // Disable browser's automatic scroll restoration and scroll to top
        if ('scrollRestoration' in history) {
            history.scrollRestoration = 'manual';
        }
        window.scrollTo(0, 0);
        return;
    }
    if (document.querySelector('[beam-infinite], [beam-load-more]')) {
        restoreScrollState();
    }
}
// Restore scroll state when DOM is ready
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', tryRestoreScrollState);
}
else {
    tryRestoreScrollState();
}
const cache = new Map();
const preloading = new Set();
function getCacheKey(action, params) {
    return `${action}:${JSON.stringify(params)}`;
}
function parseCacheDuration(duration) {
    const match = duration.match(/^(\d+)(s|m|h)?$/);
    if (!match)
        return 0;
    const value = parseInt(match[1], 10);
    const unit = match[2] || 's';
    switch (unit) {
        case 'm':
            return value * 60 * 1000;
        case 'h':
            return value * 60 * 60 * 1000;
        default:
            return value * 1000;
    }
}
async function collectStream(stream) {
    const reader = stream.getReader();
    const responses = [];
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            responses.push(value);
        }
    }
    finally {
        reader.releaseLock();
    }
    return responses;
}
function arrayAsStream(responses) {
    return new ReadableStream({
        start(controller) {
            for (const r of responses)
                controller.enqueue(r);
            controller.close();
        },
    });
}
async function fetchWithCache(action, params, cacheDuration) {
    const key = getCacheKey(action, params);
    const cached = cache.get(key);
    if (cached && cached.expires > Date.now()) {
        return arrayAsStream(cached.responses);
    }
    const stream = await api.call(action, params);
    const responses = await collectStream(stream);
    if (cacheDuration) {
        const duration = parseCacheDuration(cacheDuration);
        if (duration > 0) {
            cache.set(key, { responses, expires: Date.now() + duration });
        }
    }
    return arrayAsStream(responses);
}
async function preload(el) {
    const action = el.getAttribute('beam-action');
    if (!action)
        return;
    const params = getParams(el);
    const key = getCacheKey(action, params);
    if (cache.has(key) || preloading.has(key))
        return;
    preloading.add(key);
    try {
        const stream = await api.call(action, params);
        const responses = await collectStream(stream);
        cache.set(key, { responses, expires: Date.now() + 30000 });
    }
    catch {
        // Silently fail preload
    }
    finally {
        preloading.delete(key);
    }
}
// Preload on hover
document.addEventListener('mouseenter', (e) => {
    const target = e.target;
    if (!target?.closest)
        return;
    const el = target.closest('[beam-preload][beam-action]');
    if (el) {
        preload(el);
    }
}, true);
// Preload on touchstart for mobile
document.addEventListener('touchstart', (e) => {
    const target = e.target;
    if (!target?.closest)
        return;
    const el = target.closest('[beam-preload][beam-action]');
    if (el) {
        preload(el);
    }
}, { passive: true });
// Clear cache utility
function clearCache(action) {
    if (action) {
        for (const key of cache.keys()) {
            if (key.startsWith(action + ':')) {
                cache.delete(key);
            }
        }
    }
    else {
        cache.clear();
        visitCache.clear();
    }
}
// ============ PROGRESSIVE ENHANCEMENT ============
// Links with href fallback to full page navigation if JS fails
// Usage: <a href="/products/1" beam-action="getProduct" beam-target="#main">View</a>
document.addEventListener('click', async (e) => {
    const target = e.target;
    if (!target?.closest)
        return;
    const link = target.closest('a[beam-action][href]:not([beam-instant])');
    if (!link)
        return;
    // Let normal navigation happen if:
    // - Meta/Ctrl key held (new tab)
    // - Middle click
    // - Link has target="_blank"
    if (e.metaKey || e.ctrlKey || e.button !== 0 || link.target === '_blank')
        return;
    e.preventDefault();
    // Check confirmation
    if (!checkConfirm(link))
        return;
    const action = link.getAttribute('beam-action');
    if (!action)
        return;
    const params = getParams(link);
    const cacheDuration = link.getAttribute('beam-cache');
    // Use cached result if available
    const key = getCacheKey(action, params);
    const cached = cache.get(key);
    const targetSelector = link.getAttribute('beam-target');
    const swapMode = link.getAttribute('beam-swap') || 'replace';
    // Show placeholder
    const placeholder = showPlaceholder(link);
    setLoading(link, true, action, params);
    try {
        const stream = cached && cached.expires > Date.now()
            ? arrayAsStream(cached.responses)
            : await fetchWithCache(action, params, cacheDuration || undefined);
        const reader = stream.getReader();
        let redirected = false;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done)
                    break;
                if (applyResponse(value, targetSelector, swapMode, link)) {
                    redirected = true;
                    break;
                }
            }
        }
        finally {
            reader.releaseLock();
        }
        if (!redirected) {
            handleHistory(link);
            updateNavigation();
        }
    }
    catch (err) {
        placeholder.restore();
        // Fallback to normal navigation on error
        console.error('Beam link error, falling back to navigation:', err);
        location.href = link.href;
    }
    finally {
        setLoading(link, false, action, params);
    }
}, true);
// ============ FORM HANDLING ============
// Pure RPC forms - no traditional POST
// Usage: <form beam-action="createProduct" beam-target="#result">
document.addEventListener('submit', async (e) => {
    const target = e.target;
    if (!target?.closest)
        return;
    const form = target.closest('form[beam-action]');
    if (!form)
        return;
    e.preventDefault();
    // Check confirmation
    if (!checkConfirm(form))
        return;
    const action = form.getAttribute('beam-action');
    if (!action)
        return;
    const data = Object.fromEntries(new FormData(form));
    const targetSelector = form.getAttribute('beam-target');
    const swapMode = form.getAttribute('beam-swap') || 'replace';
    // Show placeholder
    const placeholder = showPlaceholder(form);
    setLoading(form, true, action, data);
    try {
        const stream = await api.call(action, data);
        const reader = stream.getReader();
        let redirected = false;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done)
                    break;
                if (applyResponse(value, targetSelector, swapMode)) {
                    redirected = true;
                    break;
                }
            }
        }
        finally {
            reader.releaseLock();
        }
        if (!redirected) {
            if (form.hasAttribute('beam-reset'))
                form.reset();
            if (form.hasAttribute('beam-close'))
                closeModal();
            handleHistory(form);
        }
    }
    catch (err) {
        if (pageLeaving)
            return;
        placeholder.restore();
        console.error('Beam form error:', err);
        showToast('Something went wrong. Please try again.', 'error');
    }
    finally {
        setLoading(form, false, action, data);
    }
});
// ============ REAL-TIME VALIDATION ============
// Usage: <input name="email" beam-validate="#email-errors" beam-watch="input" beam-debounce="300">
function setupValidation(el) {
    const event = el.getAttribute('beam-watch') || 'change';
    const debounce = parseInt(el.getAttribute('beam-debounce') || '300', 10);
    const targetSelector = el.getAttribute('beam-validate');
    let timeout;
    el.addEventListener(event, () => {
        clearTimeout(timeout);
        timeout = setTimeout(async () => {
            const form = el.closest('form');
            if (!form)
                return;
            const action = form.getAttribute('beam-action');
            if (!action)
                return;
            const fieldName = el.getAttribute('name');
            if (!fieldName)
                return;
            const formData = Object.fromEntries(new FormData(form));
            const data = { ...formData, _validate: fieldName };
            try {
                const stream = await api.call(action, data);
                const reader = stream.getReader();
                try {
                    while (true) {
                        const { done, value } = await reader.read();
                        if (done)
                            break;
                        if (value.html) {
                            const target = $(targetSelector);
                            if (target) {
                                const htmlStr = Array.isArray(value.html) ? value.html[0] : value.html;
                                if (htmlStr)
                                    swap(target, htmlStr, 'replace');
                            }
                        }
                        if (value.script)
                            executeScript(value.script);
                    }
                }
                finally {
                    reader.releaseLock();
                }
            }
            catch (err) {
                console.error('Validation error:', err);
            }
        }, debounce);
    });
}
// Observe validation elements (current and future)
const validationObserver = new MutationObserver(() => {
    document.querySelectorAll('[beam-validate]:not([beam-validation-observed])').forEach((el) => {
        el.setAttribute('beam-validation-observed', '');
        setupValidation(el);
    });
});
validationObserver.observe(document.body, { childList: true, subtree: true });
// Initialize existing validation elements
document.querySelectorAll('[beam-validate]').forEach((el) => {
    el.setAttribute('beam-validation-observed', '');
    setupValidation(el);
});
// ============ INPUT WATCHERS ============
// Usage: <input name="q" beam-action="search" beam-target="#results" beam-watch="input" beam-debounce="300">
// Usage: <input type="range" beam-action="update" beam-watch="input" beam-throttle="100">
// Usage: <input beam-watch="input" beam-watch-if="value.length >= 3">
// Handles standalone inputs with beam-action + beam-watch (not using beam-validate)
function isInputElement(el) {
    return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT';
}
function getInputValue(el) {
    if (el.tagName === 'INPUT') {
        const input = el;
        if (input.type === 'checkbox')
            return input.checked;
        if (input.type === 'radio')
            return input.checked ? input.value : '';
        return input.value;
    }
    if (el.tagName === 'TEXTAREA')
        return el.value;
    if (el.tagName === 'SELECT')
        return el.value;
    return '';
}
// Cast value based on beam-cast attribute
function castValue(value, castType) {
    if (!castType || typeof value !== 'string')
        return value;
    switch (castType) {
        case 'number':
            const num = parseFloat(value);
            return isNaN(num) ? 0 : num;
        case 'integer':
            const int = parseInt(value, 10);
            return isNaN(int) ? 0 : int;
        case 'boolean':
            return value === 'true' || value === '1' || value === 'yes';
        case 'trim':
            return value.trim();
        default:
            return value;
    }
}
// Check if condition is met for beam-watch-if
function checkWatchCondition(el, value) {
    const condition = el.getAttribute('beam-watch-if');
    if (!condition)
        return true;
    try {
        // Evaluate with element properties in scope, but keep the watched value authoritative.
        const fn = new Function('__beamValue', `with(this) { const value = __beamValue; return ${condition} }`);
        return Boolean(fn.call(el, value));
    }
    catch (e) {
        console.warn('[beam] Invalid beam-watch-if condition:', condition, e);
        return true;
    }
}
// Create throttle function
function createThrottle(fn, limit) {
    let lastRun = 0;
    let timeout = null;
    return () => {
        const now = Date.now();
        const timeSinceLastRun = now - lastRun;
        if (timeSinceLastRun >= limit) {
            lastRun = now;
            fn();
        }
        else if (!timeout) {
            // Schedule to run after remaining time
            timeout = setTimeout(() => {
                lastRun = Date.now();
                timeout = null;
                fn();
            }, limit - timeSinceLastRun);
        }
    };
}
function setupInputWatcher(el) {
    if (!isInputElement(el))
        return;
    const htmlEl = el;
    const event = htmlEl.getAttribute('beam-watch') || 'change';
    const debounceMs = htmlEl.getAttribute('beam-debounce');
    const throttleMs = htmlEl.getAttribute('beam-throttle');
    const action = htmlEl.getAttribute('beam-action');
    const targetSelector = htmlEl.getAttribute('beam-target');
    const swapMode = htmlEl.getAttribute('beam-swap') || 'replace';
    const castType = htmlEl.getAttribute('beam-cast');
    const loadingClass = htmlEl.getAttribute('beam-loading-class');
    if (!action)
        return;
    let debounceTimeout;
    const executeAction = async (eventType) => {
        const name = htmlEl.getAttribute('name');
        let value = getInputValue(el);
        // Apply type casting
        value = castValue(value, castType);
        // Check conditional trigger
        if (!checkWatchCondition(htmlEl, value))
            return;
        const params = getParams(htmlEl);
        // Add the input's value to params
        if (name) {
            params[name] = value;
        }
        // Handle checkboxes specially - they might be part of a group
        if (el.tagName === 'INPUT' && el.type === 'checkbox') {
            const form = el.closest('form');
            if (form && name) {
                const checkboxes = form.querySelectorAll(`input[type="checkbox"][name="${name}"]`);
                if (checkboxes.length > 1) {
                    const values = Array.from(checkboxes).filter(cb => cb.checked).map(cb => cb.value);
                    params[name] = values;
                }
            }
        }
        // Add loading class if specified
        if (loadingClass)
            htmlEl.classList.add(loadingClass);
        // Mark touched
        htmlEl.setAttribute('beam-touched', '');
        try {
            const stream = await api.call(action, params);
            const reader = stream.getReader();
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done)
                        break;
                    applyResponse(value, targetSelector, swapMode, htmlEl);
                }
            }
            finally {
                reader.releaseLock();
            }
        }
        catch (err) {
            console.error('Input watcher error:', err);
        }
        finally {
            if (loadingClass)
                htmlEl.classList.remove(loadingClass);
        }
    };
    // Create the appropriate handler based on throttle vs debounce
    let handler;
    if (throttleMs) {
        // Use throttle mode
        const throttle = parseInt(throttleMs, 10);
        const throttledFn = createThrottle(() => executeAction('input'), throttle);
        handler = (e) => {
            throttledFn();
        };
    }
    else {
        // Use debounce mode (default)
        const debounce = parseInt(debounceMs || '300', 10);
        handler = (e) => {
            clearTimeout(debounceTimeout);
            const eventType = e.type;
            debounceTimeout = setTimeout(() => executeAction(eventType), debounce);
        };
    }
    // Support multiple events (comma-separated)
    const events = event.split(',').map(e => e.trim());
    events.forEach(evt => {
        htmlEl.addEventListener(evt, handler);
    });
}
// Observe input watcher elements (current and future)
const inputWatcherObserver = new MutationObserver(() => {
    // Select inputs with beam-action + beam-watch but NOT beam-validate (which has its own handler)
    document.querySelectorAll('[beam-action][beam-watch]:not([beam-validate]):not([beam-input-observed])').forEach((el) => {
        if (!isInputElement(el))
            return;
        el.setAttribute('beam-input-observed', '');
        setupInputWatcher(el);
    });
});
inputWatcherObserver.observe(document.body, { childList: true, subtree: true });
// Initialize existing input watcher elements
document.querySelectorAll('[beam-action][beam-watch]:not([beam-validate])').forEach((el) => {
    if (!isInputElement(el))
        return;
    el.setAttribute('beam-input-observed', '');
    setupInputWatcher(el);
});
// ============ DEFERRED LOADING ============
// Usage: <div beam-defer beam-action="loadComments" beam-target="#comments">Loading...</div>
const deferObserver = new IntersectionObserver(async (entries) => {
    for (const entry of entries) {
        if (!entry.isIntersecting)
            continue;
        const el = entry.target;
        if (el.hasAttribute('beam-defer-loaded'))
            continue;
        el.setAttribute('beam-defer-loaded', '');
        deferObserver.unobserve(el);
        const action = el.getAttribute('beam-action');
        if (!action)
            continue;
        const params = getParams(el);
        const targetSelector = el.getAttribute('beam-target');
        const swapMode = el.getAttribute('beam-swap') || 'replace';
        setLoading(el, true, action, params);
        try {
            const stream = await api.call(action, params);
            const reader = stream.getReader();
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done)
                        break;
                    if (value.html) {
                        const target = targetSelector ? $(targetSelector) : el;
                        if (target) {
                            const htmlStr = Array.isArray(value.html) ? value.html[0] : value.html;
                            if (htmlStr)
                                swap(target, htmlStr, swapMode);
                        }
                    }
                    if (value.script)
                        executeScript(value.script);
                }
            }
            finally {
                reader.releaseLock();
            }
        }
        catch (err) {
            console.error('Defer error:', err);
        }
        finally {
            setLoading(el, false, action, params);
        }
    }
}, { rootMargin: '100px' });
// Observe defer elements (current and future)
const deferMutationObserver = new MutationObserver(() => {
    document.querySelectorAll('[beam-defer]:not([beam-defer-observed])').forEach((el) => {
        el.setAttribute('beam-defer-observed', '');
        deferObserver.observe(el);
    });
});
deferMutationObserver.observe(document.body, { childList: true, subtree: true });
// Initialize existing defer elements
document.querySelectorAll('[beam-defer]').forEach((el) => {
    el.setAttribute('beam-defer-observed', '');
    deferObserver.observe(el);
});
const pollingElements = new Map();
function startPolling(el) {
    if (pollingElements.has(el) || !el.hasAttribute('beam-poll') || !el.getAttribute('beam-action'))
        return;
    const state = {};
    pollingElements.set(el, state);
    const active = () => pollingElements.get(el) === state && document.body.contains(el) && el.hasAttribute('beam-poll');
    const interval = () => {
        const value = Number(el.getAttribute('beam-interval') || '5000');
        return Number.isFinite(value) && value > 0 ? value : 5000;
    };
    const poll = async () => {
        if (!active()) {
            if (pollingElements.get(el) === state)
                stopPolling(el);
            return;
        }
        try {
            if (!isOnline)
                return;
            const action = el.getAttribute('beam-action');
            if (!action) {
                stopPolling(el);
                return;
            }
            const stream = await api.call(action, getParams(el));
            const reader = stream.getReader();
            state.reader = reader;
            try {
                while (active()) {
                    const { done, value } = await reader.read();
                    if (done || !active())
                        break;
                    const target = el.getAttribute('beam-target');
                    const mode = el.getAttribute('beam-swap') || 'replace';
                    // Preserve the poller's element fallback when it has no selector.
                    // Every other response field uses the same path as a normal action.
                    if (!target && !value.target && value.html) {
                        swap(el, Array.isArray(value.html) ? value.html.join('') : value.html, mode);
                        if (applyResponse({ ...value, html: undefined }, null, mode, el)) {
                            stopPolling(el);
                            break;
                        }
                    }
                    else if (applyResponse(value, target, mode, el)) {
                        stopPolling(el);
                        break;
                    }
                }
            }
            finally {
                if (!active())
                    await reader.cancel().catch(() => { });
                state.reader = undefined;
                reader.releaseLock();
            }
        }
        catch (err) {
            if (active())
                handleActionError({ action: el.getAttribute('beam-action') || undefined, message: err instanceof Error ? err.message : String(err) });
        }
        finally {
            // Schedule after the response stream completes: never overlap calls.
            if (active())
                state.timer = setTimeout(poll, interval());
            else if (pollingElements.get(el) === state)
                stopPolling(el);
        }
    };
    if (el.hasAttribute('beam-poll-delay'))
        state.timer = setTimeout(poll, interval());
    else
        void poll();
}
function stopPolling(el) {
    const state = pollingElements.get(el);
    if (!state)
        return;
    clearTimeout(state.timer);
    pollingElements.delete(el);
    void state.reader?.cancel().catch(() => { });
    if (!el.hasAttribute('beam-poll') || !document.body.contains(el) || !el.getAttribute('beam-action'))
        el.removeAttribute('beam-poll-observed');
}
const pollMutationObserver = new MutationObserver(() => {
    for (const el of pollingElements.keys()) {
        if (!document.body.contains(el) || !el.hasAttribute('beam-poll') || !el.getAttribute('beam-action'))
            stopPolling(el);
    }
    document.querySelectorAll('[beam-poll]:not([beam-poll-observed])').forEach((el) => {
        if (!el.getAttribute('beam-action'))
            return;
        el.setAttribute('beam-poll-observed', '');
        startPolling(el);
    });
});
pollMutationObserver.observe(document.body, {
    childList: true, subtree: true, attributes: true,
    attributeFilter: ['beam-poll', 'beam-action'],
});
document.querySelectorAll('[beam-poll]').forEach((el) => {
    el.setAttribute('beam-poll-observed', '');
    startPolling(el);
});
// ============ HUNGRY AUTO-REFRESH ============
// Usage: <span id="cart-count" beam-hungry>0</span>
// When any RPC response contains an element with id="cart-count", it auto-updates
function processHungryElements(html) {
    const temp = document.createElement('div');
    temp.innerHTML = html;
    // Find hungry elements on the page
    document.querySelectorAll('[beam-hungry]').forEach((hungry) => {
        const selector = getElementIdentitySelector(hungry);
        if (!selector)
            return;
        // Look for matching element in response by beam-id / beam-item-id / id.
        const fresh = temp.querySelector(selector);
        if (fresh) {
            swap(hungry, fresh.innerHTML, 'replace');
        }
    });
}
// ============ DIRTY FORM TRACKING ============
// Usage: <form beam-dirty-track>...</form>
// Usage: <span beam-dirty-indicator="#my-form">*</span> (shows when form is dirty)
// Usage: <form beam-warn-unsaved>...</form> (warns on page leave)
// Store original form data for dirty checking
const formOriginalData = new WeakMap();
const dirtyForms = new Set();
function getFormDataMap(form) {
    const map = new Map();
    const formData = new FormData(form);
    for (const [key, value] of formData.entries()) {
        const existing = map.get(key);
        if (existing) {
            // Handle multiple values (checkboxes, multi-select)
            map.set(key, existing + ',' + String(value));
        }
        else {
            map.set(key, String(value));
        }
    }
    return map;
}
function isFormDirty(form) {
    const original = formOriginalData.get(form);
    if (!original)
        return false;
    const current = getFormDataMap(form);
    // Check if any values changed
    for (const [key, value] of current.entries()) {
        if (original.get(key) !== value)
            return true;
    }
    for (const [key, value] of original.entries()) {
        if (current.get(key) !== value)
            return true;
    }
    return false;
}
function updateDirtyState(form) {
    const isDirty = isFormDirty(form);
    if (isDirty) {
        dirtyForms.add(form);
        form.setAttribute('beam-dirty', '');
    }
    else {
        dirtyForms.delete(form);
        form.removeAttribute('beam-dirty');
    }
    // Update dirty indicators
    updateDirtyIndicators();
}
function updateDirtyIndicators() {
    document.querySelectorAll('[beam-dirty-indicator]').forEach((indicator) => {
        const formSelector = indicator.getAttribute('beam-dirty-indicator');
        if (!formSelector)
            return;
        const form = document.querySelector(formSelector);
        const isDirty = form ? dirtyForms.has(form) : false;
        if (indicator.hasAttribute('beam-dirty-class')) {
            const className = indicator.getAttribute('beam-dirty-class');
            indicator.classList.toggle(className, isDirty);
        }
        else {
            indicator.style.display = isDirty ? '' : 'none';
        }
    });
    // Update show-if-dirty elements
    document.querySelectorAll('[beam-show-if-dirty]').forEach((el) => {
        const formSelector = el.getAttribute('beam-show-if-dirty');
        const form = formSelector
            ? document.querySelector(formSelector)
            : el.closest('form');
        const isDirty = form ? dirtyForms.has(form) : false;
        el.style.display = isDirty ? '' : 'none';
    });
    // Update hide-if-dirty elements
    document.querySelectorAll('[beam-hide-if-dirty]').forEach((el) => {
        const formSelector = el.getAttribute('beam-hide-if-dirty');
        const form = formSelector
            ? document.querySelector(formSelector)
            : el.closest('form');
        const isDirty = form ? dirtyForms.has(form) : false;
        el.style.display = isDirty ? 'none' : '';
    });
}
function setupDirtyTracking(form) {
    // Store original data
    formOriginalData.set(form, getFormDataMap(form));
    // Listen to input events on all form fields
    const checkDirty = () => updateDirtyState(form);
    form.addEventListener('input', checkDirty);
    form.addEventListener('change', checkDirty);
    // Reset dirty state on form submit
    form.addEventListener('submit', () => {
        // After successful submit, update original data
        setTimeout(() => {
            formOriginalData.set(form, getFormDataMap(form));
            updateDirtyState(form);
        }, 100);
    });
    // Handle form reset
    form.addEventListener('reset', () => {
        setTimeout(() => updateDirtyState(form), 0);
    });
}
// Observe dirty-tracked forms
const dirtyFormObserver = new MutationObserver(() => {
    document.querySelectorAll('form[beam-dirty-track]:not([beam-dirty-observed])').forEach((form) => {
        form.setAttribute('beam-dirty-observed', '');
        setupDirtyTracking(form);
    });
});
dirtyFormObserver.observe(document.body, { childList: true, subtree: true });
// Initialize existing dirty-tracked forms
document.querySelectorAll('form[beam-dirty-track]').forEach((form) => {
    form.setAttribute('beam-dirty-observed', '');
    setupDirtyTracking(form);
});
// Initialize dirty indicators (hidden by default)
document.querySelectorAll('[beam-dirty-indicator]:not([beam-dirty-class])').forEach((el) => {
    el.style.display = 'none';
});
document.querySelectorAll('[beam-show-if-dirty]').forEach((el) => {
    el.style.display = 'none';
});
// ============ UNSAVED CHANGES WARNING ============
// Usage: <form beam-warn-unsaved>...</form>
// Usage: <form beam-warn-unsaved="Are you sure? You have unsaved changes.">...</form>
window.addEventListener('beforeunload', (e) => {
    // Check if any form with beam-warn-unsaved is dirty
    const formsWithWarning = document.querySelectorAll('form[beam-warn-unsaved]');
    let hasDirtyForm = false;
    formsWithWarning.forEach((form) => {
        if (dirtyForms.has(form)) {
            hasDirtyForm = true;
        }
    });
    if (hasDirtyForm) {
        e.preventDefault();
        // Modern browsers ignore custom messages, but we need to return something
        e.returnValue = '';
        return '';
    }
});
// ============ FORM REVERT ============
// Usage: <button type="button" beam-revert="#my-form">Revert</button>
// Usage: <button type="button" beam-revert>Revert</button> (inside form)
document.addEventListener('click', (e) => {
    const target = e.target;
    if (!target?.closest)
        return;
    const trigger = target.closest('[beam-revert]');
    if (trigger) {
        e.preventDefault();
        const formSelector = trigger.getAttribute('beam-revert');
        const form = formSelector
            ? document.querySelector(formSelector)
            : trigger.closest('form');
        if (form) {
            const original = formOriginalData.get(form);
            if (original) {
                // Reset each field to its original value
                original.forEach((value, name) => {
                    const fields = form.querySelectorAll(`[name="${name}"]`);
                    fields.forEach((el) => {
                        const field = el;
                        if (field instanceof HTMLInputElement && (field.type === 'checkbox' || field.type === 'radio')) {
                            // For checkboxes/radios, check if their value was in the original
                            const values = value.split(',');
                            field.checked = values.includes(field.value);
                        }
                        else if ('value' in field) {
                            field.value = value;
                        }
                    });
                });
                // Handle fields that weren't in original (new fields) - reset them
                const currentFields = form.querySelectorAll('[name]');
                currentFields.forEach((el) => {
                    const field = el;
                    const name = field.getAttribute('name');
                    if (name && !original.has(name)) {
                        if (field instanceof HTMLInputElement && (field.type === 'checkbox' || field.type === 'radio')) {
                            field.checked = false;
                        }
                        else if ('value' in field) {
                            field.value = '';
                        }
                    }
                });
                // Dispatch input event for any watchers
                form.dispatchEvent(new Event('input', { bubbles: true }));
                updateDirtyState(form);
            }
        }
    }
});
// ============ CONDITIONAL FORM FIELDS ============
// Usage: <input name="other" beam-enable-if="#has-other:checked">
// Usage: <select beam-disable-if="#country[value='']">
// Usage: <div beam-visible-if="#show-details:checked">Details here</div>
function evaluateCondition(condition) {
    // Parse condition: "#selector:pseudo" or "#selector[attr='value']"
    const match = condition.match(/^([^:\[]+)(?::(\w+))?(?:\[([^\]]+)\])?$/);
    if (!match)
        return false;
    const [, selector, pseudo, attrCondition] = match;
    const el = document.querySelector(selector);
    if (!el)
        return false;
    // Check pseudo-class
    if (pseudo === 'checked') {
        return el.checked;
    }
    if (pseudo === 'disabled') {
        return el.disabled;
    }
    if (pseudo === 'empty') {
        return !el.value;
    }
    // Check attribute condition
    if (attrCondition) {
        const attrMatch = attrCondition.match(/(\w+)([=!<>]+)'?([^']*)'?/);
        if (attrMatch) {
            const [, attr, op, expected] = attrMatch;
            const actual = attr === 'value' ? el.value : el.getAttribute(attr);
            switch (op) {
                case '=':
                case '==':
                    return actual === expected;
                case '!=':
                    return actual !== expected;
                case '>':
                    return Number(actual) > Number(expected);
                case '<':
                    return Number(actual) < Number(expected);
                case '>=':
                    return Number(actual) >= Number(expected);
                case '<=':
                    return Number(actual) <= Number(expected);
            }
        }
    }
    // Default: check if element exists and has a truthy value
    if (el instanceof HTMLInputElement) {
        if (el.type === 'checkbox' || el.type === 'radio') {
            return el.checked;
        }
        return Boolean(el.value);
    }
    if (el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) {
        return Boolean(el.value);
    }
    return true;
}
function updateConditionalFields() {
    // Enable-if
    document.querySelectorAll('[beam-enable-if]').forEach((el) => {
        const condition = el.getAttribute('beam-enable-if');
        const shouldEnable = evaluateCondition(condition);
        el.disabled = !shouldEnable;
    });
    // Disable-if
    document.querySelectorAll('[beam-disable-if]').forEach((el) => {
        const condition = el.getAttribute('beam-disable-if');
        const shouldDisable = evaluateCondition(condition);
        el.disabled = shouldDisable;
    });
    // Visible-if (show when condition is true)
    document.querySelectorAll('[beam-visible-if]').forEach((el) => {
        const condition = el.getAttribute('beam-visible-if');
        const shouldShow = evaluateCondition(condition);
        el.style.display = shouldShow ? '' : 'none';
    });
    // Hidden-if (hide when condition is true)
    document.querySelectorAll('[beam-hidden-if]').forEach((el) => {
        const condition = el.getAttribute('beam-hidden-if');
        const shouldHide = evaluateCondition(condition);
        el.style.display = shouldHide ? 'none' : '';
    });
    // Required-if
    document.querySelectorAll('[beam-required-if]').forEach((el) => {
        const condition = el.getAttribute('beam-required-if');
        const shouldRequire = evaluateCondition(condition);
        el.required = shouldRequire;
    });
}
// Listen for input/change events to update conditional fields
document.addEventListener('input', updateConditionalFields);
document.addEventListener('change', updateConditionalFields);
// Initial update
updateConditionalFields();
// Observe for new conditional elements
const conditionalObserver = new MutationObserver(updateConditionalFields);
conditionalObserver.observe(document.body, { childList: true, subtree: true });
// ============ EXPORTS ============
export const beamRuntime = Object.freeze({
    version: BEAM_VERSION,
    capabilities: Object.freeze({
        actionResponseGuard: true,
    }),
});
// Clear scroll state for current page or all pages
// Usage: clearScrollState() - clear all for current URL
//        clearScrollState('loadMore') - clear specific action
//        clearScrollState(true) - clear all scroll states
function clearScrollState(actionOrAll) {
    if (actionOrAll === true) {
        // Clear all scroll states
        const keysToRemove = [];
        for (let i = 0; i < sessionStorage.length; i++) {
            const key = sessionStorage.key(i);
            if (key?.startsWith(SCROLL_STATE_KEY_PREFIX)) {
                keysToRemove.push(key);
            }
        }
        keysToRemove.forEach((key) => sessionStorage.removeItem(key));
    }
    else if (typeof actionOrAll === 'string') {
        // Clear specific action's scroll state
        sessionStorage.removeItem(getScrollStateKey(actionOrAll));
    }
    else {
        // Clear all scroll states for current URL (any action)
        const prefix = SCROLL_STATE_KEY_PREFIX + location.pathname + location.search;
        const keysToRemove = [];
        for (let i = 0; i < sessionStorage.length; i++) {
            const key = sessionStorage.key(i);
            if (key?.startsWith(prefix)) {
                keysToRemove.push(key);
            }
        }
        keysToRemove.forEach((key) => sessionStorage.removeItem(key));
    }
}
// Base utilities that are always available on window.beam
function checkWsConnected() {
    return wsConnected;
}
function manualReconnect() {
    reconnectAttempts = 0;
    return connect();
}
async function manualVisit(url, options = {}) {
    await performVisit(url, {
        mode: options.mode ?? 'visit',
        target: options.target ?? 'body',
        replace: options.replace ?? false,
        preview: true,
    });
}
const beamUtils = {
    showToast,
    closeModal,
    closeDrawer,
    clearCache,
    debug: setDebug,
    clearScrollState,
    isOnline: () => isOnline,
    isConnected: checkWsConnected,
    reconnect: manualReconnect,
    visit: manualVisit,
    getSession: api.getSession,
    runtime: beamRuntime,
    // Reactive state API (from reactivity.ts)
    ...beamReactivity,
};
export const __beamClientInternals = {
    api,
    shouldAutoConnect,
    canReconnect,
    tokenRefreshUrl,
    shouldRefreshAuthToken,
    resolveAuthToken,
    getCurrentAssetSignature,
    extractRuntimeHeadAssets,
    ensureVisitAssets,
    getVisitMode,
    getVisitTargetSelector,
    applyVisitResponse,
    performVisit,
    prefetchVisit,
    applyHtml,
    swap,
    handleHtmlResponse,
    parseOobSwaps,
    applyStateResponse,
    applyResponse,
    handleActionError,
    summarizeResponse,
    traceAction,
    setDebug,
    applyTransitionNames,
    runEnterTransitions,
    runLeaveTransition,
    withViewTransition,
    updateLoadingIndicators,
    handleHistory,
    openModal,
    closeModal,
    openDrawer,
    closeDrawer,
    setupSwitch,
    setupAutosubmit,
    getScrollStateKey,
    saveScrollState,
    restoreScrollState,
    clearCache,
    processHungryElements,
    castValue,
    checkWatchCondition,
    createThrottle,
    setupInputWatcher,
    startPolling,
    stopPolling,
    setupValidation,
    setupDirtyTracking,
    isFormDirty,
};
// Create a Proxy that handles both utility methods and dynamic action calls
window.beam = new Proxy(beamUtils, {
    get(target, prop) {
        // Return existing utility methods
        if (prop in target) {
            return target[prop];
        }
        // Return a dynamic action caller for any other property
        return async (data = {}, options) => {
            const opts = typeof options === 'string' ? { target: options } : (options || {});
            const trace = traceAction(prop, data);
            try {
                const stream = await api.call(prop, data);
                const reader = stream.getReader();
                let last = {};
                try {
                    while (true) {
                        const { done, value } = await reader.read();
                        if (done)
                            break;
                        last = value;
                        trace.chunk(value);
                        if (opts.guard) {
                            const allowed = opts.guard(value);
                            if (typeof allowed !== 'boolean') {
                                throw new TypeError('[beam] Response guards must return a boolean synchronously');
                            }
                            if (!allowed)
                                continue;
                        }
                        const targetSelector = value.target || opts.target || null;
                        const swapMode = value.swap || opts.swap || 'replace';
                        if (applyResponse(value, targetSelector, swapMode))
                            break;
                    }
                }
                finally {
                    reader.releaseLock();
                }
                trace.done();
                return last;
            }
            catch (err) {
                trace.done(err);
                window.dispatchEvent(new CustomEvent('beam:action-error', {
                    detail: { action: prop, message: err instanceof Error ? err.message : String(err) },
                }));
                throw err;
            }
        };
    }
});
// Legacy exports for backwards compatibility
const legacyWindow = window;
legacyWindow.showToast = showToast;
legacyWindow.closeModal = closeModal;
legacyWindow.closeDrawer = closeDrawer;
legacyWindow.clearCache = clearCache;
// Initialize capnweb RPC connection only when explicitly opted in.
maybeConnect('startup');
// Shared-element names on the server-rendered page (view transitions)
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => applyTransitionNames(document), { once: true });
}
else {
    applyTransitionNames(document);
}
if (typeof __BEAM_DEV_REFRESH__ !== 'undefined' && __BEAM_DEV_REFRESH__) {
    void import('./dev-refresh');
    void import('./dev-overlay');
}
