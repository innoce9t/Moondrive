'use strict';

/**
 * "Sign in with ChatGPT" — lets Moondrive use the user's ChatGPT Plus/Pro/Team
 * subscription for AI instead of a pay-per-token API key.
 *
 * It uses the same OAuth (PKCE) flow as OpenAI's open-source Codex CLI:
 *   1. open auth.openai.com in the user's browser,
 *   2. receive the authorization code on a one-shot localhost callback server,
 *   3. exchange it for access / refresh tokens,
 *   4. call the ChatGPT "codex" Responses endpoint with the access token.
 *
 * Tokens are stored locally in the settings file and refreshed automatically.
 * If the user already signed in to the Codex CLI, its ~/.codex/auth.json can be
 * imported instead of signing in again.
 */

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ISSUER = 'https://auth.openai.com';
const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const CALLBACK_PORT = 1455;
const REDIRECT_URI = `http://localhost:${CALLBACK_PORT}/auth/callback`;
const SCOPE = 'openid profile email offline_access';
const RESPONSES_URL = 'https://chatgpt.com/backend-api/codex/responses';
// The models endpoint filters out models newer than the caller's client
// version, so advertise a high one to get the full list for the account.
const MODELS_URL = 'https://chatgpt.com/backend-api/codex/models?client_version=99.0.0';

// Used only if the account's model list can't be fetched. Old defaults like
// 'gpt-5' are rejected for ChatGPT accounts, so the live list is preferred.
const DEFAULT_MODEL = 'gpt-6.2-sol';

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function decodeJwt(token) {
  try {
    const payload = token.split('.')[1];
    return JSON.parse(Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  } catch (e) {
    return null;
  }
}

/** Pull the account id / email / plan out of the id_token (or access token) claims. */
function describeTokens(tokens) {
  const idc = decodeJwt(tokens.id_token || '') || {};
  const acc = decodeJwt(tokens.access_token || '') || {};
  const auth = idc['https://api.openai.com/auth'] || acc['https://api.openai.com/auth'] || {};
  return {
    accountId: tokens.account_id || auth.chatgpt_account_id || null,
    email: idc.email || (acc['https://api.openai.com/profile'] || {}).email || null,
    plan: auth.chatgpt_plan_type || null,
    expiresAt: acc.exp ? acc.exp * 1000 : Date.now() + 50 * 60 * 1000,
  };
}

function request(url, { method = 'GET', headers = {}, body = null, timeout = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request(
      { host: u.hostname, path: u.pathname + u.search, method, headers, timeout },
      (res) => resolve(res)
    );
    req.on('timeout', () => req.destroy(new Error('Request timed out.')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function readAll(res) {
  return new Promise((resolve, reject) => {
    let data = '';
    res.setEncoding('utf8');
    res.on('data', (c) => (data += c));
    res.on('end', () => resolve(data));
    res.on('error', reject);
  });
}

async function postForm(url, params) {
  const body = new URLSearchParams(params).toString();
  const res = await request(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(body),
      Accept: 'application/json',
    },
    body,
  });
  const text = await readAll(res);
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (e) {
    /* fallthrough */
  }
  if (res.statusCode < 200 || res.statusCode >= 300) {
    const msg = (json && (json.error_description || json.error?.message || json.error)) || `HTTP ${res.statusCode}`;
    throw new Error(`ChatGPT sign-in failed: ${msg}`);
  }
  return json;
}

// ---------------------------------------------------------------------------
// OAuth login (PKCE + localhost callback)
// ---------------------------------------------------------------------------

let pendingLogin = null;

/**
 * Start the browser sign-in. `openExternal(url)` opens the system browser.
 * Resolves with the token record once the user completes sign-in.
 */
function login(openExternal, { timeoutMs = 5 * 60 * 1000 } = {}) {
  if (pendingLogin) pendingLogin.cancel('Another sign-in was started.');

  const verifier = b64url(crypto.randomBytes(48));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const state = b64url(crypto.randomBytes(24));

  const authUrl =
    `${ISSUER}/oauth/authorize?` +
    new URLSearchParams({
      response_type: 'code',
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      scope: SCOPE,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      id_token_add_organizations: 'true',
      codex_cli_simplified_flow: 'true',
      state,
      originator: 'codex_cli_rs',
    }).toString();

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pendingLogin = null;
      // Give the browser a moment to receive the success page before closing.
      setTimeout(() => server.close(), 500);
      if (err) reject(err);
      else resolve(value);
    };

    const page = (title, msg) =>
      `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
      `<body style="background:#050813;color:#e7edfb;font-family:Segoe UI,system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0">` +
      `<div style="text-align:center"><div style="font-size:42px">🌙</div><h2 style="margin:8px 0">${title}</h2>` +
      `<p style="color:#9fb0d8">${msg}</p></div></body>`;

    const server = http.createServer(async (req, res) => {
      const u = new URL(req.url, `http://localhost:${CALLBACK_PORT}`);
      if (u.pathname !== '/auth/callback') {
        res.writeHead(404).end();
        return;
      }
      const code = u.searchParams.get('code');
      const err = u.searchParams.get('error');
      if (err || !code || u.searchParams.get('state') !== state) {
        res.writeHead(400, { 'Content-Type': 'text/html' }).end(page('Sign-in failed', 'You can close this tab and try again from Moondrive.'));
        finish(new Error(err ? `Sign-in was cancelled (${err}).` : 'Invalid sign-in response.'));
        return;
      }
      try {
        const tokens = await postForm(`${ISSUER}/oauth/token`, {
          grant_type: 'authorization_code',
          code,
          redirect_uri: REDIRECT_URI,
          client_id: CLIENT_ID,
          code_verifier: verifier,
        });
        res.writeHead(200, { 'Content-Type': 'text/html' }).end(page('Connected to ChatGPT', 'You can close this tab and return to Moondrive.'));
        finish(null, toRecord(tokens));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'text/html' }).end(page('Sign-in failed', 'Token exchange failed. Return to Moondrive and try again.'));
        finish(e);
      }
    });

    server.on('error', (e) => {
      finish(
        new Error(
          e.code === 'EADDRINUSE'
            ? `Port ${CALLBACK_PORT} is busy (is the Codex CLI signing in?). Close it and try again.`
            : e.message
        )
      );
    });

    server.listen(CALLBACK_PORT, '127.0.0.1', () => {
      openExternal(authUrl);
    });

    timer = setTimeout(() => finish(new Error('Sign-in timed out.')), timeoutMs);
    pendingLogin = { cancel: (why) => finish(new Error(why || 'Sign-in cancelled.')) };
  });
}

