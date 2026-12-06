import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { createClaudeFixture, type ClaudeFixtureOptions } from './fixtures/claudePage.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = resolve(__dirname, '..');
const utilsPath = resolve(projectRoot, 'chrome_ext/content/injectors/utils.js');
const claudePath = resolve(projectRoot, 'chrome_ext/content/injectors/claude.js');

declare global {
  interface Window {
    llmBurst: {
      injectors: Record<string, any>;
    };
    __sendClicks: number;
    __lastComposerHtml: string;
    __researchEnabled: boolean;
    __incognitoActive: boolean;
    __incognitoClicks: number;
    __editorRemounted: boolean;
    __activeEditorId: string;
  }
}

async function loadClaudeInjector(page: Page, options: ClaudeFixtureOptions = {}, url?: string) {
  const html = createClaudeFixture(options);
  if (url) {
    await page.route('http://claude.test/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: html }),
    );
    await page.goto(url);
  } else {
    await page.setContent(html);
  }
  await page.addScriptTag({ path: utilsPath });
  await page.addScriptTag({ path: claudePath });
  await page.waitForFunction(() => {
    return Boolean(window.llmBurst?.injectors?.CLAUDE);
  });
}

test.describe('Claude injector', () => {
  test('submits prompt and clicks send with default composer', async ({ page }) => {
    await loadClaudeInjector(page);

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.CLAUDE.submit({ prompt: 'Hello Claude', options: {} });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);

    const sendClicks = await page.evaluate(() => window.__sendClicks);
    expect(sendClicks).toBe(1);

    const lastHtml = await page.evaluate(() => window.__lastComposerHtml);
    expect(lastHtml).toContain('Hello Claude');
  });

  test('submits prompt with plaintext-only editor', async ({ page }) => {
    await loadClaudeInjector(page, { contentEditableMode: 'plaintext-only' });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.CLAUDE.submit({ prompt: 'Plaintext Claude', options: {} });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);

    const sendClicks = await page.evaluate(() => window.__sendClicks);
    expect(sendClicks).toBe(1);

    const lastHtml = await page.evaluate(() => window.__lastComposerHtml);
    expect(lastHtml.toLowerCase()).toContain('plaintext claude');
  });

  test('synchronizes ProseMirror state through native input before sending', async ({ page }) => {
    await loadClaudeInjector(page, { acceptOnlyNativeInput: true });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.CLAUDE.submit({
        prompt: 'Native editor input',
        options: {},
      });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
    expect(await page.evaluate(() => window.__lastComposerHtml)).toContain('Native editor input');
  });

  test('enables research mode via tools menu', async ({ page }) => {
    await loadClaudeInjector(page, { researchState: 'open-disabled' });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.CLAUDE.submit({
        prompt: 'Research please',
        options: { research: true },
      });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);

    const researchEnabled = await page.evaluate(() => window.__researchEnabled);
    expect(researchEnabled).toBe(true);
  });

  test('fails closed when Research activation cannot be confirmed', async ({ page }) => {
    await loadClaudeInjector(page, { researchState: 'closed' });

    await page.evaluate(() => {
      document.querySelector('#research-toggle')?.remove();
    });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.CLAUDE.submit({
        prompt: 'Do not send in standard mode',
        options: { research: true },
      });
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe('Claude Research mode could not be confirmed; prompt was not sent');
    expect(result.code).toBe('CLAUDE_RESEARCH_ACTIVATION_FAILED');
    expect(result.state).toBe('research-activation-failed');
    expect(result.warnings).toContain('Research toggle not found in tools menu');
    expect(result.warnings).toContain(
      'Claude Research mode could not be confirmed; prompt was not sent',
    );
    expect(await page.evaluate(() => window.__sendClicks)).toBe(0);
  });

  test('enables incognito mode and handles editor remount', async ({ page }) => {
    await loadClaudeInjector(page, {
      includeHiddenEditor: true,
      incognitoButton: true,
      incognitoRemountsEditor: true,
    });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.CLAUDE.submit({
        prompt: 'Incognito message',
        options: { incognito: true },
      });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);

    const incognitoState = await page.evaluate(() => ({
      active: window.__incognitoActive,
      dataset: document.body.dataset.incognito,
      clicks: window.__incognitoClicks,
    }));
    expect(incognitoState.active).toBe(true);
    expect(incognitoState.dataset).toBe('active');
    expect(incognitoState.clicks).toBeGreaterThanOrEqual(1);

    const remounted = await page.evaluate(() => window.__editorRemounted);
    expect(remounted).toBe(true);

    const activeEditorId = await page.evaluate(() => window.__activeEditorId);
    expect(activeEditorId).toBe('composer-2');
  });

  test('uses the current incognito link once and reuses the private composer for a follow-up', async ({ page }) => {
    await loadClaudeInjector(page);
    await page.evaluate(() => {
      const link = document.createElement('a');
      link.setAttribute('aria-label', 'Use incognito');
      link.href = '?incognito=true';
      link.textContent = 'Use incognito';
      link.addEventListener('click', (event) => {
        event.preventDefault();
        window.__incognitoClicks++;
        link.remove();
        const editor = document.querySelector('.ProseMirror')!;
        editor.setAttribute('role', 'textbox');
        editor.setAttribute('aria-label', 'Incognito chat. Write your prompt to Claude');
      });
      document.body.prepend(link);
    });
    const result = await page.evaluate(async () => {
      const claude = window.llmBurst.injectors.CLAUDE;
      const options = { incognito: true };
      const first = await claude.submit({ prompt: 'Private example', options });
      const second = await claude.followup({ prompt: 'Private follow-up', options });
      return [first.ok, second.ok, window.__incognitoClicks, window.__sendClicks];
    });
    expect(result).toEqual([true, true, 1, 2]);
  });

  test('records warning when incognito toggle missing', async ({ page }) => {
    await loadClaudeInjector(page);

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.CLAUDE.submit({
        prompt: 'Proceed anyway',
        options: { incognito: true },
      });
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe('Claude temporary chat could not be confirmed; prompt was not sent');
    expect(result.code).toBe('CLAUDE_INCOGNITO_ACTIVATION_FAILED');
    expect(result.state).toBe('privacy-activation-failed');
    expect(result.warnings).toEqual([
      'Incognito button not found',
      'Claude temporary chat could not be confirmed; prompt was not sent',
    ]);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(0);
  });

  test('fails closed when the visible incognito toggle stays inactive', async ({ page }) => {
    test.setTimeout(40_000);
    await loadClaudeInjector(page, { incognitoButton: true });

    await page.evaluate(() => {
      const toggle = document.querySelector('#incognito-toggle');
      if (!(toggle instanceof HTMLElement)) throw new Error('fixture incognito toggle missing');
      // Keep the visible, inactive control but remove the fixture listener so
      // the injector must rely on confirmation rather than the click itself.
      toggle.replaceWith(toggle.cloneNode(true));
    });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.CLAUDE.submit({
        prompt: 'Do not send outside temporary chat',
        options: { incognito: true },
      });
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe('Claude temporary chat could not be confirmed; prompt was not sent');
    expect(result.warnings).toEqual([
      'Incognito activation could not be confirmed',
      'Claude temporary chat could not be confirmed; prompt was not sent',
    ]);
    expect(await page.evaluate(() => window.__incognitoClicks)).toBe(0);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(0);
  });

  test('does not treat an incognito query as active without UI confirmation', async ({ page }) => {
    await loadClaudeInjector(
      page,
      { incognitoButton: true },
      'http://claude.test/?workspace=default&incognito=1',
    );

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.CLAUDE.submit({
        prompt: 'Already temporary',
        options: { incognito: true },
      });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(await page.evaluate(() => window.__incognitoClicks)).toBe(1);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
  });

  test('private follow-up ignores URL-only incognito state', async ({ page }) => {
    await loadClaudeInjector(
      page,
      { incognitoButton: true },
      'http://claude.test/?workspace=default&incognito=1',
    );

    const result = await page.evaluate(async () => {
      try {
        await window.llmBurst.injectors.CLAUDE.followup({
          prompt: 'Do not send outside private chat',
          options: { incognito: true },
        });
        return { ok: true, error: '' };
      } catch (error) {
        return { ok: false, error: String(error) };
      }
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain(
      'Claude private follow-up requires an already-active Incognito chat',
    );
    expect(await page.evaluate(() => window.__incognitoClicks)).toBe(0);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(0);
  });

  test('private follow-up reuses an active Incognito chat without toggling it', async ({
    page,
  }) => {
    await loadClaudeInjector(page, { incognitoButton: true });

    await page.evaluate(() => {
      const toggle = document.querySelector('#incognito-toggle');
      if (!(toggle instanceof HTMLElement)) throw new Error('fixture incognito toggle missing');
      toggle.setAttribute('aria-pressed', 'true');
      toggle.setAttribute('data-state', 'active');
    });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.CLAUDE.followup({
        prompt: 'Already private follow-up',
        options: { incognito: true },
      });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(await page.evaluate(() => window.__incognitoClicks)).toBe(0);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
  });

  test('does not treat an inactive incognito query or path prefix as active', async ({ page }) => {
    await loadClaudeInjector(
      page,
      { incognitoButton: true },
      'http://claude.test/settings/incognito-preferences?incognito=0',
    );

    await page.evaluate(() => {
      const toggle = document.querySelector('#incognito-toggle');
      if (!(toggle instanceof HTMLElement)) throw new Error('fixture incognito toggle missing');
      toggle.textContent = 'Start Incognito chat';
    });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.CLAUDE.submit({
        prompt: 'Activate temporary mode',
        options: { incognito: true },
      });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(await page.evaluate(() => window.__incognitoClicks)).toBe(1);
    expect(await page.evaluate(() => window.__incognitoActive)).toBe(true);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
  });

  test('follow-up reuses compose pipeline', async ({ page }) => {
    await loadClaudeInjector(page, { incognitoButton: true });

    await page.evaluate(async () => {
      await window.llmBurst.injectors.CLAUDE.submit({ prompt: 'Initial', options: {} });
    });

    const follow = await page.evaluate(async () => {
      return window.llmBurst.injectors.CLAUDE.followup({ prompt: 'Follow response' });
    });

    expect(follow.ok).toBe(true);
    expect(follow.warnings).toEqual([]);

    const sendClicks = await page.evaluate(() => window.__sendClicks);
    expect(sendClicks).toBe(2);

    const lastHtml = await page.evaluate(() => window.__lastComposerHtml);
    expect(lastHtml).toContain('Follow response');
  });

  test('finds an icon-only send button when the SVG has the send semantics', async ({ page }) => {
    await loadClaudeInjector(page);

    await page.evaluate(() => {
      const button = document.querySelector('#send-button');
      if (!(button instanceof HTMLButtonElement)) throw new Error('fixture send button missing');
      button.removeAttribute('data-testid');
      button.removeAttribute('aria-label');
      button.textContent = '';
      const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      icon.setAttribute('class', 'lucide-send');
      icon.setAttribute('data-testid', 'send-icon');
      button.appendChild(icon);
    });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.CLAUDE.submit({ prompt: 'Icon-only Claude', options: {} });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
  });

  test('ignores a matching non-editable files button before the real chat input', async ({
    page,
  }) => {
    await loadClaudeInjector(page);

    await page.evaluate(() => {
      const distractor = document.createElement('button');
      distractor.className = 'ProseMirror';
      distractor.dataset.testid = 'chat-input';
      distractor.setAttribute('aria-label', 'Add files, connectors, and more');
      distractor.textContent = 'Add files, connectors, and more';
      document.body.prepend(distractor);
    });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.CLAUDE.submit({
        prompt: 'Use the real Claude editor',
        options: {},
      });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
    expect(await page.evaluate(() => document.querySelector('button.ProseMirror')?.innerHTML)).toBe(
      'Add files, connectors, and more',
    );
    expect(await page.evaluate(() => window.__lastComposerHtml)).toContain(
      'Use the real Claude editor',
    );
  });

  test('does not report success when the send control and keyboard handler are absent', async ({
    page,
  }) => {
    await loadClaudeInjector(page);

    await page.evaluate(() => {
      document.querySelector('#send-button')?.remove();
    });

    const errorMessage = await page.evaluate(async () => {
      try {
        await window.llmBurst.injectors.CLAUDE.submit({ prompt: 'Cannot send', options: {} });
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    });

    expect(errorMessage).toContain('Claude send control not available');
    expect(await page.evaluate(() => window.__sendClicks)).toBe(0);
  });
});

test.describe('Claude injector (lexical variant)', () => {
  test('submits prompt and sends via split-button composer', async ({ page }) => {
    await loadClaudeInjector(page, { variant: 'lexical' });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.CLAUDE.submit({ prompt: 'Hello Lexical', options: {} });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);

    const sendClicks = await page.evaluate(() => window.__sendClicks);
    expect(sendClicks).toBe(1);

    const lastHtml = await page.evaluate(() => window.__lastComposerHtml);
    expect(lastHtml.toLowerCase()).toContain('hello lexical');
  });

  test('enables research toggle inside portal menu', async ({ page }) => {
    await loadClaudeInjector(page, { variant: 'lexical', researchState: 'closed' });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.CLAUDE.submit({
        prompt: 'Research via portal',
        options: { research: true },
      });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);

    const researchEnabled = await page.evaluate(() => window.__researchEnabled);
    expect(researchEnabled).toBe(true);
  });

  test('enables incognito and recovers after editor remount', async ({ page }) => {
    await loadClaudeInjector(page, { variant: 'lexical', incognitoRemountsEditor: true });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.CLAUDE.submit({
        prompt: 'Lexical incognito',
        options: { incognito: true },
      });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);

    const incognitoState = await page.evaluate(() => ({
      active: window.__incognitoActive,
      dataset: document.body.dataset.incognito,
      clicks: window.__incognitoClicks,
    }));

    expect(incognitoState.active).toBe(true);
    expect(incognitoState.dataset).toBe('active');
    expect(incognitoState.clicks).toBeGreaterThanOrEqual(1);

    const remounted = await page.evaluate(() => window.__editorRemounted);
    expect(remounted).toBe(true);

    const activeEditorId = await page.evaluate(() => window.__activeEditorId);
    expect(activeEditorId).toContain('composer-lex-');
  });

  test('follow-up uses active lexical editor', async ({ page }) => {
    await loadClaudeInjector(page, { variant: 'lexical' });

    await page.evaluate(async () => {
      await window.llmBurst.injectors.CLAUDE.submit({ prompt: 'Lexical start', options: {} });
    });

    const follow = await page.evaluate(async () => {
      return window.llmBurst.injectors.CLAUDE.followup({ prompt: 'Lexical follow-up' });
    });

    expect(follow.ok).toBe(true);
    expect(follow.warnings).toEqual([]);

    const sendClicks = await page.evaluate(() => window.__sendClicks);
    expect(sendClicks).toBe(2);

    const lastHtml = await page.evaluate(() => window.__lastComposerHtml);
    expect(lastHtml.toLowerCase()).toContain('lexical follow-up');
  });
});

