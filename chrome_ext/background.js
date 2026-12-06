/**
 * LLM Burst Helper Extension - Background Service Worker
 * Orchestrates sessions, provider tabs, tab grouping, and auto-naming.
 *
 * Key responsibilities:
 * - Manage persistent sessions: { id, title, providers, options, tabs }
 * - Open/group tabs for providers, track tab & window mappings
 * - Inject prompts into tabs via content scripts (submit / follow-up)
 * - Provide auto-naming via Gemini API using chrome.storage.sync credentials
 * - Maintain backward compatibility with existing helper messages
 */

// ============================================================================
// Constants
// ============================================================================

const ALLOWED_COLORS = new Set([
  'grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'
]);

const DEFAULT_COLOR = 'blue';
const LAST_DISPATCH_STATUS_KEY = 'lastDispatchStatus';
const UNCONFIRMED_DELIVERY_MESSAGE = 'Delivery could not be confirmed; check the provider tab before resending.';
// Provider setup can include editor hydration, mode selection, and trusted UI
// confirmation. Keep the one delivery attempt alive long enough for those
// steps, but do not replay a message after an uncertain timeout.
const DEFAULT_INJECTION_TIMEOUT_MS = 45_000;
const GEMINI_RESEARCH_INJECTION_TIMEOUT_MS = 120_000;
const EXTENSION_VERSION = (() => {
  try {
    return chrome?.runtime?.getManifest?.().version || 'unknown';
  } catch {
    return 'unknown';
  }
})();

// Providers registry with URLs and default group colors
const PROVIDERS = {
  CHATGPT: {
    key: 'CHATGPT',
    title: 'ChatGPT',
    color: 'green',
    urls: {
      base: 'https://chatgpt.com/',
      incognito: 'https://chatgpt.com/?temporary-chat=true'
    }
  },
  CLAUDE: {
    key: 'CLAUDE',
    title: 'Claude',
    color: 'yellow',
    urls: { base: 'https://claude.ai/new' }
  },
  GEMINI: {
    key: 'GEMINI',
    title: 'Gemini',
    color: 'blue',
    urls: { base: 'https://gemini.google.com/app' }
  },
  GROK: {
    key: 'GROK',
    title: 'Grok',
    color: 'red',
    urls: { base: 'https://grok.com' }
  }
};

const PROVIDER_KEYS = Object.keys(PROVIDERS);
const DEFAULT_PROVIDER_ORDER = ['CHATGPT', 'CLAUDE', 'GEMINI', 'GROK'];

// Session tracking for window relationships (legacy compatibility)
const sessionWindows = new Map(); // sessionId -> Set<windowId>
const windowSessions = new Map(); // windowId -> sessionId

// ============================================================================
// Utilities
// ============================================================================

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, ms, message = 'Operation timed out') {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([Promise.resolve(promise), timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// ============================================================================
// Chrome Debugger (CDP) helpers for trusted clicks
// ============================================================================

const CDP_VERSION = '1.3';

function dbgAttach(tabId) {
  return new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, CDP_VERSION, () => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      resolve();
    });
  });
}

function dbgDetach(tabId) {
  return new Promise((resolve) => {
    chrome.debugger.detach({ tabId }, () => resolve());
  });
}

function dbgSend(tabId, method, params = {}) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params, (result) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      resolve(result);
    });
  });
}

async function dbgEval(tabId, expression) {
  const res = await dbgSend(tabId, 'Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true
  });
  if (res?.exceptionDetails) {
    throw new Error('Evaluation failed');
  }
  return res?.result?.value ?? null;
}

async function dbgWaitFor(tabId, expression, { timeout = 3000, interval = 100 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const v = await dbgEval(tabId, expression);
      if (v) return v;
    } catch { /* ignore */ }
    await delay(interval);
  }
  return null;
}

async function dbgGetCenterXYBySelector(tabId, selector) {
  const expr = `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (!r || !r.width || !r.height) return null;
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const rr = el.getBoundingClientRect();
    return { x: Math.round(rr.left + rr.width/2), y: Math.round(rr.top + rr.height/2) };
  })();`;
  return dbgEval(tabId, expr);
}

const RESEARCH_PATTERN_SOURCE = '(?:\\b(?:pro\\s*)?(?:deep\\s*)?research(?:-grade)?\\b)';

function buildEvalWithResearchHelpers(body) {
  return `(() => {
    const normalizeText = (s) => (s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
    const researchPattern = new RegExp('${RESEARCH_PATTERN_SOURCE}', 'i');
    const modelLabelIndicatesResearch = (el) => {
      if (!el) return false;
      const text = normalizeText((el.getAttribute && el.getAttribute('aria-label')) || el.textContent || '');
      return text ? researchPattern.test(text) : false;
    };
    const isVisible = (el) => {
      if (!el || !el.isConnected) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const cs = window.getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) return false;
      let node = el;
      while (node) {
        if (node.hasAttribute && (node.hasAttribute('inert') || node.getAttribute('aria-hidden') === 'true')) return false;
        node = node.parentNode;
      }
      return true;
    };
    const getOpenMenuRoot = () => {
      const candidates = Array.from(document.querySelectorAll([
        '[data-radix-portal] [role=\"menu\"]',
        '[data-radix-portal] [data-state=\"open\"]',
        '[role=\"menu\"][data-orientation=\"vertical\"][data-state=\"open\"]',
        '[role=\"menu\"]',
        '[role=\"listbox\"]'
      ].join(','))).filter(isVisible);
      return candidates.length > 0 ? candidates.at(-1) : null;
    };
    ${body}
  })()`;
}

async function dbgFindModelSelectorButton(tabId, { timeout = 2800 } = {}) {
  const expr = buildEvalWithResearchHelpers(`
    const candidates = Array.from(document.querySelectorAll('button[aria-label], button[aria-haspopup=\"menu\"]')).filter(isVisible);
    candidates.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
    for (const btn of candidates) {
      const label = normalizeText((btn.getAttribute('aria-label') || '') + ' ' + (btn.textContent || ''));
      if (!label.includes('model')) continue;
      const rect = btn.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      btn.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const updated = btn.getBoundingClientRect();
      return { x: Math.round(updated.left + updated.width / 2), y: Math.round(updated.top + updated.height / 2), label };
    }
    return null;
  `);
  return dbgWaitFor(tabId, expr, { timeout, interval: 120 });
}

async function dbgFindComposerPlusButton(tabId, { timeout = 3000 } = {}) {
  const expr = buildEvalWithResearchHelpers(`
    const input = document.querySelector('#prompt-textarea, .ProseMirror, [contenteditable=\"true\"]');
    let plusButton = document.querySelector('[data-testid=\"composer-plus-btn\"]');
    const isCandidate = (btn) => {
      const label = normalizeText((btn.getAttribute('aria-label') || '') + ' ' + (btn.textContent || ''));
      if (label.includes('temporary')) return false;
      if (label.includes('plus') || label.includes('attach') || label.includes('more')) return true;
      const hasPlusIcon = btn.querySelector('svg path[d*=\"M12 5v14\"], svg path[d*=\"M19 12h-14\"], svg path[d*=\"M12 19v-14\"]');
      return !!hasPlusIcon;
    };
    if (!plusButton) {
      const buttons = Array.from(document.querySelectorAll('button')).filter(isVisible);
      for (const button of buttons) {
        if (!isCandidate(button)) continue;
        const rect = button.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        if (input) {
          const ir = input.getBoundingClientRect();
          if (Math.abs(rect.top - ir.top) > 220 || rect.top < ir.top - 40) continue;
        }
        plusButton = button;
        break;
      }
    }
    if (!plusButton) return null;
    plusButton.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const rect = plusButton.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
  `);
  return dbgWaitFor(tabId, expr, { timeout, interval: 120 });
}