function cancelLogin() {
  if (pendingLogin) pendingLogin.cancel('Sign-in cancelled.');
}

function toRecord(tokens, prev = {}) {
  const rec = {
    id_token: tokens.id_token || prev.id_token || '',
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token || prev.refresh_token || '',
    account_id: tokens.account_id || prev.account_id || null,
  };
  const info = describeTokens(rec);
  return { ...rec, account_id: info.accountId, email: info.email, plan: info.plan, expiresAt: info.expiresAt };
}

/** Import an existing Codex CLI login (~/.codex/auth.json), if present. */
function importCodexAuth() {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const file = path.join(home, 'auth.json');
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error('No Codex CLI sign-in found (~/.codex/auth.json).');
  }
  const t = raw.tokens || {};
  if (!t.access_token || !t.refresh_token) throw new Error('The Codex CLI sign-in has no ChatGPT tokens (it may use an API key).');
  return toRecord(t);
}

async function refresh(record) {
  if (!record || !record.refresh_token) throw new Error('Not signed in to ChatGPT.');
  const tokens = await postForm(`${ISSUER}/oauth/token`, {
    grant_type: 'refresh_token',
    refresh_token: record.refresh_token,
    client_id: CLIENT_ID,
    scope: 'openid profile email',
  });
  return toRecord(tokens, record);
}

/**
 * Return a valid token record, refreshing if it expires within 2 minutes.
 * `save(record)` persists a refreshed record.
 */
async function ensureFresh(record, save) {
  if (!record || !record.access_token) throw new Error('Not signed in to ChatGPT. Connect it in Settings.');
  if (record.expiresAt && record.expiresAt - Date.now() > 2 * 60 * 1000) return record;
  const next = await refresh(record);
  save(next);
  return next;
}

// ---------------------------------------------------------------------------
// Responses API (streaming)
// ---------------------------------------------------------------------------

function toInput(messages) {
  return messages.map((m) => ({
    type: 'message',
    role: m.role === 'assistant' ? 'assistant' : 'user',
    content: [{ type: m.role === 'assistant' ? 'output_text' : 'input_text', text: m.content }],
  }));
}

