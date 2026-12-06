type GrokEditorVariant = 'contenteditable' | 'plaintext-only' | 'textarea';

export interface GrokFixtureOptions {
  variant?: GrokEditorVariant;
  includeHiddenEditor?: boolean;
  includePrivateButton?: boolean;
  includeResearchMode?: boolean;
  challenge?: boolean;
  signIn?: boolean;
  sendDelayMs?: number;
  sendCompletionDelayMs?: number;
  acceptSend?: boolean;
  reactLikeContentEditable?: boolean;
}

const defaults: Required<GrokFixtureOptions> = {
  variant: 'contenteditable',
  includeHiddenEditor: false,
  includePrivateButton: false,
  includeResearchMode: false,
  challenge: false,
  signIn: false,
  sendDelayMs: 0,
  sendCompletionDelayMs: 0,
  acceptSend: true,
  reactLikeContentEditable: false,
};

function editorMarkup(
  variant: GrokEditorVariant,
  includeHiddenEditor: boolean,
  reactLikeContentEditable: boolean,
): string {
  const ariaLabel = reactLikeContentEditable ? 'Message Grok' : 'Ask Grok anything';
  const hidden = includeHiddenEditor
    ? variant === 'textarea'
      ? `<textarea aria-label="${ariaLabel}" style="display:none"></textarea>`
      : `<div contenteditable="${variant === 'plaintext-only' ? 'plaintext-only' : 'true'}" aria-label="${ariaLabel}" style="display:none"></div>`
    : '';
  if (variant === 'textarea') {
    return `${hidden}<textarea id="composer" aria-label="${ariaLabel}" placeholder="Ask Grok anything"></textarea>`;
  }
  const mode = variant === 'plaintext-only' ? 'plaintext-only' : 'true';
  return `${hidden}<div id="composer" contenteditable="${mode}" role="textbox" aria-label="${ariaLabel}"><p><br /></p></div>`;
}

