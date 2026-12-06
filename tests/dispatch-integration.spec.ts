/// <reference types="chrome" />

import {
  test,
  expect,
  chromium,
  type BrowserContext,
  type Page,
  type Worker,
} from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { createChatGPTFixture } from './fixtures/chatgptPage.js';
import { createClaudeFixture } from './fixtures/claudePage.js';
import { createGeminiFixture } from './fixtures/geminiPage.js';
import { serveProviderSites } from './fixtures/providerSites.js';
import { createGrokFixture } from './fixtures/grokPage.js';

// Each test launches a real persistent Chrome profile, an MV3 service worker,
// and one or more loopback HTTPS provider pages. Keep this file in the normal
// (one-at-a-time) scheduler so those profiles do not compete with each other
// or with the injector suites for the worker's browser/process budget. The
// 90-second test budget covers startup plus the existing bounded dispatch
// waits; it does not change any assertion deadline.
test.describe.configure({ mode: 'default', timeout: 90_000 });

type Provider = 'CHATGPT' | 'CLAUDE' | 'GEMINI' | 'GROK';

interface SessionStorage {
  draft?: { text: string };
  lastDispatchStatus?: {
    pending: boolean;
    operation: string;
    message: string;
    uncertain: Provider[];
  };
}

interface ProviderDocument {
  provider: Provider;
  body: string;
}

interface ExtensionHarness {
  context: BrowserContext;
  extensionId: string;
  worker: Worker;
  close: () => Promise<void>;
}

const extensionPath = resolve('chrome_ext');

function hostForProvider(provider: Provider): string {
  return {
    CHATGPT: 'chatgpt.com',
    CLAUDE: 'claude.ai',
    GEMINI: 'gemini.google.com',
    GROK: 'grok.com',
  }[provider];
}

async function launchExtension(documents: ProviderDocument[]): Promise<ExtensionHarness> {
  const userDataDir = await mkdtemp(join(tmpdir(), 'llm-burst-dispatch-'));
  const documentsByHost = new Map(
    documents.map(({ provider, body }) => [hostForProvider(provider), body]),
  );
  const sites = await serveProviderSites(userDataDir, documentsByHost);
  const context = await chromium.launchPersistentContext(userDataDir, {
    // Chrome for Testing supports MV3 service workers in headless mode. This
    // keeps the integration lane offline without taking over the user's
    // desktop window.
    channel: 'chromium',
    headless: true,
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      ...sites.args,
    ],
    viewport: { width: 1280, height: 720 },
  });

  const seed = await context.newPage();
  await seed.goto('chrome://extensions');
  const worker =
    context.serviceWorkers()[0] ||
    (await context.waitForEvent('serviceworker', { timeout: 10_000 }));
  const extensionId = new URL(worker.url()).hostname;

  return {
    context,
    extensionId,
    worker,
    close: async () => {
      try {
        await context.close();
      } finally {
        await sites.close();
        await rm(userDataDir, { recursive: true, force: true });
      }
    },
  };
}

async function openPopup(harness: ExtensionHarness): Promise<Page> {
  const popup = await harness.context.newPage();
  await popup.goto(`chrome-extension://${harness.extensionId}/popup.html`);
  await expect(popup.locator('#sendButton')).toBeEnabled();
  await expect(popup.locator('.provider-card__checkbox:checked')).toHaveCount(4, {
    timeout: 8_000,
  });
  return popup;
}

async function selectProviders(popup: Page, providers: Provider[]): Promise<void> {
  await popup.locator('.provider-card__checkbox').evaluateAll((elements, wanted) => {
    const selected = new Set(wanted as Provider[]);
    for (const element of elements) {
      const checkbox = element as HTMLInputElement;
      const shouldBeChecked = selected.has(checkbox.dataset.provider as Provider);
      if (checkbox.checked !== shouldBeChecked) checkbox.click();
    }
  }, providers);
}

async function setPromptAndTitle(popup: Page, prompt: string): Promise<void> {
  await popup.locator('#advancedOptions').evaluate((element) => {
    (element as HTMLDetailsElement).open = true;
  });
  await popup.locator('#groupTitle').fill('Offline dispatch test');
  await popup.locator('#prompt').fill(prompt);
}

