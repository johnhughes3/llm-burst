export type ChatGPTTemporaryChatState = 'absent' | 'available' | 'active';
export type ChatGPTSendButtonState = 'normal' | 'disabled' | 'absent';

export interface ChatGPTFixtureOptions {
  mockResearchActivation?: boolean;
  temporaryChat?: ChatGPTTemporaryChatState;
  sendButton?: ChatGPTSendButtonState;
  keyboardSubmit?: boolean;
  hiddenEditor?: boolean;
  editor?: 'contenteditable' | 'textarea';
  distractingSendButton?: boolean;
  replaceEditorOnSubmit?: boolean;
  composerResearchAvailable?: boolean;
  composerResearchConfirms?: boolean;
  sidebarResearchLinks?: boolean;
}

export function createChatGPTFixture(options: ChatGPTFixtureOptions = {}): string {
  const mockResearchActivation = options.mockResearchActivation ? 'true' : 'false';
  const temporaryChat = options.temporaryChat ?? 'absent';
  const sendButton = options.sendButton ?? 'normal';
  const keyboardSubmit = options.keyboardSubmit ? 'true' : 'false';
  const editorKind = options.editor ?? 'contenteditable';
  const composerResearchAvailable = options.composerResearchAvailable ?? true;
  const composerResearchConfirms = options.composerResearchConfirms ?? true;
  const temporaryButton =
    temporaryChat === 'absent'
      ? ''
      : '<button id="temporary-chat" type="button" aria-label="' +
        (temporaryChat === 'active' ? 'Turn off temporary chat' : 'Temporary chat') +
        '" aria-pressed="' +
        (temporaryChat === 'active' ? 'true' : 'false') +
        '">' +
        (temporaryChat === 'active' ? 'Turn off temporary chat' : 'Temporary') +
        '</button>';
  const hiddenEditorMarkup = options.hiddenEditor
    ? '<div id="prompt-textarea" data-hidden-editor="true" class="ProseMirror hidden-editor" contenteditable="true" role="textbox"><p>stale editor</p></div>'
    : '';
  const editorMarkup =
    editorKind === 'textarea'
      ? '<textarea data-testid="prompt-textarea" aria-label="Chat with ChatGPT"></textarea>'
      : '<div ' +
        (options.hiddenEditor ? 'data-testid="prompt-textarea" ' : 'id="prompt-textarea" ') +
        'class="ProseMirror" contenteditable="true" role="textbox" aria-label="Chat with ChatGPT"><p><br></p></div>';
  const sendButtonMarkup =
    sendButton === 'absent'
      ? ''
      : '<button id="send-button" type="submit" aria-label="Send message" aria-disabled="true" disabled>↑</button>';
  const initialTemporary = temporaryChat === 'active' ? 'true' : 'false';

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: system-ui, sans-serif; margin: 24px; min-height: 500px; }
    .toolbar { display: flex; gap: 8px; margin-bottom: 16px; }
    .composer { display: flex; align-items: center; gap: 8px; width: 760px; border: 1px solid #ddd; border-radius: 24px; padding: 8px 10px; }
    #prompt-textarea, [data-testid="prompt-textarea"] { flex: 1; min-height: 28px; outline: none; }
    textarea[data-testid="prompt-textarea"] { min-height: 28px; border: 0; resize: vertical; }
    .hidden-editor { display: none; }
    #send-button, #distractor-send { border: 0; border-radius: 999px; width: 34px; height: 34px; background: #111; color: white; cursor: pointer; }
    #send-button[disabled] { background: #bbb; cursor: default; }
    #distractor-send { position: fixed; right: 8px; bottom: 8px; }
    #model-menu { border: 1px solid #aaa; padding: 8px; width: 180px; }
    #model-menu[hidden] { display: none; }
    #research-pill { display: none; }
    #research-pill[data-active="true"] { display: inline-block; }
  </style>
</head>
<body data-temporary-chat="${initialTemporary}">
  <main>
    <div class="toolbar">
      <button id="model-selector" type="button" aria-haspopup="menu" aria-label="Model selector, current model is Extended Pro">Extended Pro</button>
      ${temporaryButton}
    </div>
    <h2 id="temporary-heading" hidden>Temporary chat</h2>
    ${options.sidebarResearchLinks ? '<aside id="sidebar"><a href="#research-1">Research project one</a><a href="#research-2">Research project two</a></aside>' : ''}
    <div id="model-menu" role="menu" data-state="closed" hidden>
      <button type="button" role="menuitemradio" id="deep-research-option">Deep research</button>
    </div>
    ${hiddenEditorMarkup}
    <form class="composer" id="composer-form">
      ${composerResearchAvailable ? '<button type="button" data-testid="composer-plus-btn" aria-label="Add files and more">+</button>' : ''}
      ${editorMarkup}
      <span id="research-pill" class="composer-mode-pill" data-testid="research-pill" aria-label="Research" data-active="false">Research</span>
      ${sendButtonMarkup}
    </form>
    ${options.distractingSendButton ? '<button id="distractor-send" type="button" aria-label="Send message">Distractor Send</button>' : ''}
  </main>
  <script>
    window.__sendClicks = 0;
    window.__distractorClicks = 0;
    window.__temporaryClicks = 0;
    window.__submittedText = '';
    window.__researchActivationRequests = 0;
    window.__researchMode = false;
    window.__composerResearchClicks = 0;
    window.__modelResearchClicks = 0;

    const editor = document.querySelector('[data-testid="prompt-textarea"]') || document.querySelector('#prompt-textarea:not([data-hidden-editor])');
    const sendButton = document.getElementById('send-button');
    const form = document.getElementById('composer-form');
    const modelButton = document.getElementById('model-selector');
    const modelMenu = document.getElementById('model-menu');
    const researchOption = document.getElementById('deep-research-option');
    const composerPlus = document.querySelector('[data-testid="composer-plus-btn"]');
    const researchPill = document.getElementById('research-pill');
    const temporaryButton = document.getElementById('temporary-chat');
    const temporaryHeading = document.getElementById('temporary-heading');

    function normalize(value) {
      return String(value || '').replace(/\\s+/g, ' ').trim();
    }

    function editorText() {
      if (editor instanceof HTMLTextAreaElement) return normalize(editor.value);
      return normalize(editor.innerText || editor.textContent || '');
    }

    function clearEditor() {
      if (${options.replaceEditorOnSubmit ? 'true' : 'false'}) {
        const replacement = editor.cloneNode(false);
        if (replacement instanceof HTMLTextAreaElement) replacement.value = '';
        else replacement.innerHTML = '<p><br></p>';
        editor.replaceWith(replacement);
        return;
      }
      if (editor instanceof HTMLTextAreaElement) editor.value = '';
      else editor.innerHTML = '<p><br></p>';
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    }

    function updateSendState() {
      if (!sendButton) return;
      const hasText = editorText().length > 0;
      const disabledByFixture = ${sendButton === 'disabled' ? 'true' : 'false'};
      sendButton.disabled = disabledByFixture || !hasText;
      sendButton.setAttribute('aria-disabled', sendButton.disabled ? 'true' : 'false');
    }

    function submitPrompt() {
      updateSendState();
      if (sendButton && sendButton.disabled && !${keyboardSubmit}) return;
      window.__sendClicks += 1;
      window.__submittedText = editorText();
      clearEditor();
      updateSendState();
    }

    editor.addEventListener('beforeinput', () => setTimeout(updateSendState, 0));
    editor.addEventListener('input', () => setTimeout(updateSendState, 0));
    editor.addEventListener('keyup', updateSendState);
    editor.addEventListener('keydown', (event) => {
      if (${keyboardSubmit} && event.key === 'Enter') {
        event.preventDefault();
        submitPrompt();
      }
    });
    new MutationObserver(updateSendState).observe(editor, { childList: true, subtree: true, characterData: true });

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      submitPrompt();
    });

    if (${composerResearchAvailable ? 'true' : 'false'}) {
      const researchMenu = document.createElement('div');
      researchMenu.id = 'composer-research-menu';
      researchMenu.dataset.state = 'closed';
      researchMenu.setAttribute('role', 'menu');
      researchMenu.hidden = true;
      researchMenu.innerHTML = '<button type="button" role="menuitem" id="composer-deep-research">Deep research <span>Get a detailed report</span></button>';
      document.body.appendChild(researchMenu);
      composerPlus.addEventListener('click', () => {
        researchMenu.hidden = false;
        researchMenu.dataset.state = 'open';
      });
      researchMenu.querySelector('#composer-deep-research').addEventListener('click', () => {
        window.__composerResearchClicks += 1;
        if (${composerResearchConfirms ? 'true' : 'false'}) {
          window.__researchMode = true;
          researchPill.dataset.active = 'true';
        }
        researchMenu.hidden = true;
        researchMenu.dataset.state = 'closed';
      });
    }

    modelButton.addEventListener('click', () => {
      modelMenu.hidden = false;
      modelMenu.dataset.state = 'open';
    });
    researchOption.addEventListener('click', () => {
      window.__modelResearchClicks += 1;
      window.__researchMode = true;
      modelButton.setAttribute('aria-label', 'Model selector, current model is Deep Research');
      modelButton.textContent = 'Deep Research';
      researchPill.dataset.active = 'true';
      modelMenu.hidden = true;
      modelMenu.dataset.state = 'closed';
    });

    if (temporaryButton) {
      temporaryButton.addEventListener('click', () => {
        window.__temporaryClicks += 1;
        temporaryButton.setAttribute('aria-pressed', 'true');
        temporaryButton.setAttribute('aria-label', 'Turn off temporary chat');
        temporaryButton.textContent = 'Turn off temporary chat';
        temporaryButton.dataset.state = 'on';
        document.body.dataset.temporaryChat = 'true';
        temporaryHeading.hidden = false;
      });
      if (${temporaryChat === 'active' ? 'true' : 'false'}) temporaryHeading.hidden = false;
    }

    const distractor = document.getElementById('distractor-send');
    if (distractor) distractor.addEventListener('click', () => { window.__distractorClicks += 1; });

    if (${mockResearchActivation}) {
      window.chrome = {
        runtime: {
          sendMessage(message, callback) {
            if (message && message.type === 'llmburst-chatgpt-enable-research') {
              window.__researchActivationRequests += 1;
              setTimeout(() => callback({ ok: true, activated: true }), 0);
              return;
            }
            setTimeout(() => callback({ ok: false, error: 'unexpected message' }), 0);
          }
        }
      };
    }

    updateSendState();
  </script>
</body>
</html>`;
}
