const { app, BrowserWindow, ipcMain, screen } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { Segmenter } = require('./segmenter');
const { Translator, describeError } = require('./translator');

const CONFIG_PATH = path.join(__dirname, 'config.json');
const DEFAULTS = {
  provider: 'anthropic', // 'anthropic' | 'bedrock' | 'claude-code'
  apiKey: '',
  awsRegion: '',
  awsProfile: '',
  bedrockApiKey: '',
  model: 'claude-haiku-5-5',
  effort: 'low',
  targetLanguage: 'English',
  contextLines: 6,
  maxConcurrent: 3,
  idleMs: 1200,
  fontSize: 26,
  showOriginal: true,
  bounds: null,
};

function loadConfig() {
  try {
    return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) };
  } catch {
    return { ...DEFAULTS };
  }
}
function saveConfig() {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
}

let config = loadConfig();
config.targetLanguage = 'English'; // this build always translates into English
let win = null;
let reader = null;
let segmenter = null;
let translator = null;
let nextId = 1;
let active = 0;
const queue = [];
const history = []; // recent original segments, for context

function send(event, payload) {
  if (win && !win.isDestroyed()) win.webContents.send('event', { event, ...payload });
}

function pump() {
  while (active < config.maxConcurrent && queue.length) {
    const job = queue.shift();
    active++;
    translator
      .translate(job.text, job.context, (delta) => send('delta', { id: job.id, delta }))
      .then(() => send('done', { id: job.id }))
      .catch((err) => send('error', { id: job.id, message: describeError(err, config) }))
      .finally(() => { active--; pump(); });
  }
}

function onSegment(text) {
  const id = nextId++;
  const context = history.slice(-config.contextLines);
  history.push(text);
  if (history.length > 50) history.shift();
  send('segment', { id, text });
  queue.push({ id, text, context });
  pump();
}

function startReader() {
  segmenter = new Segmenter({
    onSegment,
    onPartial: (text) => send('partial', { text }),
    idleMs: config.idleMs,
  });
  reader = spawn('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'caption-reader.ps1'),
  ], { windowsHide: true });
  reader.stdout.setEncoding('utf8');
  readline.createInterface({ input: reader.stdout }).on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.type === 'status') send('status', { message: msg.message });
    else if (msg.type === 'text') segmenter.update(msg.text || '');
  });
  reader.stderr.on('data', (d) => console.error('[reader]', d.toString()));
  reader.on('exit', (code) => {
    if (!app.isQuitting) {
      send('status', { message: `Caption reader stopped (code ${code}), restarting...` });
      setTimeout(startReader, 2000);
    }
  });
}

function createWindow() {
  const { workArea } = screen.getPrimaryDisplay();
  const width = Math.min(1100, workArea.width - 80);
  const bounds = config.bounds || {
    width,
    height: 220,
    x: Math.round(workArea.x + (workArea.width - width) / 2),
    y: workArea.y + workArea.height - 260,
  };
  win = new BrowserWindow({
    ...bounds,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: false,
    resizable: true,
    hasShadow: false,
    title: 'Live Caption Translator',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.loadFile('overlay.html');
  win.webContents.on('did-finish-load', () => send('config', { config: publicConfig() }));

  let saveTimer;
  const remember = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { config.bounds = win.getBounds(); saveConfig(); }, 500);
  };
  win.on('move', remember);
  win.on('resize', remember);
}

function publicConfig() {
  const { apiKey, bedrockApiKey, ...rest } = config;
  const hasApiKey = config.provider !== 'anthropic' || Boolean(apiKey || process.env.ANTHROPIC_API_KEY);
  return { ...rest, hasApiKey };
}

ipcMain.on('set-config', (_e, patch) => {
  const allowed = ['fontSize', 'showOriginal', 'model', 'effort', 'provider'];
  for (const k of allowed) if (k in patch) config[k] = patch[k];
  translator.setConfig(config);
  saveConfig();
  send('config', { config: publicConfig() });
});
ipcMain.on('quit', () => app.quit());

app.whenReady().then(() => {
  translator = new Translator(config);
  createWindow();
  startReader();
});
app.on('before-quit', () => {
  app.isQuitting = true;
  if (segmenter) segmenter.stop();
  if (translator) translator.stop();
  if (reader) reader.kill();
});
app.on('window-all-closed', () => app.quit());