async function waitForProviderPage(harness: ExtensionHarness, provider: Provider): Promise<Page> {
  const origin = 'https://' + hostForProvider(provider);
  const findPage = () =>
    harness.context.pages().find((page) => new URL(page.url()).origin === origin);
  await expect.poll(() => Boolean(findPage()), { timeout: 15_000 }).toBe(true);
  const page = findPage();
  if (!page) throw new Error(`The ${provider} tab closed during dispatch`);
  await page.waitForLoadState('domcontentloaded');
  return page;
}

async function waitForFinalDispatchStatus(
  harness: ExtensionHarness,
  operation = 'start-new-session',
): Promise<void> {
  await expect
    .poll(
      async () => {
        const data = await harness.worker.evaluate(async () =>
          chrome.storage.session.get<SessionStorage>(['lastDispatchStatus']),
        );
        return (
          data.lastDispatchStatus?.pending === false &&
          data.lastDispatchStatus.operation === operation
        );
      },
      { timeout: 30_000 },
    )
    .toBe(true);
}

test.describe('MV3 popup-to-provider dispatch', () => {
  test('sends a normal popup entry through the worker and content router', async () => {
    const harness = await launchExtension([
      { provider: 'CLAUDE', body: createClaudeFixture({ variant: 'legacy' }) },
    ]);

    try {
      const popup = await openPopup(harness);
      await selectProviders(popup, ['CLAUDE']);
      await setPromptAndTitle(popup, 'Offline normal dispatch');
      await expect
        .poll(() =>
          harness.worker.evaluate(
            async () => (await chrome.storage.session.get<SessionStorage>('draft')).draft?.text,
          ),
        )
        .toBe('Offline normal dispatch');
      await popup.locator('#sendButton').click();
      await popup.close();
      const reopenedPopup = await openPopup(harness);

      const providerPage = await waitForProviderPage(harness, 'CLAUDE');
      await expect.poll(async () => providerPage.evaluate(() => window.__sendClicks)).toBe(1);
      await expect
        .poll(async () => providerPage.evaluate(() => window.__lastComposerHtml))
        .toContain('Offline normal dispatch');
      await waitForFinalDispatchStatus(harness);

      const state = await harness.worker.evaluate(async () =>
        chrome.storage.local.get(['sessions', 'sessionOrder']),
      );
      expect(state.sessionOrder).toHaveLength(1);
      expect(Object.values(state.sessions)).toHaveLength(1);

      await expect(reopenedPopup.locator('#status')).toHaveText('Sent successfully!');
      await expect(reopenedPopup.locator('#prompt')).toBeEmpty();
    } finally {
      await harness.close();
    }
  });

  test('reports partial provider failure instead of claiming all providers succeeded', async () => {
    const harness = await launchExtension([
      { provider: 'CHATGPT', body: createChatGPTFixture() },
      {
        provider: 'CLAUDE',
        body: '<!doctype html><html><head><title>Log in</title></head><body><input type="email" /></body></html>',
      },
    ]);

    try {
      const popup = await openPopup(harness);
      await selectProviders(popup, ['CHATGPT', 'CLAUDE']);
      await setPromptAndTitle(popup, 'Offline partial dispatch');
      await popup.locator('#sendButton').click();

      await expect(popup.locator('#status')).toContainText('Sent to 1 of 2 providers', {
        timeout: 15_000,
      });
      await expect(popup.locator('#status')).toContainText('CLAUDE:', { timeout: 1_000 });
      await expect(popup.locator('#status')).toHaveClass(/status-message--error/);
      expect(popup.isClosed()).toBe(false);

      const reopenedPopup = await openPopup(harness);
      await expect(reopenedPopup.locator('#status')).toContainText('Sent to 1 of 2 providers');
      await expect(reopenedPopup.locator('#status')).toHaveClass(/status-message--error/);

      const chatgptPage = await waitForProviderPage(harness, 'CHATGPT');
      await expect.poll(async () => chatgptPage.evaluate(() => window.__sendClicks)).toBe(1);
    } finally {
      await harness.close();
    }
  });

  test('locks the popup before auto-naming so a double-click dispatches once', async () => {
    const harness = await launchExtension([
      { provider: 'CLAUDE', body: createClaudeFixture({ variant: 'legacy' }) },
    ]);

    try {
      const popup = await openPopup(harness);
      await selectProviders(popup, ['CLAUDE']);
      await popup.locator('#prompt').fill('Offline duplicate dispatch');
      // Leave the title blank. The first click awaits auto-naming, which
      // previously let another click enter before the send lock was set.
      await popup.locator('button#sendButton').evaluate((button: HTMLButtonElement) => {
        button.click();
        button.click();
      });

      const providerPage = await waitForProviderPage(harness, 'CLAUDE');
      await expect.poll(async () => providerPage.evaluate(() => window.__sendClicks)).toBe(1);
      await waitForFinalDispatchStatus(harness);
      const state = await harness.worker.evaluate(async () =>
        chrome.storage.local.get(['sessionOrder']),
      );
      expect(state.sessionOrder).toHaveLength(1);
      const reopenedPopup = await openPopup(harness);
      await expect(reopenedPopup.locator('#status')).toHaveText('Sent successfully!');
    } finally {
      await harness.close();
    }
  });

  test('generates a title with the Flash-Lite alias and honors a saved model override', async () => {
    const harness = await launchExtension([]);
    try {
      const paths: string[] = [];
      await harness.context.route('https://generativelanguage.googleapis.com/**', async (route) => {
        paths.push(new URL(route.request().url()).pathname);
        await route.fulfill({ json: {
          candidates: [{ content: { parts: [{ text: 'Example Title ' + paths.length }] } }],
        } });
      });
      const options = await harness.context.newPage();
      await options.goto('chrome-extension://' + harness.extensionId + '/options.html');
      const model = options.getByLabel('Model (optional)');
      await expect(model).toHaveAttribute('placeholder', 'gemini-flash-lite-latest');
      await options.getByLabel('API Key', { exact: true }).fill('offline-test-key');
      const popup = await openPopup(harness);
      await popup.locator('#advancedOptions summary').click();
      await popup.locator('#prompt').fill('Name this example');

      for (const [index, value] of ['', 'models/pinned-model', ''].entries()) {
        await model.fill(value);
        await options.getByRole('button', { name: 'Save', exact: true }).click();
        await expect.poll(() => harness.worker.evaluate(async () =>
          (await chrome.storage.sync.get('geminiModel')).geminiModel)).toBe(value);
        await popup.getByRole('button', { name: 'Auto-generate title' }).click();
        await expect(popup.locator('#groupTitle')).toHaveValue('Example Title ' + (index + 1));
      }
      expect(paths).toEqual([
        '/v1beta/models/gemini-flash-lite-latest:generateContent',
        '/v1beta/models/pinned-model:generateContent',
        '/v1beta/models/gemini-flash-lite-latest:generateContent',
      ]);
    } finally {
      await harness.close();
    }
  });

  test('reports a saved tab that was navigated to another provider as a follow-up failure', async () => {
    const harness = await launchExtension([
      { provider: 'CHATGPT', body: createChatGPTFixture() },
      { provider: 'CLAUDE', body: createClaudeFixture({ variant: 'legacy' }) },
    ]);

    try {
      const firstPopup = await openPopup(harness);
      await selectProviders(firstPopup, ['CLAUDE']);
      await setPromptAndTitle(firstPopup, 'Offline saved-tab dispatch');
      await firstPopup.locator('#sendButton').click();

      const savedTab = await waitForProviderPage(harness, 'CLAUDE');
      await expect
        .poll(async () => savedTab.evaluate(() => window.__sendClicks), { timeout: 15_000 })
        .toBe(1);
      await waitForFinalDispatchStatus(harness);
      await savedTab.goto('https://chatgpt.com/');
      await expect(savedTab.locator('#prompt-textarea')).toBeVisible({ timeout: 10_000 });

      const secondPopup = await openPopup(harness);
      await secondPopup.locator('#sessionTrigger').click();
      const savedSession = secondPopup
        .locator('[role="option"]')
        .filter({ hasText: 'Offline dispatch test' });
      await expect(savedSession).toHaveCount(1, { timeout: 8_000 });
      await savedSession.click();
      await secondPopup.locator('#prompt').fill('Offline cross-provider follow-up');
      await secondPopup.locator('#sendButton').click();

      await expect(secondPopup.locator('#status')).toContainText('Failed to send', {
        timeout: 15_000,
      });
      await expect(secondPopup.locator('#status')).toContainText('CLAUDE:', { timeout: 1_000 });
      await expect(secondPopup.locator('#status')).toHaveClass(/status-message--error/);
      await expect(secondPopup.locator('#status')).toContainText(
        'no longer on the selected provider',
      );
      expect(await savedTab.evaluate(() => window.__sendClicks)).toBe(0);
      await expect(savedTab.locator('#prompt-textarea')).toBeEmpty();
    } finally {
      await harness.close();
    }
  });
});

