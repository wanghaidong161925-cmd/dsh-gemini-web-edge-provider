// In-page DOM inspection & turn lifecycle helpers for Gemini Web (Edge).
// Supports external selector overrides (`selectors.json`), settled-coordinate
// lookup for trusted CDP mouse/key dispatch, fast blocker classification
// (Auth wall / Captcha / Rate-limit), and two-phase split execution
// (`prepareChatTurn` + `inspectSendState` under short UI lock, followed by
// `awaitChatAnswer` concurrently across tabs).

export const DEFAULT_SELECTORS = Object.freeze({
  editor: [
    '.ql-editor.textarea[contenteditable="true"]',
    'div.ql-editor[contenteditable="true"]',
    'rich-textarea [contenteditable="true"]',
    'div[role="textbox"][contenteditable="true"]',
  ],
  signOut: [
    'a[href*="SignOutOptions"]',
    'a[aria-label*="Google Account" i]',
    'a[aria-label*="Google 账号"]',
  ],
  signInCta: [
    'a[href*="accounts.google.com/ServiceLogin"]',
    'a[href*="accounts.google.com/InteractiveLogin"]',
    'button[aria-label*="Sign in" i]',
    'a[aria-label*="Sign in" i]',
    'a[aria-label*="登录"]',
  ],
  modeButton: [
    '[data-test-id="bard-mode-menu-button"]',
    'button[aria-label*="mode selector" i]',
    'button[aria-label*="模式选择器"]',
  ],
  thinkingPill: [
    '[data-test-id="thinking-level-button"]',
    '[class*="thinking-level"]',
  ],
  sendButton: [
    'button[aria-label="Send message"]',
    'button[aria-label="发送"]',
    'button[data-test-id="send-button"]',
    'button.send-button',
  ],
  stopButton: [
    'button[aria-label^="Stop" i]',
    'button[aria-label="停止回答"]',
    'button[aria-label*="停止"]',
    'button[data-test-id="stop-button"]',
    'button.stop-button',
  ],
  userQuery: ['user-query'],
  responseContainer: ['response-container'],
  thoughtContainer: [
    'model-thoughts',
    '[data-test-id*="thought"]',
    '.thoughts-container',
  ],
  messageBody: [
    'message-content',
    'structured-content-container',
    '[data-test-id="message-content"]',
    '.model-response-text',
  ],
  completeFooter: ['.response-footer.complete'],
  feedbackButtons: [
    'button[aria-label="Good response"]',
    'button[aria-label="Bad response"]',
    'button[aria-label="Redo"]',
    'button[aria-label="重做"]',
    'button[aria-label="复制"]',
    'button[aria-label="Copy"]',
  ],
  alertOverlays: [
    'mat-snack-bar-container',
    'simple-snack-bar',
    '.cdk-overlay-container [role="alert"]',
    '.cdk-overlay-container [role="status"]',
    '[data-test-id*="quota"]',
    '[data-test-id*="rate-limit"]',
    '.error-banner',
  ],
});

