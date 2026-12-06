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
    __modelPickerClicks: number;
    __modelClicks: string[];
    __thinkingClicks: string[];
    __researchOpenerClicks: number;
    __moreToolsClicks: number;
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
  test('submits prompt with legacy editor using the current model', async ({ page }) => {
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
      modelPickerClicks: window.__modelPickerClicks,
      modelClicks: window.__modelClicks,
      thinkingClicks: window.__thinkingClicks,
    }));
    expect(modelState.canvasEnabled).toBe(false);
    expect(modelState.selectedModel).toBe('3.5 Flash');
    expect(modelState.thinkingLevel).toBe('Standard');
    expect(modelState.modelPickerClicks).toBe(0);
    expect(modelState.modelClicks).toEqual([]);
    expect(modelState.thinkingClicks).toEqual([]);
  });

  test('submits prompt with plaintext-only editor', async ({ page }) => {
    await loadGeminiInjector(page, { variant: 'modern', includeHiddenLegacyEditor: true });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.submit({ prompt: 'Plaintext Gemini', options: {} });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(await page.evaluate(() => window.__modelPickerClicks)).toBe(0);

    const sendClicks = await page.evaluate(() => window.__sendClicks);
    expect(sendClicks).toBe(1);

    const lastText = await page.evaluate(() => window.__lastComposerText);
    expect(lastText.toLowerCase()).toContain('plaintext gemini');

  });

  test('sends from the current Gemini Neon picker and ql-editor composer', async ({ page }) => {
    await loadGeminiInjector(page, {
      variant: 'legacy',
      currentModelLabel: 'Gemini Neon',
      editorAriaLabel: 'Enter a prompt for Gemini',
    });
    await page.evaluate(() => {
      document.querySelectorAll('.model-option, #thinking-level-button, #thinking-menu').forEach((element) => {
        element.remove();
      });
    });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.submit({
        prompt: 'A current Neon multiline question\nwith a second line',
        options: {},
      });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(await page.evaluate(() => window.__modelPickerClicks)).toBe(0);
    expect(await page.evaluate(() => window.__modelClicks)).toEqual([]);
    expect(await page.evaluate(() => window.__thinkingClicks)).toEqual([]);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
    expect(await page.evaluate(() => window.__lastComposerText)).toContain('second line');
  });

  test('waits for a hydrated rich-textarea replacement before sending multiline text', async ({ page }) => {
    await loadGeminiInjector(page, {
      variant: 'legacy',
      currentModelLabel: 'Gemini Neon',
      editorAriaLabel: 'Enter a prompt for Gemini',
      editorHydrationDelayMs: 200,
    });

    const prompt = [
      'A long multiline Gemini question starts here.',
      'It survives the rich-textarea hydration replacement.',
      'The final line must reach the single send action.',
    ].join('\n');
    const result = await page.evaluate(async (value) => {
      return window.llmBurst.injectors.GEMINI.submit({ prompt: value, options: {} });
    }, prompt);

    expect(result.ok).toBe(true);
    expect(await page.evaluate(() => window.__modelClicks)).toEqual([]);
    expect(await page.evaluate(() => window.__thinkingClicks)).toEqual([]);
    expect(await page.evaluate(() => window.__modelPickerClicks)).toBe(0);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
    expect(await page.evaluate(() => window.__lastComposerText)).toBe(prompt);
  });

  test('restores the prompt to a replacement Quill editor before sending', async ({ page }) => {
    await loadGeminiInjector(page, { variant: 'legacy' });
    await page.evaluate(() => {
      const editor = document.getElementById('gemini-editor')!;
      editor.addEventListener('input', () => {
        const replacement = editor.cloneNode(false) as HTMLElement;
        editor.replaceWith(replacement);
      }, { once: true });
    });
    const prompt = 'Replacement test\nSecond line';
    const result = await page.evaluate((prompt) =>
      window.llmBurst.injectors.GEMINI.submit({ prompt, options: {} }), prompt);
    expect(result.ok).toBe(true);
    expect(await page.evaluate(() => window.__lastComposerText)).toBe(prompt);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
  });

  test('never submits a draft the provider changed after insertion', async ({ page }) => {
    await loadGeminiInjector(page, { variant: 'legacy' });
    await page.evaluate(() => {
      const editor = document.getElementById('gemini-editor')!;
      editor.addEventListener('input', () => { editor.textContent = 'stale draft'; });
    });
    await expect(page.evaluate(() => window.llmBurst.injectors.GEMINI.submit({
      prompt: 'Replacement for a stale draft', options: {},
    }))).rejects.toThrow('did not retain the prompt');
    expect(await page.evaluate(() => window.__sendClicks)).toBe(0);
  });

  test('ignores disabled controls and Send feedback when sending a prompt', async ({ page }) => {
    await loadGeminiInjector(page, { variant: 'legacy' });
    await page.evaluate(() => {
      document.body.insertAdjacentHTML('afterbegin',
        '<button class="send-button" disabled>Send message</button><button id="feedback">Send feedback</button>');
      document.getElementById('feedback')!.addEventListener('click', () => {
        document.body.dataset.feedbackOpened = 'true';
      });
    });
    const result = await page.evaluate(() => window.llmBurst.injectors.GEMINI.submit({
      prompt: 'Use the composer send button', options: {},
    }));
    expect(result.ok).toBe(true);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
    expect(await page.locator('body').getAttribute('data-feedback-opened')).toBeNull();
  });

  test('research mode activates Deep Research using the current model', async ({ page }) => {
    await loadGeminiInjector(page, { variant: 'legacy', includeDeepResearchTool: true });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.submit({
        prompt: 'Research Gemini',
        options: { research: true },
      });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(result.researchState).toBe('started');

    const state = await page.evaluate(() => ({
      deepResearchEnabled: window.__deepResearchEnabled,
      selectedModel: window.__selectedModel,
      thinkingLevel: window.__thinkingLevel,
      modelClicks: window.__modelClicks,
      thinkingClicks: window.__thinkingClicks,
      modelPickerClicks: window.__modelPickerClicks,
      sendClicks: window.__sendClicks,
    }));

    expect(state.deepResearchEnabled).toBe(true);
    expect(state.selectedModel).toBe('3.5 Flash');
    expect(state.thinkingLevel).toBe('Standard');
    expect(state.modelClicks).toEqual([]);
    expect(state.thinkingClicks).toEqual([]);
    expect(state.modelPickerClicks).toBe(0);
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
    expect(result.researchState).toBe('started');
    expect(await page.evaluate(() => window.__deepResearchEnabled)).toBe(true);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
    expect(await page.evaluate(() => window.__researchStarted)).toBe(1);
  });

  test('research mode follows an async Upload & tools portal and verifies the active chip', async ({ page }) => {
    await loadGeminiInjector(page, { variant: 'legacy' });
    await page.evaluate(() => {
      document.getElementById('tools-button')?.remove();
      window.__researchOpenerClicks = 0;
      window.__moreToolsClicks = 0;

      const opener = document.createElement('button');
      opener.type = 'button';
      opener.setAttribute('aria-label', 'Upload & tools');
      opener.textContent = 'Upload & tools';
      opener.addEventListener('click', () => {
        window.__researchOpenerClicks += 1;
        setTimeout(() => {
          const moreTools = document.createElement('div');
          moreTools.id = 'portal-more-tools';
          moreTools.setAttribute('role', 'menuitem');
          moreTools.setAttribute('aria-expanded', 'false');
          moreTools.textContent = 'More tools';
          moreTools.addEventListener('click', () => {
            window.__moreToolsClicks += 1;
            moreTools.setAttribute('aria-expanded', 'true');
            setTimeout(() => {
              const deepResearch = document.createElement('div');
              deepResearch.id = 'portal-deep-research';
              deepResearch.setAttribute('role', 'menuitemcheckbox');
              deepResearch.setAttribute('aria-checked', 'false');
              deepResearch.textContent = 'Deep research';
              deepResearch.addEventListener('click', () => {
                deepResearch.remove();
                const chip = document.createElement('button');
                chip.id = 'active-deep-research-chip';
                chip.setAttribute('aria-label', 'Deselect Deep research');
                chip.textContent = 'Deep research';
                document.body.appendChild(chip);
                window.__deepResearchEnabled = true;
              });
              document.body.appendChild(deepResearch);
            }, 120);
          });
          document.body.appendChild(moreTools);
        }, 120);
      });
      document.body.prepend(opener);
    });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.submit({
        prompt: 'Research through the async portal',
        options: { research: true },
      });
    });

    expect(result.ok).toBe(true);
    expect(result.researchState).toBe('started');
    expect(await page.evaluate(() => window.__researchOpenerClicks)).toBe(1);
    expect(await page.evaluate(() => window.__moreToolsClicks)).toBe(1);
    expect(await page.evaluate(() => document.getElementById('active-deep-research-chip')?.getAttribute('aria-label'))).toBe(
      'Deselect Deep research',
    );
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
    expect(await page.evaluate(() => window.__researchStarted)).toBe(1);
  });

  test('does not click Start research when prompt submission was not confirmed', async ({ page }) => {
    await loadGeminiInjector(page, {
      variant: 'legacy',
      includeDeepResearchTool: true,
      submitOnSendClick: false,
    });
    await page.evaluate(() => {
      const start = document.createElement('button');
      start.id = 'start-research-button';
      start.textContent = 'Start research';
      start.addEventListener('click', () => {
        window.__researchStarted += 1;
      });
      document.body.appendChild(start);
    });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.submit({
        prompt: 'Do not advance an unsubmitted research plan',
        options: { research: true },
      });
    });

    expect(result.ok).toBe(false);
    expect(result.researchState).toBe('submission-unconfirmed');
    expect(result.warnings).toContain(
      'Gemini Deep Research plan was not advanced because prompt submission was not confirmed; check the Gemini tab before retrying',
    );
    expect(await page.evaluate(() => window.__sendClicks)).toBe(0);
    expect(await page.evaluate(() => window.__researchStarted)).toBe(0);
  });

  test('reports awaiting confirmation after a delivered research plan without replaying it', async ({ page }) => {
    await loadGeminiInjector(page, {
      variant: 'legacy',
      includeDeepResearchTool: true,
      researchPlanConfirmation: false,
    });

    await page.clock.install();
    const submission = page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.submit({
        prompt: 'Research plan with delayed confirmation',
        options: { research: true },
      });
    });

    await page.clock.runFor(61_000);
    const result = await submission;
    expect(result.ok).toBe(true);
    expect(result.researchState).toBe('awaiting-confirmation');
    expect(result.warnings).toContain(
      'Gemini Deep Research plan was submitted, but start confirmation was not observed; check the Gemini tab before retrying',
    );
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
    expect(await page.evaluate(() => window.__researchStarted)).toBe(0);
  });

  test('keeps a research plan pending while only Generating research plan is visible', async ({ page }) => {
    await loadGeminiInjector(page, {
      variant: 'legacy',
      includeDeepResearchTool: true,
      researchPlanConfirmation: false,
    });
    await page.evaluate(() => {
      document.addEventListener('input', (event) => {
        if (!(event.target instanceof HTMLElement) || event.target.id !== 'gemini-editor') return;
        setTimeout(() => {
          const status = document.createElement('div');
          status.setAttribute('role', 'status');
          status.textContent = 'Generating research plan';
          document.body.appendChild(status);
          const stop = document.createElement('button');
          stop.setAttribute('aria-label', 'Stop response');
          stop.textContent = 'Stop response';
          document.body.appendChild(stop);
        }, 100);
      }, { once: true });
    });

    await page.clock.install();
    const submission = page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.submit({
        prompt: 'Research with an active progress status',
        options: { research: true },
      });
    });

    await page.clock.runFor(61_000);
    const result = await submission;
    expect(result.ok).toBe(true);
    expect(result.researchState).toBe('awaiting-confirmation');
    expect(result.warnings).toContain(
      'Gemini Deep Research plan was submitted, but start confirmation was not observed; check the Gemini tab before retrying',
    );
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
    expect(await page.evaluate(() => window.__researchStarted)).toBe(0);
  });

  test('recognizes research starting when Gemini updates an existing plan status', async ({ page }) => {
    await loadGeminiInjector(page, {
      variant: 'legacy',
      includeDeepResearchTool: true,
      researchPlanConfirmation: true,
    });
    await page.evaluate(() => {
      const status = document.createElement('div');
      status.setAttribute('role', 'status');
      status.textContent = 'Generating research plan';
      document.body.appendChild(status);
      document.addEventListener('click', (event) => {
        if (!(event.target instanceof HTMLButtonElement) || event.target.id !== 'start-research-button') return;
        event.stopImmediatePropagation();
        window.__researchStarted++;
        event.target.disabled = true;
        status.textContent = 'Researching';
      }, true);
    });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.GEMINI.submit({
        prompt: 'Research with plan confirmation and active progress',
        options: { research: true },
      });
    });

    expect(result.ok).toBe(true);
    expect(result.researchState).toBe('started');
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
    expect(state.selectedModel).toBe('3.5 Flash');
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

  test('waits for the icon-only temporary toggle when it hydrates without a main menu', async ({ page }) => {
    await loadGeminiInjector(page, { variant: 'legacy' });
    await page.evaluate(() => {
      document.getElementById('main-menu-button')?.remove();
      document.getElementById('main-menu')?.remove();
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('aria-label', 'Turn on temporary chat');
      button.style.cssText = 'width: 40px; height: 40px';
      button.addEventListener('click', () => {
        button.setAttribute('aria-label', 'Turn off temporary chat');
        window.__temporaryChatClicks++;
      });
      setTimeout(() => document.body.prepend(button), 350);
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
    expect(await page.evaluate(() => window.__temporaryChatClicks)).toBe(1);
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
      quotedText.setAttribute('data-testid', 'conversation-text');
      quotedText.textContent = 'Conversation quote: “Turn off temporary chat”';
      document.body.append(quotedText);
      document.body.insertAdjacentHTML('beforeend',
        '<div hidden class="chat-history temporary-chat"><div class="temporary-chat-header"><span class="info-text">Temporary Chat</span></div></div>');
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

  test('does not confirm a cleared composer or a matching turn from an earlier send', async ({ page }) => {
    await loadGeminiInjector(page, { variant: 'legacy', submitOnSendClick: false });
    await page.evaluate(() => {
      document.body.insertAdjacentHTML('afterbegin', '<h5>You said Repeat this prompt</h5>');
      document.getElementById('send-button')!.addEventListener('click', () => {
        document.getElementById('gemini-editor')!.replaceChildren();
      });
    });
    const result = await page.evaluate(() =>
      window.llmBurst.injectors.GEMINI.followup({ prompt: 'Repeat this prompt' }));
    expect(result.ok).toBe(false);
    expect(result.error).toBe('Gemini send action could not be confirmed');
    expect(await page.evaluate(() => window.__sendClicks)).toBe(0);
  });

  test('recognizes a repeated prompt when Gemini adds a new matching turn', async ({ page }) => {
    await loadGeminiInjector(page, { variant: 'legacy', submitOnSendClick: false });
    await page.evaluate(() => {
      const existing = document.createElement('h5');
      existing.textContent = 'You said Repeat this prompt';
      document.body.appendChild(existing);
      document.getElementById('send-button')!.addEventListener('click', () => {
        document.body.appendChild(existing.cloneNode(true));
      });
    });
    const result = await page.evaluate(() =>
      window.llmBurst.injectors.GEMINI.followup({ prompt: 'Repeat this prompt' }));
    expect(result.ok).toBe(true);
    await expect(page.getByRole('heading', { name: 'You said Repeat this prompt' })).toHaveCount(2);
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
