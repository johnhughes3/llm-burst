/**
 * LLM Burst - ChatGPT Injector
 * Ported from llm_burst/sites/chatgpt.py (SUBMIT_JS and FOLLOWUP_JS).
 *
 * Exposes:
 *   window.llmBurst.injectors.CHATGPT = {
 *     submit: async ({ prompt, options: { research?: boolean, incognito?: boolean }}),
 *     followup: async ({ prompt })
 *   }
 *
 * Notes:
 * - Uses robust selectors for editor (#prompt-textarea, .ProseMirror).
 * - Tries to enable Deep Research via plus-menu or slash command fallback.
 * - Works even if background already navigated to Research/Incognito URLs.
 */
(function() {
  'use strict';

  const ns = (window.llmBurst = window.llmBurst || {});
  ns.injectors = ns.injectors || {};

  const u = ns.utils || {};
  const wait = u.wait || ((ms) => new Promise((resolve) => setTimeout(resolve, Number(ms) || 0)));
  const waitUntil = u.waitUntil || ((condition, timeout = 5000, interval = 100) => {
    return new Promise((resolve, reject) => {
      const start = Date.now();
      const tick = () => {
        let result = null;
        try { result = condition(); } catch { /* ignore */ }
        if (result) {
          resolve(result);
          return;
        }
        if (Date.now() - start >= timeout) {
          reject(new Error('Timeout waiting for condition'));
          return;
        }
        setTimeout(tick, interval);
      };
      tick();
    });
  });

  async function ensureEditorReady(timeout = 15000) {
    return waitUntil(
      () => getEditorElement(),
      timeout,
      100
    ).catch(() => null);
  }

  // ---------------------------------------------------------------------------
  // DOM Helper Functions for robust UI interaction
  // ---------------------------------------------------------------------------
  function now() { return performance ? performance.now() : Date.now(); }

  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  function jitter(ms) {
    // decorrelated jitter: random between 50%–150% of ms
    const f = 0.5 + Math.random();
    return Math.max(25, Math.floor(ms * f));
  }

  function normalizeText(s) {
    return (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (typeof u.visible === 'function' && !u.visible(el)) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const cs = window.getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) return false;
    // inert containers are non-interactive
    let n = el;
    while (n) {
      if (n.hasAttribute && (n.hasAttribute('inert') || n.getAttribute('aria-hidden') === 'true')) return false;
      n = n.parentNode;
    }
    return true;
  }

  async function waitForVisible(selector, { timeoutMs = 6000, signal } = {}) {
    const start = now();
    while (now() - start < timeoutMs) {
      if (signal?.aborted) throw new Error('aborted');
      const el = document.querySelector(selector);
      if (el && isVisible(el)) return el;
      await sleep(50);
    }
    return null;
  }

  // Wait until no subtree mutations for stableForMs (e.g., Radix menu finishing layout)
  async function waitForStableSubtree(root, { stableForMs = 180, timeoutMs = 4000, signal } = {}) {
    if (!root) return false;
    let lastTs = now();
    let resolved = false;

    return new Promise((resolve) => {
      const done = (ok) => { if (!resolved) { resolved = true; obs.disconnect(); resolve(!!ok); } };
      const obs = new MutationObserver(() => { lastTs = now(); });
      try { obs.observe(root, { childList: true, subtree: true, attributes: true }); } catch { done(false); return; }

      const tick = async () => {
        if (signal?.aborted) return done(false);
        const elapsed = now() - lastTs;
        if (elapsed >= stableForMs) return done(true);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);

      setTimeout(() => done(false), timeoutMs);
    });
  }

  async function clickInteractable(el) {
    if (!el) throw new Error('no element to click');
    try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch {}
    await sleep(16); // 1 frame for scroll
    const rect = el.getBoundingClientRect();
    if (!isVisible(el)) throw new Error('element not visible');
    // Dispatch pointer + mouse sequence to match browser semantics
    const opts = { bubbles: true, cancelable: true, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
    try { el.dispatchEvent(new PointerEvent('pointerdown', opts)); } catch {}
    try { el.dispatchEvent(new MouseEvent('mousedown', opts)); } catch {}
    try { el.dispatchEvent(new PointerEvent('pointerup', opts)); } catch {}
    try { el.dispatchEvent(new MouseEvent('mouseup', opts)); } catch {}
    try { el.click(); } catch {}
  }

  async function withRetries(fn, { tries = 3, baseMs = 120, deadlineMs = 12000 } = {}) {
    const start = now();
    let lastErr = null;
    for (let i = 0; i < tries; i++) {
      if (now() - start > deadlineMs) break;
      try { return await fn(i + 1); } catch (e) { lastErr = e; }
      await sleep(jitter(baseMs * Math.pow(2, i))); // 120ms, 240ms, 480ms (+jitter)
    }
    if (lastErr) throw lastErr;
    return null;
  }

  // Model/menu utilities
  function getModelTrigger() {
    // Prefers explicit label; falls back to haspopup=menu
    return document.querySelector('button[aria-label*="Model selector" i]') ||
           document.querySelector('button[aria-haspopup="menu"]');
  }

  function getOpenMenuRoot() {
    // Radix portals typically mark data-state="open". Prefer last visible portal to avoid selecting wrong menu.
    const menus = [...document.querySelectorAll([
      '[data-radix-portal] [role="menu"]',
      '[data-radix-portal] [data-state="open"]',
      '[role="menu"][data-orientation="vertical"][data-state="open"]',
      '[role="menu"]',
      '[role="listbox"]'
    ].join(','))].filter(isVisible);
    return menus.at(-1) || null;
  }

  function findMenuItemByText(root, regex) {
    if (!root) return null;
    const items = root.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [data-radix-collection-item], button, [tabindex]:not([tabindex="-1"])');
    for (const it of items) {
      const t = normalizeText(it.textContent);
      if (regex.test(t)) return it;
    }
    return null;
  }

  function researchRegex() {
    // covers "Pro Research", "Deep Research", "Research-grade intelligence"
    return /(?:\b(?:pro\s*)?(?:deep\s*)?research(?:-grade)?\b)/i;
  }

  function modelLabelIndicatesResearch(btn) {
    const txt = normalizeText(btn?.getAttribute('aria-label') || btn?.textContent || '');
    return /(?:\b(?:current model is\s*)?(?:pro\s*)?(?:deep\s*)?research(?:-grade)?\b)/i.test(txt);
  }

  function normalizeWhitespace(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
  }

  function getEditorElement() {
    const selectors = [
      '#prompt-textarea',
      '[data-testid="prompt-textarea"]',
      '.ProseMirror',
      '[contenteditable="true"][role="textbox"]',
      '[contenteditable="true"]',
      '[data-testid*="prompt" i]',
      'form textarea',
      'textarea[aria-label*="chat" i]',
      'textarea[placeholder*="message" i]'
    ];
    const seen = new Set();
    const candidates = [];
    for (const selector of selectors) {
      for (const candidate of document.querySelectorAll(selector)) {
        if (seen.has(candidate)) continue;
        seen.add(candidate);
        candidates.push(candidate);
      }
    }
    return candidates.find((candidate) => isVisible(candidate)) || null;
  }

  function getComposerRoot(editor = getEditorElement()) {
    if (!(editor instanceof HTMLElement)) return null;
    return editor.closest('form, [data-testid*="composer" i], [class*="composer" i]');
  }

  function editorTextMatches(element, expected) {
    if (!(element instanceof HTMLElement)) return false;
    const target = normalizeWhitespace(expected);
    if (element instanceof HTMLTextAreaElement) {
      const actual = normalizeWhitespace(element.value);
      return target ? actual.includes(target) : actual === '';
    }
    const actual = normalizeWhitespace(element.innerText || element.textContent || '');
    return target ? actual.includes(target) : actual === '';
  }

  function composerIsCleared(previousEditor) {
    if (editorTextMatches(previousEditor, '')) return true;
    // React may replace the contenteditable/textarea as part of submission.
    // In that case the old node retains its text while the new composer is
    // empty; treat the replacement as the successful send signal.
    const currentEditor = getEditorElement();
    return currentEditor !== previousEditor && editorTextMatches(currentEditor, '');
  }

  function isButtonDisabled(button) {
    if (!button) return true;
    if (button.disabled) return true;
    if (button.getAttribute('aria-disabled') === 'true') return true;
    if (button.hasAttribute('disabled') || button.hasAttribute('data-disabled')) return true;
    try {
      if (window.getComputedStyle(button).pointerEvents === 'none') return true;
    } catch {
      // ignore style lookup failures
    }
    return false;
  }

  async function tryExecCommandInsert(element, text) {
    if (!(element instanceof HTMLElement)) return false;
    try { element.focus({ preventScroll: true }); } catch {
      try { element.focus(); } catch { /* ignore */ }
    }
    await sleep(20);
    try { document.execCommand('selectAll', false); } catch { /* ignore */ }
    await sleep(10);
    try { document.execCommand('delete', false); } catch { /* ignore */ }
    await sleep(10);
    let inserted = false;
    try {
      inserted = document.execCommand('insertText', false, String(text || ''));
    } catch {
      inserted = false;
    }
    try {
      element.dispatchEvent(new InputEvent('input', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertText',
        data: String(text || '')
      }));
    } catch {
      try { element.dispatchEvent(new Event('input', { bubbles: true, cancelable: true })); } catch {}
    }
    await sleep(80);
    return inserted || editorTextMatches(element, text);
  }

  async function applyTextToEditor(element, text) {
    if (!(element instanceof HTMLElement)) {
      throw new Error('Editor element not found');
    }

    const value = String(text || '');
    await clickInteractable(element).catch(() => {
      try { element.focus(); } catch { /* ignore */ }
    });

    if (element instanceof HTMLTextAreaElement) {
      try {
        const descriptor = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value');
        if (descriptor?.set) {
          descriptor.set.call(element, value);
        } else {
          element.value = value;
        }
      } catch {
        element.value = value;
      }
      try {
        element.dispatchEvent(new InputEvent('input', {
          bubbles: true,
          cancelable: true,
          inputType: 'insertFromPaste',
          data: value
        }));
      } catch {
        element.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
      }
      element.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
      await sleep(80);
      if (!editorTextMatches(element, value)) {
        throw new Error('Editor did not accept textarea text');
      }
      return;
    }

    const execOk = await tryExecCommandInsert(element, value);
    if (execOk && editorTextMatches(element, value)) return;

    try {
      while (element.firstChild) element.removeChild(element.firstChild);
      const lines = value.split('\n');
      for (const line of lines) {
        const paragraph = document.createElement('p');
        paragraph.textContent = line || '\u00A0';
        element.appendChild(paragraph);
      }
      element.dispatchEvent(new InputEvent('beforeinput', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertFromPaste',
        data: value
      }));
      element.dispatchEvent(new InputEvent('input', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertFromPaste',
        data: value
      }));
      element.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
    } catch {
      try {
        element.textContent = value;
        element.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
      } catch {
        // handled by verification below
      }
    }

    await sleep(120);
    if (!editorTextMatches(element, value)) {
      throw new Error('Editor did not accept contenteditable text');
    }
  }

  const SEND_BUTTON_SELECTORS = [
    'button[data-testid="send-button"]',
    'button[data-testid="composer-send-button"]',
    'button[data-testid="chat-composer__send"]',
    'button[data-testid*="send" i]',
    'button[type="submit"]',
    'button[aria-label*="send" i]',
    'button[aria-label*="submit" i]',
    '[role="button"][aria-label*="send" i]',
    '[role="button"][data-testid*="send" i]'
  ];

  function getSendButtonCandidates(editor = null) {
    const seen = new Set();
    const candidates = [];
    const push = (element) => {
      if (!(element instanceof HTMLElement)) return;
      const clickable = element.closest('button, [role="button"]') || element;
      if (!(clickable instanceof HTMLElement) || seen.has(clickable) || !isVisible(clickable)) return;
      seen.add(clickable);
      candidates.push(clickable);
    };

    for (const selector of SEND_BUTTON_SELECTORS) {
      for (const element of document.querySelectorAll(selector)) {
        push(element);
      }
    }

    for (const button of document.querySelectorAll('button, [role="button"]')) {
      if (!(button instanceof HTMLElement) || !isVisible(button)) continue;
      const label = normalizeText((button.getAttribute('aria-label') || '') + ' ' + (button.textContent || ''));
      if (/\b(send|submit)\b/i.test(label)) push(button);
    }

    // Prefer the composer that owns the active editor. ChatGPT can render
    // other visible "Send" buttons (for example in a share/settings panel),
    // and a document-wide scan can otherwise submit the wrong control.
    const composerRoot = editor instanceof HTMLElement
      ? editor.closest('form, [data-testid*="composer" i], [class*="composer" i]')
      : null;
    const scopedCandidates = composerRoot
      ? candidates.filter((candidate) => composerRoot.contains(candidate))
      : candidates;
    // If an editor has a known composer root, an empty scoped result means
    // there is no valid send control for this editor; do not fall through to
    // an unrelated document-level button.
    const candidatesToSort = composerRoot ? scopedCandidates : candidates;

    candidatesToSort.sort((a, b) => {
      const aDisabled = isButtonDisabled(a) ? 1 : 0;
      const bDisabled = isButtonDisabled(b) ? 1 : 0;
      if (aDisabled !== bDisabled) return aDisabled - bDisabled;
      return b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom;
    });
    return candidatesToSort;
  }

  function findSendButtonCandidate({ requireEnabled = false, editor = null } = {}) {
    for (const candidate of getSendButtonCandidates(editor)) {
      if (requireEnabled && isButtonDisabled(candidate)) continue;
      return candidate;
    }
    return null;
  }

  async function waitForSendButtonEnabled(timeout = 9000, interval = 150, editor = null) {
    const start = now();
    while (now() - start < timeout) {
      const candidate = findSendButtonCandidate({ requireEnabled: true, editor });
      if (candidate) return candidate;
      await sleep(interval);
    }
    return null;
  }

  async function triggerKeyboardSendFallback(editor) {
    const target =
      (editor instanceof HTMLElement && editor.isConnected ? editor : document.activeElement) ||
      document.body ||
      document.documentElement;
    if (!(target instanceof HTMLElement)) return false;

    const combos = [
      { key: 'Enter', code: 'Enter' },
      { key: 'Enter', code: 'Enter', metaKey: true },
      { key: 'Enter', code: 'Enter', ctrlKey: true }
    ];

    for (const combo of combos) {
      try {
        target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...combo }));
        target.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, cancelable: true, ...combo }));
      } catch {
        // ignore keyboard fallback failures
      }
      await sleep(350);
      // A missing/disabled send button is not evidence that the key event was
      // handled. Only report success after the app has actually consumed the
      // composer text (ChatGPT clears it after a successful send).
      if (composerIsCleared(editor)) {
        return true;
      }
    }
    return false;
  }

  async function submitComposerPrompt(messageText) {
    if (!String(messageText || '').trim()) {
      throw new Error('Prompt must not be empty');
    }

    const ready = await ensureEditorReady(15000);
    const editorElement = getEditorElement() || ready;
    if (!(editorElement instanceof HTMLElement)) {
      throw new Error('Editor element not found');
    }

    console.log('Found editor element');
    await applyTextToEditor(editorElement, messageText);
    console.log('Text added to input');

    const sendButton = await waitForSendButtonEnabled(9000, 150, editorElement);
    if (sendButton) {
      console.log('Found send button');
      await clickInteractable(sendButton);
      const cleared = await waitUntil(() => composerIsCleared(editorElement), 4000, 100).catch(() => false);
      if (!cleared) {
        throw new Error('Send button clicked but composer was not cleared');
      }
      console.log('Send button clicked');
      return;
    }

    console.warn('Send button not found or enabled; trying keyboard fallback');
    const keyboardSent = await triggerKeyboardSendFallback(editorElement);
    if (keyboardSent) {
      console.log('Prompt submitted with keyboard fallback');
      return;
    }

    throw new Error('Send button not found or enabled after text insertion');
  }

  function isTemporaryChatActive() {
    const activeSelectors = [
      '[aria-label*="turn off temporary chat" i]',
      '[data-testid*="temporary" i][aria-label*="turn off" i]',
      '[aria-label*="temporary" i][aria-pressed="true"]',
      '[aria-label*="temporary" i][data-state="on"]',
      '[aria-label*="incognito" i][aria-pressed="true"]',
      '[aria-label*="incognito" i][data-state="on"]',
      '[data-testid*="temporary" i][aria-pressed="true"]',
      '[data-testid*="temporary" i][data-state="on"]'
    ];
    if ([...document.querySelectorAll(activeSelectors.join(','))].some(isVisible)) return true;

    // The temporary-chat URL is only a request to the app. ChatGPT can ignore
    // it during a redirect or restore a normal conversation, so never treat
    // the query string (or an extension-owned marker) as activation proof.
    const statusText = /\btemporary\s+chat\b/i;
    return [...document.querySelectorAll('h1, h2, h3, [role="heading"]')]
      .filter(isVisible)
      .some((heading) => statusText.test(normalizeText(heading.textContent || '')));
  }

  function findTemporaryChatControl() {
    const controls = [...document.querySelectorAll(
      'button, [role="button"], a[href], [data-testid*="temporary" i]'
    )]
      .map((element) => element.closest('button, [role="button"], a[href]') || element)
      .filter((control, index, all) => (
        control instanceof HTMLElement && isVisible(control) && all.indexOf(control) === index
      ));
    const editor = getEditorElement();
    const editorRect = editor?.getBoundingClientRect();
    const nearbyControls = editorRect
      ? controls.filter((control) => {
        const rect = control.getBoundingClientRect();
        return Math.abs(rect.top - editorRect.top) <= 240 && rect.bottom >= editorRect.top - 40;
      })
      : controls;
    const matchesTemporary = (control) => {
      const label = normalizeText(`${control.getAttribute('aria-label') || ''} ${control.textContent || ''}`);
      return /\b(?:temporary|incognito|private)\b/i.test(label);
    };
    return nearbyControls.find(matchesTemporary) || null;
  }

  async function enableTemporaryChatMode() {
    if (isTemporaryChatActive()) {
      console.log('Temporary Chat is already active');
      return true;
    }

    const control = findTemporaryChatControl();
    if (!control) {
      console.warn('Temporary Chat control not found');
      return false;
    }

    await clickInteractable(control);
    const activated = await waitUntil(() => isTemporaryChatActive(), 5000, 120).catch(() => false);
    if (!activated) {
      console.warn('Temporary Chat click was not confirmed');
      return false;
    }
    console.log('Temporary Chat enabled successfully');
    return true;
  }

  // ---------------------------------------------------------------------------
  // Ported logic: automateOpenAIChat (submit)
  // ---------------------------------------------------------------------------
  function automateOpenAIChat(messageText, useResearch, useIncognito) {
    return new Promise((resolve, reject) => {
      try {
        console.log(`Starting ChatGPT automation. Research mode: ${useResearch}, Incognito mode: ${useIncognito}`);

        // Function to handle research mode and prompt input
        async function handleResearchAndPrompt() {
          if (useResearch === 'Yes') {
            console.log('Research mode requested. Enabling deep research mode...');
            const ok = await enableDeepResearchMode();
            if (!ok) {
              console.warn('Research mode not activated. Will NOT submit.');
              throw new Error('Research mode was requested but not activated; submission aborted');
            }
            console.log('Deep research mode enabled successfully');
            await sleep(1200);
          }
          await submitComposerPrompt(messageText);
        }

        (async () => {
          if (useIncognito === 'Yes') {
            const activated = await enableTemporaryChatMode();
            if (!activated) {
              throw new Error('Temporary Chat was requested but not activated; submission aborted');
            }
            // Let the composer remount after the mode switch before inserting
            // text. This is also important when the URL was already temporary
            // and only the editor is still loading.
            await sleep(800);
          }
          await handleResearchAndPrompt();
          resolve();
        })().catch((error) => reject(error));

        // Enable research mode by selecting Pro Research model
        async function enableDeepResearchMode() {
          console.log('🚀 Enabling Research: starting');
          const deadlineMs = 14000;

          // 0) Current ChatGPT composer flow: Add files and more → Deep
          // research. This is the user-facing path and is intentionally
          // scoped to the active composer so sidebar Research links cannot
          // masquerade as activation.
          try {
            const composerResult = await selectViaComposerPlus();
            if (composerResult.ok) return true;
            if (composerResult.available) {
              console.warn('[PlusMenu] Composer research action was present but activation was not confirmed');
              return false;
            }
          } catch (e) {
            console.warn('[PlusMenu] Composer path failed:', e);
            return false;
          }

          // 1) Legacy CDP trusted click with 3x retries. Use it only when
          // the current composer path is unavailable.
          try {
            if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
              // Try CDP up to 3 times with increasing delays for page load
              for (let cdpAttempt = 1; cdpAttempt <= 3; cdpAttempt++) {
                console.log(`[CDP] Attempt ${cdpAttempt}/3: Requesting background Research activation…`);

                // Wait longer on each retry for page to fully load
                if (cdpAttempt > 1) {
                  const delayMs = cdpAttempt * 800; // 800ms, 1600ms
                  console.log(`[CDP] Waiting ${delayMs}ms for page to stabilize...`);
                  await sleep(delayMs);
                }

                // Safer promise wrapper for MV3 compatibility
                const resp = await new Promise((resolve) => {
                  try {
                    chrome.runtime.sendMessage({ type: 'llmburst-chatgpt-enable-research', timeoutMs: 8000 }, resolve);
                  } catch (e) {
                    resolve(null);
                  }
                });

                if (resp?.ok) {
                  // If background CDP already positively verified activation, trust it
                  if (resp.activated === true) {
                    console.log(`✅ [CDP] Background reports Research activated on attempt ${cdpAttempt}`);
                    return true;
                  }
                  const verified = await verifyResearchActive({ deadlineMs: 4000 });
                  if (verified) {
                    console.log(`✅ [CDP] Research activated successfully on attempt ${cdpAttempt}`);
                    return true;
                  }
                  console.warn(`[CDP] Attempt ${cdpAttempt}: Click sequence ok but verification failed`);
                } else {
                  console.warn(`[CDP] Attempt ${cdpAttempt}: Background returned error:`, resp?.error || 'unknown');
                }
              }
              console.log('[CDP] All 3 attempts failed, falling back to other methods...');
            }
          } catch (e) {
            console.warn('[CDP] Exception:', e);
          }

          // 2) Legacy model selector menu
          try {
            const ok = await withRetries(async (attempt) => {
              console.log(`[ModelMenu] Attempt ${attempt}`);
              let trigger = await waitForVisible('button[aria-label*="Model selector" i], button[aria-haspopup="menu"]', { timeoutMs: 5000 });
              if (!trigger) throw Object.assign(new Error('E_MODEL_TRIGGER_NOT_FOUND'), { code: 'E_MODEL_TRIGGER_NOT_FOUND' });

              await clickInteractable(trigger);

              // Wait for Radix menu to be open and stable
              const menuOpen = await waitForMenuOpenStable({ timeoutMs: 4000 });
              if (!menuOpen) throw Object.assign(new Error('E_MENU_NOT_OPEN'), { code: 'E_MENU_NOT_OPEN' });

              // Require at least a few items and stability
              const item = findMenuItemByText(menuOpen, researchRegex());
              if (!item) {
                // If not found, let it stabilize a bit more and retry once per attempt
                await waitForStableSubtree(menuOpen, { stableForMs: 220, timeoutMs: 1200 });
              }
              const researchItem = findMenuItemByText(menuOpen, researchRegex());
              if (!researchItem) throw Object.assign(new Error('E_OPTION_NOT_FOUND'), { code: 'E_OPTION_NOT_FOUND' });

              await clickInteractable(researchItem);

              // Menu likely closes; Verify by label or re-open to check aria-checked
              const verified = await verifyResearchActive({ deadlineMs: 5000 });
              if (!verified) throw Object.assign(new Error('E_VERIFY_FAILED'), { code: 'E_VERIFY_FAILED' });

              return true;
            }, { tries: 3, baseMs: 140, deadlineMs });
            if (ok) return true;
          } catch (e) {
            console.warn('[ModelMenu] Failed:', e?.code || e);
          }

          // 3) Legacy model selector with keyboard navigation
          try {
            const ok = await withRetries(async (attempt) => {
              console.log(`[ModelKB] Attempt ${attempt}`);
              const trigger = await waitForVisible('button[aria-label*="Model selector" i], button[aria-haspopup="menu"]', { timeoutMs: 4000 });
              if (!trigger) throw new Error('E_MODEL_TRIGGER_NOT_FOUND');

              await clickInteractable(trigger);
              const menu = await waitForMenuOpenStable({ timeoutMs: 3000 });
              if (!menu) throw new Error('E_MENU_NOT_OPEN');

              // Ensure first item is focused
              const target = menu.contains(document.activeElement) ? document.activeElement : menu.querySelector('[role="menuitem"],[role="menuitemradio"],[role="option"]');
              target?.focus();

              // Try typeahead "r" or "p" first
              const keys = ['r','p'];
              for (const k of keys) {
                const keyTarget = document.activeElement || target;
                keyTarget?.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
                await sleep(100);
                const active = document.activeElement;
                if (active && researchRegex().test(normalizeText(active.textContent))) {
                  active.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
                  const okv = await verifyResearchActive({ deadlineMs: 4000 });
                  if (okv) return true;
                }
              }

              // Fallback: iterate a few ArrowDowns
              for (let i = 0; i < 15; i++) {
                const keyTarget = document.activeElement || target;
                keyTarget?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
                await sleep(60);
                const active = document.activeElement;
                if (active && researchRegex().test(normalizeText(active.textContent))) {
                  active.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
                  const okv = await verifyResearchActive({ deadlineMs: 4000 });
                  if (okv) return true;
                }
              }

              throw new Error('E_OPTION_NOT_FOUND');
            }, { tries: 2, baseMs: 180, deadlineMs: 8000 });
            if (ok) return true;
          } catch (e) {
            console.warn('[ModelKB] Failed:', e?.code || e);
          }

          // 4) Legacy slash command fallback
          try {
            const ok = await slashCommandFallback();
            if (ok) return true;
          } catch (e) {
            console.warn('[Slash] Failed:', e);
          }

          console.warn('Research activation failed after all strategies.');
          return false;

          // ---- local helpers ----
          async function waitForMenuOpenStable({ timeoutMs = 4000 } = {}) {
            const start = now();
            while (now() - start < timeoutMs) {
              const menu = getOpenMenuRoot();
              if (menu && isVisible(menu)) {
                const ok = await waitForStableSubtree(menu, { stableForMs: 180, timeoutMs: Math.max(250, timeoutMs - (now() - start)) });
                if (ok) return menu;
              }
              await sleep(50);
            }
            return null;
          }

          async function verifyResearchActive({ deadlineMs = 5000 } = {}) {
            const start = now();

            // Strong signal 0: Composer pill indicating Research mode
            const hasResearchPill = () => {
              // Look only inside the active composer. A sidebar can contain
              // several Research project links and must never count as mode
              // activation.
              const composerRoot = getComposerRoot();
              if (!composerRoot) return false;
              const nodes = composerRoot.querySelectorAll(
                'button.__composer-pill[aria-label*="research" i], [aria-label*="research" i].__composer-pill, .composer-mode-pill, [data-testid*="research" i]'
              );
              for (const n of nodes) {
                if (!isVisible(n)) continue;
                const t = normalizeText((n.textContent || '') + ' ' + (n.getAttribute('aria-label') || ''));
                if (/\bresearch\b/i.test(t)) return true;
              }
              return false;
            };

            // 1) Poll for the composer Research pill first (label updates can lag)
            while (now() - start < deadlineMs) {
              if (hasResearchPill()) {
                console.log('✅ Research verified via composer pill');
                return true;
              }
              // Also check model selector label in the same loop
              const btn = getModelTrigger();
              if (btn && modelLabelIndicatesResearch(btn)) {
                console.log('✅ Research verified via model button label');
                return true;
              }
              await sleep(180);
            }

            // 2) As a fallback, re-open the model menu and check aria-checked
            try {
              const trigger = getModelTrigger();
              if (trigger) {
                await clickInteractable(trigger);
                const menu = await waitForMenuOpenStable({ timeoutMs: 1200 });
                if (menu) {
                  const checkedItem = menu.querySelector('[role="menuitemradio"][aria-checked="true"], [role="menuitem"][aria-selected="true"]');
                  if (checkedItem && researchRegex().test(normalizeText(checkedItem.textContent))) {
                    console.log('✅ Research verified via menu aria-checked');
                    // Close menu - try multiple approaches
                    try { menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } catch {}
                    try { trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } catch {}
                    try { document.body.click(); } catch {}
                    return true;
                  }
                }
              }
            } catch {}
            return false;
          }

          async function selectViaComposerPlus() {
            const composerRoot = getComposerRoot();
            if (!composerRoot) return { available: false, ok: false };

            const controls = [...composerRoot.querySelectorAll('button, [role="button"]')]
              .filter((control) => isVisible(control) && !isButtonDisabled(control));
            const plusButton = controls.find((button) => {
              const testId = normalizeText(button.getAttribute('data-testid') || '');
              const label = normalizeText(`${button.getAttribute('aria-label') || ''} ${button.textContent || ''}`);
              const hasPlusIcon = button.querySelector('svg path[d*="M12 5v14"], svg path[d*="M19 12h-14"], svg path[d*="M12 19v-14"]');
              return testId === 'composer-plus-btn' || /add files and more|attach|plus|more/i.test(label) || !!hasPlusIcon;
            });
            if (!plusButton) return { available: false, ok: false };

            console.log('[PlusMenu] Found plus button, clicking...');
            await clickInteractable(plusButton);

            const menu = await waitForComposerResearchPanel(3000);
            if (!menu) return { available: true, ok: false };

            await waitForStableSubtree(menu, { stableForMs: 150, timeoutMs: 1000 });

            const deepResearchItem = isComposerResearchAction(menu)
              ? menu
              : findMenuItemByText(menu, /\bdeep\s*research\b/i);
            if (!deepResearchItem) return { available: true, ok: false };

            console.log('[PlusMenu] Clicking Deep research option...');
            await clickInteractable(deepResearchItem);
            return { available: true, ok: await verifyResearchActive({ deadlineMs: 4000 }) };
          }

          async function waitForComposerResearchPanel(timeoutMs = 3000) {
            const start = now();
            const selectors = [
              '[data-testid*="composer" i] [role="menu"]',
              '[data-testid*="composer" i][role="menu"]',
              '[data-testid*="composer" i][data-state="open"]',
              '[role="menu"][data-state="open"]',
              '[role="listbox"][data-state="open"]',
              '.popover-content[data-state="open"]',
              '[data-radix-portal][data-state="open"]'
            ].join(',');
            while (now() - start < timeoutMs) {
              const directAction = [...document.querySelectorAll('button, [role="button"], [role="menuitem"]')]
                .find((candidate) => isComposerResearchAction(candidate));
              if (directAction) return directAction;

              const candidates = [...document.querySelectorAll(selectors)]
                .filter(isVisible)
                .filter((candidate) => {
                  const text = normalizeText(candidate.textContent || '');
                  return /\bdeep\s*research\b/i.test(text) && /get a detailed report/i.test(text);
                })
                .sort((a, b) => a.textContent.length - b.textContent.length);
              if (candidates[0]) return candidates[0];
              await sleep(50);
            }
            return null;
          }

          function isComposerResearchAction(element) {
            if (!(element instanceof HTMLElement) || !isVisible(element)) return false;
            const text = normalizeText(`${element.getAttribute('aria-label') || ''} ${element.textContent || ''}`);
            return /\bdeep\s*research\b/i.test(text) && /get a detailed report/i.test(text);
          }
        }

        // Slash command fallback for deep research
        async function slashCommandFallback() {
          try {
            console.log('Using slash command approach...');

            function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
            async function waitForElement(selector, timeout = 5000, maxRetries = 50) {
              const start = Date.now();
              let retries = 0;
              while (Date.now() - start < timeout && retries < maxRetries) {
                const el = document.querySelector(selector);
                if (el) return el;
                await sleep(100);
                retries++;
              }
              if (retries >= maxRetries) {
                console.log(`Max retries (${maxRetries}) reached while waiting for element: ${selector}`);
              }
              return null;
            }

            const textArea = document.querySelector(
              '#prompt-textarea, [data-testid="prompt-textarea"], .ProseMirror, [role="paragraph"]'
            );

            if (!textArea) {
              console.log('Text area not found for slash command');
              return false;
            }

            console.log('Found text area, focusing and typing slash...');
            try { textArea.click(); textArea.focus(); } catch {}
            await sleep(200);

            // Clear existing content
            try { textArea.innerHTML = ''; } catch {}

            // Dispatch beforeinput/input/keydown to trigger command menu
            try {
              const beforeInputEvent = new InputEvent('beforeinput', {
                inputType: 'insertText',
                data: '/',
                bubbles: true,
                cancelable: true
              });
              textArea.dispatchEvent(beforeInputEvent);
            } catch {}

            try { textArea.textContent = '/'; } catch {}

            try {
              const inputEvent = new InputEvent('input', {
                inputType: 'insertText',
                data: '/',
                bubbles: true
              });
              textArea.dispatchEvent(inputEvent);
            } catch {}

            try {
              const keydownEvent = new KeyboardEvent('keydown', {
                key: '/',
                code: 'Slash',
                keyCode: 191,
                bubbles: true,
                cancelable: true
              });
              textArea.dispatchEvent(keydownEvent);
            } catch {}

            // Wait for the command menu
            const commandMenu = await waitForElement(
              '[role="listbox"], [role="menu"], [data-radix-portal], .command-menu, [data-testid*="command-menu"]',
              3000
            );

            if (!commandMenu) {
              console.log('Command menu did not appear after typing slash');
              try {
                textArea.innerHTML = '';
                textArea.dispatchEvent(new Event('input', { bubbles: true }));
              } catch {}
              return false;
            }

            console.log('Command menu appeared, looking for Deep research option...');

            const menuItems = commandMenu.querySelectorAll(
              '[role="option"], [role="menuitem"], [data-testid*="menu-item"], div[class*="item"], button'
            );

            let deepResearchOption = null;
            for (const item of menuItems) {
              const text = (item.textContent || '').trim().toLowerCase();
              if (text.includes('deep research') || text === 'deep research') {
                deepResearchOption = item;
                console.log(`Found Deep research option: "${text}"`);
                break;
              }
            }

            if (deepResearchOption) {
              console.log('Clicking Deep research option...');
              deepResearchOption.click();
              const pill = await waitForElement('button.__composer-pill[aria-label*="Research" i], [aria-label*="Research" i].__composer-pill, .composer-mode-pill, [data-testid*="research"]', 3000);
              if (pill) {
                console.log('Deep research enabled via slash command!');
                return true;
              }
              console.warn('Slash: clicked item but pill not visible');
              return false;
            } else {
              console.log('Deep research option not found in command menu');
              try {
                textArea.innerHTML = '';
                textArea.dispatchEvent(new Event('input', { bubbles: true }));
              } catch {}
              return false;
            }
          } catch (error) {
            console.log('Slash command approach failed:', error);
            return false;
          }
        }

      } catch (error) {
        reject(`Error: ${error}`);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Ported logic: chatGPTFollowUpMessage (follow-up)
  // ---------------------------------------------------------------------------
  function chatGPTFollowUpMessage(messageText) {
    return new Promise((resolve, reject) => {
      try {
        submitComposerPrompt(messageText)
          .then(resolve)
          .catch((error) => reject(error?.message || String(error)));
      } catch (error) {
        reject(`Error: ${error}`);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Injector registration
  // ---------------------------------------------------------------------------
  ns.injectors.CHATGPT = {
    submit: async ({ prompt, options }) => {
      await ensureEditorReady(15000).catch(() => {});
      const research = options && options.research ? 'Yes' : 'No';
      const incognito = options && options.incognito ? 'Yes' : 'No';
      return automateOpenAIChat(String(prompt || ''), research, incognito);
    },
    followup: async ({ prompt, options }) => {
      if (options?.incognito && !isTemporaryChatActive()) {
        throw new Error('Temporary Chat is required for a private follow-up; active private chat was not confirmed');
      }
      await ensureEditorReady(15000).catch(() => {});
      return chatGPTFollowUpMessage(String(prompt || ''));
    }
  };

  try { console.debug('LLM Burst ChatGPT injector loaded'); } catch {}
})();