const RATE_LIMIT_RE =
  /reached your (?:usage |chat |thinking |model )?limit|you['’]ve reached your limit|quota exceeded|too many requests|rate limit|try again later|come back later|upgrade to google ai|已达到(?:使用|对话|提问|模型|思考)?上限|达到(?:您的)?使用上限|请求过于频繁|额度已用尽|用量已达上限/i;

const CAPTCHA_RE =
  /unusual traffic from your computer|detected unusual traffic|系统检测到您的计算机网络中存在异常流量|not a robot/i;

/**
 * Pure blocker classifier (usable both in Node tests and mirrored inside the page).
 * Returns `null` when normal, or `{ code, message }` when blocked.
 */
export function classifyBlockerSnapshot(snap = {}) {
  const href = String(snap.href || '');
  const origin = String(snap.origin || '');
  if (/google\.[^/]+\/sorry\b|\/sorry\/index/i.test(href) || snap.hasCaptchaDom) {
    return {
      code: 'GEMINI_WEB_CAPTCHA_BLOCKED',
      message:
        'Google Gemini Web presented a CAPTCHA / unusual-traffic challenge (GEMINI_WEB_CAPTCHA_BLOCKED). Open Edge with --headful to clear the challenge.',
    };
  }
  if (!snap.hasEditor && CAPTCHA_RE.test(String(snap.bodySample || ''))) {
    return {
      code: 'GEMINI_WEB_CAPTCHA_BLOCKED',
      message:
        'Google Gemini Web blocked the request due to unusual-traffic detection (GEMINI_WEB_CAPTCHA_BLOCKED).',
    };
  }
  if (
    /accounts\.google\.|consent\.google\.|workspace\.google\./i.test(origin) ||
    /\/ServiceLogin|\/InteractiveLogin|\/AccountChooser/i.test(href) ||
    (origin === 'https://gemini.google.com' &&
      snap.readyState === 'complete' &&
      !snap.hasSignOut &&
      snap.hasSignInCta)
  ) {
    return {
      code: 'GEMINI_WEB_AUTH_REQUIRED',
      message:
        'Google Gemini Web session is signed out or expired (GEMINI_WEB_AUTH_REQUIRED). Run start-gemini-edge.mjs --login to sign in.',
    };
  }
  const alertText = String(snap.alertText || '').trim();
  if (alertText && RATE_LIMIT_RE.test(alertText)) {
    return {
      code: 'GEMINI_WEB_RATE_LIMITED',
      message: `Gemini Web reported a usage/rate limit (GEMINI_WEB_RATE_LIMITED): ${alertText.slice(0, 180)}`,
    };
  }
  const shortReply = String(snap.shortReplyText || '').trim();
  if (
    shortReply &&
    shortReply.length <= 260 &&
    !snap.hasFeedbackButtons &&
    RATE_LIMIT_RE.test(shortReply)
  ) {
    return {
      code: 'GEMINI_WEB_RATE_LIMITED',
      message: `Gemini Web returned a usage/rate limit notice (GEMINI_WEB_RATE_LIMITED): ${shortReply.slice(0, 180)}`,
    };
  }
  return null;
}

/**
 * In-page probe: detects page readiness, active mode/thinking/temp-chat state,
 * and immediate Auth / Captcha / Rate-limit blockers without waiting 45s.
 */
export function probePageState(selectors = null) {
  const sel = selectors || {};
  const firstMatch = (list, fallback) => {
    for (const s of Array.isArray(list) && list.length ? list : fallback) {
      try {
        const el = document.querySelector(s);
        if (el) return el;
      } catch { /* invalid custom selector */ }
    }
    return null;
  };
  const anyVisible = (list, fallback) => {
    for (const s of Array.isArray(list) && list.length ? list : fallback) {
      try {
        for (const el of document.querySelectorAll(s)) {
          if (el.getClientRects().length > 0) return el;
        }
      } catch { /* ignore */ }
    }
    return null;
  };
  const labelOf = el =>
    ((typeof el?.getAttribute === 'function' ? el.getAttribute('aria-label') : '') || '').trim() ||
    ((el?.textContent || '') || '').trim();

  const href = location.href;
  const origin = location.origin;
  const readyState = document.readyState;

  const editorEl = firstMatch(sel.editor, [
    '.ql-editor.textarea[contenteditable="true"]',
    'div.ql-editor[contenteditable="true"]',
    'rich-textarea [contenteditable="true"]',
  ]);
  const signOutEl = firstMatch(sel.signOut, ['a[href*="SignOutOptions"]']);
  const signInEl = anyVisible(sel.signInCta, [
    'a[href*="accounts.google.com/ServiceLogin"]',
    'a[href*="accounts.google.com/InteractiveLogin"]',
    'button[aria-label*="Sign in" i]',
    'a[aria-label*="Sign in" i]',
    'a[aria-label*="登录"]',
  ]);
  const hasCaptchaDom = !!document.querySelector(
    'iframe[src*="recaptcha" i], #captcha-form, form[action*="/sorry/"]',
  );
  const alertParts = [];
  for (const s of Array.isArray(sel.alertOverlays) && sel.alertOverlays.length
    ? sel.alertOverlays
    : ['mat-snack-bar-container', 'simple-snack-bar', '.cdk-overlay-container [role="alert"]', '.error-banner']) {
    try {
      for (const el of document.querySelectorAll(s)) {
        if (el.getClientRects().length > 0) {
          const t = (el.innerText || el.textContent || '').trim();
          if (t) alertParts.push(t);
        }
      }
    } catch { /* ignore */ }
  }
  const alertText = alertParts.join(' | ').slice(0, 400);
  const bodySample = !editorEl ? ((document.body?.innerText || '').slice(0, 600)) : '';

  const rateRe =
    /reached your (?:usage |chat |thinking |model )?limit|you['’]ve reached your limit|quota exceeded|too many requests|rate limit|try again later|come back later|upgrade to google ai|已达到(?:使用|对话|提问|模型|思考)?上限|达到(?:您的)?使用上限|请求过于频繁|额度已用尽|用量已达上限/i;
  const captchaRe =
    /unusual traffic from your computer|detected unusual traffic|系统检测到您的计算机网络中存在异常流量|not a robot/i;

  let blocker = null;
  if (/google\.[^/]+\/sorry\b|\/sorry\/index/i.test(href) || hasCaptchaDom || (!editorEl && captchaRe.test(bodySample))) {
    blocker = {
      code: 'GEMINI_WEB_CAPTCHA_BLOCKED',
      message: 'Google Gemini Web presented a CAPTCHA / unusual-traffic challenge (GEMINI_WEB_CAPTCHA_BLOCKED). Open Edge with --headful to clear the challenge.',
    };
  } else if (
    /accounts\.google\.|consent\.google\.|workspace\.google\./i.test(origin) ||
    /\/ServiceLogin|\/InteractiveLogin|\/AccountChooser/i.test(href) ||
    (origin === 'https://gemini.google.com' && readyState === 'complete' && !signOutEl && !!signInEl)
  ) {
    blocker = {
      code: 'GEMINI_WEB_AUTH_REQUIRED',
      message: 'Google Gemini Web session is signed out or expired (GEMINI_WEB_AUTH_REQUIRED). Run start-gemini-edge.mjs --login to sign in.',
    };
  } else if (alertText && rateRe.test(alertText)) {
    blocker = {
      code: 'GEMINI_WEB_RATE_LIMITED',
      message: 'Gemini Web reported a usage/rate limit (GEMINI_WEB_RATE_LIMITED): ' + alertText.slice(0, 180),
    };
  }

  const modeBtn =
    firstMatch(sel.modeButton, ['[data-test-id="bard-mode-menu-button"]']) ||
    [...document.querySelectorAll('button')].find(b => /模式选择器|mode selector/i.test(labelOf(b)));

  const tempBtn =
    [...document.querySelectorAll('button')].find(b => /temporary chat|临时对话/i.test(labelOf(b))) ||
    document.querySelector('button[aria-label="Turn on temporary chat" i], button[aria-label="Turn off temporary chat" i]');

  const MODE_TOKENS = { auto: ['自动', 'Auto'], hydrogen: ['Hydrogen'], neon: ['Neon'], carbon: ['Carbon'] };
  const THINK_TOKENS = { low: ['低', 'Low'], medium: ['中', 'Medium'], high: ['高', 'High'] };
  const THINK_HEADER = /思考等级|Thinking level/i;

  const mText = (modeBtn?.textContent || '').trim();
  let currentMode = null;
  for (const [k, tokens] of Object.entries(MODE_TOKENS)) {
    if (tokens.some(tok => mText.includes(tok))) { currentMode = k; break; }
  }

  let currentThinking = null;
  const pill = firstMatch(sel.thinkingPill, ['[data-test-id="thinking-level-button"]', '[class*="thinking-level"]']);
  if (pill?.textContent?.trim()) {
    for (const [k, tokens] of Object.entries(THINK_TOKENS)) {
      if (tokens.some(tok => pill.textContent.trim().startsWith(tok))) { currentThinking = k; break; }
    }
  }
  if (!currentThinking && modeBtn) {
    const lbl = labelOf(modeBtn);
    for (const [k, tokens] of Object.entries(THINK_TOKENS)) {
      const re = new RegExp('(?:' + tokens.join('|') + ')\\s*[”"\']?\\s*$', 'i');
      if (re.test(mText) || re.test(lbl)) { currentThinking = k; break; }
    }
  }

  const visibleRadios = [...document.querySelectorAll('[role="menuitemradio"]')]
    .filter(item => item.getClientRects().length && !THINK_HEADER.test(item.textContent || ''));
  const menuOpen = !!(modeBtn && (modeBtn.getAttribute('aria-expanded') === 'true' || visibleRadios.length > 0));
  const tempOn = !!(tempBtn && /turn off temporary chat|关闭临时对话/i.test(labelOf(tempBtn)));

  const ready =
    origin === 'https://gemini.google.com' &&
    !!editorEl &&
    !!signOutEl &&
    !!modeBtn &&
    !!tempBtn;

  return {
    ready,
    blocker,
    selectedMode: currentMode,
    selectedThinking: currentThinking,
    menuOpen,
    tempOn,
  };
}

/**
 * In-page coordinate locator for gemlatch-style settled-point trusted CDP clicking.
 */
export function locateUiTarget(spec, selectors = null) {
  const sel = selectors || {};
  const labelOf = el =>
    ((typeof el?.getAttribute === 'function' ? el.getAttribute('aria-label') : '') || '').trim() ||
    ((el?.textContent || '') || '').trim();
  const centerOf = el => {
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (!rect || rect.width < 2 || rect.height < 2) return null;
    return {
      found: true,
      x: Math.round((rect.left + rect.width / 2) * 10) / 10,
      y: Math.round((rect.top + rect.height / 2) * 10) / 10,
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
  };

  const MODE_TOKENS = { auto: ['自动', 'Auto'], hydrogen: ['Hydrogen'], neon: ['Neon'], carbon: ['Carbon'] };
  const THINK_TOKENS = { low: ['低', 'Low'], medium: ['中', 'Medium'], high: ['高', 'High'] };
  const THINK_HEADER = /思考等级|Thinking level/i;

  if (spec?.kind === 'modeButton') {
    let btn = null;
    for (const s of Array.isArray(sel.modeButton) && sel.modeButton.length
      ? sel.modeButton
      : ['[data-test-id="bard-mode-menu-button"]']) {
      try { btn = document.querySelector(s); if (btn) break; } catch { /* ignore */ }
    }
    if (!btn) btn = [...document.querySelectorAll('button')].find(b => /模式选择器|mode selector/i.test(labelOf(b)));
    return centerOf(btn) || { found: false };
  }

  if (spec?.kind === 'modeRadio') {
    const tokens = MODE_TOKENS[spec.mode] || [];
    const radios = [...document.querySelectorAll('[role="menuitemradio"]')]
      .filter(item => item.getClientRects().length && !THINK_HEADER.test(item.textContent || ''));
    const item = radios.find(r => tokens.some(tok => (r.textContent || '').includes(tok)));
    const pt = centerOf(item);
    if (!pt) return { found: false };
    return { ...pt, alreadyChecked: item.getAttribute('aria-checked') === 'true' };
  }

  if (spec?.kind === 'thinkingHeader') {
    const header = [...document.querySelectorAll('[role="menuitem"]')]
      .find(item => item.getClientRects().length && THINK_HEADER.test(item.textContent || ''));
    return centerOf(header) || { found: false };
  }

  if (spec?.kind === 'thinkingRadio') {
    const tokens = THINK_TOKENS[spec.thinking] || [];
    const radios = [...document.querySelectorAll('[role="menuitemradio"]')]
      .filter(item => item.getClientRects().length && !THINK_HEADER.test(item.textContent || ''));
    const item = radios.find(r => {
      const t = (r.textContent || '').trim();
      return tokens.some(tok => t.startsWith(tok));
    });
    const pt = centerOf(item);
    if (!pt) return { found: false };
    return { ...pt, alreadyChecked: item.getAttribute('aria-checked') === 'true' };
  }

  if (spec?.kind === 'tempToggle') {
    const btn =
      [...document.querySelectorAll('button')].find(b => /temporary chat|临时对话/i.test(labelOf(b))) ||
      document.querySelector('button[aria-label="Turn on temporary chat" i], button[aria-label="Turn off temporary chat" i]');
    const pt = centerOf(btn);
    if (!pt) return { found: false };
    return { ...pt, tempOn: /turn off temporary chat|关闭临时对话/i.test(labelOf(btn)) };
  }

  if (spec?.kind === 'sendButton') {
    let send = null;
    for (const s of Array.isArray(sel.sendButton) && sel.sendButton.length
      ? sel.sendButton
      : ['button[aria-label="Send message"]', 'button[aria-label="发送"]', 'button[data-test-id="send-button"]', 'button.send-button']) {
      try {
        const el = document.querySelector(s);
        if (el && el.getClientRects().length && !el.disabled) { send = el; break; }
      } catch { /* ignore */ }
    }
    if (!send) {
      send = [...document.querySelectorAll('button[aria-label]')]
        .find(b => b.getClientRects().length && !b.disabled && /^(send message|send|发送|提交|提交讯息)$/i.test(labelOf(b)));
    }
    return centerOf(send) || { found: false };
  }

  return { found: false };
}

export async function prepareChatTurn(mode = 'auto', thinking = null, selectors = null, skipMenuConfig = false) {
  const sel = selectors || {};
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const reportProgress = (stage, text = '', thoughtText = '') => {
    if (typeof globalThis.__geminiProgress === 'function') {
      try { globalThis.__geminiProgress(JSON.stringify({ stage, text, thoughtText })); } catch { /* ignore */ }
    }
  };
  const queryFirst = (list, fallback) => {
    for (const s of Array.isArray(list) && list.length ? list : fallback) {
      try { const el = document.querySelector(s); if (el) return el; } catch { /* ignore */ }
    }
    return null;
  };
  const editor = () => queryFirst(sel.editor, [
    '.ql-editor.textarea[contenteditable="true"]',
    'div.ql-editor[contenteditable="true"]',
    'rich-textarea [contenteditable="true"]',
  ]);
  const getQuill = el => el?.parentElement?.__quill || el?.closest?.('rich-textarea')?.__quill || null;
  const fresh = () => location.origin === 'https://gemini.google.com' && location.pathname.startsWith('/app');
  const signed = () => !!queryFirst(sel.signOut, ['a[href*="SignOutOptions"]']);
  const busy = () => !!queryFirst(sel.stopButton, [
    'button[aria-label^="Stop" i]',
    'button.stop-button',
    'button[aria-label="停止回答"]',
  ]);
  const labelOf = el => ((typeof el?.getAttribute === 'function' ? el.getAttribute('aria-label') : '') || '').trim()
    || ((el?.textContent || '') || '').trim();
  const modeButton = () => queryFirst(sel.modeButton, ['[data-test-id="bard-mode-menu-button"]'])
    || [...document.querySelectorAll('button')].find(b => /模式选择器|mode selector/i.test(labelOf(b)));

  const MODE_TOKENS = { auto: ['自动', 'Auto'], hydrogen: ['Hydrogen'], neon: ['Neon'], carbon: ['Carbon'] };
  const THINK_TOKENS = { low: ['低', 'Low'], medium: ['中', 'Medium'], high: ['高', 'High'] };
  const THINK_HEADER = /思考等级|Thinking level/i;
  const availableMode = () => !!modeButton();
  const modeText = () => (modeButton()?.textContent || '').trim();
  const visibleRadios = () => [...document.querySelectorAll('[role="menuitemradio"]')]
    .filter(item => item.getClientRects().length && !THINK_HEADER.test(item.textContent || ''));

  const selectedMode = () => {
    const text = modeText();
    for (const [key, tokens] of Object.entries(MODE_TOKENS)) {
      if (tokens.some(token => text.includes(token))) return key;
    }
    return null;
  };
  const selectedThinking = () => {
    const pill = queryFirst(sel.thinkingPill, ['[data-test-id="thinking-level-button"]', '[class*="thinking-level"]']);
    if (pill?.textContent?.trim()) {
      for (const [key, tokens] of Object.entries(THINK_TOKENS)) {
        if (tokens.some(token => pill.textContent.trim().startsWith(token))) return key;
      }
    }
    const label = labelOf(modeButton());
    for (const [key, tokens] of Object.entries(THINK_TOKENS)) {
      const re = new RegExp('(?:' + tokens.join('|') + ')\\s*[”"\']?\\s*$', 'i');
      if (re.test(modeText())) return key;
      if (re.test(label)) return key;
    }
    return null;
  };

  const menuOpen = () => {
    const button = modeButton();
    if (!button) return false;
    if (button.getAttribute('aria-expanded') === 'true') return true;
    return visibleRadios().length > 0;
  };
  const openMenu = async (timeoutMs = 3000) => {
    const button = modeButton();
    if (!button) return false;
    if (menuOpen()) return true;
    button.click();
    const until = Date.now() + timeoutMs;
    for (;;) {
      await wait(80);
      if (visibleRadios().length > 0) return true;
      if (Date.now() >= until) return false;
      if (button.getAttribute('aria-expanded') === 'false' && Date.now() > until - timeoutMs / 2) {
        button.click();
      }
    }
  };
  const closeMenu = async () => {
    if (!menuOpen()) return;
    document.activeElement?.dispatchEvent?.(
      new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }),
    );
    await wait(60);
    if (menuOpen()) {
      const backdrop = document.querySelector('.cdk-overlay-backdrop');
      if (backdrop) backdrop.click();
      else document.body.click();
    }
    for (let i = 0; i < 20 && menuOpen(); i++) await wait(60);
  };
  const clickRadio = async (matcher, timeoutMs = 2500) => {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const item = visibleRadios().find(matcher);
      if (item) {
        if (item.getAttribute('aria-checked') !== 'true') {
          item.click();
        }
        return item;
      }
      if (Date.now() >= until) return null;
      await wait(80);
    }
  };

  const pickMode = async () => {
    if (selectedMode() === mode) return true;
    if (!(await openMenu())) return false;
    const tokens = MODE_TOKENS[mode] ?? [];
    const item = await clickRadio(radio => tokens.some(token => (radio.textContent || '').includes(token)));
    if (!item) {
      await closeMenu();
      return false;
    }
    for (let i = 0; i < 50; i++) {
      if (selectedMode() === mode) {
        await closeMenu();
        return true;
      }
      await wait(80);
    }
    await closeMenu();
    return false;
  };

  const applyThinking = async () => {
    if (!thinking || !THINK_TOKENS[thinking]) return true;
    if (mode === 'auto') return true;
    if (selectedThinking() === thinking) return true;
    if (!(await openMenu())) return false;
    const tokens = THINK_TOKENS[thinking];
    const matchThinkingRadio = radio => {
      const text = (radio.textContent || '').trim();
      return tokens.some(token => text.startsWith(token));
    };
    // Only click the collapsible "思考等级" / "Thinking level" header if the
    // thinking radio items are not already expanded & visible!
    if (!visibleRadios().some(matchThinkingRadio)) {
      const header = [...document.querySelectorAll('[role="menuitem"]')]
        .find(item => item.getClientRects().length && THINK_HEADER.test(item.textContent || ''));
      if (header) {
        header.click();
        await wait(300);
      }
    }
    const item = await clickRadio(matchThinkingRadio);
    if (!item) {
      await closeMenu();
      return false;
    }
    for (let i = 0; i < 15; i++) {
      if (selectedThinking() === thinking || item.getAttribute('aria-checked') === 'true') break;
      await wait(80);
    }
    await closeMenu();
    return true;
  };

  if (!fresh() || !signed()) return { error: 'Private chat unavailable.', code: 'GEMINI_WEB_AUTH_REQUIRED' };
  if (!availableMode()) return { error: 'Gemini mode selector unavailable. Nothing sent.' };
  reportProgress('configuring', '', '');
  if (menuOpen()) await closeMenu();
  if (!skipMenuConfig) {
    if (!(await pickMode())) return { error: 'Gemini mode unavailable. Nothing sent.' };
    if (!(await applyThinking())) return { error: 'Gemini thinking level unavailable. Nothing sent.' };
  }

  const tempToggle = () => {
    const byLabel = [...document.querySelectorAll('button')]
      .find(b => /temporary chat|临时对话/i.test(labelOf(b)));
    if (byLabel) return byLabel;
    return document.querySelector('button[aria-label="Turn on temporary chat" i]')
      || document.querySelector('button[aria-label="Turn off temporary chat" i]');
  };
  const tempOn = () => /turn off temporary chat|关闭临时对话/i.test(labelOf(tempToggle()));
  const tempOff = () => /turn on temporary chat|开启临时对话|开始临时对话/i.test(labelOf(tempToggle()));
  if (!tempOn()) {
    const toggle = tempToggle();
    if (!toggle || !(tempOff() || /temporary chat|临时对话/i.test(labelOf(toggle)))) {
      return { error: 'Temporary chat unavailable. Nothing sent.' };
    }
    toggle.click();
    for (let i = 0; i < 40 && !tempOn(); i++) await wait(80);
    await wait(200);
  }
  if (!tempOn()) return { error: 'Temporary chat unconfirmed. Nothing sent.' };

  const normalizeDraft = text => String(text ?? '')
    .replaceAll('\r', '')
    .replaceAll('\u00a0', ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
  const readDraftRaw = el => {
    const quill = getQuill(el);
    if (quill && typeof quill.getText === 'function') return quill.getText();
    return el?.innerText ?? el?.textContent ?? '';
  };
  const clearEditor = async box => {
    box.focus();
    const range = document.createRange();
    range.selectNodeContents(box);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    let cleared = false;
    try { cleared = document.execCommand('delete'); } catch { cleared = false; }
    if (!cleared || normalizeDraft(readDraftRaw(box))) {
      const quill = getQuill(box);
      if (quill && typeof quill.setText === 'function') {
        try { quill.setText('', 'user'); } catch { /* fall through */ }
      } else {
        box.textContent = '';
      }
      box.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentForward' }));
    }
    await wait(100);
  };

  for (let i = 0; i < 60 && busy(); i++) {
    const stop = queryFirst(sel.stopButton, ['button[aria-label^="Stop" i]', 'button.stop-button', 'button[aria-label="停止回答"]']);
    if (stop && stop.getClientRects().length) stop.click();
    await wait(150);
  }
  for (let i = 0; i < 20; i++) {
    const box = editor();
    if (!box) break;
    if (!normalizeDraft(readDraftRaw(box))) break;
    await clearEditor(box);
  }

  const input = editor();
  if (!input || normalizeDraft(readDraftRaw(input)) || busy()) {
    return { error: 'Expected an empty signed-in Gemini chat.' };
  }
  input.focus();
  return { ok: true };
}

// Fast O(1) batch paste (~350ms even for 120KB+ PTC prompts, vs 35–50s with Input.insertText).
export async function pasteChatDraft(text, selectors = null) {
  const sel = selectors || {};
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  let input = null;
  for (const s of Array.isArray(sel.editor) && sel.editor.length
    ? sel.editor
    : ['.ql-editor.textarea[contenteditable="true"]', 'div.ql-editor[contenteditable="true"]']) {
    try { input = document.querySelector(s); if (input) break; } catch { /* ignore */ }
  }
  if (!input) return { error: 'Gemini composer disappeared.' };
  input.focus();
  const dt = new DataTransfer();
  dt.setData('text/plain', text);
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  await wait(120);
  return { ok: true };
}

/**
 * Phase-1 Send verifier & helper: validates that the composer holds `expectedSpec`
 * in a Temporary Chat, optionally triggers DOM `.click()` when `clickDom` is true,
 * and reports whether submission has latched (`dispatched === true`).
 */
export function inspectOrTriggerSend(expectedSpec, clickDom = false, focusEditor = false, selectors = null) {
  const sel = selectors || {};
  const queryFirst = (list, fallback) => {
    for (const s of Array.isArray(list) && list.length ? list : fallback) {
      try { const el = document.querySelector(s); if (el) return el; } catch { /* ignore */ }
    }
    return null;
  };
  const labelOf = el => ((typeof el?.getAttribute === 'function' ? el.getAttribute('aria-label') : '') || '').trim()
    || ((el?.textContent || '') || '').trim();
  const editor = () => queryFirst(sel.editor, [
    '.ql-editor.textarea[contenteditable="true"]',
    'div.ql-editor[contenteditable="true"]',
    'rich-textarea [contenteditable="true"]',
  ]);
  const getQuill = el => el?.parentElement?.__quill || el?.closest?.('rich-textarea')?.__quill || null;
  const busy = () => !!queryFirst(sel.stopButton, [
    'button[aria-label^="Stop" i]',
    'button.stop-button',
    'button[aria-label="停止回答"]',
  ]);
  const usersCount = document.querySelectorAll('user-query').length;
  const repliesCount = document.querySelectorAll('response-container').length;

  // Once a user-query or response-container or stop-button exists, submission is latched!
  if (usersCount >= 1 || repliesCount >= 1 || busy()) {
    if (typeof globalThis.__geminiProgress === 'function') {
      try { globalThis.__geminiProgress(JSON.stringify({ stage: 'waiting for answer', text: '', thoughtText: '' })); } catch { /* ignore */ }
    }
    return { ok: true, dispatched: true, usersCount, busy: busy() };
  }

  const tempBtn =
    [...document.querySelectorAll('button')].find(b => /temporary chat|临时对话/i.test(labelOf(b))) ||
    document.querySelector('button[aria-label="Turn on temporary chat" i], button[aria-label="Turn off temporary chat" i]');
  const tempOn = !!(tempBtn && /turn off temporary chat|关闭临时对话/i.test(labelOf(tempBtn)));
  if (!tempOn) {
    return { ok: false, error: 'Gemini draft changed (temporary chat lost). Send cancelled.' };
  }

  const input = editor();
  if (!input) {
    return { ok: false, error: 'Gemini composer disappeared. Nothing sent.' };
  }

  const normalizeDraft = text => String(text ?? '')
    .replaceAll('\r', '')
    .replaceAll('\u00a0', ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
  const normalizePasted = text => normalizeDraft(text)
    .replace(/^[ \t]*(?:[-*+]|\d+\.|#{1,6})[ \t]+/gm, '')
    .replace(/\n{2,}/g, '\n')
    .trim();
  const readDraftRaw = el => {
    const quill = getQuill(el);
    if (quill && typeof quill.getText === 'function') return quill.getText();
    return el?.innerText ?? el?.textContent ?? '';
  };

  const raw = readDraftRaw(input);
  const norm = normalizeDraft(raw);

  // If expectedSpec was previously verified and norm is now empty, check shortly whether user-query renders.
  if (expectedSpec && norm.length === 0) {
    return { ok: true, dispatched: false, draftEmpty: true };
  }

  let matches = true;
  if (expectedSpec) {
    matches = false;
    if (typeof expectedSpec === 'string') {
      matches = norm === normalizeDraft(expectedSpec) || normalizePasted(raw) === normalizePasted(expectedSpec);
    } else if (
      norm.length === expectedSpec.len &&
      norm.slice(0, 64) === expectedSpec.head &&
      norm.slice(-64) === expectedSpec.tail
    ) {
      matches = true;
    } else if (expectedSpec.pastedLen !== undefined) {
      const pNorm = normalizePasted(raw);
      if (
        pNorm.length === expectedSpec.pastedLen &&
        pNorm.slice(0, 48) === expectedSpec.pastedHead &&
        pNorm.slice(-48) === expectedSpec.pastedTail
      ) {
        matches = true;
      } else if (
        expectedSpec.pastedLen > 1000 &&
        pNorm.length >= Math.floor(expectedSpec.pastedLen * 0.92) &&
        pNorm.length <= Math.ceil(expectedSpec.len * 1.01) &&
        pNorm.slice(0, 32) === expectedSpec.pastedHead.slice(0, 32) &&
        pNorm.slice(-32) === expectedSpec.pastedTail.slice(-32)
      ) {
        matches = true;
      }
    }
  }
  if (!matches) {
    return { ok: false, error: 'Gemini composer rejected the prompt draft. Nothing sent.' };
  }

  if (focusEditor) input.focus();

  let send = null;
  for (const s of Array.isArray(sel.sendButton) && sel.sendButton.length
    ? sel.sendButton
    : ['button[aria-label="Send message"]', 'button[aria-label="发送"]', 'button[data-test-id="send-button"]', 'button.send-button']) {
    try {
      const el = document.querySelector(s);
      if (el && el.getClientRects().length && !el.disabled) { send = el; break; }
    } catch { /* ignore */ }
  }
  if (!send) {
    send = [...document.querySelectorAll('button[aria-label]')]
      .find(b => b.getClientRects().length && !b.disabled && /^(send message|send|发送|提交|提交讯息)$/i.test(labelOf(b)));
  }

  if (!send) {
    return { ok: true, dispatched: false, sendReady: false };
  }
  const rect = send.getBoundingClientRect();
  if (clickDom) {
    send.click();
  }
  return {
    ok: true,
    dispatched: false,
    sendReady: true,
    x: Math.round((rect.left + rect.width / 2) * 10) / 10,
    y: Math.round((rect.top + rect.height / 2) * 10) / 10,
  };
}

/**
 * Phase-2 response watcher: runs concurrently across leased tabs AFTER
 * `withUiDispatchLock` has been released! Streams live deltas via
 * `__geminiProgress` and detects mid-turn Rate-limit / Auth / Captcha banners.
 */
export async function awaitChatAnswer(limit, deadline, rawCode = false, firstTextMs = 0, selectors = null) {
  const sel = selectors || {};
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const reportProgress = (stage, text = '', thoughtText = '') => {
    if (typeof globalThis.__geminiProgress === 'function') {
      try { globalThis.__geminiProgress(JSON.stringify({ stage, text, thoughtText })); } catch { /* ignore */ }
    }
  };
  const queryFirstIn = (root, list, fallback) => {
    if (!root) return null;
    for (const s of Array.isArray(list) && list.length ? list : fallback) {
      try { const el = root.querySelector(s); if (el) return el; } catch { /* ignore */ }
    }
    return null;
  };
  const busy = () => {
    for (const s of Array.isArray(sel.stopButton) && sel.stopButton.length
      ? sel.stopButton
      : ['button[aria-label^="Stop" i]', 'button.stop-button', 'button[aria-label="停止回答"]']) {
      try { if (document.querySelector(s)) return true; } catch { /* ignore */ }
    }
    return false;
  };

  const rateRe =
    /reached your (?:usage |chat |thinking |model )?limit|you['’]ve reached your limit|quota exceeded|too many requests|rate limit|try again later|come back later|upgrade to google ai|已达到(?:使用|对话|提问|模型|思考)?上限|达到(?:您的)?使用上限|请求过于频繁|额度已用尽|用量已达上限/i;

  const sentAt = Date.now();
  let sawText = false;
  let stage = 'waiting for answer';
  let previous = '';
  let stableSince = 0;
  let lastReportedStage = '';
  let lastReportedText = '';
  let lastReportedThought = '';

  while (Date.now() < deadline - 1200) {
    await wait(200);
    if (Date.now() >= deadline) break;

    if (/google\.[^/]+\/sorry\b|\/sorry\/index/i.test(location.href) ||
        document.querySelector('iframe[src*="recaptcha" i], #captcha-form')) {
      return {
        error: 'Google Gemini Web presented a CAPTCHA / unusual-traffic challenge (GEMINI_WEB_CAPTCHA_BLOCKED).',
        code: 'GEMINI_WEB_CAPTCHA_BLOCKED',
        stage,
      };
    }
    if (/accounts\.google\.|\/ServiceLogin|\/InteractiveLogin/i.test(location.href)) {
      return {
        error: 'Google Gemini Web session expired mid-turn (GEMINI_WEB_AUTH_REQUIRED).',
        code: 'GEMINI_WEB_AUTH_REQUIRED',
        stage,
      };
    }

    const users = document.querySelectorAll('user-query');
    const replies = document.querySelectorAll('response-container');
    if (users.length > 1) return { error: 'Gemini conversation changed.' };

    const reply = replies[replies.length - 1];
    const thoughtEl = queryFirstIn(reply, sel.thoughtContainer, [
      'model-thoughts',
      '[data-test-id*="thought"]',
      '.thoughts-container',
    ]);
    const thoughtText = (thoughtEl?.innerText || '').trim();
    const body = queryFirstIn(reply, sel.messageBody, [
      'message-content',
      'structured-content-container',
      '[data-test-id="message-content"]',
      '.model-response-text',
    ]);
    if (rawCode && body?.querySelectorAll('pre').length > 1) throw new Error('Expected one code block.');
    const code = rawCode && body?.querySelector('pre');
    const rawBody = code ? code.textContent : body?.innerText;
    const text = rawBody?.trim();
    if (text) sawText = true;
    const activeThinking = !sawText && thoughtText.length > 0 && busy();

    const hasFeedback = !!queryFirstIn(reply, sel.feedbackButtons, [
      'button[aria-label="Good response"]',
      'button[aria-label="Bad response"]',
      'button[aria-label="Redo"]',
      'button[aria-label="重做"]',
      'button[aria-label="复制"]',
      'button[aria-label="Copy"]',
    ]);
    const finished =
      !!queryFirstIn(reply, sel.completeFooter, ['.response-footer.complete']) || hasFeedback;

    // Fast mid-turn rate-limit / quota overlay detection (never triggers on normal replies with feedback buttons).
    if (!hasFeedback && (!text || text.length <= 260)) {
      const alertParts = [];
      for (const s of Array.isArray(sel.alertOverlays) && sel.alertOverlays.length
        ? sel.alertOverlays
        : ['mat-snack-bar-container', 'simple-snack-bar', '.cdk-overlay-container [role="alert"]', '.error-banner']) {
        try {
          for (const el of document.querySelectorAll(s)) {
            if (el.getClientRects().length > 0) {
              const t = (el.innerText || el.textContent || '').trim();
              if (t) alertParts.push(t);
            }
          }
        } catch { /* ignore */ }
      }
      const alertText = alertParts.join(' | ').trim();
      if (alertText && rateRe.test(alertText)) {
        return {
          error: 'Gemini Web reported a usage/rate limit (GEMINI_WEB_RATE_LIMITED): ' + alertText.slice(0, 180),
          code: 'GEMINI_WEB_RATE_LIMITED',
          stage,
        };
      }
      const fallbackReplyText = !text ? ((reply?.innerText || '').trim()) : text;
      if (!busy() && fallbackReplyText && fallbackReplyText.length <= 260 && rateRe.test(fallbackReplyText)) {
        return {
          error: 'Gemini Web returned a usage/rate limit notice (GEMINI_WEB_RATE_LIMITED): ' + fallbackReplyText.slice(0, 180),
          code: 'GEMINI_WEB_RATE_LIMITED',
          stage,
        };
      }
    }

    stage = busy()
      ? 'generating'
      : !users.length
        ? 'waiting for prompt'
        : !text
          ? 'waiting for answer'
          : !finished
            ? 'waiting for completion'
            : 'settling';

    const progressText = text || '';
    if (stage !== lastReportedStage || progressText !== lastReportedText || thoughtText !== lastReportedThought) {
      lastReportedStage = stage;
      lastReportedText = progressText;
      lastReportedThought = thoughtText;
      reportProgress(stage, progressText, thoughtText);
    }

    const effectiveFirstTextMs = activeThinking ? Math.round(firstTextMs * 1.5) : firstTextMs;
    if (!sawText && effectiveFirstTextMs > 0 && Date.now() - sentAt > effectiveFirstTextMs) {
      return {
        error: 'Gemini produced no text within ' + Math.round(effectiveFirstTextMs / 1000) + 's (stage: ' + stage + ').',
        code: 'GEMINI_WEB_STALLED',
        stage,
      };
    }
    if (stage !== 'settling') {
      previous = '';
      continue;
    }
    const settleMs = finished ? 350 : 800;
    if (text !== previous) {
      previous = text;
      stableSince = Date.now();
    } else if (Date.now() - stableSince >= settleMs) {
      return {
        text: text.slice(0, limit + 1),
        truncated: text.length > limit,
        ...(thoughtText ? { thoughtText } : {}),
      };
    }
  }
  return { error: 'Gemini timed out while ' + stage + '.', code: 'GEMINI_WEB_TIMEOUT', stage };
}

// Combined send + wait helper preserved for single-call backwards compatibility.
export async function completeChatTurn(expectedSpec, limit, deadline, rawCode = false, firstTextMs = 0, selectors = null) {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const check0 = inspectOrTriggerSend(expectedSpec, false, false, selectors);
  if (!check0?.ok) return { error: check0?.error || 'Gemini composer rejected the prompt draft. Nothing sent.' };

  let sent = !!check0.dispatched;
  const sendDeadline = Math.min(deadline - 1500, Date.now() + 8_000);
  while (!sent && Date.now() < sendDeadline) {
    const step = inspectOrTriggerSend(expectedSpec, true, false, selectors);
    if (!step?.ok) return { error: step?.error || 'Gemini draft changed. Send cancelled.' };
    if (step.dispatched || step.sendReady) {
      sent = true;
      break;
    }
    await wait(80);
  }
  if (!sent) return { error: 'Gemini send button unavailable. Nothing sent.' };
  return awaitChatAnswer(limit, deadline, rawCode, firstTextMs, selectors);
}

// Standalone single-call entry point preserved for backwards compatibility.
export async function chatTurn(prompt, limit, deadline, rawCode = false, mode = 'auto', thinking = null, firstTextMs = 0) {
  const prep = await prepareChatTurn(mode, thinking);
  if (!prep?.ok) return prep;
  if (prompt.length > 28_000 && typeof DataTransfer === 'function' && typeof ClipboardEvent === 'function') {
    await pasteChatDraft(prompt);
  } else {
    const input = document.querySelector('.ql-editor.textarea[contenteditable="true"]');
    input?.focus();
    try {
      document.execCommand('insertText', false, prompt);
    } catch {
      return { error: 'Gemini composer rejected the prompt draft. Nothing sent.' };
    }
  }
  return completeChatTurn(prompt, limit, deadline, rawCode, firstTextMs);
}