async function streamOnce({ record, model, instructions, messages, onDelta }) {
  const body = JSON.stringify({
    model,
    instructions,
    input: toInput(messages),
    tools: [],
    tool_choice: 'auto',
    parallel_tool_calls: false,
    store: false,
    stream: true,
    include: [],
  });

  const headers = {
    Authorization: `Bearer ${record.access_token}`,
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    Accept: 'text/event-stream',
    'OpenAI-Beta': 'responses=experimental',
    originator: 'codex_cli_rs',
    session_id: crypto.randomUUID(),
  };
  if (record.account_id) headers['chatgpt-account-id'] = record.account_id;

  const res = await request(RESPONSES_URL, { method: 'POST', headers, body, timeout: 120000 });

  if (res.statusCode < 200 || res.statusCode >= 300) {
    const text = await readAll(res);
    let msg = `HTTP ${res.statusCode}`;
    try {
      const j = JSON.parse(text);
      msg = j.detail || j.error?.message || j.message || msg;
    } catch (e) {
      if (text) msg = text.slice(0, 300);
    }
    const err = new Error(msg);
    err.status = res.statusCode;
    throw err;
  }

  return new Promise((resolve, reject) => {
    let buf = '';
    let out = '';
    let failed = null;
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const data = block
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim())
          .join('\n');
        if (!data || data === '[DONE]') continue;
        let ev;
        try {
          ev = JSON.parse(data);
        } catch (e) {
          continue;
        }
        if (ev.type === 'response.output_text.delta' && ev.delta) {
          out += ev.delta;
          if (onDelta) onDelta(ev.delta);
        } else if (ev.type === 'response.failed' || ev.type === 'error') {
          failed = ev.response?.error?.message || ev.error?.message || ev.message || 'ChatGPT request failed.';
        }
      }
    });
    res.on('end', () => {
      if (failed && !out) reject(new Error(failed));
      else if (!out) reject(new Error('ChatGPT returned no content.'));
      else resolve(out.trim());
    });
    res.on('error', reject);
  });
}

/**
 * Generate a reply through the user's ChatGPT subscription.
 * `getRecord()` / `saveRecord(r)` read and persist the token record.
 */
async function generate({ getRecord, saveRecord, model = DEFAULT_MODEL, systemPrompt, messages, onDelta }) {
  let record = await ensureFresh(getRecord(), saveRecord);
  const attempt = (instructions, msgs) => streamOnce({ record, model, instructions, messages: msgs, onDelta });

  try {
    return await attempt(systemPrompt || 'You are a helpful assistant.', messages);
  } catch (e) {
    if (e.status === 401) {
      // Token revoked or expired early — refresh once and retry.
      record = await refresh(record);
      saveRecord(record);
      return attempt(systemPrompt || 'You are a helpful assistant.', messages);
    }
    if (e.status === 400 && /instruction/i.test(e.message) && systemPrompt) {
      // Some backends only accept their own instructions; pass ours as a message instead.
      const msgs = [{ role: 'user', content: `Instructions for this conversation:\n${systemPrompt}` }, ...messages];
      return attempt('You are a helpful assistant.', msgs);
    }
    if (e.status === 429) throw new Error('ChatGPT usage limit reached for your plan. Try again later.');
    throw new Error(`ChatGPT error: ${e.message}`);
  }
}

/**
 * Models this ChatGPT account can use, best first:
 * [{ slug, name, description }]. Hidden/internal models are left out.
 */
async function listModels({ getRecord, saveRecord }) {
  let record = await ensureFresh(getRecord(), saveRecord);
  const fetchOnce = async () => {
    const headers = {
      Authorization: `Bearer ${record.access_token}`,
      Accept: 'application/json',
      originator: 'codex_cli_rs',
    };
    if (record.account_id) headers['chatgpt-account-id'] = record.account_id;
    const res = await request(MODELS_URL, { headers, timeout: 20000 });
    const text = await readAll(res);
    return { status: res.statusCode, text };
  };
  let r = await fetchOnce();
  if (r.status === 401) {
    record = await refresh(record);
    saveRecord(record);
    r = await fetchOnce();
  }
  if (r.status < 200 || r.status >= 300) throw new Error(`Could not load ChatGPT models (HTTP ${r.status}).`);
  let json;
  try {
    json = JSON.parse(r.text);
  } catch (e) {
    throw new Error('ChatGPT returned an unreadable model list.');
  }
  const list = Array.isArray(json.models) ? json.models : Array.isArray(json.data) ? json.data : [];
  return list
    .filter((m) => (m.slug || m.id) && m.visibility !== 'hide' && m.supported_in_api !== false)
    .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999))
    .map((m) => ({
      slug: m.slug || m.id,
      name: m.display_name || m.slug || m.id,
      description: typeof m.description === 'string' ? m.description.slice(0, 200) : '',
    }));
}

function publicStatus(record) {
  if (!record || !record.access_token) return { connected: false };
  return { connected: true, email: record.email || null, plan: record.plan || null };
}

module.exports = {
  login,
  cancelLogin,
  importCodexAuth,
  generate,
  listModels,
  publicStatus,
  DEFAULT_MODEL,
};
