/**
 * LLM Burst - Grok injector.
 *
 * Grok's composer has existed as both a textarea and a contenteditable. Keep
 * discovery, input, and submission in one pipeline so submit and follow-up
 * have the same behaviour. In particular, a click is not reported as a send
 * until the page gives us evidence that it accepted the message.
 */
(function () {
  'use strict';

  const ns = (window.llmBurst = window.llmBurst || {});
  ns.injectors = ns.injectors || {};
  const u = ns.utils || {};

  // utils.js is the first content script in the manifest. Keep provider code
  // on those shared helpers so all injectors use the same event semantics.
  const wait = u.wait.bind(u);
  const waitUntil = u.waitUntil.bind(u);
  const visible = u.visible.bind(u);
  const isDisabled = u.isDisabled.bind(u);
  const scrollIntoViewIfNeeded = u.scrollIntoViewIfNeeded.bind(u);

  const COMPOSER_SELECTORS = [
    'textarea[aria-label*="Ask Grok" i]',
    'textarea[placeholder*="Ask Grok" i]',
    'textarea[data-testid*="composer" i]',
    'textarea[aria-label*="message" i]',
    '[role="textbox"][aria-label*="Grok" i]',
    '[contenteditable="true"][aria-label*="Grok" i]',
    '[contenteditable="plaintext-only"][aria-label*="Grok" i]',
    '.ProseMirror[contenteditable="true"]',
    '.ProseMirror[contenteditable="plaintext-only"]',
    '[data-testid*="composer" i][contenteditable="true"]',
    '[data-testid*="composer" i][contenteditable="plaintext-only"]',
    'form textarea',
    'form [contenteditable="true"]',
    'form [contenteditable="plaintext-only"]',
  ];

  const SEND_SELECTORS = [
    'button[aria-label="Submit"]',
    'button[aria-label*="Send" i]',
    '[role="button"][aria-label*="Send" i]',
    'button[data-testid*="send" i]',
    '[role="button"][data-testid*="send" i]',
    'button[type="submit"]',
  ];

  const PRIVATE_SELECTORS = [
    '[aria-label*="Private Chat" i]',
    '[aria-label*="Private mode" i]',
    '[aria-label*="Incognito" i]',
    '[aria-label*="Temporary Chat" i]',
    '[aria-label*="Regular Chat" i]',
    '[aria-label*="Disable Private" i]',
    '[title*="Private Chat" i]',
    '[title*="Private mode" i]',
    '[title*="Incognito" i]',
    '[title*="Temporary Chat" i]',
    '[title*="Regular Chat" i]',
    '[data-testid*="private" i]',
    '[data-testid*="incognito" i]',
    '[data-testid*="temporary" i]',
  ];

  const RESEARCH_TEXT = /\b(?:deeper\s*search|deep\s*research|research)\b/i;
  const PRIVATE_TEXT = /\b(?:private(?:\s*chat|\s*mode)?|incognito|temporary\s*chat)\b/i;
  const SIGN_IN_REGEX = /\b(?:sign[\s-]*in|log[\s-]*in)\b/i;
  const CHALLENGE_SELECTORS = [
    '[data-cf-challenge]',
    '[data-cf-challenge-type]',
    'iframe[src*="challenges.cloudflare.com"]',
    'iframe[src*="challenge-platform.com"]',
  ];

  function normalizeText(value) {
    return String(value ?? '')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function elementLabel(element) {
    if (!(element instanceof HTMLElement)) return '';
    return normalizeText(
      [
        element.getAttribute('aria-label'),
        element.getAttribute('title'),
        element.getAttribute('aria-description'),
        element.textContent,
      ]
        .filter(Boolean)
        .join(' '),
    );
  }

  function isEditable(element) {
    if (!(element instanceof HTMLElement) || !element.isConnected || !visible(element))
      return false;
    if (element instanceof HTMLTextAreaElement) {
      return (
        !element.disabled && !element.readOnly && element.getAttribute('aria-hidden') !== 'true'
      );
    }
    const mode = String(
      element.getAttribute('contenteditable') || element.contentEditable || '',
    ).toLowerCase();
    return mode === 'true' || mode === 'plaintext-only';
  }

  function findComposer() {
    for (const selector of COMPOSER_SELECTORS) {
      const candidates = document.querySelectorAll(selector);
      for (const candidate of candidates) {
        if (isEditable(candidate)) return candidate;
      }
    }
    return null;
  }

  function hasChallenge() {
    for (const selector of CHALLENGE_SELECTORS) {
      const candidate = document.querySelector(selector);
      if (candidate) return { selector, mode: 'element' };
    }
    // Do not inspect message paragraphs: users can quote challenge copy in a
    // prompt. Cloudflare's interstitial uses a short, page-level heading.
    const textNode = Array.from(document.querySelectorAll('h1, h2')).find((node) =>
      /^(?:just a moment|verify you are human|checking your browser(?:\s+before accessing[^.]+)?)\.{0,3}$/i.test(
        normalizeText(node.textContent),
      ),
    );
    if (textNode)
      return {
        selector: null,
        mode: 'text',
        text: normalizeText(textNode.textContent).slice(0, 140),
      };
    return null;
  }

  function findSignInCta() {
    const nodes = Array.from(document.querySelectorAll('a, button, [role="button"]'));
    return nodes.find((node) => visible(node) && SIGN_IN_REGEX.test(elementLabel(node))) || null;
  }

  class GrokStateError extends Error {
    constructor(snapshot, message, code) {
      super(message || snapshot?.message || 'Grok is not ready');
      this.name = 'GrokStateError';
      this.code =
        code || (snapshot?.state === 'login-required' ? 'GROK_LOGIN_REQUIRED' : 'GROK_NOT_READY');
      this.state = snapshot?.state || 'unknown';
      this.details = snapshot || null;
    }
  }

  class GrokModeError extends Error {
    constructor(code, message, details) {
      super(message);
      this.name = 'GrokModeError';
      this.code = code;
      this.state = 'ready';
      this.details = details || null;
    }
  }

  function inspectGrokState() {
    const challenge = hasChallenge();
    if (challenge) {
      return {
        state: 'cloudflare-block',
        timestamp: Date.now(),
        documentReadyState: document.readyState,
        message: 'Cloudflare Turnstile challenge detected',
        details: { cloudflare: challenge },
      };
    }

    const composer = findComposer();
    if (composer) {
      return {
        state: 'ready',
        timestamp: Date.now(),
        documentReadyState: document.readyState,
        message: 'Composer is available',
        details: {
          composerTag: composer.tagName.toLowerCase(),
          composerSelector: composer.getAttribute('aria-label') || null,
        },
      };
    }

    const signIn = findSignInCta();
    if (signIn) {
      return {
        state: 'login-required',
        timestamp: Date.now(),
        documentReadyState: document.readyState,
        message: 'Sign-in prompt detected',
        details: { signInText: elementLabel(signIn) },
      };
    }

    if (document.readyState !== 'complete') {
      return {
        state: 'hydration-pending',
        timestamp: Date.now(),
        documentReadyState: document.readyState,
        message: 'Document is still loading',
      };
    }

    return {
      state: 'unknown',
      timestamp: Date.now(),
      documentReadyState: document.readyState,
      message: 'Grok UI not detected',
    };
  }

  async function ensureGrokReady({ timeoutMs = 8000, pollMs = 120 } = {}) {
    let snapshot = inspectGrokState();
    const rejectState = () => {
      if (snapshot.state === 'login-required')
        throw new GrokStateError(snapshot, snapshot.message, 'GROK_LOGIN_REQUIRED');
      if (snapshot.state === 'cloudflare-block')
        throw new GrokStateError(snapshot, snapshot.message, 'GROK_CLOUDFLARE_BLOCK');
    };
    rejectState();
    if (snapshot.state === 'ready') return snapshot;

    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      await wait(pollMs);
      snapshot = inspectGrokState();
      rejectState();
      if (snapshot.state === 'ready') return snapshot;
    }
    throw new GrokStateError(snapshot, `Grok UI not ready after ${timeoutMs}ms`, 'GROK_NOT_READY');
  }

  function editorText(editor) {
    if (editor instanceof HTMLTextAreaElement) return editor.value || '';
    if (!(editor instanceof HTMLElement)) return '';
    return editor.innerText || editor.textContent || '';
  }

  function editorMatches(editor, expected) {
    const target = normalizeText(expected);
    const actual = normalizeText(editorText(editor));
    return target ? actual.includes(target) : actual === '';
  }

  async function focusEditor(editor) {
    scrollIntoViewIfNeeded(editor);
    await u.ensureFocused(editor, 3);
  }

  async function setEditorText(editor, text) {
    const value = String(text ?? '');
    await focusEditor(editor);
    if (editor instanceof HTMLTextAreaElement) {
      u.setTextareaText(editor, value);
      try {
        editor.selectionStart = editor.selectionEnd = value.length;
      } catch {
        /* ignore */
      }
    } else {
      // React-backed contenteditables can briefly expose a DOM-only write and
      // then reconcile it away. Prefer a native insertion event while the
      // editor has an explicitly verified selection; use the shared DOM setter
      // only for editors that do not support the native command.
      const inserted = await tryExecCommandInsert(editor, value);
      if (!inserted || !editorMatches(editor, value)) {
        u.setContentEditableText(editor, value);
        try {
          const range = document.createRange();
          range.selectNodeContents(editor);
          range.collapse(false);
          const selection = window.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
        } catch {
          /* selection is not required for confirmation */
        }
      }
    }
    await wait(80);
  }

  function selectEditorContents(editor) {
    if (!(editor instanceof HTMLElement)) return false;
    try {
      const range = document.createRange();
      range.selectNodeContents(editor);
      const selection = window.getSelection();
      if (!selection) return false;
      selection.removeAllRanges();
      selection.addRange(range);
      const withinEditor = (node) => node === editor || editor.contains(node);
      const selected = selection.rangeCount === 1 && selection.getRangeAt(0);
      return Boolean(
        selected &&
          withinEditor(selected.startContainer) &&
          withinEditor(selected.endContainer) &&
          selected.commonAncestorContainer === editor,
      );
    } catch {
      return false;
    }
  }

  async function tryExecCommandInsert(editor, text) {
    if (!(editor instanceof HTMLElement)) return false;
    try {
      editor.focus({ preventScroll: true });
    } catch {
      try {
        editor.focus();
      } catch {
        /* ignore */
      }
    }
    if (!selectEditorContents(editor)) return false;
    let inserted = false;
    try {
      inserted = document.execCommand('insertText', false, String(text ?? ''));
    } catch {
      /* ignore */
    }
    try {
      editor.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          cancelable: true,
          inputType: 'insertText',
          data: String(text ?? ''),
        }),
      );
    } catch {
      /* ignore */
    }
    await wait(100);
    return inserted || editorMatches(editor, text);
  }

  function candidateButtons() {
    const seen = new Set();
    const found = [];
    const push = (node) => {
      if (!(node instanceof HTMLElement)) return;
      const button = node.closest('button, [role="button"]') || node;
      if (!(button instanceof HTMLElement) || seen.has(button) || !visible(button)) return;
      const label = elementLabel(button);
      if (/^search$/i.test(label) || /\b(?:stop|cancel)\s+(?:generating|responding)\b/i.test(label))
        return;
      seen.add(button);
      found.push(button);
    };
    for (const selector of SEND_SELECTORS) {
      document.querySelectorAll(selector).forEach(push);
    }
    document.querySelectorAll('button, [role="button"]').forEach((node) => {
      if (/\b(?:send|submit)\b/i.test(elementLabel(node))) push(node);
    });
    found.sort((a, b) => {
      const disabled = Number(isDisabled(a)) - Number(isDisabled(b));
      if (disabled) return disabled;
      return b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom;
    });
    return found;
  }

  async function waitForSendButtonEnabled(timeoutMs = 9000) {
    try {
      const button = await waitUntil(
        () => {
          const candidate = candidateButtons().find((item) => !isDisabled(item));
          return candidate || null;
        },
        timeoutMs,
        120,
      );
      return button instanceof HTMLElement ? button : null;
    } catch {
      return null;
    }
  }

  function simulateButtonClick(element) {
    if (!(element instanceof HTMLElement)) return;
    scrollIntoViewIfNeeded(element);
    u.simulateButtonClick(element);
  }

  async function waitForSubmissionAccepted(editor, timeoutMs = 3000) {
    try {
      await waitUntil(
        () => {
          const current = findComposer();
          if (!current || !current.isConnected) return true;
          if (normalizeText(editorText(current)) === '') return true;
          const sendButton = candidateButtons()[0];
          if (sendButton && isDisabled(sendButton) && !editorMatches(current, editorText(editor)))
            return true;
          return null;
        },
        timeoutMs,
        120,
      );
      return true;
    } catch {
      return false;
    }
  }

  async function clickAndConfirm(button, editor) {
    if (!(button instanceof HTMLElement) || isDisabled(button)) return false;
    // Use one native click. Replaying a send after a short timeout can submit
    // twice when Grok accepts the first click but updates the composer slowly.
    try {
      button.click();
    } catch {
      return false;
    }
    return waitForSubmissionAccepted(editor, 6000);
  }

  function isModeActive(element) {
    if (!(element instanceof HTMLElement)) return false;
    if (
      element.getAttribute('aria-pressed') === 'true' ||
      element.getAttribute('aria-checked') === 'true'
    )
      return true;
    if (
      /^(?:active|on|enabled|selected|true)$/i.test(element.dataset.state || '') ||
      element.dataset.active === 'true'
    )
      return true;
    if (element.classList.contains('active') || element.classList.contains('selected')) return true;
    const label = elementLabel(element);
    return /\b(?:disable|turn\s+off|enabled|active|regular\s+chat|standard\s+chat)\b/i.test(label);
  }

  function findPrivateControl() {
    for (const selector of PRIVATE_SELECTORS) {
      const candidate = Array.from(document.querySelectorAll(selector)).find(
        (node) => visible(node) && !isDisabled(node),
      );
      if (candidate) return candidate;
    }
    return (
      Array.from(document.querySelectorAll('button, [role="button"]')).find(
        (node) => visible(node) && !isDisabled(node) && PRIVATE_TEXT.test(elementLabel(node)),
      ) || null
    );
  }

  function isPrivateChatActive() {
    const control = findPrivateControl();
    // A stale page-level flag is not enough for a privacy-sensitive
    // follow-up. Require the provider's current private-mode control and its
    // affirmative state, so an ended private chat cannot be resurrected by
    // this check.
    return Boolean(control && isModeActive(control));
  }

  async function enablePrivateChat() {
    if (isPrivateChatActive()) return true;
    const control = findPrivateControl();
    if (!control) return false;
    if (isModeActive(control)) return true;
    simulateButtonClick(control);
    return waitUntil(
      () => {
        if (isPrivateChatActive()) return true;
        const current = findPrivateControl();
        return isModeActive(control) || isModeActive(current) || null;
      },
      2200,
      100,
    )
      .then(() => true)
      .catch(() => false);
  }

  function findModeDropdown() {
    const direct = Array.from(
      document.querySelectorAll(
        'button[aria-label="Change mode"], button[aria-haspopup="menu"], [role="button"][aria-haspopup="menu"]',
      ),
    ).find(
      (node) =>
        visible(node) &&
        !isDisabled(node) &&
        /\b(?:mode|search|deep|grok)\b/i.test(elementLabel(node)),
    );
    return direct || null;
  }

  function findResearchControl() {
    return (
      Array.from(
        document.querySelectorAll(
          'button, [role="button"], [role="menuitem"], [role="menuitemcheckbox"], [role="option"]',
        ),
      ).find(
        (node) => visible(node) && !isDisabled(node) && RESEARCH_TEXT.test(elementLabel(node)),
      ) || null
    );
  }

  function findDirectResearchToggle() {
    return (
      Array.from(
        document.querySelectorAll(
          'button[aria-label*="DeeperSearch" i], button[aria-label*="Deep Research" i], [data-testid*="research" i]',
        ),
      ).find((node) => visible(node) && !isDisabled(node)) || null
    );
  }

  async function enableResearch() {
    const existing = findResearchControl();
    if (existing && isModeActive(existing)) return true;

    const direct = findDirectResearchToggle();
    if (direct && !isModeActive(direct)) {
      simulateButtonClick(direct);
      return waitUntil(() => isModeActive(direct) || null, 2200, 100)
        .then(() => true)
        .catch(() => false);
    }

    const dropdown = findModeDropdown();
    if (!dropdown) return false;
    const wasOpen = dropdown.getAttribute('aria-expanded') === 'true';
    if (!wasOpen) simulateButtonClick(dropdown);

    const option = await waitUntil(() => findResearchControl(), 2500, 100).catch(() => null);
    if (!option) return false;
    if (!isModeActive(option)) simulateButtonClick(option);

    const activated = await waitUntil(
      () => {
        const current = findResearchControl();
        const triggerLabel = elementLabel(dropdown);
        return isModeActive(current) || /\bresearch\b/i.test(triggerLabel) || null;
      },
      2200,
      100,
    ).catch(() => false);

    if (!wasOpen && dropdown.getAttribute('aria-expanded') === 'true') {
      try {
        dropdown.click();
      } catch {
        /* leave the page in its current mode */
      }
    }
    return Boolean(activated);
  }

  async function configureModes(options) {
    const research = Boolean(options?.research);
    const incognito = Boolean(options?.incognito);
    if (incognito && !(await enablePrivateChat())) {
      throw new GrokModeError(
        'GROK_PRIVACY_NOT_CONFIRMED',
        'Private Chat was requested but could not be confirmed; submission aborted',
        { requested: 'incognito' },
      );
    }
    if (research && !(await enableResearch())) {
      throw new GrokModeError(
        'GROK_RESEARCH_NOT_CONFIRMED',
        'Research mode was requested but could not be confirmed; submission aborted',
        { requested: 'research' },
      );
    }
    if (incognito || research) await wait(180);
    return { research, incognito };
  }

  async function submitPrompt(prompt) {
    const editor = await waitUntil(() => findComposer(), 9000, 120).catch(() => null);
    if (!editor) throw new Error('Grok composer was not found or is not editable');
    await setEditorText(editor, prompt);
    if (!editorMatches(editor, prompt) && (await tryExecCommandInsert(editor, prompt))) {
      await wait(60);
    }
    if (!editorMatches(editor, prompt)) throw new Error('Grok composer did not accept the prompt');

    const button = await waitForSendButtonEnabled(9000);
    if (!button) throw new Error('Grok send button did not become enabled after text insertion');
    if (!(await clickAndConfirm(button, editor))) {
      throw new Error('Grok send action could not be confirmed');
    }
    return editor;
  }

  function toFailure(error, readiness) {
    return {
      ok: false,
      code: error?.code || 'GROK_AUTOMATION_FAILED',
      state: error?.state || readiness?.state || 'unknown',
      message: error?.message || String(error),
      error: error?.message || String(error),
      details: error?.details || (readiness ? { readiness } : null),
      warnings: [],
    };
  }

  async function runSubmit(prompt, options = {}) {
    const message = String(prompt ?? '');
    if (!message.trim()) {
      const error = new Error('Grok prompt is required');
      error.code = 'GROK_PROMPT_REQUIRED';
      error.state = 'invalid-request';
      throw error;
    }
    const readiness = await ensureGrokReady({ timeoutMs: 8000 });
    const modes = await configureModes(options);
    await submitPrompt(message);
    return {
      ok: true,
      code: 'GROK_SUBMITTED',
      state: readiness.state,
      message: 'Prompt submitted to Grok',
      warnings: [],
      details: { modes },
    };
  }

  async function performFollowUp(prompt, options = {}) {
    let readiness;
    try {
      const message = String(prompt ?? '');
      if (!message.trim()) {
        const error = new Error('Grok prompt is required');
        error.code = 'GROK_PROMPT_REQUIRED';
        error.state = 'invalid-request';
        throw error;
      }
      readiness = await ensureGrokReady({ timeoutMs: 8000 });
      if (options?.incognito && !isPrivateChatActive()) {
        throw new GrokModeError(
          'GROK_PRIVACY_NOT_CONFIRMED',
          'Private Chat is required for this follow-up but is not active; submission aborted',
          { requested: 'incognito', followup: true },
        );
      }
      await submitPrompt(message);
      return {
        ok: true,
        code: 'GROK_FOLLOWUP_SUBMITTED',
        state: readiness.state,
        message: 'Follow-up message submitted successfully',
        warnings: [],
        details: { readiness },
      };
    } catch (error) {
      return toFailure(error, readiness);
    }
  }

  function exposeCompatibilityHelpers() {
    window.llmBurstWait = wait;
    window.llmBurstWaitUntil = waitUntil;
    window.waitForCondition = waitUntil;
    window.simulateButtonClick = simulateButtonClick;
    window.simulateFocusSequence = (element) => {
      if (!(element instanceof HTMLElement)) return;
      scrollIntoViewIfNeeded(element);
      u.simulateFocusSequence(element);
    };
    window.findTextareaImmediately = findComposer;
    window.findTextareaWithObserver = (log = () => {}) =>
      new Promise((resolve) => {
        const immediate = findComposer();
        if (immediate) return resolve(immediate);
        const observer = new MutationObserver(() => {
          const current = findComposer();
          if (current) {
            observer.disconnect();
            log('Grok composer found via MutationObserver');
            resolve(current);
          }
        });
        observer.observe(document.documentElement || document.body, {
          childList: true,
          subtree: true,
          attributes: true,
        });
        setTimeout(() => {
          observer.disconnect();
          resolve(null);
        }, 9000);
      });
    window.findSubmitButton = async () => waitForSendButtonEnabled(9000);
    window.verifyTextAccepted = async (editor, expected) => ({
      accepted: editorMatches(editor, expected),
    });
  }

  window.inspectGrokState = inspectGrokState;
  window.ensureGrokReady = ensureGrokReady;
  window.grokErrors = { GrokStateError, GrokModeError };
  ns.errors = ns.errors || {};
  ns.errors.GrokStateError = GrokStateError;
  ns.errors.GrokModeError = GrokModeError;

  // Keep the old macro-facing function for existing users of the extension.
  window.automateGrokChat = async function (prompt, researchMode, incognitoMode) {
    try {
      await runSubmit(prompt, {
        research: researchMode === 'Yes',
        incognito: incognitoMode === 'Yes',
      });
      return 'SUCCESS';
    } catch (error) {
      return `ERROR: ${error?.message || String(error)}`;
    }
  };

  window.executeWithTimeout = function (promise, timeoutMs, timeoutMessage) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(
        () => {
          const error = new Error(timeoutMessage);
          error.code = 'GROK_TIMEOUT';
          error.state = 'timeout';
          reject(error);
        },
        Number(timeoutMs) || 0,
      );
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  };

  window.grokFollowUpMessage = function (prompt, options = {}) {
    return window
      .executeWithTimeout(
        performFollowUp(prompt, options),
        20000,
        'Timed out waiting for Grok UI to respond',
      )
      .catch((error) => toFailure(error));
  };

  exposeCompatibilityHelpers();

  ns.injectors.GROK = {
    submit: async ({ prompt, options } = {}) => {
      try {
        return await runSubmit(String(prompt ?? ''), options || {});
      } catch (error) {
        return toFailure(error);
      }
    },
    followup: async ({ prompt, options } = {}) =>
      window.grokFollowUpMessage(String(prompt ?? ''), options || {}),
  };

  try {
    console.debug('LLM Burst Grok injector loaded');
  } catch {
    /* ignore */
  }
})();