test('restores a multiline draft in full after closing the popup', async () => {
  const harness = await launchExtension([]);
  try {
    const draft = 'Synthetic draft line.\n'.repeat(610) + 'END OF DRAFT';
    const popup = await openPopup(harness);
    await popup.locator('#prompt').fill(draft);
    await expect
      .poll(() =>
        harness.worker.evaluate(
          async () => (await chrome.storage.session.get<SessionStorage>('draft')).draft?.text,
        ),
      )
      .toBe(draft);
    await popup.close();
    const reopened = await openPopup(harness);
    await expect(reopened.locator('#prompt')).toHaveValue(draft);
    await expect(reopened.locator('#charCount')).toContainText('characters');
  } finally {
    await harness.close();
  }
});

test('continues one burst on four providers, skipping a switched thread and a closed tab', async () => {
  test.setTimeout(90_000);
  const documents: ProviderDocument[] = [
    { provider: 'CHATGPT', body: createChatGPTFixture() },
    { provider: 'CLAUDE', body: createClaudeFixture({ variant: 'legacy' }) },
    {
      provider: 'GEMINI',
      body: createGeminiFixture({
        variant: 'legacy',
        currentModelLabel: 'Gemini Neon',
        editorAriaLabel: 'Enter a prompt for Gemini',
      }),
    },
    { provider: 'GROK', body: createGrokFixture() },
  ];
  const harness = await launchExtension(documents);
  try {
    const popup = await openPopup(harness);
    await setPromptAndTitle(popup, 'First line\nSecond line');
    await popup.locator('#sendButton').click();
    const pages = await Promise.all(
      documents.map(({ provider }) => waitForProviderPage(harness, provider)),
    );
    const counts = () => Promise.all(pages.map((page) => page.evaluate(() => window.__sendClicks)));
    await expect.poll(counts, { timeout: 25_000 }).toEqual([1, 1, 1, 1]);
    const [chatgpt, claude, gemini, grok] = pages;
    expect(await gemini.evaluate(() => window.__lastComposerText.trim().split(/\n+/))).toEqual([
      'First line',
      'Second line',
    ]);
    await waitForFinalDispatchStatus(harness);
    const selectSavedSession = async () => {
      const followup = await openPopup(harness);
      await followup.locator('#sessionTrigger').click();
      await followup.getByRole('option').filter({ hasText: 'Offline dispatch test' }).click();
      return followup;
    };
    const followup = await selectSavedSession();
    await followup.locator('#prompt').fill('First follow-up');
    await followup.locator('#sendButton').click();
    await waitForFinalDispatchStatus(harness, 'follow-up');
    const followupResult = await harness.worker.evaluate(
      async () => (await chrome.storage.session.get<SessionStorage>('lastDispatchStatus')).lastDispatchStatus,
    );
    expect(followupResult?.message).toBe('Sent successfully!');
    expect(await counts()).toEqual([2, 2, 2, 2]);
    for (const page of pages) {
      const sent = await page.evaluate(
        () => window.__submittedText || window.__lastComposerHtml || window.__lastComposerText,
      );
      expect(sent).toContain('First follow-up');
    }

    await claude.evaluate(() => history.pushState({}, '', '/chat/original-thread'));
    await expect
      .poll(() =>
        harness.worker.evaluate(async () => {
          const { sessions, sessionOrder } = await chrome.storage.local.get([
            'sessions',
            'sessionOrder',
          ]);
          return sessions[sessionOrder[0]].tabs.CLAUDE.url;
        }),
      )
      .toBe('https://claude.ai/chat/original-thread');
    await claude.evaluate(() => history.pushState({}, '', '/chat/another-thread'));
    await grok.close();
    const partial = await selectSavedSession();
    await partial.locator('#prompt').fill('Second follow-up');
    await partial.locator('#sendButton').click();
    await expect(partial.locator('#status')).toContainText('Sent to 2 of 4 providers', {
      timeout: 25_000,
    });
    await expect(partial.locator('#status')).toContainText('switched conversations');
    expect(
      await Promise.all(
        [chatgpt, claude, gemini].map((page) => page.evaluate(() => window.__sendClicks)),
      ),
    ).toEqual([3, 2, 3]);
    expect(
      harness.context.pages().some((page) => new URL(page.url()).hostname === 'grok.com'),
    ).toBe(false);
  } finally {
    await harness.close();
  }
});

