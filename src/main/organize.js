'use strict';

/* ============================================================
   organize.js — guided folder organisation.

   1. interview(): the AI looks at a folder's items (files AND subfolders,
      with a peek inside each subfolder) and asks a few questions.
   2. propose(): with the answers, it returns moves of items into a new
      layout (folders may be nested one level, e.g. "Work/Invoices").
   Every move is validated against the real listing by the caller.
   ============================================================ */

const path = require('path');

// Never offered for organising, and never moved.
const PROTECTED = new Set([
  'windows', 'program files', 'program files (x86)', 'programdata', 'users', 'appdata', 'perflogs',
  'recovery', 'boot', 'system volume information', '$recycle.bin', 'msocache', 'intel', 'onedrivetemp',
  'node_modules', '.git',
]);

function isProtectedName(name) {
  const n = String(name || '').toLowerCase();
  return PROTECTED.has(n) || n.startsWith('$') || n.startsWith('.') || n === 'desktop.ini' || n === 'thumbs.db';
}

/** Refuse places where moving things around would break Windows or apps. */
function organizeBlockedReason(folderPath) {
  const resolved = path.resolve(folderPath);
  if (path.parse(resolved).root.toLowerCase() === resolved.toLowerCase()) {
    return 'Organising a whole drive’s top level isn’t supported — pick a folder inside it.';
  }
  const parts = resolved.toLowerCase().split(/[\\/]+/);
  if (parts.some((p) => ['windows', 'program files', 'program files (x86)', 'programdata', 'appdata'].includes(p))) {
    return 'System and program folders can’t be organised — moving files there can break Windows or apps.';
  }
  if (parts.length === 3 && parts[1] === 'users') {
    return 'Your user folder’s top level holds special folders — pick Documents, Downloads, Desktop or another folder inside it.';
  }
  return null;
}

const DATE = (ms) => (ms ? new Date(ms).toISOString().slice(0, 10) : '?');

/** Compact listing the AI sees (names, sizes, types — never file contents). */
function describeItems(node) {
  const items = (node.children || []).filter((c) => !isProtectedName(c.name)).slice(0, 220);
  return items.map((c) => {
    if (c.type === 'dir') {
      const kids = (c.children || []).slice().sort((a, b) => b.size - a.size);
      const peek = kids.slice(0, 6).map((k) => `${k.name}${k.type === 'dir' ? '/' : ''}`).join(', ');
      return `- [folder] ${c.name} — ${c.size} bytes, ${c.childCount || kids.length} items${peek ? `; contains: ${peek}` : ''}`;
    }
    return `- [file] ${c.name} — ${c.category || 'other'}, ${c.size} bytes, modified ${DATE(c.mtimeMs)}`;
  });
}

const INTERVIEW_PROMPT = `You are Moondrive's folder organiser. You see the items directly inside ONE folder: files and subfolders (with a peek at what each subfolder contains). Before proposing a new layout you ask the user a few short questions.

Respond with STRICT JSON only (no prose, no markdown fences):
{
  "summary": "<1-2 sentences: what this folder seems to hold>",
  "questions": [
    { "id": "q1", "question": "<short question>", "options": ["<option>", "<option>", ...], "default": 0, "multi": false }
  ]
}

Rules:
- Ask 2 to 4 questions that would genuinely change the layout. Good topics: whether to group similar files together (by type, by project/topic, by date), whether similar or related subfolders should be grouped under a parent folder, what unclear folders or file groups are for (name them specifically, e.g. "What is 'misc2' used for?"), whether project folders must be kept intact, how to treat installers/archives/screenshots.
- Each question has 2-5 short options. "default" is the index of the option you'd suggest. Use "multi": true only when several options can apply.
- Refer to real item names from the listing when asking what something is for.`;

const PROPOSE_PROMPT = `You are Moondrive's folder organiser. You see the items directly inside ONE folder (files and subfolders) and the user's answers to your questions. Propose a tidy new layout by moving items into folders.

Respond with STRICT JSON only (no prose, no markdown fences):
{
  "summary": "<one sentence describing the new layout>",
  "moves": [ { "item": "<exact item name from the listing>", "to": "<destination folder, e.g. \\"Images\\" or \\"Work/Invoices\\">", "reason": "<short>" } ]
}

Rules:
- Only use item names that appear in the listing, exactly. Never invent items. Items can be files or folders.
- "to" is a folder path relative to the current folder, at most 2 levels deep ("Projects/Web"). It may be an EXISTING subfolder from the listing (to merge into it) or a new one.
- Never move a folder into itself or into one of its own subfolders.
- Keep project folders (code repos, app/game folders) intact — move the whole folder, never split its contents.
- Follow the user's answers. Leave items that are already well placed alone by omitting them. Use at most 12 top-level destination folders. Short, human folder names.
- Never propose deleting anything.`;

function stripJson(text) {
  let t = String(text || '').trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a !== -1 && b !== -1) t = t.slice(a, b + 1);
  return JSON.parse(t);
}

async function interview({ generate, folderName, node }) {
  const lines = describeItems(node);
  const text = await generate({
    systemPrompt: INTERVIEW_PROMPT,
    messages: [{ role: 'user', content: `Folder: ${folderName}\nItems (${lines.length}):\n${lines.join('\n')}` }],
  });
  let j;
  try {
    j = stripJson(text);
  } catch (e) {
    throw new Error('The AI’s questions couldn’t be read. Try again.');
  }
  const questions = (Array.isArray(j.questions) ? j.questions : [])
    .slice(0, 4)
    .map((q, i) => ({
      id: String(q.id || `q${i + 1}`).slice(0, 20),
      question: String(q.question || '').slice(0, 240),
      options: (Array.isArray(q.options) ? q.options : []).map((o) => String(o).slice(0, 120)).filter(Boolean).slice(0, 5),
      default: Number.isInteger(q.default) ? q.default : 0,
      multi: !!q.multi,
    }))
    .filter((q) => q.question && q.options.length >= 2);
  return { summary: String(j.summary || '').slice(0, 400), questions };
}

async function propose({ generate, folderName, node, answers }) {
  const lines = describeItems(node);
  const qa = (answers || [])
    .map((a) => `Q: ${a.question}\nA: ${a.answer || '(no preference)'}`)
    .join('\n\n');
  const text = await generate({
    systemPrompt: PROPOSE_PROMPT,
    messages: [
      {
        role: 'user',
        content: `Folder: ${folderName}\nItems (${lines.length}):\n${lines.join('\n')}\n\nThe user's answers:\n${qa || '(none)'}\n\nReturn the JSON layout.`,
      },
    ],
  });
  let j;
  try {
    j = stripJson(text);
  } catch (e) {
    throw new Error('The AI returned a layout that couldn’t be read. Try again.');
  }
  return { summary: String(j.summary || '').slice(0, 300), moves: Array.isArray(j.moves) ? j.moves : [] };
}

/** "Work / Invoices" → ["Work", "Invoices"] with unsafe characters removed (max 2 levels). */
function cleanDest(to) {
  const segs = String(to || '')
    .split(/[\\/]+/)
    .map((s) => s.replace(/[<>:"|?*\x00-\x1f]/g, '').replace(/\.+$/, '').trim().slice(0, 60))
    .filter((s) => s && s !== '.' && s !== '..');
  return segs.slice(0, 2);
}

module.exports = { interview, propose, cleanDest, isProtectedName, organizeBlockedReason, describeItems };
