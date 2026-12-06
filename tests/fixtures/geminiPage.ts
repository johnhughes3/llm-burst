type GeminiFixtureVariant = 'legacy' | 'modern' | 'textarea';

export interface GeminiFixtureOptions {
  variant?: GeminiFixtureVariant;
  includeHiddenLegacyEditor?: boolean;
  includeDeepResearchTool?: boolean;
  includeTemporaryChat?: boolean;
  temporaryChatInitiallyActive?: boolean;
  submitOnSendClick?: boolean;
  sendReceiptDelayMs?: number;
  currentModelLabel?: string;
  editorAriaLabel?: string;
  editorHydrationDelayMs?: number;
  researchPlanConfirmation?: boolean;
}

const defaultOptions: Required<GeminiFixtureOptions> = {
  variant: 'legacy',
  includeHiddenLegacyEditor: false,
  includeDeepResearchTool: false,
  includeTemporaryChat: false,
  temporaryChatInitiallyActive: false,
  submitOnSendClick: true,
  sendReceiptDelayMs: 0,
  currentModelLabel: 'Flash',
  editorAriaLabel: 'Ask Gemini',
  editorHydrationDelayMs: 0,
  researchPlanConfirmation: true,
};

function renderToolbar(
  includeDeepResearchTool: boolean,
  includeTemporaryChat: boolean,
  temporaryChatInitiallyActive: boolean,
  currentModelLabel: string,
): string {
  const deepResearchButton = includeDeepResearchTool
    ? '<button type="button" id="deep-research-button" class="toolbox-drawer-item-list-button" aria-label="Deep Research">Deep Research</button>'
    : '';
  const temporaryChatMenu = includeTemporaryChat
    ? `<button
          type="button"
          id="temporary-chat-button"
          class="temp-chat-button"
          aria-label="${temporaryChatInitiallyActive ? 'Disable' : 'Start'} Temporary chat"
          aria-pressed="${temporaryChatInitiallyActive ? 'true' : 'false'}"
        >Temporary chat</button>`
    : '';
  const temporaryChatToolbar = includeTemporaryChat
    ? `<button type="button" id="main-menu-button" class="main-menu-button" aria-label="Main menu">Menu</button>
      <div id="main-menu" hidden>${temporaryChatMenu}</div>`
    : '';

  return `
    <div class="main-toolbar">${temporaryChatToolbar}</div>
    <div class="toolbar">
      <button id="tools-button" class="toolbox-drawer-button" aria-label="Tools">Tools</button>
      <div id="tool-drawer" hidden>
        <button type="button" id="canvas-button" aria-label="Canvas">Canvas</button>
        ${deepResearchButton}
      </div>
    </div>
    <div class="model-selector">
      <button id="model-button" type="button" aria-label="Open mode picker, currently ${currentModelLabel}">${currentModelLabel}</button>
      <div id="model-menu" role="menu" hidden>
        <button type="button" class="model-option" data-model="3.1 Flash-Lite">3.1 Flash-Lite Fastest answers</button>
        <button type="button" class="model-option" data-model="3.5 Flash">3.5 Flash All-around help</button>
        <button type="button" class="model-option" data-model="3.1 Pro">3.1 Pro Advanced math and code</button>
        <button type="button" id="thinking-level-button" aria-label="Thinking level Standard">Thinking level Standard</button>
        <div id="thinking-menu" role="menu" hidden>
          <button type="button" class="thinking-option" data-thinking="Standard">Standard Best for most questions</button>
          <button type="button" class="thinking-option" data-thinking="Extended">Extended Complex problem solving</button>
          <button type="button" class="thinking-option" data-thinking="Deep Think">Deep Think Max parallel reasoning</button>
        </div>
      </div>
    </div>`;
}