test('reports an unconfirmed delivery when navigation interrupts the provider response', async () => {
  const normal = createClaudeFixture({ variant: 'legacy' });
  const redirect = `<script>
    document.addEventListener('input', () => {
      if (sessionStorage.getItem('interrupted')) return;
      sessionStorage.setItem('interrupted', 'yes');
      location.replace('/chat/after-navigation');
    }, { once: true });
  </script>`;
  const harness = await launchExtension([{ provider: 'CLAUDE', body: normal + redirect }]);
  try {
    const popup = await openPopup(harness);
    await selectProviders(popup, ['CLAUDE']);
    await setPromptAndTitle(popup, 'Navigation during delivery');
    await popup.locator('#sendButton').click();
    await expect(popup.locator('#status')).toContainText(
      'check the provider tab before resending',
      { timeout: 15_000 },
    );
    const tab = await waitForProviderPage(harness, 'CLAUDE');
    await expect(tab).toHaveURL('https://claude.ai/chat/after-navigation');
    expect(await tab.evaluate(() => window.__sendClicks)).toBe(0);
    const status = await harness.worker.evaluate(
      async () => (await chrome.storage.session.get<SessionStorage>('lastDispatchStatus')).lastDispatchStatus,
    );
    expect(status?.uncertain).toEqual(['CLAUDE']);
  } finally {
    await harness.close();
  }
});

