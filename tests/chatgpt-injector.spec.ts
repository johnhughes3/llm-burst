import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createChatGPTFixture, type ChatGPTFixtureOptions } from './fixtures/chatgptPage.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = resolve(__dirname, '..');
const utilsPath = resolve(projectRoot, 'chrome_ext/content/injectors/utils.js');
const chatgptPath = resolve(projectRoot, 'chrome_ext/content/injectors/chatgpt.js');

declare global {
  interface Window {
    llmBurst: {
      injectors: Record<string, any>;
    };
    __sendClicks: number;
    __distractorClicks: number;
    __submittedText: string;
    __researchActivationRequests: number;
    __researchMode: boolean;
    __composerResearchClicks: number;
    __modelResearchClicks: number;
    __temporaryClicks: number;
  }
}

async function loadChatGPTInjector(page: Page, options: ChatGPTFixtureOptions = {}) {
  await page.setContent(createChatGPTFixture(options));
  await page.addScriptTag({ path: utilsPath });
  await page.addScriptTag({ path: chatgptPath });
  await page.waitForFunction(() => Boolean(window.llmBurst?.injectors?.CHATGPT));
}

test.describe('ChatGPT injector', () => {
  test('submits prompt with current composer submit button', async ({ page }) => {
    await loadChatGPTInjector(page);

    await page.evaluate(async () => {
      await window.llmBurst.injectors.CHATGPT.submit({
        prompt: 'What does Dan Raffle do?',
        options: {},
      });
    });

    const state = await page.evaluate(() => ({
      sendClicks: window.__sendClicks,
      submittedText: window.__submittedText,
    }));

    expect(state.sendClicks).toBe(1);
    expect(state.submittedText).toContain('What does Dan Raffle do?');
  });

  test('follow-up submits through the current composer', async ({ page }) => {
    await loadChatGPTInjector(page);

    await page.evaluate(async () => {
      await window.llmBurst.injectors.CHATGPT.followup({ prompt: 'A follow-up question' });
    });

    const state = await page.evaluate(() => ({
      sendClicks: window.__sendClicks,
      submittedText: window.__submittedText,
    }));

    expect(state.sendClicks).toBe(1);
    expect(state.submittedText).toBe('A follow-up question');
  });

  test('private follow-up requires an already-active Temporary Chat', async ({ page }) => {
    await loadChatGPTInjector(page, { temporaryChat: 'available' });

    await expect(
      page.evaluate(async () => {
        await window.llmBurst.injectors.CHATGPT.followup({
          prompt: 'Do not send in ordinary chat',
          options: { incognito: true },
        });
      }),
    ).rejects.toThrow(/Temporary Chat is required for a private follow-up/);

    const state = await page.evaluate(() => ({
      temporaryClicks: window.__temporaryClicks,
      sendClicks: window.__sendClicks,
    }));
    expect(state.temporaryClicks).toBe(0);
    expect(state.sendClicks).toBe(0);
  });

  test('private follow-up uses an active Temporary Chat without toggling it', async ({ page }) => {
    await loadChatGPTInjector(page, { temporaryChat: 'active' });

    await page.evaluate(async () => {
      await window.llmBurst.injectors.CHATGPT.followup({
        prompt: 'Already private follow-up',
        options: { incognito: true },
      });
    });

    const state = await page.evaluate(() => ({
      temporaryClicks: window.__temporaryClicks,
      sendClicks: window.__sendClicks,
      submittedText: window.__submittedText,
    }));
    expect(state.temporaryClicks).toBe(0);
    expect(state.sendClicks).toBe(1);
    expect(state.submittedText).toBe('Already private follow-up');
  });

  test('accepts a successful send that replaces the composer node', async ({ page }) => {
    await loadChatGPTInjector(page, { replaceEditorOnSubmit: true });

    await page.evaluate(async () => {
      await window.llmBurst.injectors.CHATGPT.submit({
        prompt: 'Replacement editor submission',
        options: {},
      });
    });

    const state = await page.evaluate(() => ({
      sendClicks: window.__sendClicks,
      submittedText: window.__submittedText,
      replacementText: document.querySelector('#prompt-textarea')?.textContent,
    }));

    expect(state.sendClicks).toBe(1);
    expect(state.submittedText).toBe('Replacement editor submission');
    expect(state.replacementText).toBe('');
  });

  test('uses a visible editor when a stale hidden editor remains mounted', async ({ page }) => {
    await loadChatGPTInjector(page, {
      hiddenEditor: true,
      editor: 'textarea',
      distractingSendButton: true,
    });

    await page.evaluate(async () => {
      await window.llmBurst.injectors.CHATGPT.submit({
        prompt: 'Visible editor wins',
        options: {},
      });
    });

    const state = await page.evaluate(() => ({
      sendClicks: window.__sendClicks,
      distractorClicks: window.__distractorClicks,
      submittedText: window.__submittedText,
    }));

    expect(state.sendClicks).toBe(1);
    expect(state.distractorClicks).toBe(0);
    expect(state.submittedText).toBe('Visible editor wins');
  });

  test('submits after trusted research activation', async ({ page }) => {
    await loadChatGPTInjector(page, {
      mockResearchActivation: true,
      composerResearchAvailable: false,
    });

    await page.evaluate(async () => {
      await window.llmBurst.injectors.CHATGPT.submit({
        prompt: 'Research Dan Raffle',
        options: { research: true },
      });
    });

    const state = await page.evaluate(() => ({
      researchRequests: window.__researchActivationRequests,
      sendClicks: window.__sendClicks,
      submittedText: window.__submittedText,
    }));

    expect(state.researchRequests).toBe(1);
    expect(state.sendClicks).toBe(1);
    expect(state.submittedText).toContain('Research Dan Raffle');
  });

  test('activates research through the model menu when CDP is unavailable', async ({ page }) => {
    await loadChatGPTInjector(page, { composerResearchAvailable: false });

    await page.evaluate(async () => {
      await window.llmBurst.injectors.CHATGPT.submit({
        prompt: 'Research from the menu',
        options: { research: true },
      });
    });

    const state = await page.evaluate(() => ({
      researchMode: window.__researchMode,
      sendClicks: window.__sendClicks,
      submittedText: window.__submittedText,
    }));

    expect(state.researchMode).toBe(true);
    expect(state.sendClicks).toBe(1);
    expect(state.submittedText).toBe('Research from the menu');
  });

  test('uses the current composer research action and ignores sidebar Research links', async ({
    page,
  }) => {
    await loadChatGPTInjector(page, { sidebarResearchLinks: true });

    await page.evaluate(async () => {
      await window.llmBurst.injectors.CHATGPT.submit({
        prompt: 'Research from the composer',
        options: { research: true },
      });
    });

    const state = await page.evaluate(() => ({
      composerResearchClicks: window.__composerResearchClicks,
      modelResearchClicks: window.__modelResearchClicks,
      researchMode: window.__researchMode,
      researchRequests: window.__researchActivationRequests,
      sendClicks: window.__sendClicks,
      submittedText: window.__submittedText,
    }));

    expect(state.researchMode).toBe(true);
    expect(state.composerResearchClicks).toBe(1);
    expect(state.modelResearchClicks).toBe(0);
    expect(state.researchRequests).toBe(0);
    expect(state.sendClicks).toBe(1);
    expect(state.submittedText).toBe('Research from the composer');
  });

  test('does not submit when the composer research action lacks an active chip', async ({
    page,
  }) => {
    await loadChatGPTInjector(page, { composerResearchConfirms: false });

    await expect(
      page.evaluate(async () => {
        await window.llmBurst.injectors.CHATGPT.submit({
          prompt: 'Research requires visible activation',
          options: { research: true },
        });
      }),
    ).rejects.toThrow(/Research mode was requested but not activated/);

    const state = await page.evaluate(() => ({
      composerResearchClicks: window.__composerResearchClicks,
      modelResearchClicks: window.__modelResearchClicks,
      sendClicks: window.__sendClicks,
    }));
    expect(state.composerResearchClicks).toBe(1);
    expect(state.modelResearchClicks).toBe(0);
    expect(state.sendClicks).toBe(0);
  });

  test('activates Temporary Chat before submitting', async ({ page }) => {
    await loadChatGPTInjector(page, { temporaryChat: 'available' });

    await page.evaluate(async () => {
      await window.llmBurst.injectors.CHATGPT.submit({
        prompt: 'Temporary message',
        options: { incognito: true },
      });
    });

    const state = await page.evaluate(() => ({
      temporaryClicks: window.__temporaryClicks,
      temporaryChat: document.body.dataset.temporaryChat,
      sendClicks: window.__sendClicks,
      submittedText: window.__submittedText,
    }));

    expect(state.temporaryClicks).toBe(1);
    expect(state.temporaryChat).toBe('true');
    expect(state.sendClicks).toBe(1);
    expect(state.submittedText).toBe('Temporary message');
  });

  test('accepts the visible Turn off temporary chat indicator as active', async ({ page }) => {
    await loadChatGPTInjector(page, { temporaryChat: 'active' });

    await page.evaluate(async () => {
      await window.llmBurst.injectors.CHATGPT.submit({
        prompt: 'Already temporary',
        options: { incognito: true },
      });
    });

    const state = await page.evaluate(() => ({
      temporaryClicks: window.__temporaryClicks,
      sendClicks: window.__sendClicks,
      submittedText: window.__submittedText,
    }));

    expect(state.temporaryClicks).toBe(0);
    expect(state.sendClicks).toBe(1);
    expect(state.submittedText).toBe('Already temporary');
  });

  test('does not submit when Temporary Chat cannot be activated', async ({ page }) => {
    await loadChatGPTInjector(page);

    await expect(
      page.evaluate(async () => {
        await window.llmBurst.injectors.CHATGPT.submit({
          prompt: 'Must not send normally',
          options: { incognito: true },
        });
      }),
    ).rejects.toThrow(/Temporary Chat was requested but not activated/);

    expect(await page.evaluate(() => window.__sendClicks)).toBe(0);
  });

  test('does not trust temporary-chat URL query without a visible active indicator', async ({
    page,
  }) => {
    await page.goto('about:blank?temporary-chat=true');
    await loadChatGPTInjector(page);
    expect(new URL(page.url()).searchParams.get('temporary-chat')).toBe('true');

    await expect(
      page.evaluate(async () => {
        await window.llmBurst.injectors.CHATGPT.submit({
          prompt: 'The URL alone is not activation',
          options: { incognito: true },
        });
      }),
    ).rejects.toThrow(/Temporary Chat was requested but not activated/);

    expect(await page.evaluate(() => window.__sendClicks)).toBe(0);
  });

  test('uses keyboard fallback only after the composer is actually cleared', async ({ page }) => {
    await loadChatGPTInjector(page, { sendButton: 'absent', keyboardSubmit: true });

    await page.evaluate(async () => {
      await window.llmBurst.injectors.CHATGPT.submit({
        prompt: 'Keyboard fallback',
        options: {},
      });
    });

    const state = await page.evaluate(() => ({
      sendClicks: window.__sendClicks,
      submittedText: window.__submittedText,
    }));

    expect(state.sendClicks).toBe(1);
    expect(state.submittedText).toBe('Keyboard fallback');
  });

  test('rejects when no send path actually submits', async ({ page }) => {
    await loadChatGPTInjector(page, { sendButton: 'disabled' });

    await expect(
      page.evaluate(async () => {
        await window.llmBurst.injectors.CHATGPT.submit({
          prompt: 'Do not report a false success',
          options: {},
        });
      }),
    ).rejects.toThrow(/Send button not found or enabled after text insertion/);

    const state = await page.evaluate(() => ({
      sendClicks: window.__sendClicks,
      editorText: document.querySelector('#prompt-textarea')?.textContent,
    }));
    expect(state.sendClicks).toBe(0);
    expect(state.editorText).toContain('Do not report a false success');
  });

  test('rejects an empty prompt before touching the composer', async ({ page }) => {
    await loadChatGPTInjector(page);

    await expect(
      page.evaluate(async () => {
        await window.llmBurst.injectors.CHATGPT.submit({ prompt: '   ', options: {} });
      }),
    ).rejects.toThrow(/Prompt must not be empty/);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(0);
  });
});