function renderFixtureScript(
  editorExpression: string,
  temporaryChatInitiallyActive: boolean,
  submitOnSendClick: boolean,
  sendReceiptDelayMs: number,
  editorHydrationDelayMs: number,
  researchPlanConfirmation: boolean,
): string {
  return `
      const initialEditor = ${editorExpression};
      const editorId = initialEditor?.id || '';
      const getCurrentEditor = () => editorId ? document.getElementById(editorId) : initialEditor;
      const sendButton = document.getElementById('send-button');
      const toolsButton = document.getElementById('tools-button');
      const toolDrawer = document.getElementById('tool-drawer');
      const canvasButton = document.getElementById('canvas-button');
      const deepResearchButton = document.getElementById('deep-research-button');
      const mainMenuButton = document.getElementById('main-menu-button');
      const mainMenu = document.getElementById('main-menu');
      const temporaryChatButton = document.getElementById('temporary-chat-button');
      const modelButton = document.getElementById('model-button');
      const modelMenu = document.getElementById('model-menu');
      const thinkingLevelButton = document.getElementById('thinking-level-button');
      const thinkingMenu = document.getElementById('thinking-menu');

      window.__sendClicks = 0;
      window.__lastComposerText = '';
      window.__canvasEnabled = false;
      window.__deepResearchEnabled = false;
      window.__selectedModel = '3.5 Flash';
      window.__thinkingLevel = 'Standard';
      window.__modelPickerClicks = 0;
      window.__modelClicks = [];
      window.__thinkingClicks = [];
      window.__researchStarted = 0;
      window.__temporaryChatEnabled = ${temporaryChatInitiallyActive ? 'true' : 'false'};
      window.__temporaryChatClicks = 0;

      if (window.__temporaryChatEnabled) {
        document.body.dataset.temporaryChat = 'active';
      }

      const updateModelButtonLabel = () => {
        const modelLabel = window.__selectedModel.includes('Pro') ? 'Pro' : window.__selectedModel;
        const thinkingSuffix = window.__thinkingLevel === 'Standard' ? '' : ' ' + window.__thinkingLevel;
        const label = (modelLabel + thinkingSuffix).trim();
        modelButton.textContent = label;
        modelButton.setAttribute('aria-label', 'Open mode picker, currently ' + label);
        thinkingLevelButton.textContent = 'Thinking level ' + window.__thinkingLevel;
        thinkingLevelButton.setAttribute('aria-label', 'Thinking level ' + window.__thinkingLevel);
      };

      const enableSend = () => {
        sendButton.removeAttribute('disabled');
        sendButton.setAttribute('aria-disabled', 'false');
        sendButton.classList.remove('disabled');
      };

      const readEditorText = (editor) => {
        if ('value' in editor) return editor.value || '';
        const paragraphs = Array.from(editor.querySelectorAll(':scope > p'));
        if (paragraphs.length > 0) {
          return paragraphs.map((paragraph) => paragraph.textContent === '\u00a0' ? '' : paragraph.textContent || '').join('\\n');
        }
        return editor.innerText || editor.textContent || '';
      };

      if (${Math.max(0, Math.round(editorHydrationDelayMs))} > 0) {
        setTimeout(() => {
          const currentEditor = getCurrentEditor();
          if (!(currentEditor instanceof HTMLElement)) return;
          const replacement = currentEditor.cloneNode(true);
          replacement.style.removeProperty('display');
          currentEditor.replaceWith(replacement);
        }, ${Math.max(0, Math.round(editorHydrationDelayMs))});
      }

      toolsButton.addEventListener('click', () => {
        toolDrawer.hidden = false;
      });

      if (mainMenuButton && mainMenu) {
        mainMenuButton.addEventListener('click', () => {
          mainMenu.hidden = false;
        });
      }

      if (temporaryChatButton) {
        temporaryChatButton.addEventListener('click', () => {
          window.__temporaryChatClicks += 1;
          window.__temporaryChatEnabled = !window.__temporaryChatEnabled;
          if (window.__temporaryChatEnabled) {
            document.body.dataset.temporaryChat = 'active';
            temporaryChatButton.setAttribute('aria-label', 'Disable Temporary chat');
            temporaryChatButton.setAttribute('aria-pressed', 'true');
          } else {
            delete document.body.dataset.temporaryChat;
            temporaryChatButton.setAttribute('aria-label', 'Start Temporary chat');
            temporaryChatButton.setAttribute('aria-pressed', 'false');
          }
        });
      }

      canvasButton.addEventListener('click', () => {
        window.__canvasEnabled = true;
        canvasButton.setAttribute('aria-label', 'Deselect Canvas');
        canvasButton.classList.add('selected');
      });

      if (deepResearchButton) {
        deepResearchButton.addEventListener('click', () => {
          window.__deepResearchEnabled = true;
          deepResearchButton.setAttribute('aria-label', 'Deselect Deep Research');
          deepResearchButton.classList.add('selected');
        });
      }

      modelButton.addEventListener('click', () => {
        window.__modelPickerClicks += 1;
        modelMenu.hidden = false;
      });

      modelMenu.querySelectorAll('.model-option').forEach((button) => {
        button.addEventListener('click', () => {
          const model = button.getAttribute('data-model') || button.textContent.trim();
          window.__selectedModel = model;
          window.__modelClicks.push(model);
          updateModelButtonLabel();
          modelMenu.hidden = true;
        });
      });

      thinkingLevelButton.addEventListener('click', () => {
        thinkingMenu.hidden = false;
      });

      thinkingMenu.querySelectorAll('.thinking-option').forEach((button) => {
        button.addEventListener('click', () => {
          const thinking = button.getAttribute('data-thinking') || button.textContent.trim();
          window.__thinkingLevel = thinking;
          window.__thinkingClicks.push(thinking);
          updateModelButtonLabel();
          thinkingMenu.hidden = true;
          modelMenu.hidden = true;
        });
      });

      document.addEventListener('input', (event) => {
        const editor = getCurrentEditor();
        if (!(editor instanceof HTMLElement) || event.target !== editor) return;
        window.__lastComposerText = readEditorText(editor);
        setTimeout(enableSend, 20);
      });

      if (${submitOnSendClick ? 'true' : 'false'}) sendButton.addEventListener('click', () => {
        const editor = getCurrentEditor();
        if (!(editor instanceof HTMLElement)) return;
        const text = readEditorText(editor);
        if (!text.trim()) return;
        setTimeout(() => {
          window.__sendClicks += 1;
          window.__lastComposerText = text;
          if ('value' in editor) {
            editor.value = '';
          } else {
            editor.innerHTML = '<p><br></p>';
          }
          sendButton.setAttribute('aria-disabled', 'true');
          sendButton.setAttribute('disabled', '');
          sendButton.classList.add('disabled');
          if (window.__deepResearchEnabled) {
            const existing = document.getElementById('start-research-button');
            if (!existing) {
              setTimeout(() => {
                const button = document.createElement('button');
                button.type = 'button';
                button.id = 'start-research-button';
                button.textContent = 'Start research';
                if (!${researchPlanConfirmation ? 'true' : 'false'}) {
                  button.disabled = true;
                  button.setAttribute('aria-disabled', 'true');
                }
                button.addEventListener('click', () => {
                  window.__researchStarted += 1;
                  button.disabled = true;
                  const turn = document.createElement('h5');
                  turn.textContent = 'You said Start research';
                  document.body.appendChild(turn);
                });
                document.body.appendChild(button);
              }, 250);
            }
          }
        }, ${Math.max(0, Math.round(sendReceiptDelayMs))});
      });`;
}

