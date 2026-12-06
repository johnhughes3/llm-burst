/**
 * LLM Burst - Gemini Injector
 * Ported from llm_burst/sites/gemini.py (SUBMIT_JS and FOLLOWUP_JS).
 *
 * Exposes:
 *   window.llmBurst.injectors.GEMINI = {
 *     submit: async ({ prompt, options: { research?: boolean }}),
 *     followup: async ({ prompt })
 *   }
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
        if (result) return resolve(result);
        if (Date.now() - start >= timeout) return reject(new Error('Timeout waiting for condition'));
        setTimeout(tick, interval);
      };
      tick();
    });
  });

  const visible = typeof u.visible === 'function'
    ? u.visible.bind(u)
    : (el) => {
        if (!el) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        const opacity = Number(style.opacity);
        if (Number.isFinite(opacity) && opacity === 0) return false;
        const rect = el.getBoundingClientRect?.();
        return !!rect && rect.width > 0 && rect.height > 0;
      };

  const simulateFocusSequence = typeof u.simulateFocusSequence === 'function'
    ? u.simulateFocusSequence.bind(u)
    : (element) => {
        if (!element) return;
        try { element.focus({ preventScroll: true }); } catch {
          try { element.focus(); } catch { /* ignore */ }
        }
      };

  const simulateButtonClick = typeof u.simulateButtonClick === 'function'
    ? u.simulateButtonClick.bind(u)
    : (element) => {
        if (!(element instanceof HTMLElement)) return;
        try { element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
        const rect = element.getBoundingClientRect();
        const opts = {
          bubbles: true,
          cancelable: true,
          button: 0,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
        };
        try { element.dispatchEvent(new PointerEvent('pointerdown', opts)); } catch {}
        try { element.dispatchEvent(new MouseEvent('mousedown', opts)); } catch {}
        try { element.dispatchEvent(new PointerEvent('pointerup', opts)); } catch {}
        try { element.dispatchEvent(new MouseEvent('mouseup', opts)); } catch {}
        try { element.dispatchEvent(new MouseEvent('click', opts)); } catch {}
      };

  const setContentEditableText = typeof u.setContentEditableText === 'function'
    ? u.setContentEditableText.bind(u)
    : (element, text) => {
        if (!element) throw new Error('setContentEditableText fallback: no element provided');
        const normalizedText = String(text ?? '');
        const editableMode = String(
          element.getAttribute('contenteditable') || element.contentEditable || ''
        ).toLowerCase();
        if (editableMode === 'plaintext-only') {
          element.textContent = normalizedText;
          try {
            element.dispatchEvent(new InputEvent('input', {
              bubbles: true,
              cancelable: true,
              inputType: 'insertText',
              data: normalizedText
            }));
          } catch {
            try { element.dispatchEvent(new Event('input', { bubbles: true, cancelable: true })); } catch {}
          }
          return;
        }
        while (element.firstChild) element.removeChild(element.firstChild);
        const lines = normalizedText.split('\n');
        for (const line of lines) {
          const p = document.createElement('p');
          p.textContent = line || '\u00A0';
          element.appendChild(p);
        }
        try { element.dispatchEvent(new Event('input', { bubbles: true, cancelable: true })); } catch {}
      };

  const setTextareaText = typeof u.setTextareaText === 'function'
    ? u.setTextareaText.bind(u)
    : (textarea, text) => {
        if (!(textarea instanceof HTMLTextAreaElement)) {
          throw new Error('setTextareaText fallback: expected textarea element');
        }
        textarea.value = String(text);
        try { textarea.dispatchEvent(new Event('input', { bubbles: true, cancelable: true })); } catch {}
        try {
          const end = textarea.value.length;
          textarea.selectionStart = textarea.selectionEnd = end;
        } catch {
          /* ignore */
        }
      };

  const isDisabled = typeof u.isDisabled === 'function'
    ? u.isDisabled.bind(u)
    : (btn) => {
        if (!btn) return true;
        if (btn.disabled) return true;
        const aria = btn.getAttribute?.('aria-disabled');
        if (aria === 'true') return true;
        if (btn.classList?.contains('disabled')) return true;
        const style = window.getComputedStyle(btn);
        if (style.pointerEvents === 'none') return true;
        return false;
      };

  const EDITOR_PRIMARY_SELECTORS = [
    '.ql-editor',
    '[data-lexical-editor="true"][contenteditable="true"]',
    '[data-lexical-editor="true"][contenteditable="plaintext-only"]',
    '[role="textbox"][contenteditable="true"]',
    '[role="textbox"][contenteditable="plaintext-only"]',
    '[contenteditable="true"][aria-label*="Gemini" i]',
    '[contenteditable="plaintext-only"][aria-label*="Gemini" i]',
    '[contenteditable="true"][aria-label*="message" i]',
    '[contenteditable="plaintext-only"][aria-label*="message" i]',
    'textarea[aria-label*="Gemini" i]',
    'textarea[aria-label*="message" i]',
    'textarea[name="message"]',
    'textarea[data-testid*="chat-input"]',
    'textarea[data-testid*="composer"]',
  ];

  const EDITOR_FALLBACK_SELECTORS = [
    '[role="textbox"][contenteditable]',
    '[contenteditable="true"]',
    '[contenteditable="plaintext-only"]',
    '[contenteditable]:not([contenteditable="false"])',
    'textarea',
  ];

  function isEditableCandidate(node) {
    if (!(node instanceof HTMLElement)) return false;
    if (!visible(node)) return false;
    if (node instanceof HTMLTextAreaElement) {
      if (node.disabled) return false;
      if (node.hasAttribute('readonly')) return false;
      return true;
    }
    const editable = node.getAttribute('contenteditable');
    if (editable && editable.toLowerCase() === 'false') return false;
    if (node.getAttribute('aria-hidden') === 'true') return false;
    return true;
  }

  function collectEditorCandidates() {
    const seen = new Set();
    const collected = [];
    const push = (el, priority) => {
      if (!(el instanceof HTMLElement)) return;
      if (seen.has(el)) return;
      if (!isEditableCandidate(el)) return;
      collected.push({ el, priority });
      seen.add(el);
    };

    for (const selector of EDITOR_PRIMARY_SELECTORS) {
      const nodes = document.querySelectorAll(selector);
      for (const node of nodes) {
        push(node, 0);
      }
    }
    for (const selector of EDITOR_FALLBACK_SELECTORS) {
      const nodes = document.querySelectorAll(selector);
      for (const node of nodes) {
        push(node, 1);
      }
    }

    collected.sort((a, b) => a.priority - b.priority);
    return collected.map((entry) => entry.el);
  }

  function pickEditorCandidate() {
    const candidates = collectEditorCandidates();
    return candidates.length > 0 ? candidates[0] : null;
  }

  async function ensureEditorReady(timeout = 15000, interval = 120) {
    try {
      const editor = await waitUntil(() => pickEditorCandidate(), timeout, interval);
      return editor instanceof HTMLElement ? editor : null;
    } catch {
      return null;
    }
  }

  function normalizeWhitespace(value) {
    return String(value ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function editorTextMatches(element, expected) {
    if (!(element instanceof HTMLElement) || !element.isConnected) return false;
    const actual = element instanceof HTMLTextAreaElement ? element.value : element.innerText;
    return normalizeWhitespace(actual) === normalizeWhitespace(expected);
  }

  function tryNativeInsertion(editor, text) {
    if (!editor.isConnected || document.activeElement !== editor) return false;
    const selection = window.getSelection();
    if (!selection) return false;
    try {
      const range = document.createRange();
      range.selectNodeContents(editor);
      selection.removeAllRanges();
      selection.addRange(range);
      // The command edits the document selection. Keep it inside the intended
      // composer even when Gemini replaces the editor during hydration.
      if (!selection.rangeCount || !editor.contains(selection.getRangeAt(0).commonAncestorContainer)) return false;
      return document.execCommand('insertText', false, text);
    } catch {
      return false;
    }
  }

  async function prepareComposer(text) {
    let editor = await ensureEditorReady();
    if (!editor) throw new Error('Gemini editor element not found');
    for (let attempt = 0; attempt < 2; attempt++) {
      simulateFocusSequence(editor);
      if (editor instanceof HTMLTextAreaElement) {
        setTextareaText(editor, text);
      } else if (!tryNativeInsertion(editor, text) || !editorTextMatches(editor, text)) {
        setContentEditableText(editor, text);
      }
      // Let Quill reconcile the input. Reinsert only if hydration replaced
      // this node, and only before any submission action has been attempted.
      await wait(60);
      if (editorTextMatches(editor, text)) return editor;
      const replacement = pickEditorCandidate();
      if (!replacement || replacement === editor) break;
      editor = replacement;
    }
    throw new Error('Gemini did not retain the prompt in its composer');
  }

  async function waitForSendButtonEnabled(editor, timeout = 9000) {
    const form = editor.closest('form');
    return waitUntil(() => {
      const buttons = (form || document).querySelectorAll('button, [role="button"]');
      for (const button of buttons) {
        if (!visible(button) || isDisabled(button)) continue;
        const label = normalizeWhitespace(button.getAttribute('aria-label') || button.textContent);
        if (/^(?:send|submit)(?: (?:message|prompt|query))?(?:\s*\(.*\))?$/i.test(label)) return button;
        // Support icon-only send controls without choosing feedback, stop, or
        // retry buttons from previous turns.
        if (!label && (button.matches('.send-button, [data-testid="send-button"]') ||
            (form && button.matches('button[type="submit"]')))) return button;
      }
      return null;
    }, timeout, 120).catch(() => null);
  }

  const SUBMISSION_INDICATOR_PATTERN = /^(?:(?:start|begin|confirm)(?:ing)?\s+(?:deep\s+)?research|(?:stop\s+)?(?:generating|researching))(?:[.…]+)?$/i;

  function visibleSubmissionIndicators() {
    const indicators = new Set();
    const selector = 'button, [role="button"], [role="status"], [role="progressbar"], [aria-live]';
    for (const element of document.querySelectorAll(selector)) {
      if (!(element instanceof HTMLElement) || !visible(element)) continue;
      const label = normalizeWhitespace(element.getAttribute('aria-label') || '');
      const text = normalizeWhitespace(element.textContent || '');
      if (!SUBMISSION_INDICATOR_PATTERN.test(label) && !SUBMISSION_INDICATOR_PATTERN.test(text)) continue;
      const identity = element.id || element.getAttribute('data-testid') || '';
      indicators.add(`${element.tagName}:${identity}:${label}:${text}`);
    }
    return indicators;
  }

  function hasSubmissionEvidence(
    editor,
    { acceptedButton = null, beforeIndicators = new Set() } = {},
  ) {
    if (editor instanceof HTMLElement && editorTextMatches(editor, '')) return true;

    // Provider status must be a newly visible, targeted control. Do not inspect
    // document.body text: a prior answer or the user's prompt can contain words
    // such as "generating" or "start research" without a submission occurring.
    const currentIndicators = visibleSubmissionIndicators();
    for (const indicator of currentIndicators) {
      if (!beforeIndicators.has(indicator)) return true;
    }

    // A disabled transition on the exact button that was enabled before the
    // click is a positive composer-control transition. A disabled button on the
    // keyboard path is not evidence because that was the initial state.
    if (acceptedButton instanceof HTMLElement && isDisabled(acceptedButton)) return true;
    return false;
  }

  async function waitForSubmissionAccepted(
    editor,
    timeout = 2500,
    interval = 120,
    { acceptedButton = null, beforeIndicators = new Set() } = {},
  ) {
    try {
      await waitUntil(() => {
        if (hasSubmissionEvidence(editor, { acceptedButton, beforeIndicators })) return true;
        return null;
      }, timeout, interval);
      return true;
    } catch {
      return false;
    }
  }

  async function clickSendButton(sendButton, editor) {
    if (!(sendButton instanceof HTMLElement)) return false;
    if (isDisabled(sendButton)) return false;
    try { sendButton.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
    const beforeIndicators = visibleSubmissionIndicators();
    simulateButtonClick(sendButton);
    // A provider click is intentionally single-shot. Retrying here can submit
    // the same prompt twice when the provider's receipt is delayed.
    return waitForSubmissionAccepted(editor, 2500, 120, {
      acceptedButton: sendButton,
      beforeIndicators,
    });
  }

  function triggerKeyboardSendFallback(editor) {
    // An application can acknowledge Enter asynchronously. Submit once and
    // wait for its receipt instead of replaying Enter with modifier keys.
    for (const type of ['keydown', 'keyup']) {
      editor.dispatchEvent(new KeyboardEvent(type, {
        key: 'Enter', code: 'Enter', bubbles: true, cancelable: true,
      }));
    }
  }

  // ---------------------------------------------------------------------------
  // Ported logic: automateGeminiChat + helpers (submit)
  // ---------------------------------------------------------------------------
  async function enableCanvas() {
    try {
      console.log('Attempting to enable Canvas mode on Gemini...');

      // Wait for the Tools button to appear (up to 10 seconds)
      let toolsButton = null;
      const maxAttempts = 20;
      for (let i = 0; i < maxAttempts; i++) {
        toolsButton = document.querySelector('button.toolbox-drawer-button') ||
                     document.querySelector('[aria-label*="Tools"]') ||
                     document.querySelector('[aria-label*="toolbox"]') ||
                     document.querySelector('[aria-label*="Toolbox"]') ||
                     document.querySelector('button[jsname*="tool"]') ||
                     document.querySelector('button.mdc-button.mat-mdc-button-base.toolbox-drawer-button') ||
                     Array.from(document.querySelectorAll('button')).find(b => {
                       const ariaLabel = (b.getAttribute('aria-label') || '').toLowerCase();
                       const text = (b.textContent || '').toLowerCase();
                       return ariaLabel.includes('tool') || text.includes('tools');
                     });

        if (toolsButton) {
          console.log(`Found Tools button after ${i * 500}ms`);
          break;
        }

        console.log(`Waiting for Tools button... attempt ${i + 1}/${maxAttempts}`);
        await wait(500);
      }

      if (!toolsButton) {
        console.log('Could not find Tools button');
        return false;
      }

      console.log('Found toolbox/Tools button, clicking...', toolsButton);
      toolsButton.click();

      // Wait for drawer to open
      await wait(800);
      console.log('Looking for Canvas button in drawer...');

      // Look for Canvas button
      const canvasButton = document.querySelector('button[aria-label*="Canvas"]') ||
                          Array.from(document.querySelectorAll('button')).find(b => {
                            const text = (b.textContent || '').trim();
                            const ariaLabel = (b.getAttribute('aria-label') || '').toLowerCase();
                            return text === 'Canvas' || ariaLabel.includes('canvas');
                          });

      if (!canvasButton) {
        console.log('Canvas button not found in drawer');
        return false;
      }

      console.log('Found Canvas button, clicking...', canvasButton);
      canvasButton.click();

      // Wait and verify activation
      await wait(700);

      const canvasPill = document.querySelector('button[aria-label*="Deselect Canvas"]') ||
                        document.querySelector('[aria-label*="Canvas"].selected') ||
                        document.querySelector('.toolbox-chip[aria-label*="Canvas"]') ||
                        Array.from(document.querySelectorAll('button')).find(b => {
                          const text = b.textContent || '';
                          const ariaLabel = b.getAttribute('aria-label') || '';
                          return (text.includes('Canvas') && b.querySelector('img[src*="close"]')) ||
                                 ariaLabel.includes('Deselect Canvas');
                        });

      if (canvasPill) {
        console.log('✅ Canvas mode successfully activated on Gemini');
        return true;
      } else {
        console.log('⚠️ Canvas clicked but activation not confirmed');
        return true; // Still return true as the click happened
      }
    } catch (error) {
      console.error(`Error enabling Canvas: ${error}`);
      return false;
    }
  }

  function hasDeepResearchLabel(element) {
    if (!(element instanceof HTMLElement)) return false;
    return /\bdeep[\s_-]*research\b/i.test(getElementLabel(element));
  }

  function findDeepResearchButton() {
    const selectors = [
      'button[aria-label*="deep research" i]',
      '[role="button"][aria-label*="deep research" i]',
      '[role="menuitemcheckbox"][aria-label*="deep research" i]',
      '[role="menuitem"][aria-label*="deep research" i]',
      '[data-tool-name="deep_research" i]',
      '[data-tool-name="deep-research" i]',
      'button.toolbox-drawer-item-list-button',
    ];
    const seen = new Set();
    for (const selector of selectors) {
      for (const element of document.querySelectorAll(selector)) {
        if (!(element instanceof HTMLElement) || seen.has(element) || !visible(element)) continue;
        seen.add(element);
        if (hasDeepResearchLabel(element)) return element;
      }
    }

    return Array.from(document.querySelectorAll(
      'button, [role="button"], [role="menuitem"], [role="menuitemcheckbox"], [role="option"]',
    )).find((element) => {
      if (!(element instanceof HTMLElement) || !visible(element)) return false;
      if (!hasDeepResearchLabel(element)) return false;
      const label = getElementLabel(element);
      return !/\btry again without deep research\b/i.test(label) && !isDisabled(element);
    }) || null;
  }

  function isDeepResearchActive() {
    return Array.from(document.querySelectorAll(
      'button, [role="button"], [role="menuitem"], [role="menuitemcheckbox"], [aria-label], .toolbox-chip',
    ))
      .some((element) => {
        if (!(element instanceof HTMLElement) || !visible(element) || !hasDeepResearchLabel(element)) {
          return false;
        }
        const label = getElementLabel(element);
        return /\bdeselect\s+deep[\s-]*research\b/i.test(label) ||
          element.getAttribute('aria-pressed') === 'true' ||
          element.getAttribute('aria-checked') === 'true' ||
          element.classList.contains('selected') ||
          element.classList.contains('active');
      });
  }

  function findMoreToolsMenuItem() {
    return findClickableByLabel(/\bmore\s+tools\b/i, { allowTextFallback: true });
  }

  function isResearchToolsOpener(element) {
    if (!(element instanceof HTMLElement) || !visible(element) || isDisabled(element)) return false;
    const label = getElementLabel(element);
    if (/\bupload\s*(?:&|and)\s*tools\b/i.test(label)) return true;
    if (/^\s*\+(?:\s+\+)?\s*$/.test(label)) return true;
    return /\b(?:open|show)\s+(?:upload\s*(?:&|and)\s*)?tools\b/i.test(label);
  }

  function findResearchToolsOpener() {
    const direct = Array.from(document.querySelectorAll(
      'button, [role="button"], [aria-label], [data-testid], [data-tooltip], [title]',
    )).find((element) => isResearchToolsOpener(element));
    if (direct instanceof HTMLElement) return direct;

    return Array.from(document.querySelectorAll('button, [role="button"]')).find((element) => {
      if (!(element instanceof HTMLElement) || !visible(element) || isDisabled(element)) return false;
      const label = getElementLabel(element);
      return /^\s*tools(?:\s+tools)?\s*$/i.test(label) ||
        /^\s*toolbox(?:\s+toolbox)?\s*$/i.test(label);
    }) || null;
  }

  async function expandMoreToolsMenu() {
    let moreTools = findMoreToolsMenuItem();
    if (!(moreTools instanceof HTMLElement)) return false;

    const isExpanded = () => {
      // An aria-expanded transition can precede the portal's actual submenu;
      // require the Deep Research item itself before proceeding to click it.
      return !!findDeepResearchButton();
    };
    if (isExpanded()) return true;

    // Some Gemini rollouts expand on click; the current portal menu requires
    // ArrowRight. Try click first, then the keyboard path if needed.
    try { simulateButtonClick(moreTools); } catch { /* ignore */ }
    if (await waitUntil(() => isExpanded(), 700, 100).catch(() => false)) return true;

    moreTools = findMoreToolsMenuItem();
    if (!(moreTools instanceof HTMLElement)) return false;

    try {
      moreTools.focus({ preventScroll: true });
    } catch {
      try { moreTools.focus(); } catch { /* ignore */ }
    }
    try {
      moreTools.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'ArrowRight',
        code: 'ArrowRight',
        bubbles: true,
        cancelable: true,
      }));
      moreTools.dispatchEvent(new KeyboardEvent('keyup', {
        key: 'ArrowRight',
        code: 'ArrowRight',
        bubbles: true,
        cancelable: true,
      }));
    } catch {
      /* ignore */
    }

    return waitUntil(() => isExpanded(), 2200, 120).catch(() => false);
  }

  async function enableDeepResearch() {
    try {
      console.log('Attempting to enable Deep Research mode on Gemini...');

      if (isDeepResearchActive()) {
        console.log('Deep Research is already active');
        return true;
      }

      // The current layout uses a visible "+" / "Upload & tools" opener;
      // older layouts expose a plain Tools button. Wait for either without
      // clicking arbitrary provider controls during hydration.
      const firstButton = await waitUntil(() => findResearchToolsOpener(), 10000, 160)
        .catch(() => null);

      if (!firstButton) {
        console.log('Could not find Gemini research tools opener');
        return false;
      }

      console.log('Found Gemini research tools opener, clicking...', firstButton);
      simulateButtonClick(firstButton);

      // The menu may be rendered in a portal after the click. Wait for either
      // the direct item or the nested More tools item before expanding.
      const menuReady = await waitUntil(
        () => findDeepResearchButton() || findMoreToolsMenuItem(),
        3500,
        120,
      ).catch(() => false);
      if (!menuReady) console.log('Gemini research tools menu did not open immediately; continuing bounded lookup');

      let secondButton = findDeepResearchButton();
      if (!secondButton) {
        await expandMoreToolsMenu();
        secondButton = findDeepResearchButton();
      }

      if (!secondButton) {
        console.log('Deep Research button not found in drawer');
        console.log('Could not find Deep Research button with any selector');
        return false;
      }

      console.log('Found Deep Research button, clicking...', secondButton);
      simulateButtonClick(secondButton);

      const activated = await waitUntil(() => isDeepResearchActive(), 3500, 120).catch(() => false);
      if (activated) {
        console.log('✅ Deep Research mode successfully activated on Gemini');
        return true;
      }

      console.log('⚠️ Deep Research clicked but activation not confirmed');
      return false;
    } catch (error) {
      console.error(`Error enabling Deep Research: ${error}`);
      return false;
    }
  }

  async function addTextAndSend(messageText) {
    const warnings = [];
    const editor = await prepareComposer(messageText);
    const sendButton = await waitForSendButtonEnabled(editor);
    if (!editorTextMatches(editor, messageText)) {
      throw new Error('The Gemini composer changed before the prompt could be sent');
    }
    if (sendButton) {
      const accepted = await clickSendButton(sendButton, editor);
      if (accepted) {
        return { ok: true, warnings };
      }
      warnings.push('Gemini send button click did not appear to submit the prompt; keyboard fallback was not attempted');
      return {
        ok: false,
        error: 'Gemini send action could not be confirmed',
        warnings,
      };
    }

    warnings.push('Gemini send button not found or disabled; attempting keyboard fallback');
    const beforeIndicators = visibleSubmissionIndicators();
    triggerKeyboardSendFallback(editor);
    const keyboardAccepted = await waitForSubmissionAccepted(editor, 2500, 120, {
      beforeIndicators,
    });
    if (!keyboardAccepted) {
      warnings.push('Gemini keyboard fallback did not confirm message submission');
      return {
        ok: false,
        error: 'Gemini send action could not be confirmed',
        warnings
      };
    }

    return { ok: true, warnings };
  }

  function getElementLabel(element) {
    if (!(element instanceof HTMLElement)) return '';
    return normalizeWhitespace(
      [
        element.getAttribute('aria-label') || '',
        element.getAttribute('title') || '',
        element.getAttribute('data-model') || '',
        element.getAttribute('data-value') || '',
        element.getAttribute('data-tool-name') || '',
        element.textContent || '',
      ].join(' ')
    );
  }

  function getClickableAncestor(element) {
    if (!(element instanceof HTMLElement)) return null;
    return element.closest(
      [
        'button',
        '[role="button"]',
        '[role="menuitem"]',
        '[role="option"]',
        '[role="radio"]',
        '[tabindex]:not([tabindex="-1"])',
        '[jsaction]',
        '[data-model]',
        '.model-option',
        '.mat-mdc-menu-item',
        '.mat-mdc-option',
      ].join(',')
    ) || element;
  }

  function collectClickableCandidates() {
    const candidates = [];
    const seen = new Set();
    const elements = Array.from(document.querySelectorAll([
      'button',
      '[role="button"]',
      '[role="menuitem"]',
      '[role="option"]',
      '[role="radio"]',
      '[tabindex]:not([tabindex="-1"])',
      '[jsaction]',
      '[data-model]',
      '.model-option',
      '.mat-mdc-menu-item',
      '.mat-mdc-option',
      '[aria-label]',
    ].join(',')));

    for (const element of elements) {
      if (!(element instanceof HTMLElement)) continue;
      if (!visible(element)) continue;
      const clickable = getClickableAncestor(element);
      if (!(clickable instanceof HTMLElement)) continue;
      if (!visible(clickable)) continue;
      if (seen.has(clickable)) continue;
      candidates.push(clickable);
      seen.add(clickable);
    }

    return candidates;
  }

  function elementDepth(element) {
    let depth = 0;
    let current = element;
    while (current && current.parentElement) {
      depth += 1;
      current = current.parentElement;
    }
    return depth;
  }

  function collectVisibleTextCandidates() {
    const seen = new Set();
    const candidates = [];
    const elements = Array.from(document.querySelectorAll('body *'));

    for (const element of elements) {
      if (!(element instanceof HTMLElement)) continue;
      if (!visible(element)) continue;

      const label = getElementLabel(element);
      if (!label || label.length > 240) continue;

      const clickable = getClickableAncestor(element);
      if (!(clickable instanceof HTMLElement)) continue;
      if (!visible(clickable)) continue;

      const key = clickable;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({
        element: clickable,
        label: getElementLabel(clickable) || label,
        labelLength: label.length,
        depth: elementDepth(element),
      });
    }

    candidates.sort((a, b) => {
      if (a.labelLength !== b.labelLength) return a.labelLength - b.labelLength;
      return b.depth - a.depth;
    });

    return candidates;
  }

  function findClickableByLabel(match, { exclude = null, allowTextFallback = true } = {}) {
    const candidates = collectClickableCandidates();
    const direct = candidates.find((candidate) => {
      const label = getElementLabel(candidate);
      if (!label) return false;
      if (exclude && exclude.test(label)) return false;
      return match.test(label);
    });
    if (direct) return direct;
    if (!allowTextFallback) return null;

    const textCandidates = collectVisibleTextCandidates();
    const textMatch = textCandidates.find((candidate) => {
      if (!candidate.label) return false;
      if (exclude && exclude.test(candidate.label)) return false;
      return match.test(candidate.label);
    });
    return textMatch ? textMatch.element : null;
  }

  async function addTextOnly(
    messageText,
    {
      reason = 'Deep Research activation failed',
      error = 'Gemini Deep Research could not be activated; prompt was pasted but not submitted',
    } = {},
  ) {
    const warnings = [];
    await prepareComposer(messageText);
    warnings.push(error);
    return { ok: false, error, warnings, pastedOnly: true, reason };
  }

  function geminiAuthenticationError() {
    const authSelectors = [
      'input[type="email"]',
      'input[type="password"]',
      'form[action*="login" i]',
      '[data-authentication-required]',
      '[data-testid="authentication-gate"]',
      '[data-testid="login-form"]',
      '[data-testid="sign-in-form"]',
      '[role="dialog"] [aria-label*="sign in" i]',
      '[role="dialog"] [aria-label*="log in" i]',
    ];
    if (Array.from(document.querySelectorAll(authSelectors.join(','))).some((element) => {
      return element instanceof HTMLElement && visible(element);
    })) {
      return 'Gemini sign-in is required before submitting a prompt';
    }

    if (/^(?:sign|log)\s+in\b/i.test(String(document.title || '').trim())) {
      return 'Gemini sign-in is required before submitting a prompt';
    }

    return null;
  }

  function isTemporaryChatActive() {
    const body = document.body;
    if (body?.dataset?.incognito === 'active' || body?.dataset?.temporaryChat === 'active') {
      return true;
    }

    const activeSelectors = [
      '.temp-chat-active',
      '[aria-pressed="true"][aria-label*="temporary" i]',
      '[aria-checked="true"][aria-label*="temporary" i]',
      '[data-state="active"][aria-label*="temporary" i]',
      '[data-testid*="temporary" i][data-state="active"]',
    ];
    if (activeSelectors.some((selector) => document.querySelector(selector))) return true;

    const indicators = Array.from(document.querySelectorAll(
      'button, [role="button"], [role="menuitem"], [aria-label], [data-testid]',
    ));
    return indicators.some((element) => {
      if (!(element instanceof HTMLElement) || !visible(element)) return false;
      const label = getElementLabel(element);
      return /\b(?:temporary\s+chat\s+(?:is\s+)?on|turn\s+off\s+temporary\s+chat|disable\s+temporary\s+chat|exit\s+temporary\s+chat)\b/i.test(label);
    });
  }

  function findTemporaryChatButton() {
    const selectors = [
      'button.temp-chat-button',
      '[class*="temp-chat-button"]',
      'button[aria-label*="temporary" i]',
      '[role="button"][aria-label*="temporary" i]',
      '[data-testid*="temporary" i]',
    ];
    for (const selector of selectors) {
      const element = Array.from(document.querySelectorAll(selector)).find((candidate) => {
        if (!(candidate instanceof HTMLElement) || !visible(candidate) || isDisabled(candidate)) return false;
        const label = getElementLabel(candidate);
        return /\btemporary\b/i.test(label) && !/\b(?:exit|disable|turn\s+off)\b/i.test(label);
      });
      if (element instanceof HTMLElement) return element;
    }

    return Array.from(document.querySelectorAll('button, [role="button"]')).find((element) => {
      if (!(element instanceof HTMLElement) || !visible(element) || isDisabled(element)) return false;
      const label = getElementLabel(element);
      return /\btemporary\b/i.test(label) && !/\b(?:exit|disable|turn\s+off)\b/i.test(label);
    }) || null;
  }

  async function enableTemporaryChat() {
    try {
      console.log('Attempting to enable Temporary/Incognito chat mode on Gemini...');

      if (isTemporaryChatActive()) {
        console.log('Temporary/Incognito chat is already active');
        return true;
      }

      // New Gemini layouts expose the privacy control directly beside the
      // composer. Prefer it over the older main-menu sequence.
      const directTempChatButton = findTemporaryChatButton();
      if (directTempChatButton) {
        console.log('Clicking visible Temporary chat control...', directTempChatButton);
        simulateButtonClick(directTempChatButton);
        const activated = await waitUntil(() => isTemporaryChatActive(), 4000, 120).catch(() => false);
        if (activated) {
          console.log('✅ Temporary/Incognito chat successfully activated on Gemini');
          return true;
        }
        console.log('⚠️ Visible Temporary chat control did not confirm activation');
        return false;
      }

      // Step 1: First click the main menu button
      console.log('Looking for main menu button...');
      let mainMenuButton = null;
      const maxMenuAttempts = 10;

      for (let i = 0; i < maxMenuAttempts; i++) {
        mainMenuButton = Array.from(document.querySelectorAll([
          'button.main-menu-button',
          '[class*="main-menu-button"]',
          'button[aria-label*="main menu" i]',
          '[role="button"][aria-label*="main menu" i]',
        ].join(','))).find((element) => element instanceof HTMLElement && visible(element)) || null;

        if (mainMenuButton) {
          console.log(`Found main menu button after ${i * 200}ms`);
          break;
        }

        console.log(`Waiting for main menu button... attempt ${i + 1}/${maxMenuAttempts}`);
        await wait(200);
      }

      if (!mainMenuButton) {
        console.log('Could not find main menu button');
        return false;
      }

      console.log('Clicking main menu button...', mainMenuButton);
      simulateButtonClick(mainMenuButton);

      // Wait for menu to open
      await wait(500);

      // Step 2: Now wait for and click the Temporary chat button
      console.log('Looking for Temporary chat button in menu...');
      let tempChatButton = null;
      const maxTempAttempts = 10;

      for (let i = 0; i < maxTempAttempts; i++) {
        tempChatButton = findTemporaryChatButton();

        if (tempChatButton) {
          console.log(`Found Temporary chat button after ${i * 200}ms`);
          break;
        }

        console.log(`Waiting for Temporary chat button... attempt ${i + 1}/${maxTempAttempts}`);
        await wait(200);
      }

      if (!tempChatButton) {
        console.log('Could not find Temporary chat button in menu');
        
        // Try to close the menu by clicking elsewhere
        try { document.body.click(); } catch {}
        
        return false;
      }

      console.log('Found Temporary chat button, clicking it', tempChatButton);
      simulateButtonClick(tempChatButton);

      const activated = await waitUntil(() => isTemporaryChatActive(), 4000, 120).catch(() => false);
      if (activated) {
        console.log('✅ Temporary/Incognito chat successfully activated on Gemini');
        return true;
      }

      console.log('⚠️ Temporary chat activation could not be confirmed');
      return false;
    } catch (error) {
      console.error(`Error enabling Temporary chat: ${error}`);
      return false;
    }
  }

  const RESEARCH_CONFIRM_TIMEOUT_MS = 60_000;
  const RESEARCH_PROGRESS_PATTERN = /^(?:you said start research|researching|(?:deep )?research(?: report)? (?:is )?(?:in progress|started|running|ready|complete))$/i;
  const RESEARCH_CONFIRM_PATTERN = /^(?:start|begin|confirm|continue|proceed)\s+(?:deep\s+)?research$/i;
  const RESEARCH_PLAN_ERROR_PATTERN = /(?:deep\s+research|research\s+plan).*(?:failed|error|unavailable|could\s+not|couldn't)|(?:failed|error|unavailable).*(?:deep\s+research|research\s+plan)/i;

  function matchingResearchControls(selector, pattern) {
    return Array.from(document.querySelectorAll(selector)).filter(element =>
      element instanceof HTMLElement && visible(element) && (
        pattern.test(normalizeWhitespace(element.getAttribute('aria-label'))) ||
        pattern.test(normalizeWhitespace(element.textContent))
      ));
  }

  function researchProgress() {
    // Gemini renders the submitted "Start research" turn in an h5. Ordinary
    // generation (including writing the plan) also shows a Stop response button.
    return matchingResearchControls(
      '[role="status"], [aria-live], [role="heading"], h1, h2, h3, h4, h5, h6',
      RESEARCH_PROGRESS_PATTERN,
    );
  }

  function researchConfirmButtons() {
    return matchingResearchControls('button, [role="button"]', RESEARCH_CONFIRM_PATTERN);
  }

  function hasResearchPlanError() {
    for (const element of document.querySelectorAll(
      '[role="alert"], [aria-live="assertive"], [data-error], [data-error-message]',
    )) {
      if (!(element instanceof HTMLElement) || !visible(element)) continue;
      const message = normalizeWhitespace(`${element.getAttribute('aria-label') || ''} ${element.textContent || ''}`);
      if (RESEARCH_PLAN_ERROR_PATTERN.test(message)) return true;
    }
    return false;
  }

  async function waitForResearchStart(beforeProgress, beforeConfirm) {
    const deadline = Date.now() + RESEARCH_CONFIRM_TIMEOUT_MS;
    let clicked = false;
    while (Date.now() < deadline) {
      if (researchProgress().some(element => !beforeProgress.has(element))) return true;
      if (hasResearchPlanError()) return false;
      if (!clicked) {
        const button = researchConfirmButtons().find(element =>
          !beforeConfirm.has(element) && !isDisabled(element));
        if (button) {
          clicked = true;
          simulateButtonClick(button);
        }
      }
      await wait(250);
    }
    return false;
  }

  async function automateGeminiChat(messageText, enableResearch, enableIncognito) {
    try {
      const warnings = [];
      const addWarnings = (result) => {
        if (warnings.length > 0) {
          result.warnings = [...warnings, ...(result.warnings || [])];
        }
        return result;
      };

      const authenticationError = geminiAuthenticationError();
      if (authenticationError) throw new Error(authenticationError);

      // Step 1: Check if we need to enable Temporary Chat (incognito) first
      if (enableIncognito === 'Yes') {
        console.log('Incognito mode requested, will enable Temporary chat first');
        const tempChatSuccess = await enableTemporaryChat();
        if (tempChatSuccess) {
          console.log('Temporary chat enabled successfully');
        } else {
          const error = 'Gemini Temporary chat could not be confirmed; submission aborted to protect privacy';
          console.warn(error);
          return {
            ok: false,
            error,
            warnings: [error],
            reason: 'Temporary chat activation failed',
          };
        }
      }

      // Step 2: Check if we need to enable Deep Research or Canvas
      if (enableResearch === 'Yes') {
        console.log('Research mode requested, will enable Deep Research');
        // Enable research independently; submit with the currently selected
        // Gemini model rather than opening an optional legacy picker.
        const researchSuccess = await enableDeepResearch();

        if (researchSuccess) {
          const beforeProgress = new Set(researchProgress());
          const beforeConfirm = new Set(researchConfirmButtons());
          const result = await addTextAndSend(messageText);
          if (!result.ok) {
            result.warnings = [
              ...(result.warnings || []),
              'Gemini Deep Research plan was not advanced because prompt submission was not confirmed; check the Gemini tab before retrying',
            ];
            result.researchState = 'submission-unconfirmed';
            return addWarnings(result);
          }

          const started = await waitForResearchStart(beforeProgress, beforeConfirm);
          if (started) {
            result.researchState = 'started';
          } else {
            result.researchState = 'awaiting-confirmation';
            result.warnings = [
              ...(result.warnings || []),
              'Gemini Deep Research plan was submitted, but start confirmation was not observed; check the Gemini tab before retrying',
            ];
          }
          return addWarnings(result);
        }

        // Failed to enable Deep Research - paste text but DON'T submit
        console.log('⚠️ Could not enable Deep Research mode. Pasting prompt without submitting.');
        return addWarnings(await addTextOnly(messageText));
      } else {
        console.log('Regular mode requested; submitting with the current Gemini model');
        return addWarnings(await addTextAndSend(messageText));
      }
    } catch (error) {
      if (
        error instanceof Error &&
        /^(?:Gemini sign-in is required|Gemini requires an authenticated account)/i.test(error.message)
      ) {
        throw error;
      }
      throw new Error(`Error in automation process: ${error}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Ported logic: geminiFollowUpMessage (follow-up)
  // ---------------------------------------------------------------------------
  function privateFollowupFailure() {
    const error = 'Gemini Temporary chat is no longer active; private follow-up aborted';
    return {
      ok: false,
      error,
      warnings: [error],
      reason: 'Temporary chat is not active for this follow-up',
    };
  }

  async function geminiFollowUpMessage(messageText, { incognito = false } = {}) {
    if (incognito && !isTemporaryChatActive()) return privateFollowupFailure();
    return await addTextAndSend(messageText);
  }

  // ---------------------------------------------------------------------------
  // Injector registration
  // ---------------------------------------------------------------------------
  ns.injectors.GEMINI = {
    submit: async ({ prompt, options }) => {
      const authenticationError = geminiAuthenticationError();
      if (authenticationError) throw new Error(authenticationError);
      const research = options && options.research ? 'Yes' : 'No';
      const incognito = options && options.incognito ? 'Yes' : 'No';
      return automateGeminiChat(String(prompt || ''), research, incognito);
    },
    followup: async ({ prompt, options }) => {
      const authenticationError = geminiAuthenticationError();
      if (authenticationError) throw new Error(authenticationError);
      const incognito = !!(options && options.incognito);
      if (incognito && !isTemporaryChatActive()) return privateFollowupFailure();
      await ensureEditorReady(15000).catch(() => {});
      return geminiFollowUpMessage(String(prompt || ''), { incognito });
    }
  };

  try { console.debug('LLM Burst Gemini injector loaded'); } catch {}
})();