async function dbgWaitForOpenMenu(tabId, { timeout = 2000 } = {}) {
  const expr = buildEvalWithResearchHelpers(`return !!getOpenMenuRoot();`);
  return dbgWaitFor(tabId, expr, { timeout, interval: 120 });
}

async function dbgFindResearchMenuItem(tabId, { timeout = 2400 } = {}) {
  const expr = buildEvalWithResearchHelpers(`
    const selectors = [
      '[role=\"menuitemradio\"]',
      '[role=\"menuitem\"]',
      '[role=\"option\"]',
      '[data-radix-collection-item]'
    ];
    const menuRoot = getOpenMenuRoot();
    const roots = menuRoot ? [menuRoot] : [document];
    for (const root of roots) {
      const items = Array.from(root.querySelectorAll(selectors.join(', '))).filter(isVisible);
      for (const item of items) {
        const label = normalizeText(item.textContent || item.getAttribute('aria-label') || '');
        if (!label) continue;
        if (!researchPattern.test(label)) continue;
        item.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const rect = item.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
      }
    }
    const textRoots = menuRoot ? [menuRoot] : [document];
    const clickableFor = (el) => {
      if (!el) return null;
      return el.closest([
        'button',
        '[role="button"]',
        '[role="menuitem"]',
        '[role="menuitemradio"]',
        '[role="option"]',
        '[data-radix-collection-item]',
        '[tabindex]:not([tabindex="-1"])'
      ].join(',')) || el;
    };
    const seen = new Set();
    const matches = [];
    for (const root of textRoots) {
      const elements = Array.from(root.querySelectorAll([
        'button',
        '[role="button"]',
        '[role="menuitem"]',
        '[role="menuitemradio"]',
        '[role="option"]',
        '[data-radix-collection-item]',
        '[tabindex]:not([tabindex="-1"])',
        'div',
        'span'
      ].join(','))).filter(isVisible);
      for (const element of elements) {
        const label = normalizeText(element.textContent || element.getAttribute('aria-label') || '');
        if (!label || label.length > 140 || !researchPattern.test(label)) continue;
        const clickable = clickableFor(element);
        if (!clickable || !isVisible(clickable) || seen.has(clickable)) continue;
        seen.add(clickable);
        const clickLabel = normalizeText(clickable.textContent || clickable.getAttribute('aria-label') || label);
        if (!clickLabel || clickLabel.length > 180 || !researchPattern.test(clickLabel)) continue;
        const rect = clickable.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        matches.push({
          element: clickable,
          label: clickLabel,
          isDeepResearch: /\\bdeep\\s*research\\b/i.test(clickLabel),
          sourceLength: label.length,
          clickLength: clickLabel.length,
          area: rect.width * rect.height
        });
      }
    }
    matches.sort((a, b) => {
      if (a.isDeepResearch !== b.isDeepResearch) return a.isDeepResearch ? -1 : 1;
      if (a.clickLength !== b.clickLength) return a.clickLength - b.clickLength;
      if (a.sourceLength !== b.sourceLength) return a.sourceLength - b.sourceLength;
      return b.area - a.area;
    });
    if (matches.length > 0) {
      const element = matches[0].element;
      element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const rect = element.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
      }
    }
    return null;
  `);
  return dbgWaitFor(tabId, expr, { timeout, interval: 120 });
}

async function dbgSendEscape(tabId) {
  await dbgSend(tabId, 'Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27
  });
  await dbgSend(tabId, 'Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27
  });
}

async function dbgTrustedClickXY(tabId, x, y) {
  await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 1 });
  await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 1, clickCount: 1 });
}

async function enableChatGPTResearchViaCDP(tabId, { timeoutMs = 6000 } = {}) {
  console.log('[CDP] Starting ChatGPT Research mode activation via debugger...');
  await dbgAttach(tabId);
  try {
    await dbgSend(tabId, 'Runtime.enable');
    await dbgSend(tabId, 'DOM.enable');
    await dbgSend(tabId, 'Console.enable');

    console.log('[CDP] Waiting for ChatGPT UI to be ready...');
    const pageReady = await dbgWaitFor(
      tabId,
      buildEvalWithResearchHelpers(`
        const editor = document.querySelector('#prompt-textarea, .ProseMirror, [contenteditable="true"]');
        if (!editor) return false;
        const candidates = Array.from(document.querySelectorAll('button[aria-label], button[aria-haspopup="menu"]')).filter(isVisible);
        return candidates.some((btn) => {
          const label = normalizeText((btn.getAttribute('aria-label') || '') + ' ' + (btn.textContent || ''));
          return label.includes('model');
        });
      `),
      { timeout: Math.min(timeoutMs, 5000) }
    );

    if (!pageReady) {
      console.warn('[CDP] Page not fully loaded yet, but continuing anyway...');
    } else {
      console.log('[CDP] Page ready, proceeding with activation...');
      await delay(300);
    }

    const closeMenus = async () => {
      await dbgSendEscape(tabId);
      await delay(120);
    };

    const attemptModelMenu = async () => {
      console.log('[CDP][ModelMenu] Trying model selector path...');
      try {
        const trigger = await dbgFindModelSelectorButton(tabId, { timeout: Math.min(timeoutMs, 3200) });
        if (!trigger) return { ok: false, error: '[ModelMenu] Model selector button not found' };
        await dbgTrustedClickXY(tabId, trigger.x, trigger.y);
        await delay(220);

        const menuReady = await dbgWaitForOpenMenu(tabId, { timeout: 2200 });
        if (!menuReady) {
          await closeMenus();
          return { ok: false, error: '[ModelMenu] Menu did not open' };
        }

        const target = await dbgFindResearchMenuItem(tabId, { timeout: 2600 });
        if (!target) {
          await closeMenus();
          return { ok: false, error: '[ModelMenu] Research option not found' };
        }

        await dbgTrustedClickXY(tabId, target.x, target.y);
        await delay(320);
        return { ok: true };
      } catch (e) {
        await closeMenus();
        return { ok: false, error: `[ModelMenu] ${e?.message || e}` };
      }
    };

    const attemptPlusMenu = async () => {
      console.log('[CDP][PlusMenu] Trying composer plus path...');
      try {
        const plus = await dbgFindComposerPlusButton(tabId, { timeout: Math.min(timeoutMs, 3200) });
        if (!plus) return { ok: false, error: '[PlusMenu] Plus button not found' };
        await dbgTrustedClickXY(tabId, plus.x, plus.y);
        await delay(260);

        const menuReady = await dbgWaitForOpenMenu(tabId, { timeout: 2200 });
        if (!menuReady) {
          await closeMenus();
          return { ok: false, error: '[PlusMenu] Menu did not appear after clicking plus' };
        }

        const target = await dbgFindResearchMenuItem(tabId, { timeout: 2600 });
        if (!target) {
          await closeMenus();
          return { ok: false, error: '[PlusMenu] Research option not found in menu' };
        }

        await dbgTrustedClickXY(tabId, target.x, target.y);
        await delay(320);
        return { ok: true };
      } catch (e) {
        await closeMenus();
        return { ok: false, error: `[PlusMenu] ${e?.message || e}` };
      }
    };

    const errors = [];
    let activatedViaSelection = false;

    const modelResult = await attemptModelMenu();
    if (modelResult.ok) {
      activatedViaSelection = true;
    } else if (modelResult.error) {
      console.warn('[CDP][ModelMenu] Failed:', modelResult.error);
      errors.push(modelResult.error);
    }

    if (!activatedViaSelection) {
      const plusResult = await attemptPlusMenu();
      if (plusResult.ok) {
        activatedViaSelection = true;
      } else if (plusResult.error) {
        console.warn('[CDP][PlusMenu] Failed:', plusResult.error);
        errors.push(plusResult.error);
      }
    }

    if (!activatedViaSelection) {
      return { ok: false, error: errors.join(' | ') || 'Unable to select Research model' };
    }

    console.log('[CDP] Verifying Research mode activation...');
    const activated = await dbgWaitFor(
      tabId,
      buildEvalWithResearchHelpers(`
        const heading = document.querySelector('h1');
        if (heading && /what are you researching/i.test(heading.textContent || '')) return true;
        const pills = Array.from(document.querySelectorAll('button, [role="button"], .pill, .tag, .badge'));
        if (pills.some((pill) => researchPattern.test(normalizeText(pill.textContent || pill.getAttribute('aria-label') || '')))) return true;
        const modelBtn = Array.from(document.querySelectorAll('button[aria-label], button[aria-haspopup="menu"]')).find((btn) => {
          const label = normalizeText((btn.getAttribute('aria-label') || '') + ' ' + (btn.textContent || ''));
          return label.includes('model');
        });
        if (modelBtn && modelLabelIndicatesResearch(modelBtn)) return true;
        return false;
      `),
      { timeout: 2500, interval: 180 }
    );

    if (activated) {
      console.log('[CDP] ✅ Research mode successfully activated!');
    } else {
      console.log('[CDP] ⚠️ Could not verify Research mode activation after selecting the Deep Research row');
    }

    return { ok: true, activated: !!activated || activatedViaSelection };
  } finally {
    try { await dbgDetach(tabId); } catch {}
  }
}