function renderLegacyFixture(
  includeDeepResearchTool: boolean,
  includeTemporaryChat: boolean,
  temporaryChatInitiallyActive: boolean,
  submitOnSendClick: boolean,
  sendReceiptDelayMs: number,
  currentModelLabel: string,
  editorAriaLabel: string,
  editorHydrationDelayMs: number,
  researchPlanConfirmation: boolean,
): string {
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Gemini Legacy Fixture</title>
    <style>
      body { font-family: sans-serif; margin: 0; padding: 16px; }
      .ql-editor { border: 1px solid #ccc; min-height: 120px; padding: 8px; }
      .send-button[aria-disabled="true"] { opacity: 0.4; }
    </style>
  </head>
  <body data-variant="legacy">
    ${renderToolbar(includeDeepResearchTool, includeTemporaryChat, temporaryChatInitiallyActive, currentModelLabel)}
    <div id="gemini-editor" class="ql-editor" ${editorHydrationDelayMs > 0 ? 'style="display:none"' : ''} contenteditable="true" role="textbox" aria-label="${editorAriaLabel}" data-placeholder="Ask Gemini"><p><br /></p></div>
    <button id="send-button" class="send-button" type="button" aria-label="Send message" aria-disabled="true" disabled>Send</button>
    <script type="module">
${renderFixtureScript("document.getElementById('gemini-editor')", temporaryChatInitiallyActive, submitOnSendClick, sendReceiptDelayMs, editorHydrationDelayMs, researchPlanConfirmation)}
    </script>
  </body>
</html>`;
}

function renderModernFixture(
  includeHiddenLegacyEditor: boolean,
  includeDeepResearchTool: boolean,
  includeTemporaryChat: boolean,
  temporaryChatInitiallyActive: boolean,
  submitOnSendClick: boolean,
  sendReceiptDelayMs: number,
  currentModelLabel: string,
  editorAriaLabel: string,
  editorHydrationDelayMs: number,
  researchPlanConfirmation: boolean,
): string {
  const hiddenLegacyEditor = includeHiddenLegacyEditor
    ? '<div class="ql-editor" style="display:none" contenteditable="true"></div>'
    : '';

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Gemini Modern Fixture</title>
    <style>
      body { font-family: sans-serif; margin: 0; padding: 16px; }
      .modern-editor { border: 1px solid #999; min-height: 140px; padding: 10px; border-radius: 10px; }
      .send-button[aria-disabled="true"] { opacity: 0.4; }
    </style>
  </head>
  <body data-variant="modern">
    ${renderToolbar(includeDeepResearchTool, includeTemporaryChat, temporaryChatInitiallyActive, currentModelLabel)}
    ${hiddenLegacyEditor}
    <div
      id="gemini-modern-editor"
      class="modern-editor"
      ${editorHydrationDelayMs > 0 ? 'style="display:none"' : ''}
      role="textbox"
      aria-label="${editorAriaLabel}"
      data-placeholder="Ask Gemini"
      data-testid="chat-input-editor"
      contenteditable="plaintext-only"
    ><p><br /></p></div>
    <button id="send-button" type="button" data-testid="send-button" aria-label="Send message" aria-disabled="true" disabled>Send</button>
    <script type="module">
${renderFixtureScript("document.getElementById('gemini-modern-editor')", temporaryChatInitiallyActive, submitOnSendClick, sendReceiptDelayMs, editorHydrationDelayMs, researchPlanConfirmation)}
    </script>
  </body>
</html>`;
}

function renderTextareaFixture(
  includeDeepResearchTool: boolean,
  includeTemporaryChat: boolean,
  temporaryChatInitiallyActive: boolean,
  submitOnSendClick: boolean,
  sendReceiptDelayMs: number,
  currentModelLabel: string,
  editorAriaLabel: string,
  editorHydrationDelayMs: number,
  researchPlanConfirmation: boolean,
): string {
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Gemini Textarea Fixture</title>
    <style>
      body { font-family: sans-serif; margin: 0; padding: 16px; }
      textarea { width: 100%; min-height: 120px; padding: 8px; }
      button[aria-disabled="true"] { opacity: 0.4; }
    </style>
  </head>
  <body data-variant="textarea">
    ${renderToolbar(includeDeepResearchTool, includeTemporaryChat, temporaryChatInitiallyActive, currentModelLabel)}
    <textarea id="gemini-textarea" ${editorHydrationDelayMs > 0 ? 'style="display:none"' : ''} aria-label="${editorAriaLabel}" data-placeholder="Ask Gemini"></textarea>
    <button id="send-button" type="submit" aria-label="Send message" aria-disabled="true" disabled>Send</button>
    <script type="module">
${renderFixtureScript("document.getElementById('gemini-textarea')", temporaryChatInitiallyActive, submitOnSendClick, sendReceiptDelayMs, editorHydrationDelayMs, researchPlanConfirmation)}
    </script>
  </body>
</html>`;
}

export function createGeminiFixture(options: GeminiFixtureOptions = {}): string {
  const merged: Required<GeminiFixtureOptions> = {
    ...defaultOptions,
    ...options,
  };

  if (merged.variant === 'modern') {
    return renderModernFixture(
      merged.includeHiddenLegacyEditor,
      merged.includeDeepResearchTool,
      merged.includeTemporaryChat,
      merged.temporaryChatInitiallyActive,
      merged.submitOnSendClick,
      merged.sendReceiptDelayMs,
      merged.currentModelLabel,
      merged.editorAriaLabel,
      merged.editorHydrationDelayMs,
      merged.researchPlanConfirmation,
    );
  }

  if (merged.variant === 'textarea') {
    return renderTextareaFixture(
      merged.includeDeepResearchTool,
      merged.includeTemporaryChat,
      merged.temporaryChatInitiallyActive,
      merged.submitOnSendClick,
      merged.sendReceiptDelayMs,
      merged.currentModelLabel,
      merged.editorAriaLabel,
      merged.editorHydrationDelayMs,
      merged.researchPlanConfirmation,
    );
  }

  return renderLegacyFixture(
    merged.includeDeepResearchTool,
    merged.includeTemporaryChat,
    merged.temporaryChatInitiallyActive,
    merged.submitOnSendClick,
    merged.sendReceiptDelayMs,
    merged.currentModelLabel,
    merged.editorAriaLabel,
    merged.editorHydrationDelayMs,
    merged.researchPlanConfirmation,
  );
}