test('keeps the Gemini plan instruction visible when research still needs confirmation', async () => {
  const document = createGeminiFixture({ includeDeepResearchTool: true });
  const harness = await launchExtension([
    { provider: 'GEMINI', body: document + '<style>#start-research-button { display: none }</style>' },
  ]);
  try {
    const popup = await openPopup(harness);
    await selectProviders(popup, ['GEMINI']);
    await setPromptAndTitle(popup, 'Prepare a research plan for this example');
    await popup.locator('label.toggle').filter({ hasText: /^Research$/ }).click();
    await expect(popup.locator('#research')).toBeChecked();
    await popup.locator('#sendButton').click();
    await expect(popup.locator('#status')).toContainText('click Start research if prompted', {
      timeout: 80_000,
    });
    const gemini = await waitForProviderPage(harness, 'GEMINI');
    expect(await gemini.evaluate(() => [window.__sendClicks, window.__researchStarted])).toEqual([1, 0]);
    await popup.close();
    const reopened = await openPopup(harness);
    await expect(reopened.locator('#status')).toContainText('click Start research if prompted');
  } finally {
    await harness.close();
  }
});

test('direct Gemini Research dispatch waits for a slow plan and sends once', async () => {
  const body = createGeminiFixture({ includeDeepResearchTool: true, researchPlanConfirmation: false });
  const harness = await launchExtension([{ provider: 'GEMINI', body }]);
  try {
    const gemini = await harness.context.newPage();
    await gemini.goto('https://gemini.google.com/app');
    // Send from the extension's content script on the loopback page.
    const devtools = await harness.context.newCDPSession(gemini);
    let extensionContext: number | undefined;
    devtools.on('Runtime.executionContextCreated', ({ context }) => {
      if (context.origin === 'chrome-extension://' + harness.extensionId) extensionContext = context.id;
    });
    await devtools.send('Runtime.enable');
    await expect.poll(() => extensionContext).toBeDefined();
    const message = {
      type: 'llmburst-inject',
      provider: 'GEMINI',
      mode: 'submit',
      prompt: 'Research this example through direct dispatch',
      options: { research: true },
    };
    const response = devtools.send('Runtime.evaluate', {
      contextId: extensionContext,
      expression: 'chrome.runtime.sendMessage(' + JSON.stringify(message) + ')',
      awaitPromise: true,
      returnByValue: true,
    });
    const start = gemini.getByRole('button', { name: 'Start research' });
    await expect(start).toBeDisabled();
    await start.evaluate(button => {
      setTimeout(() => {
        button.removeAttribute('disabled');
        button.removeAttribute('aria-disabled');
      }, 46_000);
    });
    expect((await response).result.value).toMatchObject({ ok: true, researchState: 'started' });
    expect(await gemini.evaluate(() => [window.__sendClicks, window.__researchStarted])).toEqual([1, 1]);
  } finally {
    await harness.close();
  }
});

