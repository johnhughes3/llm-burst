import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { createGeminiFixture, type GeminiFixtureOptions } from './fixtures/geminiPage.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = resolve(__dirname, '..');
const utilsPath = resolve(projectRoot, 'chrome_ext/content/injectors/utils.js');
const geminiPath = resolve(projectRoot, 'chrome_ext/content/injectors/gemini.js');

declare global {
  interface Window {
    llmBurst: {
      injectors: Record<string, any>;
    };
    __sendClicks: number;
    __lastComposerText: string;
    __canvasEnabled: boolean;
    __deepResearchEnabled: boolean;
    __selectedModel: string;
    __thinkingLevel: string;
    __modelClicks: string[];
    __thinkingClicks: string[];
    __researchStarted: number;
    __temporaryChatEnabled: boolean;
    __temporaryChatClicks: number;
  }
}

async function loadGeminiInjector(page: Page, options: GeminiFixtureOptions = {}) {
  const html = createGeminiFixture(options);
  await page.setContent(html);
  await page.addScriptTag({ path: utilsPath });
  await page.addScriptTag({ path: geminiPath });
  await page.waitForFunction(() => {
    return Boolean(window.llmBurst?.injectors?.GEMINI);
  });
}

test.describe('Gemini injector', () => {
  test('submits prompt with legacy editor', async ({ page }) => {
    await loadGeminiInjector(page, { variant: 'legacy' });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.submit({ prompt: 'Hello Gemini', options: {} });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);

    const sendClicks = await page.evaluate(() => window.__sendClicks);
    expect(sendClicks).toBe(1);

    const lastText = await page.evaluate(() => window.__lastComposerText);
    expect(lastText).toContain('Hello Gemini');

    const modelState = await page.evaluate(() => ({
      canvasEnabled: window.__canvasEnabled,
      selectedModel: window.__selectedModel,
      thinkingLevel: window.__thinkingLevel,
      modelClicks: window.__modelClicks,
      thinkingClicks: window.__thinkingClicks,
    }));
    expect(modelState.canvasEnabled).toBe(false);
    expect(modelState.selectedModel).toContain('Pro');
    expect(modelState.thinkingLevel).toBe('Deep Think');
    expect(modelState.modelClicks).toEqual(['3.1 Pro']);
    expect(modelState.thinkingClicks).toEqual(['Deep Think']);
  });

  test('submits prompt with plaintext-only editor', async ({ page }) => {
    await loadGeminiInjector(page, { variant: 'modern', includeHiddenLegacyEditor: true });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.submit({ prompt: 'Plaintext Gemini', options: {} });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);

    const sendClicks = await page.evaluate(() => window.__sendClicks);
    expect(sendClicks).toBe(1);

    const lastText = await page.evaluate(() => window.__lastComposerText);
    expect(lastText.toLowerCase()).toContain('plaintext gemini');

    const state = await page.evaluate(() => ({
      selectedModel: window.__selectedModel,
      thinkingLevel: window.__thinkingLevel,
    }));
    expect(state.selectedModel).toContain('Pro');
    expect(state.thinkingLevel).toBe('Deep Think');
  });

  test('sends through the current editor when the account exposes an unsupported model picker', async ({ page }) => {
    await loadGeminiInjector(page, { variant: 'legacy' });
    await page.evaluate(() => {
      const modelButton = document.getElementById('model-button');
      modelButton?.setAttribute('aria-label', 'Open mode picker, currently Neon');
      if (modelButton) modelButton.textContent = 'Neon';
      document.querySelectorAll('.model-option, #thinking-level-button, #thinking-menu').forEach((element) => {
        element.remove();
      });
      const editor = document.getElementById('gemini-editor');
      editor?.setAttribute('aria-label', 'Enter a prompt for Gemini');
      editor?.classList.add('textarea', 'ql-blank');
    });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.submit({
        prompt: 'Send with the current Neon model',
        options: {},
      });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings?.some((warning: string) => warning.includes('selection'))).toBe(true);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
    expect(await page.evaluate(() => window.__lastComposerText)).toContain(
      'Send with the current Neon model',
    );
  });

  test('research mode activates Deep Research without selecting Deep Think', async ({ page }) => {
    await loadGeminiInjector(page, { variant: 'legacy', includeDeepResearchTool: true });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.submit({
        prompt: 'Research Gemini',
        options: { research: true },
      });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);

    const state = await page.evaluate(() => ({
      deepResearchEnabled: window.__deepResearchEnabled,
      selectedModel: window.__selectedModel,
      thinkingLevel: window.__thinkingLevel,
      modelClicks: window.__modelClicks,
      thinkingClicks: window.__thinkingClicks,
      sendClicks: window.__sendClicks,
    }));

    expect(state.deepResearchEnabled).toBe(true);
    expect(state.selectedModel).toBe('3.1 Pro');
    expect(state.thinkingLevel).toBe('Standard');
    expect(state.modelClicks).toEqual(['3.1 Pro']);
    expect(state.thinkingClicks).toEqual([]);
    expect(state.sendClicks).toBe(1);

    const researchStarted = await page.evaluate(() => window.__researchStarted);
    expect(researchStarted).toBe(1);
  });

  test('research mode expands Gemini More tools with ArrowRight', async ({ page }) => {
    await loadGeminiInjector(page, { variant: 'legacy' });
    await page.evaluate(() => {
      const drawer = document.getElementById('tool-drawer');
      if (!drawer) throw new Error('tool drawer fixture missing');
      drawer.insertAdjacentHTML(
        'beforeend',
        `<div id="more-tools" role="menuitem" aria-haspopup="menu" aria-expanded="false">More tools <span>›</span></div>
         <div id="more-tools-submenu" role="menu" hidden>
           <div id="nested-deep-research" role="menuitemcheckbox" aria-checked="false">Deep research</div>
         </div>`,
      );
      const moreTools = document.getElementById('more-tools');
      const submenu = document.getElementById('more-tools-submenu');
      const deepResearch = document.getElementById('nested-deep-research');
      moreTools?.addEventListener('click', () => {
        // Gemini's nested menu requires ArrowRight; click alone is not enough.
      });
      moreTools?.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowRight') return;
        moreTools.setAttribute('aria-expanded', 'true');
        if (submenu) submenu.hidden = false;
      });
      deepResearch?.addEventListener('click', () => {
        window.__deepResearchEnabled = true;
        deepResearch.setAttribute('aria-checked', 'true');
        deepResearch.classList.add('selected');
      });
    });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.submit({
        prompt: 'Nested Gemini research',
        options: { research: true },
      });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(await page.evaluate(() => window.__deepResearchEnabled)).toBe(true);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
    expect(await page.evaluate(() => window.__researchStarted)).toBe(1);
  });

  test('research mode does not submit when Deep Research is unavailable', async ({ page }) => {
    await loadGeminiInjector(page, { variant: 'legacy' });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.submit({
        prompt: 'Do not submit without research mode',
        options: { research: true },
      });
    });

    expect(result.ok).toBe(false);
    expect(result.pastedOnly).toBe(true);
    expect(result.error).toBe(
      'Gemini Deep Research could not be activated; prompt was pasted but not submitted',
    );
    expect(result.warnings).toContain(
      'Gemini Deep Research could not be activated; prompt was pasted but not submitted',
    );

    const state = await page.evaluate(() => ({
      sendClicks: window.__sendClicks,
      composerText: window.__lastComposerText,
      selectedModel: window.__selectedModel,
    }));
    expect(state.sendClicks).toBe(0);
    expect(state.composerText).toContain('Do not submit without research mode');
    expect(state.selectedModel).toBe('3.1 Pro');
  });

  test('incognito mode is enabled before a standard submission', async ({ page }) => {
    await loadGeminiInjector(page, { variant: 'legacy', includeTemporaryChat: true });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.submit({
        prompt: 'Temporary Gemini chat',
        options: { incognito: true },
      });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);

    const state = await page.evaluate(() => ({
      temporaryChatEnabled: window.__temporaryChatEnabled,
      sendClicks: window.__sendClicks,
    }));
    expect(state.temporaryChatEnabled).toBe(true);
    expect(state.sendClicks).toBe(1);
  });

  test('uses a directly visible Turn on temporary chat control', async ({ page }) => {
    await loadGeminiInjector(page, { variant: 'legacy' });
    await page.evaluate(() => {
      document.getElementById('main-menu-button')?.remove();
      document.getElementById('main-menu')?.remove();
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('aria-label', 'Turn on temporary chat');
      button.textContent = 'Turn on temporary chat';
      button.addEventListener('click', () => {
        document.body.dataset.temporaryChat = 'active';
        button.setAttribute('aria-label', 'Turn off temporary chat');
      });
      document.body.prepend(button);
    });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.submit({
        prompt: 'Direct temporary Gemini chat',
        options: { incognito: true },
      });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
  });

  test('does not toggle an already-active Temporary chat off', async ({ page }) => {
    await loadGeminiInjector(page, {
      variant: 'legacy',
      includeTemporaryChat: true,
      temporaryChatInitiallyActive: true,
    });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.submit({
        prompt: 'Already temporary Gemini chat',
        options: { incognito: true },
      });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
    const state = await page.evaluate(() => ({
      temporaryChatEnabled: window.__temporaryChatEnabled,
      temporaryChatClicks: window.__temporaryChatClicks,
      sendClicks: window.__sendClicks,
    }));
    expect(state.temporaryChatEnabled).toBe(true);
    expect(state.temporaryChatClicks).toBe(0);
    expect(state.sendClicks).toBe(1);
  });

  test('incognito failure is surfaced without sending in a normal chat', async ({ page }) => {
    await loadGeminiInjector(page, { variant: 'legacy' });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.submit({
        prompt: 'Gemini without temporary mode',
        options: { incognito: true },
      });
    });

    expect(result.ok).toBe(false);
    expect(result.pastedOnly).not.toBe(true);
    expect(result.error).toBe(
      'Gemini Temporary chat could not be confirmed; submission aborted to protect privacy',
    );
    expect(result.warnings).toContain(
      'Gemini Temporary chat could not be confirmed; submission aborted to protect privacy',
    );
    expect(await page.evaluate(() => window.__sendClicks)).toBe(0);
    expect(await page.evaluate(() => window.__lastComposerText)).toBe('');
  });

  test('rejects a sign-in page before touching the composer', async ({ page }) => {
    await loadGeminiInjector(page, { variant: 'legacy' });
    await page.evaluate(() => {
      const email = document.createElement('input');
      email.type = 'email';
      document.body.prepend(email);
    });

    const result = await page.evaluate(async () => {
      try {
        return await window.llmBurst.injectors.GEMINI.submit({
          prompt: 'Authenticated Gemini prompt',
          options: {},
        });
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe('Gemini sign-in is required before submitting a prompt');
    expect(await page.evaluate(() => window.__sendClicks)).toBe(0);
  });

  test('preserves a usable guest composer despite conversation text about sign-in', async ({ page }) => {
    await loadGeminiInjector(page, { variant: 'legacy' });
    await page.evaluate(() => {
      const banner = document.createElement('div');
      banner.textContent = 'Continue as guest. Earlier text quoted “Sign in to continue.”';
      document.body.prepend(banner);
    });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.submit({
        prompt: 'Guest Gemini prompt',
        options: {},
      });
    });

    expect(result.ok).toBe(true);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
  });

  test('private follow-up requires the existing Temporary chat after navigation', async ({ page }) => {
    await loadGeminiInjector(page, {
      variant: 'legacy',
      includeTemporaryChat: true,
      temporaryChatInitiallyActive: true,
    });
    await page.evaluate(() => {
      delete document.body.dataset.temporaryChat;
      const temporaryButton = document.getElementById('temporary-chat-button');
      temporaryButton?.setAttribute('aria-label', 'Turn on temporary chat');
      temporaryButton?.setAttribute('aria-pressed', 'false');
      const quotedText = document.createElement('p');
      quotedText.textContent = 'Conversation quote: “Turn off temporary chat”';
      document.body.append(quotedText);
    });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.followup({
        prompt: 'Private follow-up after navigation',
        options: { incognito: true },
      });
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe('Gemini Temporary chat is no longer active; private follow-up aborted');
    expect(await page.evaluate(() => window.__sendClicks)).toBe(0);
    expect(await page.evaluate(() => window.__lastComposerText)).toBe('');
  });

  test('private follow-up sends when Temporary chat remains active', async ({ page }) => {
    await loadGeminiInjector(page, {
      variant: 'legacy',
      includeTemporaryChat: true,
      temporaryChatInitiallyActive: true,
    });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.followup({
        prompt: 'Private follow-up in Temporary chat',
        options: { incognito: true },
      });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
    expect(await page.evaluate(() => window.__lastComposerText)).toContain(
      'Private follow-up in Temporary chat',
    );
  });

  test('does not report success when the send control is a no-op', async ({ page }) => {
    await loadGeminiInjector(page, { variant: 'legacy', submitOnSendClick: false });
    await page.evaluate(() => {
      const oldConversation = document.createElement('p');
      oldConversation.textContent = 'The previous answer is still generating; start research was discussed earlier.';
      document.body.prepend(oldConversation);
    });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.followup({ prompt: 'No-op follow-up mentioning generating' });
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe('Gemini send action could not be confirmed');
    expect(result.warnings).toContain(
      'Gemini send button click did not appear to submit the prompt; keyboard fallback was not attempted',
    );
    expect(await page.evaluate(() => window.__sendClicks)).toBe(0);
    expect(await page.evaluate(() => window.__lastComposerText)).toContain('No-op follow-up mentioning generating');
  });

  test('waits for a delayed send receipt without clicking twice', async ({ page }) => {
    await loadGeminiInjector(page, { variant: 'legacy', sendReceiptDelayMs: 700 });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.followup({ prompt: 'Delayed Gemini receipt' });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
    expect(await page.evaluate(() => window.__lastComposerText)).toContain('Delayed Gemini receipt');
  });

  test('follow-up uses textarea editor', async ({ page }) => {
    await loadGeminiInjector(page, { variant: 'textarea' });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.followup({ prompt: 'Textarea follow-up' });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);

    const sendClicks = await page.evaluate(() => window.__sendClicks);
    expect(sendClicks).toBe(1);

    const lastText = await page.evaluate(() => window.__lastComposerText);
    expect(lastText).toContain('Textarea follow-up');
  });
});