test.describe('Claude injector (Sonnet 4.5 variant)', () => {
  test('submits prompt and sends via artifacts composer', async ({ page }) => {
    await loadClaudeInjector(page, { variant: 'sonnet45' });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.CLAUDE.submit({ prompt: 'Hello Sonnet', options: {} });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);

    const sendClicks = await page.evaluate(() => window.__sendClicks);
    expect(sendClicks).toBe(1);

    const lastHtml = await page.evaluate(() => window.__lastComposerHtml);
    expect(lastHtml.toLowerCase()).toContain('hello sonnet');
  });

  test('enables research via model pill shortcut', async ({ page }) => {
    await loadClaudeInjector(page, { variant: 'sonnet45', researchState: 'closed' });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.CLAUDE.submit({
        prompt: 'Enable research pill',
        options: { research: true },
      });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);

    const researchEnabled = await page.evaluate(() => window.__researchEnabled);
    expect(researchEnabled).toBe(true);
  });

  test('enables incognito toggle and survives editor remount', async ({ page }) => {
    await loadClaudeInjector(page, { variant: 'sonnet45', incognitoRemountsEditor: true });

    const result = await page.evaluate(async () => {
      return window.llmBurst.injectors.CLAUDE.submit({
        prompt: 'Sonnet incognito',
        options: { incognito: true },
      });
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);

    const incognitoState = await page.evaluate(() => ({
      active: window.__incognitoActive,
      dataset: document.body.dataset.incognito,
      clicks: window.__incognitoClicks,
    }));

    expect(incognitoState.active).toBe(true);
    expect(incognitoState.dataset).toBe('active');
    expect(incognitoState.clicks).toBeGreaterThanOrEqual(1);

    const remounted = await page.evaluate(() => window.__editorRemounted);
    expect(remounted).toBe(true);

    const activeEditorId = await page.evaluate(() => window.__activeEditorId);
    expect(activeEditorId).toMatch(/composer-sonnet-/);
  });

  test('follow-up reuses sonnet composer pipeline', async ({ page }) => {
    await loadClaudeInjector(page, { variant: 'sonnet45' });

    await page.evaluate(async () => {
      await window.llmBurst.injectors.CLAUDE.submit({ prompt: 'Initial Sonnet', options: {} });
    });

    const follow = await page.evaluate(async () => {
      return window.llmBurst.injectors.CLAUDE.followup({ prompt: 'Sonnet follow-up' });
    });

    expect(follow.ok).toBe(true);
    expect(follow.warnings).toEqual([]);

    const sendClicks = await page.evaluate(() => window.__sendClicks);
    expect(sendClicks).toBe(2);

    const lastHtml = await page.evaluate(() => window.__lastComposerHtml);
    expect(lastHtml.toLowerCase()).toContain('sonnet follow-up');
  });
});