test('opens Claude directly in incognito and sends without clicking Exit incognito', async () => {
  const body = createClaudeFixture() + `<script>
    if (location.search === '?incognito=true') {
      const exit = document.createElement('button');
      exit.setAttribute('aria-label', 'Exit incognito');
      exit.textContent = 'Exit incognito';
      exit.onclick = () => { window.__incognitoClicks++; exit.remove(); };
      document.body.append(exit);
    }
  </script>`;
  const harness = await launchExtension([{ provider: 'CLAUDE', body }]);
  try {
    const popup = await openPopup(harness);
    await selectProviders(popup, ['CLAUDE']);
    await setPromptAndTitle(popup, 'Private Claude example');
    await popup.locator('label.toggle').filter({ hasText: /^Incognito$/ }).click();
    await popup.locator('#sendButton').click();
    const page = await waitForProviderPage(harness, 'CLAUDE');
    await expect(page).toHaveURL('https://claude.ai/new?incognito=true');
    await waitForFinalDispatchStatus(harness);
    expect(await page.evaluate(() => [window.__sendClicks, window.__incognitoClicks])).toEqual([1, 0]);
    expect(await page.evaluate(() => window.__lastComposerHtml)).toContain('Private Claude example');
  } finally {
    await harness.close();
  }
});

test('sends a Gemini temporary burst and continues it after the header replaces the toggle', async () => {
  const body = createGeminiFixture() + `<script>
    const toggle = document.createElement('button');
    toggle.setAttribute('aria-label', 'Turn on temporary chat');
    toggle.style.cssText = 'width: 40px; height: 40px';
    toggle.onclick = () => {
      window.__temporaryChatClicks++;
      toggle.setAttribute('aria-label', 'Turn off temporary chat');
    };
    setTimeout(() => document.body.prepend(toggle), 350);
    document.getElementById('send-button').addEventListener('click', () => {
      if (toggle.getAttribute('aria-label') !== 'Turn off temporary chat') return;
      toggle.remove();
      document.body.insertAdjacentHTML('afterbegin',
        '<infinite-scroller class="chat-history temporary-chat"><div class="temporary-chat-header"><span class="info-text">Temporary Chat</span></div></infinite-scroller>');
    }, { once: true });
  </script>`;
  const harness = await launchExtension([{ provider: 'GEMINI', body }]);
  try {
    const popup = await openPopup(harness);
    await selectProviders(popup, ['GEMINI']);
    await setPromptAndTitle(popup, 'Private Gemini example');
    await popup.locator('label.toggle').filter({ hasText: /^Incognito$/ }).click();
    await popup.locator('#sendButton').click();
    const page = await waitForProviderPage(harness, 'GEMINI');
    await waitForFinalDispatchStatus(harness);
    await expect(page.locator('.temporary-chat-header')).toBeVisible();
    expect(await page.evaluate(() => window.__lastComposerText)).toBe('Private Gemini example');
    const followup = await openPopup(harness);
    await followup.locator('#sessionTrigger').click();
    await followup.getByRole('option').filter({ hasText: 'Offline dispatch test' }).click();
    await followup.locator('#prompt').fill('Private Gemini follow-up');
    await followup.locator('#sendButton').click();
    await waitForFinalDispatchStatus(harness, 'follow-up');
    expect(await page.evaluate(() => [window.__sendClicks, window.__temporaryChatClicks])).toEqual([2, 1]);
    expect(await page.evaluate(() => window.__lastComposerText)).toBe('Private Gemini follow-up');
  } finally {
    await harness.close();
  }
});