function generateSessionId() {
  return `burst-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function sanitizeTitle(title) {
  if (!title) return '';
  let t = String(title)
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^["'\s]+|["'\s]+$/g, '');
  // Remove trailing separators/punctuation commonly produced by models
  t = t.replace(/[\s]*[\-–—:;,]+$/g, '');
  if (t.length > 80) t = t.slice(0, 80).trim();
  return t;
}

function getProviderUrl(providerKey, opts = {}) {
  const p = PROVIDERS[providerKey];
  if (!p) throw new Error(`Unknown provider: ${providerKey}`);
  if (providerKey === 'CHATGPT') {
    if (opts.incognito) return p.urls.incognito;
    return p.urls.base;
  }
  return p.urls.base;
}

// Remember the first conversation reached after opening a new chat. A tab ID
// stays the same when someone uses the provider sidebar to switch threads.
function conversationRoute(provider, rawUrl) {
  if (!rawUrl || !URL.canParse(rawUrl)) return null;
  const url = new URL(rawUrl);
  const path = url.pathname.replace(/\/$/, '');
  switch (provider) {
    case 'CHATGPT':
      if (!['chatgpt.com', 'chat.openai.com'].includes(url.hostname) || !/\/c\/[\w-]+$/.test(path)) return null;
      break;
    case 'CLAUDE':
      if (url.hostname !== 'claude.ai' || !/^\/chat\/[\w-]+$/.test(path)) return null;
      break;
    case 'GEMINI':
      if (url.hostname !== 'gemini.google.com' || !/^\/(?:u\/\d+\/)?app\/[\w-]+$/.test(path)) return null;
      break;
    case 'GROK':
      if (['x.com', 'www.x.com'].includes(url.hostname) && path === '/i/grok' && url.searchParams.get('conversation')) {
        return { origin: url.origin, path, conversation: url.searchParams.get('conversation') };
      }
      if (!['grok.com', 'grok.x.ai'].includes(url.hostname) || !/^\/(?:c|chat)\/[\w-]+$/.test(path)) return null;
      break;
    default:
      return null;
  }
  return { origin: url.origin, path };
}

// ============================================================================
// Persistent State (chrome.storage.local)
// ============================================================================
// sessions: { [id]: { id, title, createdAt, lastUsedAt, providers: string[], options: {research, incognito}, tabs: {[prov]: {tabId, windowId, groupId?, url, lastInjectAt?}} } }
// tabIndex: { [tabId]: { sessionId, provider } }
// sessionOrder: string[]

async function loadState() {
  const data = await chrome.storage.local.get(['sessions', 'tabIndex', 'sessionOrder']);
  return {
    sessions: data.sessions || {},
    tabIndex: data.tabIndex || {},
    sessionOrder: data.sessionOrder || []
  };
}

async function saveState(next) {
  await chrome.storage.local.set(next);
}

// All session/tab mutations go through one queue.  A burst injects providers
// concurrently, and tab lifecycle events can arrive while it is running; a
// plain read-modify-write would let the last writer erase another provider's
// timestamp or mapping.
let stateUpdateQueue = Promise.resolve();

async function updateState(updater) {
  const operation = stateUpdateQueue.then(async () => {
    const state = await loadState();
    const next = await updater(state);
    await saveState(next);
    return next;
  });
  stateUpdateQueue = operation.catch(() => undefined);
  return operation;
}

// ============================================================================
// Tab Group Management
// ============================================================================

/**
 * Find or create a tab group with the given title in a window
 */
async function ensureTabGroup(windowId, title, color = DEFAULT_COLOR) {
  try {
    const groupTitle = String(title || 'llm-burst').slice(0, 80);
    const groupColor = ALLOWED_COLORS.has(color) ? color : DEFAULT_COLOR;

    const existingGroups = await chrome.tabGroups.query({ title: groupTitle, windowId });

    if (existingGroups && existingGroups.length > 0) {
      const group = existingGroups[0];
      if (group.color !== groupColor) {
        await chrome.tabGroups.update(group.id, { color: groupColor });
      }
      return group.id;
    }

    // Return null as marker – caller should create group with tabs
    return null;
  } catch (error) {
    console.error('Failed to ensure tab group:', error);
    throw error;
  }
}

/**
 * Add tabs to a group (by group ID or by creating a new group)
 */
async function addTabsToGroup(tabIds, groupId = null, groupOptions = {}) {
  try {
    if (!Array.isArray(tabIds)) {
      tabIds = [tabIds];
    }

    if (groupId) {
      await chrome.tabs.group({ groupId, tabIds });
      return groupId;
    } else {
      const newGroupId = await chrome.tabs.group({ 
        tabIds,
        createProperties: groupOptions.windowId ? { windowId: groupOptions.windowId } : {}
      });

      if (groupOptions.title || groupOptions.color) {
        await chrome.tabGroups.update(newGroupId, {
          title: groupOptions.title || 'llm-burst',
          color: ALLOWED_COLORS.has(groupOptions.color) ? groupOptions.color : DEFAULT_COLOR,
          collapsed: false
        });
      }

      return newGroupId;
    }
  } catch (error) {
    console.error('Failed to add tabs to group:', error);
    throw error;
  }
}

// ============================================================================
// Legacy Tab Management Helpers (kept for backward compatibility)
// ============================================================================

async function openTabs(urls, options = {}) {
  const { 
    windowId = null, 
    grouped = false, 
    groupTitle = 'llm-burst',
    groupColor = DEFAULT_COLOR,
    active = true 
  } = options;

  try {
    const tabs = [];

    for (let i = 0; i < urls.length; i++) {
      const tab = await chrome.tabs.create({
        url: urls[i],
        windowId: windowId,
        active: active && i === 0
      });
      tabs.push(tab);
    }

    if (grouped && tabs.length > 0) {
      const tabIds = tabs.map((t) => t.id);
      const groupId = await addTabsToGroup(tabIds, null, {
        windowId: tabs[0].windowId,
        title: groupTitle,
        color: groupColor
      });

      return { tabs, groupId };
    }

    return { tabs, groupId: null };
  } catch (error) {
    console.error('Failed to open tabs:', error);
    throw error;
  }
}

// ============================================================================
// Window/Session Tracking (legacy maps)
// ============================================================================

function trackWindowSession(sessionId, windowId) {
  if (!sessionWindows.has(sessionId)) {
    sessionWindows.set(sessionId, new Set());
  }
  sessionWindows.get(sessionId).add(windowId);
  windowSessions.set(windowId, sessionId);

  chrome.storage.local.set({
    sessionWindows: Array.from(sessionWindows.entries()).map(([k, v]) => [k, Array.from(v)]),
    windowSessions: Array.from(windowSessions.entries())
  });
}

// ============================================================================
// Session Orchestration
// ============================================================================

/**
 * Ensure a provider tab exists for a session. Creates and groups it if missing.
 * Returns { tab, created, groupId }
 */
async function ensureProviderTab(sessionId, providerKey, options, title, windowId, activate = false) {
  const { sessions, tabIndex } = await loadState();
  const sess = sessions[sessionId];
  if (!sess) {
    throw new Error(`Session not found: ${sessionId}`);
  }

  const existing = sess.tabs?.[providerKey];
  if (existing) {
    try {
      const tab = await chrome.tabs.get(existing.tabId);
      return { tab, created: false, groupId: existing.groupId || null };
    } catch {
      // fall through to recreate
    }
  }

  // Create a new provider tab
  const url = getProviderUrl(providerKey, options || {});
  const tab = await chrome.tabs.create({ url, windowId, active: !!activate });

  // Group the tab
  const groupColor = PROVIDERS[providerKey]?.color || DEFAULT_COLOR;
  let groupId = await ensureTabGroup(tab.windowId, title, groupColor);
  if (groupId) {
    await chrome.tabs.group({ groupId, tabIds: [tab.id] });
  } else {
    groupId = await addTabsToGroup([tab.id], null, {
      windowId: tab.windowId,
      title,
      color: groupColor
    });
  }

  // Persist in sessions and tabIndex
  const updated = await updateState(async (state) => {
    const s = state.sessions[sessionId] || {
      id: sessionId,
      title,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      providers: [],
      options: options || {},
      tabs: {}
    };

    if (!s.providers.includes(providerKey)) {
      s.providers.push(providerKey);
    }
    s.tabs = s.tabs || {};
    s.tabs[providerKey] = {
      tabId: tab.id,
      windowId: tab.windowId,
      groupId,
      url,
      lastInjectAt: null
    };
    s.lastUsedAt = Date.now();

    state.sessions[sessionId] = s;
    state.tabIndex[tab.id] = { sessionId, provider: providerKey };
    if (!state.sessionOrder.includes(sessionId)) {
      state.sessionOrder.push(sessionId);
    }
    return state;
  });

  // Track window mapping (legacy)
  try {
    trackWindowSession(sessionId, tab.windowId);
  } catch (e) {
    console.warn('trackWindowSession failed:', e);
  }

  return { tab, created: true, groupId };
}

function isStructuredResponse(res) {
  return (
    res &&
    typeof res === 'object' &&
    Object.prototype.hasOwnProperty.call(res, 'ok') &&
    typeof res.ok === 'boolean'
  );
}

function normalizeGrokError({ code, state, message, error, details, uncertain }, fallbackMessage) {
  const normalizedCode = code || 'GROK_NOT_READY';
  const normalizedState = state || 'unknown';
  const actionableMessage =
    normalizedCode === 'GROK_LOGIN_REQUIRED' || normalizedState === 'login-required'
      ? 'Grok requires an authenticated session; sign in to Grok and retry.'
      : normalizedCode === 'GROK_CLOUDFLARE_BLOCK' || normalizedState === 'cloudflare-block'
        ? 'Grok is blocked by Cloudflare Turnstile; complete verification in Grok, then retry.'
        : null;

  return {
    ok: false,
    code: normalizedCode,
    state: normalizedState,
    message: actionableMessage || message || error || fallbackMessage || 'Grok automation reported an unknown error',
    details: details ?? null,
    uncertain: uncertain ?? ![
      'GROK_LOGIN_REQUIRED',
      'GROK_CLOUDFLARE_BLOCK',
      'GROK_NOT_READY',
      'GROK_PRIVACY_NOT_CONFIRMED',
      'GROK_RESEARCH_NOT_CONFIRMED',
      'GROK_PROMPT_REQUIRED'
    ].includes(normalizedCode)
  };
}

async function waitForContentRouter(tabId, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const response = await chrome.tabs.sendMessage(tabId, { type: 'llmburst-router-ping' });
      if (response && response.ok) return true;
    } catch (error) {
      const msg = String(error?.message || error);
      if (msg.includes('Receiving end does not exist') || msg.includes('No window with id')) {
        // content script not yet injected or tab closed; keep waiting
      } else {
        await delay(200);
      }
    }
    await delay(250);
  }
  return false;
}

/**
 * Send an injection request to a content script in a specific tab.
 * Payload: { mode: 'submit'|'followup', prompt: string, options?: { research?: boolean, incognito?: boolean } }
 */
async function injectIntoTab(tabId, providerKey, payload, timeoutMs = DEFAULT_INJECTION_TIMEOUT_MS) {
  const injectPayload = payload;

  const payloadForLog =
    injectPayload && typeof injectPayload === 'object'
      ? {
          mode: injectPayload.mode,
          options: injectPayload.options,
          ...(Object.prototype.hasOwnProperty.call(injectPayload, 'prompt')
            ? {
                prompt:
                  typeof injectPayload.prompt === 'string'
                    ? `[redacted:${injectPayload.prompt.length} chars]`
                    : '[redacted]'
              }
            : {})
        }
      : undefined;

  try {
    // A newly-created tab can report as complete before the content script
    // has finished registering its router.  Wait for that router before the
    // only dispatch attempt so a normal send does not lose its request to a
    // transient "receiving end does not exist" error.  Once sendMessage has
    // started, a timeout/disconnect is intentionally terminal: replaying it
    // could duplicate a prompt that the provider already accepted.
    const routerReady = await waitForContentRouter(tabId, Math.min(timeoutMs, 8000));
    if (!routerReady) {
      return { ok: false, error: 'Content router did not become ready' };
    }

    console.debug('[llm-burst][injectIntoTab]', {
      stage: 'sendMessage',
      provider: providerKey,
      tabId,
      attempt: 1,
      payload: payloadForLog,
    });
    const res = await withTimeout(
      chrome.tabs.sendMessage(tabId, {
        type: 'llmburst-inject',
        provider: providerKey,
        ...injectPayload
      }),
      timeoutMs,
      'Injection timed out'
    );

    console.debug('[llm-burst][injectIntoTab]', {
      stage: 'response',
      provider: providerKey,
      tabId,
      attempt: 1,
      response:
        res && typeof res === 'object'
          ? {
              ok: !!res.ok,
              code: res.code,
              state: res.state,
              error: res.error,
              warningsCount: Array.isArray(res.warnings) ? res.warnings.length : undefined,
            }
          : typeof res === 'string'
            ? `[redacted-string:${res.length} chars]`
            : res,
    });

    const normalized = isStructuredResponse(res)
      ? res
      : {
          ok: false,
          uncertain: true,
          error: UNCONFIRMED_DELIVERY_MESSAGE
        };

    if (normalized.ok) {
      return normalized;
    }

    if (providerKey === 'GROK') {
      return normalizeGrokError(normalized);
    }

    const errMsg = normalized.error || normalized.message || 'Unknown content response error';
    return {
      ok: false,
      uncertain: normalized.uncertain === true,
      error: errMsg,
      ...(normalized.details ? { details: normalized.details } : {})
    };
  } catch (error) {
    const msg = String(error?.message || error);
    if (providerKey === 'GROK') {
      return {
        ok: false,
        code: 'GROK_INJECT_ERROR',
        state: 'unknown',
        message: UNCONFIRMED_DELIVERY_MESSAGE,
        uncertain: true,
        details: { error: msg }
      };
    }
    return { ok: false, uncertain: true, error: UNCONFIRMED_DELIVERY_MESSAGE, details: { error: msg } };
  }
}

function dispatchResultSummary(results, providers) {
  const orderedProviders = providers.filter((provider) => Object.prototype.hasOwnProperty.call(results, provider));
  const injected = orderedProviders.filter((provider) => results[provider]?.ok);
  const failed = orderedProviders.filter((provider) => !results[provider]?.ok);
  const uncertain = failed.filter((provider) => results[provider]?.uncertain);
  const failureDetails = failed.map((provider) => {
    const result = results[provider] || {};
    if (result.uncertain) {
      return `${provider}: ${UNCONFIRMED_DELIVERY_MESSAGE}`;
    }
    const message = result.error || result.message || 'Unknown provider error';
    return `${provider}: ${message}`;
  });
  const failureCount = failed.length;
  const successCount = injected.length;
  const totalCount = orderedProviders.length;
  const partial = successCount > 0 && failureCount > 0;
  const notice = results.GEMINI?.ok && results.GEMINI.researchState === 'awaiting-confirmation'
    ? 'Gemini received the research prompt. Check the plan in Gemini and click Start research if prompted.'
    : null;

  let error = null;
  if (failureCount > 0) {
    const prefix = partial ? `Sent to ${successCount} of ${totalCount} providers; ` : '';
    error = uncertain.length > 0
      ? `${prefix}${failureDetails.join('; ')}`
      : partial
        ? `${prefix}${failureDetails.join('; ')}`
        : `Failed to send to ${failureDetails.join('; ')}`;
  }

  return {
    // `ok` means every requested provider accepted the prompt.  A partial
    // result is intentionally not successful: callers must surface it rather
    // than silently claiming that the burst completed.
    ok: totalCount > 0 && failureCount === 0,
    partial,
    injected,
    failed,
    uncertain,
    successCount,
    failureCount,
    uncertainCount: uncertain.length,
    totalCount,
    error: error && notice ? `${error} ${notice}` : error,
    notice,
  };
}

function generateDispatchId() {
  return `dispatch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

let dispatchStatusQueue = Promise.resolve();

function enqueueDispatchStatus(operation) {
  const queued = dispatchStatusQueue.then(operation);
  dispatchStatusQueue = queued.catch(() => undefined);
  return queued;
}

async function beginDispatchStatus(operation, sessionId = null) {
  const status = {
    dispatchId: generateDispatchId(),
    operation,
    sessionId,
    timestamp: Date.now(),
    pending: true,
    ok: false,
    partial: false,
    message: 'Sending…',
    injected: [],
    failed: [],
    uncertain: [],
    successCount: 0,
    failureCount: 0,
    uncertainCount: 0,
    totalCount: 0,
  };

  return enqueueDispatchStatus(async () => {
    try {
      // Replace a stale final result before any tab work starts. The action
      // popup may disappear as soon as the first provider tab activates, so the
      // next popup must distinguish an in-flight send from an old result.
      await chrome.storage.session.set({ [LAST_DISPATCH_STATUS_KEY]: status });
    } catch (error) {
      console.warn('[llm-burst] Could not persist pending dispatch status:', error?.message || String(error));
    }
    return status.dispatchId;
  });
}

async function persistDispatchStatus(operation, result, { dispatchId = null, prompt = '' } = {}) {
  return enqueueDispatchStatus(async () => {
    let current = null;
    try {
      const data = await chrome.storage.session.get([LAST_DISPATCH_STATUS_KEY]);
      current = data[LAST_DISPATCH_STATUS_KEY] || null;
    } catch (error) {
      console.warn('[llm-burst] Could not read pending dispatch status:', error?.message || String(error));
    }

    // A newer request owns the status slot. Do not let an older, slower
    // provider completion overwrite that request's pending/final state.
    if (dispatchId && current?.dispatchId && current.dispatchId !== dispatchId) {
      return current;
    }

    if (result.ok && typeof prompt === 'string' && prompt) {
      try {
        const data = await chrome.storage.session.get(['draft']);
        if (data.draft?.text === prompt) {
          await chrome.storage.session.remove(['draft']);
        }
      } catch (error) {
        console.warn('[llm-burst] Could not clear completed draft:', error?.message || String(error));
      }
    }

    const message = result.ok ? result.notice || 'Sent successfully!' : result.error || 'Failed to send';
    const status = {
      dispatchId: dispatchId || current?.dispatchId || generateDispatchId(),
      operation,
      timestamp: Date.now(),
      pending: false,
      ok: !!result.ok,
      partial: !!result.partial,
      message,
      injected: Array.isArray(result.injected) ? result.injected : [],
      failed: Array.isArray(result.failed) ? result.failed : [],
      uncertain: Array.isArray(result.uncertain) ? result.uncertain : [],
      successCount: Number(result.successCount || 0),
      failureCount: Number(result.failureCount || 0),
      uncertainCount: Number(result.uncertainCount || 0),
      totalCount: Number(result.totalCount || 0),
      sessionId: result.sessionId || null,
    };

    try {
      // Session storage keeps the status available when Chrome closes the action
      // popup as soon as the first provider tab becomes active, without retaining
      // the prompt or any provider page content.
      await chrome.storage.session.set({ [LAST_DISPATCH_STATUS_KEY]: status });
    } catch (error) {
      console.warn('[llm-burst] Could not persist dispatch status:', error?.message || String(error));
    }
    return status;
  });
}

/**
 * Start a new session: open tabs for providers, group them, and inject the prompt.
 */
async function handleNewSession(sessionId, title, providers, prompt, options, sourceWindowId) {
  // Treat duplicate picker/API entries as one destination.  A burst is a
  // user request, not permission to submit the same prompt twice to one tab.
  const normalizedProviders = [...new Set((providers || []).filter((p) => PROVIDER_KEYS.includes(p)))];
  if (normalizedProviders.length === 0) {
    throw new Error('No valid providers specified');
  }
  const finalTitle = sanitizeTitle(title) || 'llm-burst';

  // Create or seed the session
  await updateState(async (state) => {
    if (!state.sessions[sessionId]) {
      state.sessions[sessionId] = {
        id: sessionId,
        title: finalTitle,
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
        providers: [...normalizedProviders],
        options: { research: !!options?.research, incognito: !!options?.incognito },
        tabs: {}
      };
      if (!state.sessionOrder.includes(sessionId)) {
        state.sessionOrder.push(sessionId);
      }
    }
    return state;
  });

  // Choose a normal browser window once. Opening the first tab or switching
  // windows during a burst must not scatter subsequent providers.
  const source = sourceWindowId === undefined ? null : await chrome.windows.get(sourceWindowId);
  const target = source?.type === 'normal' ? source : await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
  const openResults = {};
  const injections = {};
  for (let i = 0; i < normalizedProviders.length; i++) {
    const provider = normalizedProviders[i];
    try {
      const { tab, created, groupId } = await ensureProviderTab(
        sessionId,
        provider,
        options,
        finalTitle,
        target.id,
        i === 0
      );
      openResults[provider] = { tabId: tab.id, windowId: tab.windowId, groupId: groupId || null, created };
    } catch (error) {
      // Keep the other providers moving.  Opening one provider can fail for a
      // site-specific reason (blocked navigation, permissions, or a closed
      // tab) and should be reported alongside successful injections.
      injections[provider] = { ok: false, error: error?.message || String(error) };
    }
  }

  // Inject prompt (submit) to each provider tab
  await Promise.all(
    normalizedProviders.filter((provider) => openResults[provider]).map(async (provider) => {
      const tabId = openResults[provider].tabId;
      // Gemini can spend a minute composing a plan before offering Start research.
      const timeout = provider === 'GEMINI' && options?.research
        ? GEMINI_RESEARCH_INJECTION_TIMEOUT_MS
        : DEFAULT_INJECTION_TIMEOUT_MS;
      const res = await injectIntoTab(tabId, provider, {
        mode: 'submit',
        prompt,
        options: { research: !!options?.research, incognito: !!options?.incognito }
      }, timeout);
      injections[provider] = res;
    })
  );

  // Persist all successful timestamps in one read-modify-write.  Updating the
  // same session concurrently from Promise.all can otherwise lose one
  // provider's timestamp when two workers read the same prior state.
  const successfulProviders = normalizedProviders.filter((provider) => injections[provider]?.ok);
  if (successfulProviders.length > 0) {
    await updateState(async (state) => {
      const sess = state.sessions[sessionId];
      if (!sess) return state;
      const now = Date.now();
      for (const provider of successfulProviders) {
        if (sess.tabs[provider]) sess.tabs[provider].lastInjectAt = now;
      }
      sess.lastUsedAt = now;
      return state;
    });
  }

  const summary = dispatchResultSummary(injections, normalizedProviders);

  return {
    ...summary,
    sessionId,
    title: finalTitle,
    tabs: openResults,
    injections
  };
}

/**
 * Send a follow-up prompt to an existing session's tabs.
 */
async function handleFollowUp(sessionId, prompt) {
  const { sessions } = await loadState();
  const sess = sessions[sessionId];
  if (!sess) {
    throw new Error(`Session not found: ${sessionId}`);
  }

  const providers = [...new Set(sess.providers || [])];
  const results = {};
  for (const provider of providers) {
    try {
      const tabState = sess.tabs?.[provider];
      if (!tabState) throw new Error('The original conversation tab was closed');
      if (!tabState.lastInjectAt) {
        if (sess.options?.incognito) {
          throw new Error('Private follow-up skipped because the private session was not established');
        }
        throw new Error('The first prompt was never confirmed in this tab');
      }
      const tabId = tabState.tabId;
      await chrome.tabs.get(tabId);
      const res = await injectIntoTab(tabId, provider, {
        mode: 'followup',
        prompt,
        expectedThread: conversationRoute(provider, tabState.url),
        options: { incognito: !!sess.options?.incognito }
      });
      results[provider] = res;
      if (res.ok) {
        await updateState(async (state) => {
          const s = state.sessions[sessionId];
          if (s && s.tabs[provider]) {
            s.tabs[provider].lastInjectAt = Date.now();
          }
          if (s) s.lastUsedAt = Date.now();
          return state;
        });
      }
    } catch (error) {
      results[provider] = { ok: false, error: error?.message || String(error) };
    }
  }

  return { ...dispatchResultSummary(results, providers), sessionId, results };
}

/**
 * Delete a session and optionally close its tabs.
 */
async function deleteSession(sessionId, closeTabs = false) {
  const { sessions } = await loadState();
  const sess = sessions[sessionId];
  if (!sess) return { ok: true, deleted: false };

  if (closeTabs) {
    const tabIds = Object.values(sess.tabs || {}).map((t) => t.tabId);
    for (const id of tabIds) {
      try {
        await chrome.tabs.remove(id);
      } catch {
        // ignore
      }
    }
  }

  await updateState(async (state) => {
    // Remove tabIndex entries
    for (const [tabId, idx] of Object.entries(state.tabIndex)) {
      if (idx.sessionId === sessionId) {
        delete state.tabIndex[tabId];
      }
    }
    delete state.sessions[sessionId];
    state.sessionOrder = state.sessionOrder.filter((id) => id !== sessionId);
    return state;
  });

  // Remove legacy window maps
  const wins = sessionWindows.get(sessionId);
  if (wins) {
    for (const wid of wins) {
      if (windowSessions.get(wid) === sessionId) {
        windowSessions.delete(wid);
      }
    }
  }
  sessionWindows.delete(sessionId);
  await chrome.storage.local.set({
    sessionWindows: Array.from(sessionWindows.entries()).map(([k, v]) => [k, Array.from(v)]),
    windowSessions: Array.from(windowSessions.entries())
  });

  return { ok: true, deleted: true };
}

/**
 * Prune sessions by removing entries for tabs that no longer exist.
 */
async function pruneSessions() {
  let pruned = 0;

  await updateState(async (state) => {
    for (const [sessionId, sess] of Object.entries(state.sessions)) {
      const providers = Object.keys(sess.tabs || {});
      for (const provider of providers) {
        const info = sess.tabs[provider];
        try {
          await chrome.tabs.get(info.tabId);
        } catch {
          // Tab gone - remove mapping
          delete sess.tabs[provider];
          delete state.tabIndex[info.tabId];
          pruned += 1;
        }
      }
      // Remove empty sessions
      if (Object.keys(sess.tabs || {}).length === 0) {
        delete state.sessions[sessionId];
        state.sessionOrder = state.sessionOrder.filter((id) => id !== sessionId);
        pruned += 1;
      }
    }
    return state;
  });
  return pruned;
}

// ============================================================================
// Auto-Naming via Gemini API (chrome.storage.sync for creds)
// ============================================================================

async function autoNamePrompt(text, { timeoutMs = 15000, modelOverride } = {}) {
  const { geminiApiKey = '', geminiModel = '' } = await chrome.storage.sync.get([
    'geminiApiKey',
    'geminiModel'
  ]);
  const apiKey = (geminiApiKey || '').trim();
  if (!apiKey) {
    console.warn('[llm-burst] Auto-naming failed: No Gemini API key configured');
    return { ok: false, error: 'No Gemini API key configured in Options' };
  }
  // Normalize model name - ensure it has "models/" prefix
  let model = (modelOverride || geminiModel || 'models/gemini-2.5-flash-lite').trim();
  if (!model.startsWith('models/')) {
    model = 'models/' + model;
  }
  console.log('[llm-burst] Auto-naming with model:', model);

  const prompt = [
    'Propose a short, distinctive tab‑group title for this conversation.',
    'Aim for 1–3 words (ideally two); go longer only if needed to clearly disambiguate from similar topics.',
    'Use Title Case. No emojis, brackets, quotes, code fences, or trailing punctuation.',
    'Include a concrete qualifier when helpful (e.g., product, jurisdiction, framework, year).',
    'Avoid generic labels (Chat, Notes, Draft, Brainstorm). Prefer a title that reads well in a browser tab; ≤ 24 characters when reasonable.',
    '',
    'Return only the title text.',
    '',
    String(text).slice(0, 10000) // cap input size
  ].join('\n');

  // Build URL with proper model path - don't encode the forward slash in "models/"
  const url = `https://generativelanguage.googleapis.com/v1beta/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const resp = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [{ text: prompt }]
          }
        ],
        generationConfig: {
          temperature: 0.4,
          maxOutputTokens: 40
        }
      })
    });
    clearTimeout(t);

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      const errorMsg = `Gemini API error: ${resp.status} ${resp.statusText} ${errText}`.trim();
      console.error('[llm-burst] Auto-naming API error:', errorMsg);
      return { ok: false, error: errorMsg };
    }

    const data = await resp.json();
    console.log('[llm-burst] Auto-naming API response:', data);
    
    const textOut =
      data?.candidates?.[0]?.content?.parts?.[0]?.text ||
      data?.candidates?.[0]?.output ||
      '';

    const title = sanitizeTitle(textOut);
    if (!title) {
      console.warn('[llm-burst] Auto-naming failed: Empty title from API');
      return { ok: false, error: 'No title returned by Gemini API' };
    }
    console.log('[llm-burst] Auto-naming successful:', title);
    return { ok: true, title };
  } catch (e) {
    const msg = e?.name === 'AbortError' ? 'Auto-naming timed out' : (e?.message || String(e));
    console.error('[llm-burst] Auto-naming exception:', msg, e);
    return { ok: false, error: msg };
  }
}

// ============================================================================
// Message Handling
// ============================================================================

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      const { type, ...params } = message || {};

      switch (type) {
        // -------------------------------------------------------------------
        // Basic ping (content.js bridge compatibility)
        // -------------------------------------------------------------------
        case 'llmburst-ping': {
          sendResponse({ ok: true, version: EXTENSION_VERSION });
          break;
        }

        // -------------------------------------------------------------------
        // ChatGPT: Enable Research via CDP trusted clicks
        // -------------------------------------------------------------------
        case 'llmburst-chatgpt-enable-research': {
          const tabId = sender?.tab?.id || params.tabId;
          if (!tabId) {
            sendResponse({ ok: false, error: 'No tabId available to debug' });
            break;
          }
          try {
            const result = await enableChatGPTResearchViaCDP(tabId, { timeoutMs: params.timeoutMs || 6000 });
            sendResponse({ ok: result.ok, activated: !!result.activated, error: result.error || null });
          } catch (e) {
            sendResponse({ ok: false, error: e?.message || String(e) });
          }
          break;
        }

        case 'llmburst-inject': {
          const tabId = sender?.tab?.id || params.tabId;
          if (!tabId) {
            sendResponse({ ok: false, error: 'No sender tab for injection' });
            break;
          }
          const provider = params.provider;
          if (!provider) {
            sendResponse({ ok: false, error: 'provider is required' });
            break;
          }
          const mode = params.mode === 'followup' ? 'followup' : 'submit';
          const prompt = String(params.prompt || '');
          if (!prompt.trim()) {
            sendResponse({ ok: false, error: 'prompt is required' });
            break;
          }
          const options = params.options && typeof params.options === 'object' ? params.options : {};
          try {
            const result = await injectIntoTab(tabId, provider, { mode, prompt, options });
            sendResponse(result);
          } catch (error) {
            sendResponse({ ok: false, error: error?.message || String(error) });
          }
          break;
        }

        // -------------------------------------------------------------------
        // New Session API (for popup)
        // -------------------------------------------------------------------
        case 'llmburst-get-sessions': {
          const { sessions, sessionOrder } = await loadState();
          sendResponse({ ok: true, sessions, order: sessionOrder });
          break;
        }

        case 'llmburst-start-new-session': {
          const { title = 'llm-burst', providers = [], prompt = '', options = {} } = params;
          if (!prompt || String(prompt).trim().length === 0) {
            sendResponse({ ok: false, error: 'Prompt is required' });
            break;
          }
          if (!Array.isArray(providers) || providers.length === 0) {
            sendResponse({ ok: false, error: 'At least one provider is required' });
            break;
          }
          const sessionId = generateSessionId();
          const dispatchId = await beginDispatchStatus('start-new-session', sessionId);
          try {
            const result = await handleNewSession(sessionId, title, providers, prompt, options, sender.tab?.windowId);
            await persistDispatchStatus('start-new-session', result, { dispatchId, prompt: String(prompt) });
            sendResponse({ ...result });
          } catch (e) {
            await persistDispatchStatus('start-new-session', {
              ok: false,
              error: e?.message || String(e),
              sessionId,
            }, { dispatchId, prompt: String(prompt) });
            sendResponse({ ok: false, error: e?.message || String(e) });
          }
          break;
        }

        case 'llmburst-follow-up': {
          const { sessionId, prompt = '' } = params;
          if (!sessionId) {
            sendResponse({ ok: false, error: 'sessionId is required' });
            break;
          }
          if (!prompt || String(prompt).trim().length === 0) {
            sendResponse({ ok: false, error: 'Prompt is required' });
            break;
          }
          const dispatchId = await beginDispatchStatus('follow-up', sessionId);
          try {
            const result = await handleFollowUp(sessionId, prompt);
            await persistDispatchStatus('follow-up', result, { dispatchId, prompt: String(prompt) });
            sendResponse({ ...result });
          } catch (e) {
            await persistDispatchStatus('follow-up', {
              ok: false,
              error: e?.message || String(e),
              sessionId,
            }, { dispatchId, prompt: String(prompt) });
            sendResponse({ ok: false, error: e?.message || String(e) });
          }
          break;
        }

        case 'llmburst-delete-session': {
          const { sessionId, closeTabs = false } = params;
          if (!sessionId) {
            sendResponse({ ok: false, error: 'sessionId is required' });
            break;
          }
          const result = await deleteSession(sessionId, !!closeTabs);
          sendResponse({ ok: true, ...result });
          break;
        }

        case 'llmburst-prune-sessions': {
          const prunedCount = await pruneSessions();
          sendResponse({ ok: true, prunedCount });
          break;
        }

        case 'llmburst-autoname': {
          const { text = '', timeoutMs = 15000, model } = params;
          if (!text || String(text).trim().length === 0) {
            sendResponse({ ok: false, error: 'Text is required' });
            break;
          }
          const res = await autoNamePrompt(text, { timeoutMs, modelOverride: model });
          sendResponse(res);
          break;
        }

        // -------------------------------------------------------------------
        // Legacy helpers (kept for compatibility with existing content bridge)
        // -------------------------------------------------------------------
        case 'llmburst-group': {
          if (!sender?.tab) throw new Error('No sender tab');

          const title = params.title || 'llm-burst';
          const color = params.color || DEFAULT_COLOR;
          let groupId = await ensureTabGroup(sender.tab.windowId, title, color);

          if (groupId) {
            await chrome.tabs.group({ groupId, tabIds: [sender.tab.id] });
          } else {
            groupId = await chrome.tabs.group({ 
              tabIds: [sender.tab.id],
              createProperties: { windowId: sender.tab.windowId }
            });
            await chrome.tabGroups.update(groupId, { 
              title,
              color: ALLOWED_COLORS.has(color) ? color : DEFAULT_COLOR,
              collapsed: false 
            });
          }

          if (params.sessionId) {
            trackWindowSession(params.sessionId, sender.tab.windowId);
          }

          sendResponse({ ok: true, groupId, tabId: sender.tab.id });
          break;
        }

        case 'llmburst-open-tabs': {
          const result = await openTabs(params.urls || [], {
            windowId: params.windowId,
            grouped: params.grouped !== false,
            groupTitle: params.groupTitle,
            groupColor: params.groupColor,
            active: params.active !== false
          });

          if (params.sessionId && result.tabs.length > 0) {
            trackWindowSession(params.sessionId, result.tabs[0].windowId);
          }

          sendResponse({ 
            ok: true, 
            tabs: result.tabs.map((t) => ({ id: t.id, windowId: t.windowId, url: t.url })),
            groupId: result.groupId 
          });
          break;
        }

        case 'llmburst-create-group': {
          const newGroupId = await addTabsToGroup(params.tabIds || [], null, {
            windowId: params.windowId,
            title: params.title || 'llm-burst',
            color: params.color || DEFAULT_COLOR
          });

          sendResponse({ ok: true, groupId: newGroupId });
          break;
        }

        case 'llmburst-combine-windows': {
          const combineResult = await combineWindows(params.sessionId, params.targetWindowId);
          sendResponse({ 
            ok: true, 
            targetWindowId: combineResult.targetWindowId,
            movedTabs: combineResult.movedTabs
          });
          break;
        }

        case 'llmburst-session-info': {
          const sessionId = params.sessionId;
          const windows = sessionWindows.get(sessionId) || new Set();
          sendResponse({ 
            ok: true, 
            sessionId,
            windows: Array.from(windows)
          });
          break;
        }

        default: {
          sendResponse({ ok: false, error: `Unknown message type: ${type}` });
        }
      }
    } catch (error) {
      console.error('Message handler error:', error);
      sendResponse({ 
        ok: false, 
        error: error?.message || String(error)
      });
    }
  })();

  return true; // Keep message channel open for async response
});

// ============================================================================
// Legacy: Combine windows (group tabs by original window into target window)
// ============================================================================

async function combineWindows(sessionId, targetWindowId = null) {
  try {
    const windowIds = sessionWindows.get(sessionId);
    if (!windowIds || windowIds.size === 0) {
      throw new Error(`No windows found for session ${sessionId}`);
    }

    if (!targetWindowId) {
      let maxTabs = 0;
      for (const winId of windowIds) {
        try {
          const tabs = await chrome.tabs.query({ windowId: winId });
          if (tabs.length > maxTabs) {
            maxTabs = tabs.length;
            targetWindowId = winId;
          }
        } catch (e) {
          windowIds.delete(winId);
        }
      }
    }

    if (!targetWindowId) {
      throw new Error('No valid target window found');
    }

    const movedTabs = [];
    for (const winId of windowIds) {
      if (winId === targetWindowId) continue;

      try {
        const tabs = await chrome.tabs.query({ windowId: winId });
        if (tabs.length > 0) {
          const tabIds = tabs.map((t) => t.id);
          await chrome.tabs.move(tabIds, { windowId: targetWindowId, index: -1 });
          movedTabs.push(...tabIds);

          await addTabsToGroup(tabIds, null, {
            windowId: targetWindowId,
            title: `Window ${winId}`,
            color: DEFAULT_COLOR
          });
        }
      } catch (e) {
        console.error(`Failed to move tabs from window ${winId}:`, e);
      }
    }

    await chrome.windows.update(targetWindowId, { focused: true });

    return { targetWindowId, movedTabs: movedTabs.length };
  } catch (error) {
    console.error('Failed to combine windows:', error);
    throw error;
  }
}

// ============================================================================
// Initialization & Event Hooks
// ============================================================================

chrome.runtime.onStartup.addListener(async () => {
  try {
    const data = await chrome.storage.local.get([
      'sessionWindows',
      'windowSessions',
      'sessions',
      'tabIndex',
      'sessionOrder'
    ]);

    // Restore legacy maps
    if (data.sessionWindows) {
      for (const [sessionId, windowIds] of data.sessionWindows) {
        sessionWindows.set(sessionId, new Set(windowIds));
      }
    }
    if (data.windowSessions) {
      for (const [windowId, sessionId] of data.windowSessions) {
        windowSessions.set(windowId, sessionId);
      }
    }

    // Prune sessions on startup
    const pruned = await pruneSessions();

    console.log('LLM Burst Helper initialized', {
      sessions: Object.keys(data.sessions || {}).length,
      windows: windowSessions.size,
      pruned
    });
  } catch (error) {
    console.error('Failed to restore session data:', error);
  }
});

chrome.windows.onRemoved.addListener(async (windowId) => {
  const sessionId = windowSessions.get(windowId);
  if (sessionId) {
    windowSessions.delete(windowId);
    const sessionsSet = sessionWindows.get(sessionId);
    if (sessionsSet) {
      sessionsSet.delete(windowId);
      if (sessionsSet.size === 0) {
        sessionWindows.delete(sessionId);
      }
    }
    await chrome.storage.local.set({
      sessionWindows: Array.from(sessionWindows.entries()).map(([k, v]) => [k, Array.from(v)]),
      windowSessions: Array.from(windowSessions.entries())
    });
  }

  // Additionally, remove any session tabs that belonged to this window
  await updateState(async (state) => {
    for (const [sid, sess] of Object.entries(state.sessions)) {
      const providers = Object.keys(sess.tabs || {});
      for (const provider of providers) {
        const info = sess.tabs[provider];
        if (info.windowId === windowId) {
          delete sess.tabs[provider];
          delete state.tabIndex[info.tabId];
        }
      }
      if (Object.keys(sess.tabs || {}).length === 0) {
        delete state.sessions[sid];
        state.sessionOrder = state.sessionOrder.filter((id) => id !== sid);
      }
    }
    return state;
  });
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  // Remove mappings for this tab
  await updateState(async (state) => {
    const idx = state.tabIndex[tabId];
    if (idx) {
      const { sessionId, provider } = idx;
      const sess = state.sessions[sessionId];
      if (sess && sess.tabs && sess.tabs[provider] && sess.tabs[provider].tabId === tabId) {
        delete sess.tabs[provider];
      }
      delete state.tabIndex[tabId];
      if (sess && Object.keys(sess.tabs || {}).length === 0) {
        delete state.sessions[sessionId];
        state.sessionOrder = state.sessionOrder.filter((id) => id !== sessionId);
      }
    }
    return state;
  });
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.url) {
    await updateState(async (state) => {
      const idx = state.tabIndex[tabId];
      if (idx) {
        const sess = state.sessions[idx.sessionId];
        const saved = sess?.tabs?.[idx.provider];
        if (saved && !conversationRoute(idx.provider, saved.url) && conversationRoute(idx.provider, changeInfo.url)) {
          saved.url = changeInfo.url;
        }
      }
      return state;
    });
  }
});

console.log('LLM Burst Helper background service worker loaded');

// =============================================================================
// Commands (keyboard shortcuts)
// =============================================================================

chrome.commands.onCommand.addListener(async (command) => {
  try {
    switch (command) {
      case 'open_launcher': {
        await chrome.windows.create({
          url: chrome.runtime.getURL('launcher.html'),
          type: 'popup', width: 420, height: 640
        });
        break;
      }
      default:
        // _execute_action is handled by Chrome automatically
        break;
    }
  } catch (e) {
    console.error('Command handling failed:', command, e);
  }
});
