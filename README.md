# Live Caption Translator

Translates Windows 11 Live Captions in real time using Claude and shows the result in an
always-on-top overlay.

## How it works

1. `caption-reader.ps1` reads the Live Captions window's text through Windows UI Automation
   (the `CaptionsTextBlock` element) and prints it whenever it changes.
2. `segmenter.js` turns the scrolling caption buffer into finished sentences. A sentence is sent
   once the next one starts, or after a 1.2 s pause in speech.
3. `translator.js` streams each sentence to Claude with the last few lines as context. The
   translation appears word by word in the overlay.

## Setup

```powershell
cd live-caption-translator
npm install
npx install-electron --no      # only if "Electron failed to install correctly" appears
$env:ANTHROPIC_API_KEY = "sk-ant-..."   # or put "apiKey" in config.json
npm start
```

Turn on Live Captions with **Win + Ctrl + L** (the app also tries to start it). On first use,
Live Captions shows a setup screen: click **Continue** so it downloads its speech model.

## Using it

Hover over the overlay to show the toolbar:
- **Model**: switch between Opus 5.5, Sonnet 5.5 and Haiku 5.5 on the fly (translations always go into English)
- **effort**: `low` is fastest and cheapest, and is the default
- **A− / A+**: text size, **Original**: show or hide the source text, **✕**: quit
- Drag the toolbar to move the window. Drag its edges to resize it.

You can move the Live Captions window off to the side; it doesn't need to stay visible.

## config.json

Created on first run (see `config.example.json`). It is git-ignored because it holds your keys. Fields:

| Field | Default | Notes |
|---|---|---|
| `provider` | `anthropic` | `anthropic` (API credits), `claude-code` (Pro plan), or `bedrock` |
| `apiKey` | `""` | Falls back to `ANTHROPIC_API_KEY` |
| `model` | `claude-haiku-5-5` | Fastest and cheapest; switch to Sonnet or Opus from the toolbar |
| `effort` | `low` | `low` / `medium` / `high` |
| `targetLanguage` | `English` | Fixed to English |
| `contextLines` | `6` | Earlier sentences sent along for context |
| `maxConcurrent` | `3` | Parallel translation requests |
| `idleMs` | `1200` | Pause length that ends a sentence |

### Using your Claude Pro/Max plan (Claude Code mode)

Pick **Claude Code (Pro plan)** in the toolbar, or set `"provider": "claude-code"`. Translations
then go through the `claude` CLI, logged in with your subscription, so no API key or credits are
needed. You need Claude Code installed and logged in (run `claude` once).

One `claude -p` session stays open and gets one sentence per turn, about 1-2 s each with Haiku.
It restarts every 40 sentences to keep the history short. This uses your plan's usage limits:
a busy hour of speech is hundreds of requests and can run you into the cap, which also locks you
out of claude.ai and Claude Code until it resets. Haiku uses the least.

### Using Amazon Bedrock instead of an Anthropic API key

```json
{
  "provider": "bedrock",
  "awsRegion": "us-east-1",
  "awsProfile": "",
  "bedrockApiKey": "",
  "model": "claude-opus-5-5"
}
```

Credentials come from the normal AWS chain (`aws configure`, `aws sso login`, `AWS_*` env
vars), from a named `awsProfile`, or from a Bedrock API key (`bedrockApiKey` or the
`AWS_BEARER_TOKEN_BEDROCK` env var). The model ID gets the `anthropic.` prefix automatically.
Enable the model under **Model access** in the Bedrock console for your region first.
Bedrock doesn't support server-side fallbacks, so on Opus a declined request is retried on
`claude-opus-4-8` by the SDK instead.

On the Claude API, Opus enables Claude's server-side refusal fallback (`fallbacks: "default"`). If a
request is declined, it gets retried on a fallback model instead of failing.

## Test

`npm test` runs the segmenter against a simulated caption stream.

## Lightweight .exe (Tauri)

`tauri/` is a ~6 MB native build of the same app (uses the Edge WebView2 that ships with
Windows 11). It supports Claude Code (Pro plan) and Claude API modes; Bedrock is Electron-only.
Settings live in `%APPDATA%\local.livecaption.translator\config.json`.

**Ready-made build:** `LiveCaptionTranslator.exe` in the repo root is a prebuilt copy. Download it
and run it on any Windows 11 PC, no install needed. For Pro-plan mode, Claude Code must be
installed and logged in on that PC (run `claude` once); otherwise use Claude API mode with a key.

Build (needs Rust + Visual Studio C++ Build Tools):

```powershell
cd tauri
npm install
npm run build   # -> src-tauri\target\release\live-caption-translator.exe
```

The exe is unsigned, so Windows Smart App Control blocks it on PCs where that is turned on.
