import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createGrokFixture, type GrokFixtureOptions } from './fixtures/grokPage.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = resolve(__dirname, '..');
const utilsPath = resolve(projectRoot, 'chrome_ext/content/injectors/utils.js');
const grokPath = resolve(projectRoot, 'chrome_ext/content/injectors/grok.js');

declare global {
  interface Window {
    llmBurst: { injectors: Record<string, any> };
    __sendClicks: number;
    __submittedText: string;
    __nativeInputEvents: number;
    __privateActive: boolean;
    __privateClicks: number;
    __researchActive: boolean;
  }
}

async function loadGrokInjector(page: Page, options: GrokFixtureOptions = {}) {
  await page.setContent(createGrokFixture(options));
  await page.addScriptTag({ path: utilsPath });
  await page.addScriptTag({ path: grokPath });
  await page.waitForFunction(() => Boolean(window.llmBurst?.injectors?.GROK));
}

test.describe('Grok injector', () => {
  test('submits and follows up with a contenteditable composer', async ({ page }) => {
    await loadGrokInjector(page, { includeHiddenEditor: true });

    const first = await page.evaluate(async () =>
      window.llmBurst.injectors.GROK.submit({
        prompt: 'Initial Grok question',
        options: {},
      }),
    );
    const follow = await page.evaluate(async () =>
      window.llmBurst.injectors.GROK.followup({
        prompt: 'A follow-up question',
      }),
    );

    expect(first.ok).toBe(true);
    expect(first.warnings).toEqual([]);
    expect(follow.ok).toBe(true);
    expect(follow.warnings).toEqual([]);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(2);
    expect(await page.evaluate(() => window.__submittedText)).toContain('A follow-up question');
  });

  test('supports plaintext-only contenteditable and delayed send enablement', async ({ page }) => {
    await loadGrokInjector(page, { variant: 'plaintext-only', sendDelayMs: 220 });

    const result = await page.evaluate(async () =>
      window.llmBurst.injectors.GROK.submit({
        prompt: 'Delayed plaintext message',
        options: {},
      }),
    );

    expect(result.ok).toBe(true);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
    expect(await page.evaluate(() => window.__submittedText)).toContain(
      'Delayed plaintext message',
    );
  });

  test('uses trusted native insertion for the hydrated Message Grok editor', async ({ page }) => {
    await loadGrokInjector(page, { reactLikeContentEditable: true });

    const result = await page.evaluate(async () =>
      window.llmBurst.injectors.GROK.submit({
        prompt: 'First line\nSecond line',
        options: {},
      }),
    );

    expect(result.ok).toBe(true);
    expect(await page.evaluate(() => window.__nativeInputEvents)).toBeGreaterThan(0);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
    expect(await page.evaluate(() => window.__submittedText)).toBe('First line\nSecond line');
  });

  test('does not replay a slow accepted send', async ({ page }) => {
    await loadGrokInjector(page, { sendCompletionDelayMs: 1400 });

    const result = await page.evaluate(async () =>
      window.llmBurst.injectors.GROK.submit({
        prompt: 'Slow but single send',
        options: {},
      }),
    );

    expect(result.ok).toBe(true);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
  });

  test('supports textarea composer', async ({ page }) => {
    await loadGrokInjector(page, { variant: 'textarea' });

    const result = await page.evaluate(async () =>
      window.llmBurst.injectors.GROK.followup({
        prompt: 'Textarea follow-up',
      }),
    );

    expect(result.ok).toBe(true);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
    expect(await page.evaluate(() => window.__submittedText)).toContain('Textarea follow-up');
  });

  test('activates research and private chat before sending', async ({ page }) => {
    await loadGrokInjector(page, { includePrivateButton: true, includeResearchMode: true });

    const result = await page.evaluate(async () =>
      window.llmBurst.injectors.GROK.submit({
        prompt: 'Private research question',
        options: { research: true, incognito: true },
      }),
    );

    expect(result.ok).toBe(true);
    expect(await page.evaluate(() => window.__privateActive)).toBe(true);
    expect(await page.evaluate(() => window.__researchActive)).toBe(true);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
  });

  test('fails closed when requested private chat cannot be confirmed', async ({ page }) => {
    await loadGrokInjector(page);

    const result = await page.evaluate(async () =>
      window.llmBurst.injectors.GROK.submit({
        prompt: 'Do not send this publicly',
        options: { incognito: true },
      }),
    );

    expect(result.ok).toBe(false);
    expect(result.code).toBe('GROK_PRIVACY_NOT_CONFIRMED');
    expect(await page.evaluate(() => window.__sendClicks)).toBe(0);
  });

  test('requires an active private chat for a private follow-up', async ({ page }) => {
    await loadGrokInjector(page, { includePrivateButton: true });

    const first = await page.evaluate(async () =>
      window.llmBurst.injectors.GROK.submit({
        prompt: 'Private initial message',
        options: { incognito: true },
      }),
    );
    expect(first.ok).toBe(true);

    await page.evaluate(() => {
      const control = document.getElementById('private-button');
      control?.setAttribute('aria-label', 'Switch to Private Chat');
      control?.setAttribute('aria-pressed', 'false');
      control?.dataset && (control.dataset.state = 'inactive');
      document.body.dataset.incognito = 'inactive';
    });

    const follow = await page.evaluate(async () =>
      window.llmBurst.injectors.GROK.followup({
        prompt: 'Must not leave private mode',
        options: { incognito: true },
      }),
    );

    expect(follow.ok).toBe(false);
    expect(follow.code).toBe('GROK_PRIVACY_NOT_CONFIRMED');
    expect(follow.message).toContain('not active');
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
    expect(await page.evaluate(() => window.__privateClicks)).toBe(1);
  });

  test('fails accurately when the click produces no submission', async ({ page }) => {
    await loadGrokInjector(page, { acceptSend: false });

    const result = await page.evaluate(async () =>
      window.llmBurst.injectors.GROK.submit({
        prompt: 'This should report failure',
        options: {},
      }),
    );

    expect(result.ok).toBe(false);
    expect(result.code).toBe('GROK_AUTOMATION_FAILED');
    expect(result.message).toContain('could not be confirmed');
    expect(await page.evaluate(() => window.__sendClicks)).toBe(0);
  });

  test('does not act through a Cloudflare challenge or sign-in page', async ({ page }) => {
    await loadGrokInjector(page, { challenge: true });
    const challengeResult = await page.evaluate(async () =>
      window.llmBurst.injectors.GROK.submit({
        prompt: 'Challenge must block',
        options: {},
      }),
    );
    expect(challengeResult.ok).toBe(false);
    expect(challengeResult.code).toBe('GROK_CLOUDFLARE_BLOCK');

    await loadGrokInjector(page, { signIn: true });
    const signInResult = await page.evaluate(async () =>
      window.llmBurst.injectors.GROK.followup({
        prompt: 'Sign-in must block',
      }),
    );
    expect(signInResult.ok).toBe(false);
    expect(signInResult.code).toBe('GROK_LOGIN_REQUIRED');
    expect(await page.evaluate(() => window.__sendClicks)).toBe(0);
  });

  test('does not treat quoted challenge wording in a message as a block', async ({ page }) => {
    await loadGrokInjector(page);
    await page.evaluate(() => {
      const quote = document.createElement('p');
      quote.textContent = 'A previous message said: Just a moment...';
      document.body.appendChild(quote);
    });

    const result = await page.evaluate(async () =>
      window.llmBurst.injectors.GROK.submit({
        prompt: 'Quoted wording is harmless',
        options: {},
      }),
    );

    expect(result.ok).toBe(true);
    expect(await page.evaluate(() => window.__sendClicks)).toBe(1);
  });
});
