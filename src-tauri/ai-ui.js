// More AI choices for the Settings page: vendor sign-ins, API keys, local models.
(() => {
  const invoke = (channel, arg) => window.__TAURI__.core.invoke('ipc', { channel, args: arg === undefined ? [] : [arg] });
  const make = (tag, className, text) => {
    const n = document.createElement(tag);
    if (className) n.className = className;
    if (text) n.textContent = text;
    return n;
  };
  const seg = document.querySelector('#ai-provider-seg');
  const card = seg.closest('.setting-card');
  const actions = card.querySelector('.setting-actions');
  let providers = [];
  const byId = (id) => providers.find((p) => p.id === id);
  const builtIn = (id) => id === 'chatgpt' || id === 'gemini';

  const grid = make('div', 'ai-grid');
  seg.hidden = true;
  seg.before(grid);

  // One panel, refilled for whichever of the new providers is picked.
  const panel = make('div', 'provider-panel ai-extra');
  panel.hidden = true;
  const note = make('p', 'setting-desc');
  const field = (label, type, placeholder) => {
    const wrap = make('label', 'field');
    const input = make('input');
    input.type = type === 'password' ? 'password' : 'text';
    input.placeholder = placeholder;
    input.autocomplete = 'off';
    wrap.append(make('span', '', label), input);
    return { wrap, input };
  };
  const url = field('Server URL', 'text', 'http://127.0.0.1:8000/v1');
  const key = field('API key', 'password', '');
  const model = field('Model', 'text', '');
  const options = make('datalist');
  options.id = 'ai-model-list';
  model.input.setAttribute('list', options.id);
  const row = make('div', 'setting-actions');
  const signIn = make('button', 'primary-btn', 'Sign in');
  const load = make('button', 'ghost-btn', 'Load models');
  const test = make('button', 'ghost-btn', 'Test');
  const forget = make('button', 'ghost-btn', 'Forget key');
  row.append(signIn, load, test, forget);
  const result = make('p', 'setting-desc');
  panel.append(note, url.wrap, key.wrap, model.wrap, options, row, result);
  actions.before(panel);

  const current = () => byId(state.pendingProvider);
  const typed = () => ({ id: current().id, key: key.input.value, model: model.input.value, url: url.input.value });

  function fill(p) {
    const signin = p.group === 'signin';
    note.textContent = signin
      ? p.installed
        ? `Uses ${p.name} on this PC, with your own sign-in. Moondrive never sees your password or tokens.`
        : `${p.name} isn’t installed on this PC.`
      : p.group === 'local'
        ? `Runs on this PC with ${p.name}. Start ${p.name}, then load its models.`
        : p.id === 'custom'
          ? 'Any server that speaks the OpenAI chat API.'
          : `Billed by ${p.name.replace(' API', '')} to your key. The key stays on this PC.`;
    url.wrap.hidden = p.id !== 'custom';
    url.input.value = p.url || '';
    key.wrap.hidden = p.group !== 'api';
    key.input.value = '';
    key.input.placeholder = p.hasKey ? 'Saved (type to replace)' : 'Paste your key';
    model.input.value = p.model || '';
    model.input.placeholder = p.id === 'anthropic' ? 'claude-opus-5-6' : signin ? 'Leave empty for its default' : 'Choose a model';
    options.textContent = '';
    signIn.hidden = !signin || !p.installed;
    load.hidden = signin;
    forget.hidden = !(p.group === 'api' && p.hasKey);
    result.textContent = '';
    if (p.group === 'local') listModels(p.id);
  }

  async function listModels(id) {
    result.textContent = 'Loading models…';
    const res = await invoke('ai:models', id);
    if (state.pendingProvider !== id) return;
    options.textContent = '';
    for (const m of res.models || []) options.appendChild(new Option(m.name, m.id));
    result.textContent = res.ok ? `${res.models.length} models. Pick one in the Model box.` : res.error;
  }

  function draw() {
    grid.textContent = '';
    const groups = [['signin', 'Sign in'], ['api', 'API key'], ['local', 'On this PC']];
    const all = [
      { id: 'chatgpt', name: 'ChatGPT', group: 'signin', sub: 'your subscription', installed: true },
      { id: 'gemini', name: 'Gemini', group: 'api', sub: 'Google API key', installed: true },
      ...providers
    ];
    for (const [group, label] of groups) {
      const chips = make('div', 'ai-chips');
      for (const p of all.filter((x) => x.group === group)) {
        const b = make('button', 'ai-chip' + (p.id === state.pendingProvider ? ' active' : ''));
        b.type = 'button';
        b.disabled = !p.installed;
        b.append(make('span', 'seg-title', p.name), make('span', 'seg-sub', p.installed ? p.sub : 'not installed'));
        b.addEventListener('click', () => show(p.id));
        chips.appendChild(b);
      }
      grid.append(make('div', 'ai-group', label), chips);
    }
  }

  function show(id) {
    if (!builtIn(id)) {
      panel.dataset.providerPanel = id;
      fill(byId(id));
    } else delete panel.dataset.providerPanel;
    setProviderUI(id);
    panel.hidden = builtIn(id);
    draw();
  }

  async function refresh() {
    providers = await invoke('ai:providers');
    state.settings = await md.settings.getAll();
    const id = state.settings.aiProvider;
    show(builtIn(id) || byId(id) ? id : 'gemini');
    renderProviderBadge();
  }

  async function save() {
    const res = await invoke('ai:save', typed()).catch((e) => ({ ok: false, error: e.message || String(e) }));
    if (!res.ok) {
      result.textContent = res.error;
      return false;
    }
    await refresh();
    return true;
  }

  // Take over Save for the new providers, ahead of the built-in handler.
  document.addEventListener(
    'click',
    async (e) => {
      if (!e.target.closest('#save-ai') || builtIn(state.pendingProvider)) return;
      e.stopImmediatePropagation();
      if (await save()) toast(`${current().name} saved`, 'success', 1800);
    },
    true
  );
  signIn.addEventListener('click', async () => {
    const res = await invoke('ai:login', current().id);
    result.textContent = res.ok ? 'Finish signing in in the window that opened, then press Test.' : res.error;
  });
  load.addEventListener('click', async () => {
    if (await save()) listModels(current().id);
  });
  test.addEventListener('click', async () => {
    if (!(await save())) return;
    result.textContent = 'Asking it to say hello…';
    test.disabled = true;
    const res = await invoke('ai:test');
    test.disabled = false;
    result.textContent = res.ok ? `It works. Reply: ${res.text.slice(0, 120)}` : res.error;
  });
  forget.addEventListener('click', async () => {
    key.input.value = '-';
    await save();
  });

  // The shared UI only knows ChatGPT and Gemini; teach it the rest.
  const label = providerLabel;
  const ready = () => {
    const s = state.settings;
    const p = byId(s.aiProvider);
    if (!p) return s.aiProvider === 'chatgpt' ? s.chatgptConnected : !!s.geminiApiKey;
    return p.installed && (p.group !== 'api' || p.id === 'custom' || p.hasKey) && (p.group === 'signin' || !!p.model);
  };
  providerLabel = () => byId(state.settings?.aiProvider)?.name || label();
  ensureAiReady = () => {
    if (ready()) return true;
    toast(`Set up ${providerLabel()} in Settings first`, 'error', 4500);
    switchView('settings');
    return false;
  };
  renderProviderBadge = () => {
    if (!state.settings) return;
    const badge = document.querySelector('#assistant-provider');
    const ok = ready();
    badge.textContent = `${ok ? '●' : '○'} ${providerLabel()}${ok ? '' : ' — not set up'}`;
    badge.classList.toggle('ready', !!ok);
    const name = document.querySelector('#assistant-provider-name');
    if (name) name.textContent = providerLabel();
  };
  const hydrate = hydrateSettings;
  hydrateSettings = () => {
    hydrate();
    refresh();
  };
  // ChatGPT connect and disconnect change the provider from the shared code.
  const account = renderChatgptAccount;
  renderChatgptAccount = () => {
    account();
    if (providers.length) draw();
  };

  const style = make('style');
  style.textContent =
    '.ai-group{font-size:11px;letter-spacing:.08em;text-transform:uppercase;opacity:.55;margin:12px 0 6px}' +
    '.ai-chips{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:8px}' +
    '.ai-chip{display:flex;flex-direction:column;align-items:flex-start;gap:2px;padding:10px 12px;border-radius:10px;cursor:pointer;text-align:left;color:inherit;background:rgba(10,16,36,.7);border:1px solid rgba(120,150,220,.18)}' +
    '.ai-chip:hover:not(:disabled){border-color:rgba(120,170,255,.55)}' +
    '.ai-chip.active{border-color:#4d8dff;background:rgba(45,85,170,.35)}' +
    '.ai-chip:disabled{opacity:.4;cursor:default}' +
    '.ai-grid{margin-bottom:14px}';
  document.head.appendChild(style);

  refresh();
})();
