import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow, PhysicalPosition, PhysicalSize } from '@tauri-apps/api/window';
import { Segmenter } from './segmenter.js';
import { Translator, describeError } from './translator.js';

const DEFAULTS = {
  provider: 'claude-code', // 'claude-code' (Pro plan) | 'anthropic' (API credits)
  apiKey: '',
  model: 'claude-haiku-5-5',
  effort: 'low',
  contextLines: 6,
  maxConcurrent: 3,
  idleMs: 1200,
  fontSize: 26,
  showOriginal: true,
  bounds: null,
};
const MAX_ENTRIES = 200; // older translations are removed to keep memory flat

const win = getCurrentWindow();
const $ = (id) => document.getElementById(id);
const lines = $('lines');
const partial = $('partial');
const entries = new Map();

let config;
let translator;
let nextId = 1;
let active = 0;
const queue = [];
const history = [];

// ---------- config ----------

async function loadConfig() {
  let saved = {};
  try { saved = JSON.parse((await invoke('load_config')) || '{}'); } catch { /* fresh start */ }
  return { ...DEFAULTS, ...saved, targetLanguage: 'English' };
}

let saveTimer;
function saveConfig() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const { targetLanguage, ...rest } = config;
    invoke('save_config', { json: JSON.stringify(rest, null, 2) });
  }, 300);
}

function setConfig(patch) {
  Object.assign(config, patch);
  translator.setConfig(config);
  saveConfig();
  applyConfig();
}

// ---------- UI ----------

const status = (msg) => { $('status').textContent = msg; };
const scrollDown = () => { lines.scrollTop = lines.scrollHeight; };

function applyConfig() {
  document.documentElement.style.setProperty('--size', config.fontSize + 'px');
  document.body.classList.toggle('no-orig', !config.showOriginal);
  if (![...$('model').options].some((o) => o.value === config.model)) {
    $('model').add(new Option(config.model, config.model)); // custom model from config.json
  }
  $('model').value = config.model;
  $('provider').value = config.provider;
  $('effort').value = config.effort || 'low';
  const needKey = config.provider === 'anthropic';
  $('key').hidden = !needKey;
  if (needKey && document.activeElement !== $('key')) $('key').value = config.apiKey;
  if (needKey && !config.apiKey) status('Enter your Anthropic API key in the Key box');
}

function addEntry(id, text) {
  const el = document.createElement('div');
  el.className = 'entry';
  el.innerHTML = '<div class="orig"></div><div class="tr pending"></div>';
  el.querySelector('.orig').textContent = text;
  lines.insertBefore(el, partial);
  entries.set(id, el.querySelector('.tr'));
  const all = lines.querySelectorAll('.entry');
  for (let i = 0; i < all.length - MAX_ENTRIES; i++) all[i].remove();
  scrollDown();
}

function finishEntry(id, error) {
  const tr = entries.get(id);
  entries.delete(id);
  if (!tr) return;
  tr.classList.remove('pending');
  if (error) { tr.classList.add('error'); tr.textContent = error; status(error); }
}

// ---------- translation queue ----------

function pump() {
  while (active < config.maxConcurrent && queue.length) {
    const job = queue.shift();
    active++;
    translator
      .translate(job.text, job.context, (delta) => {
        const tr = entries.get(job.id);
        if (tr) { tr.textContent += delta; scrollDown(); }
      })
      .then(() => finishEntry(job.id))
      .catch((err) => finishEntry(job.id, describeError(err)))
      .finally(() => { active--; pump(); });
  }
}

function onSegment(text) {
  const id = nextId++;
  const context = history.slice(-config.contextLines);
  history.push(text);
  if (history.length > 50) history.shift();
  addEntry(id, text);
  queue.push({ id, text, context });
  pump();
}

// ---------- Live Captions reader ----------

let segmenter;
async function startReader() {
  try {
    await invoke('start_reader');
  } catch (err) {
    status(String(err));
    setTimeout(startReader, 3000);
  }
}

// ---------- window position ----------

async function restoreBounds() {
  const b = config.bounds;
  if (!b) return;
  try {
    await win.setSize(new PhysicalSize(b.width, b.height));
    await win.setPosition(new PhysicalPosition(b.x, b.y));
  } catch { /* off-screen or invalid: keep default */ }
}

async function rememberBounds() {
  const pos = await win.outerPosition();
  const size = await win.innerSize();
  config.bounds = { x: pos.x, y: pos.y, width: size.width, height: size.height };
  saveConfig();
}

// ---------- start ----------

async function main() {
  config = await loadConfig();
  translator = new Translator(config);
  applyConfig();
  await restoreBounds();
  win.onMoved(rememberBounds);
  win.onResized(rememberBounds);

  segmenter = new Segmenter({
    onSegment,
    onPartial: (text) => { partial.textContent = text; scrollDown(); },
    idleMs: config.idleMs,
  });
  await listen('reader-line', (e) => {
    let msg;
    try { msg = JSON.parse(e.payload); } catch { return; }
    if (msg.type === 'status') status(msg.message);
    else if (msg.type === 'text') segmenter.update(msg.text || '');
  });
  await listen('reader-exit', () => {
    status('Caption reader stopped, restarting...');
    setTimeout(startReader, 2000);
  });
  startReader();

  $('model').onchange = (e) => {
    setConfig({ model: e.target.value });
    status('Model: ' + e.target.selectedOptions[0].textContent);
  };
  $('provider').onchange = (e) => {
    setConfig({ provider: e.target.value });
    status('Using ' + e.target.selectedOptions[0].textContent);
  };
  $('effort').onchange = (e) => setConfig({ effort: e.target.value });
  $('key').onchange = (e) => { setConfig({ apiKey: e.target.value.trim() }); status('API key saved'); };
  $('bigger').onclick = () => setConfig({ fontSize: Math.min(72, config.fontSize + 2) });
  $('smaller').onclick = () => setConfig({ fontSize: Math.max(12, config.fontSize - 2) });
  $('orig').onclick = () => setConfig({ showOriginal: !config.showOriginal });
  $('clear').onclick = () => lines.querySelectorAll('.entry').forEach((e) => e.remove());
  $('close').onclick = () => { translator.stop(); win.close(); };
}

main().catch((err) => status('Startup failed: ' + (err?.message || err)));