export function createGrokFixture(options: GrokFixtureOptions = {}): string {
  const config = { ...defaults, ...options };
  const privateButton = config.includePrivateButton
    ? '<button id="private-button" type="button" aria-label="Switch to Private Chat" aria-pressed="false">Private Chat</button>'
    : '';
  const researchMode = config.includeResearchMode
    ? `<button id="mode-button" type="button" aria-label="Change mode" aria-haspopup="menu" aria-expanded="false">Standard</button>
       <div id="mode-menu" role="menu" hidden>
         <div id="research-option" role="menuitemcheckbox" aria-checked="false" data-state="off">DeeperSearch</div>
       </div>`
    : '';
  const challenge = config.challenge
    ? '<div data-cf-challenge="turnstile"><h1>Just a moment...</h1></div>'
    : '';
  const signIn = config.signIn ? '<button id="sign-in" type="button">Sign in</button>' : '';
  const composerMarkup = config.signIn
    ? ''
    : editorMarkup(config.variant, config.includeHiddenEditor, config.reactLikeContentEditable);

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Grok fixture</title>
    <style>
      body { font-family: system-ui, sans-serif; margin: 24px; }
      #composer { width: 700px; min-height: 80px; border: 1px solid #999; padding: 10px; }
      #composer:empty::before { content: 'Ask Grok anything'; color: #777; }
      #send-button, #private-button, #mode-button { min-width: 120px; min-height: 32px; margin: 8px 4px 0 0; }
      #mode-menu { border: 1px solid #aaa; padding: 8px; width: 180px; }
      #research-option { padding: 8px; cursor: pointer; }
      [hidden] { display: none !important; }
    </style>
  </head>
  <body>
    ${challenge}
    ${signIn}
    <form id="composer-form">
      ${researchMode}
      ${privateButton}
      ${composerMarkup}
      <button id="send-button" type="submit" aria-label="Submit" aria-disabled="true" disabled>Send</button>
    </form>
    <script>
      const form = document.getElementById('composer-form');
      const editor = document.getElementById('composer');
      const sendButton = document.getElementById('send-button');
      const privateButton = document.getElementById('private-button');
      const modeButton = document.getElementById('mode-button');
      const modeMenu = document.getElementById('mode-menu');
      const researchOption = document.getElementById('research-option');
      const sendDelayMs = ${Number(config.sendDelayMs) || 0};
      const sendCompletionDelayMs = ${Number(config.sendCompletionDelayMs) || 0};
      const acceptSend = ${config.acceptSend ? 'true' : 'false'};
      const reactLikeContentEditable = ${config.reactLikeContentEditable ? 'true' : 'false'};
      window.__sendClicks = 0;
      window.__submittedText = '';
      window.__nativeInputEvents = 0;
      window.__privateActive = false;
      window.__privateClicks = 0;
      window.__researchActive = false;

      const contentEditableText = () => {
        if (!editor) return '';
        const blocks = Array.from(editor.children);
        if (blocks.length) {
          return blocks
            .map((block) => (block.innerText || block.textContent || '').replace(/\\u00a0/g, ' '))
            .join('\\n');
        }
        return (editor.innerText || editor.textContent || '').replace(/\\u00a0/g, ' ');
      };
      const textOf = () => !editor ? '' : ('value' in editor ? editor.value : contentEditableText());
      let acceptedText = '';
      let reconcileTimer = null;
      const updateSend = () => {
        const enabled = textOf().trim().length > 0;
        setTimeout(() => {
          sendButton.disabled = !enabled;
          sendButton.setAttribute('aria-disabled', enabled ? 'false' : 'true');
        }, sendDelayMs);
      };
      const reconcileReactValue = () => {
        if (!reactLikeContentEditable || !editor || 'value' in editor) return;
        if (textOf() !== acceptedText) {
          editor.innerHTML = acceptedText ? '' : '<p><br /></p>';
          if (acceptedText) editor.textContent = acceptedText;
        }
        updateSend();
      };
      const scheduleReactReconcile = () => {
        if (!reactLikeContentEditable) return;
        if (reconcileTimer) clearTimeout(reconcileTimer);
        reconcileTimer = setTimeout(reconcileReactValue, 120);
      };
      const isTrustedTextInsertion = (event) =>
        event instanceof InputEvent && event.inputType === 'insertText' && event.isTrusted;
      const handleBeforeInput = (event) => {
        if (!reactLikeContentEditable) {
          updateSend();
        } else if (!isTrustedTextInsertion(event)) {
          scheduleReactReconcile();
        }
      };
      const handleInput = (event) => {
        if (!reactLikeContentEditable) {
          updateSend();
        } else if (isTrustedTextInsertion(event)) {
          window.__nativeInputEvents += 1;
          acceptedText = textOf();
          updateSend();
        } else {
          scheduleReactReconcile();
        }
      };
      if (editor) {
        editor.addEventListener('beforeinput', handleBeforeInput);
        editor.addEventListener('input', handleInput);
        editor.addEventListener('change', updateSend);
      }

      if (privateButton) {
        privateButton.addEventListener('click', () => {
          window.__privateClicks += 1;
          window.__privateActive = true;
          document.body.dataset.incognito = 'active';
          privateButton.setAttribute('aria-pressed', 'true');
          privateButton.setAttribute('aria-label', 'Switch to Regular Chat');
          privateButton.dataset.state = 'active';
        });
      }
      if (modeButton && modeMenu && researchOption) {
        modeButton.addEventListener('click', () => {
          modeMenu.hidden = !modeMenu.hidden;
          modeButton.setAttribute('aria-expanded', String(!modeMenu.hidden));
        });
        researchOption.addEventListener('click', () => {
          window.__researchActive = true;
          researchOption.setAttribute('aria-checked', 'true');
          researchOption.dataset.state = 'on';
          modeButton.textContent = 'DeeperSearch';
          modeButton.setAttribute('aria-label', 'Change mode, DeeperSearch active');
          modeMenu.hidden = true;
          modeButton.setAttribute('aria-expanded', 'false');
        });
      }

      form.addEventListener('submit', (event) => {
        event.preventDefault();
        if (!acceptSend || sendButton.disabled || !textOf().trim()) return;
        const submittedText = textOf();
        setTimeout(() => {
          window.__sendClicks += 1;
          window.__submittedText = submittedText;
          acceptedText = '';
          if ('value' in editor) editor.value = '';
          else editor.innerHTML = '<p><br /></p>';
          updateSend();
        }, sendCompletionDelayMs);
      });
      sendButton.addEventListener('click', (event) => {
        if (sendButton.disabled) event.preventDefault();
      });
      updateSend();
    </script>
  </body>
</html>`;
}
