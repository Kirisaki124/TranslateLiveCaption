const Anthropic = require('@anthropic-ai/sdk');
const { betaRefusalFallbackMiddleware } = Anthropic;
const { ClaudeCodeTranslator } = require('./claude-code-translator');

// Models that accept the server-side refusal fallback parameter (Claude API).
const FALLBACK_MODELS = new Set([
  'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-fable-5-1',
]);

// Bedrock has no server-side fallbacks, so the SDK middleware retries a refused
// request on this model instead.
const BEDROCK_FALLBACK = {
  'claude-opus-5-5': 'claude-opus-4-8',
  'claude-opus-5': 'claude-opus-4-8',
  'claude-fable-5-2': 'claude-opus-4-8',
  'claude-fable-5-1': 'claude-opus-4-8',
  'claude-sonnet-5-5': 'claude-sonnet-5',
};

const bare = (model) => model.replace(/^anthropic\./, '');
const bedrockId = (model) => `anthropic.${bare(model)}`;

function systemPrompt(targetLanguage) {
  return [
    `You are a live subtitle translator. Translate the caption segment you are given into ${targetLanguage}.`,
    'The text comes from automatic speech recognition, so it can have misheard words, missing punctuation,',
    'or a sentence split across segments. Translate what the speaker most likely meant, keeping it natural',
    'and concise like a subtitle. The earlier lines are only there for context: do not translate or repeat them.',
    `If the segment is already in ${targetLanguage}, return it unchanged.`,
    'Reply with the translation only: no quotes, notes, or explanations.',
  ].join(' ');
}

class Translator {
  constructor(config) {
    this.setConfig(config);
  }

  setConfig(config) {
    this.config = config;
    if (config.provider === 'claude-code') {
      const prompt = systemPrompt(config.targetLanguage) +
        ' Each user message is a new segment; your earlier replies are context only.';
      if (this.claudeCode) this.claudeCode.setConfig(config, prompt);
      else this.claudeCode = new ClaudeCodeTranslator(config, prompt);
      return;
    }
    if (this.claudeCode) { this.claudeCode.stop(); this.claudeCode = null; }
    this.bedrock = config.provider === 'bedrock';
    if (this.bedrock) {
      const { AnthropicBedrockMantle } = require('@anthropic-ai/bedrock-sdk');
      const fallback = BEDROCK_FALLBACK[bare(config.model)];
      const opts = {
        middleware: fallback ? [betaRefusalFallbackMiddleware([{ model: bedrockId(fallback) }])] : [],
      };
      if (config.awsRegion) opts.awsRegion = config.awsRegion;
      if (config.awsProfile) opts.awsProfile = config.awsProfile;
      if (config.bedrockApiKey) opts.apiKey = config.bedrockApiKey;
      this.client = new AnthropicBedrockMantle(opts);
    } else {
      this.client = new Anthropic(config.apiKey ? { apiKey: config.apiKey } : {});
    }
  }

  // Streams the translation of `segment`, calling onDelta with each text chunk.
  async translate(segment, context, onDelta) {
    if (this.claudeCode) return this.claudeCode.translate(segment, context, onDelta);
    const { targetLanguage, effort } = this.config;
    const model = this.bedrock ? bedrockId(this.config.model) : bare(this.config.model);
    const contextBlock = context.length
      ? `<earlier_lines>\n${context.join('\n')}\n</earlier_lines>\n\n`
      : '';

    const params = {
      model,
      max_tokens: 4096,
      system: systemPrompt(targetLanguage),
      messages: [{ role: 'user', content: `${contextBlock}<segment>\n${segment}\n</segment>` }],
    };
    if (effort) params.output_config = { effort };
    if (!this.bedrock && FALLBACK_MODELS.has(model)) {
      params.betas = ['server-side-fallback-2026-07-01'];
      params.fallbacks = 'default';
    }

    const stream = this.client.beta.messages.stream(params);
    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        onDelta(event.delta.text);
      }
    }
    const message = await stream.finalMessage();
    if (message.stop_reason === 'refusal') {
      throw new Error('Claude declined to translate this segment');
    }
    return message;
  }
}

function describeError(err, config = {}) {
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return config.provider === 'bedrock'
      ? 'Bedrock auth failed: check AWS credentials/profile, region, and model access in the Bedrock console'
      : 'API key missing or invalid: set ANTHROPIC_API_KEY or "apiKey" in config.json';
  }
  if (err instanceof Anthropic.RateLimitError) return 'Rate limited by the API, retrying on the next line';
  if (err instanceof Anthropic.NotFoundError) return 'Model not found: check "model" in config.json';
  if (err instanceof Anthropic.APIConnectionError) {
    return /credential/i.test(err.message)
      ? 'No AWS credentials found: run "aws configure" / "aws sso login", or set awsProfile or bedrockApiKey in config.json'
      : 'Cannot reach the Claude API (network?)';
  }
  if (err instanceof Anthropic.APIError) {
    return `API error ${err.status ?? ''}: ${err.error?.error?.message || err.message}`;
  }
  return err.message || String(err);
}

Translator.prototype.stop = function () { if (this.claudeCode) this.claudeCode.stop(); };

module.exports = { Translator, describeError };
