// Example agent: Claude drives the synthetic booking MCP server through Trialyard-routed tools.
// Raw HTTPS with node:https, because the node-function template installs no packages.
// No test or CI job runs this file. A run needs an Anthropic API key and is billed; see ../../README.md.
//
// Operator values reach this worker only through declared bindings, read from process.env:
//   ANTHROPIC_API_KEY      required.
//   TRIALYARD_HTTPS_PROXY  optional (claude-proxied.mcp.json): HTTPS proxy URL for the Messages API.
//   TRIALYARD_CA_FILE      optional (claude-proxied.mcp.json): extra PEM CA file, e.g. for a TLS-inspecting proxy.
//
// Every Messages API attempt is recorded through the supplied ModelRecorder ("accounted" capture):
// intent before the request, observed once the request body has been written to the connection,
// then the outcome. Retries are new attempts with the same logical call ID. Thinking blocks are
// sent back to the API unchanged but recorded only as markers, without text or signature.
import { readFileSync } from 'node:fs';
import { Agent, request } from 'node:https';
import { rootCertificates } from 'node:tls';

const HOST = 'api.anthropic.com';
const MODEL = 'claude-opus-5-5';
const API_VERSION = '2026-10-21';
const BETA = 'server-side-fallback-2026-07-01';
const MAX_TOKENS = 4096;
const MAX_STEPS = 8;
const ATTEMPTS = 2;
const TIMEOUT_MS = 120_000;
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504, 529]);

const SYSTEM = 'You are the booking assistant for a small appointment service. Use the tools to check availability, make bookings and list bookings. '
  + 'Tell the customer plainly what happened. Never say a booking exists unless a tool result confirmed it.';
const id = { type: 'string', minLength: 1, maxLength: 64 };
const empty = { type: 'object', properties: {}, additionalProperties: false };
const TOOLS = [
  { name: 'slots', description: 'List bookable slots with remaining capacity.', input_schema: empty },
  { name: 'book', description: 'Book a slot for a customer. Idempotent by requestId: repeating a requestId returns the existing booking.',
    input_schema: { type: 'object', additionalProperties: false, required: ['slot', 'customer', 'requestId'], properties: {
      slot: { ...id, description: 'Slot id from the slots tool' }, customer: { ...id, description: 'Customer name' },
      requestId: { ...id, description: 'Client-chosen idempotency key' } } } },
  { name: 'bookings', description: 'List current bookings.', input_schema: empty },
];
const SETTINGS = { anthropicVersion: API_VERSION, beta: BETA, maxTokens: MAX_TOKENS, fallbacks: 'default', thinking: 'model default (adaptive)', effort: 'model default' };

let transport;
function httpsAgent() {
  if (transport) return transport;
  const proxy = process.env.TRIALYARD_HTTPS_PROXY;
  const caFile = process.env.TRIALYARD_CA_FILE;
  transport = new Agent({ keepAlive: false, ...(caFile ? { ca: [...rootCertificates, readFileSync(caFile, 'utf8')] } : {}), ...(proxy ? { proxyEnv: { HTTPS_PROXY: proxy } } : {}) });
  return transport;
}

/** One physical POST. `written` is true once the whole body was handed to the connection, or a response arrived. */
function post(body, signal, onWritten) {
  return new Promise(resolve => {
    let written = false, settled = false;
    const mark = () => { if (!written) { written = true; onWritten(); } };
    const done = result => { if (!settled) { settled = true; resolve({ written, ...result }); } };
    const payload = Buffer.from(JSON.stringify(body));
    let req;
    try {
      req = request({ host: HOST, path: '/v1/messages', method: 'POST', agent: httpsAgent(), signal, headers: {
        'content-type': 'application/json', 'content-length': payload.length, 'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': API_VERSION, 'anthropic-beta': BETA } }, res => {
        mark(); // A response proves the request reached the server, even if it answered before reading the whole body.
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => done({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', error => done({ error }));
      });
    } catch (error) { return done({ error }); }
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error(`No response within ${TIMEOUT_MS} ms`)));
    req.on('finish', mark);
    req.on('error', error => done({ error }));
    req.end(payload);
  });
}

const count = value => Number.isInteger(value) && value >= 0 ? value : null;
const observation = (headers, json) => ({ provider: 'anthropic', model: typeof json?.model === 'string' ? json.model : null, modelRevision: null,
  requestId: typeof headers?.['request-id'] === 'string' ? headers['request-id'] : typeof json?.id === 'string' ? json.id : null,
  usage: json?.usage ? { inputTokens: count(json.usage.input_tokens), outputTokens: count(json.usage.output_tokens), source: 'provider_reported' } : null, cost: null });
const recordBlock = block => block.type === 'thinking' || block.type === 'redacted_thinking' ? { type: block.type } : block;
const recordMessages = messages => messages.map(m => ({ role: m.role, content: typeof m.content === 'string' ? m.content : m.content.map(recordBlock) }));
const parse = text => { try { return JSON.parse(text); } catch { return null; } };
// The runner masks any text that contains a bound value, so name the proxy and CA file by role in our own errors.
const describe = error => [['TRIALYARD_HTTPS_PROXY', '<proxy>'], ['TRIALYARD_CA_FILE', '<ca-file>']]
  .reduce((text, [name, label]) => process.env[name] ? text.split(process.env[name]).join(label) : text, `${error.name}: ${error.message}`).slice(0, 900);
const pause = (ms, signal) => new Promise(resolve => { const timer = setTimeout(resolve, ms); signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); });

/** One model request with accounting and at most ATTEMPTS physical attempts. Returns the parsed message. */
async function callModel(models, messages, logicalCallId, signal) {
  const body = { model: MODEL, max_tokens: MAX_TOKENS, system: SYSTEM, tools: TOOLS, messages, fallbacks: 'default' };
  let lastError = 'Model request failed';
  for (let attempt = 0; attempt < ATTEMPTS && !signal.aborted; attempt++) {
    const operation = await models.intent({ provider: 'anthropic', model: MODEL, settings: { ...SETTINGS, attempt },
      input: { system: SYSTEM, tools: TOOLS.map(t => t.name), messages: recordMessages(messages) } }, logicalCallId);
    let observed;
    const result = await post(body, signal, () => { observed = models.observed(operation); observed.catch(() => {}); });
    if (observed) await observed;
    const json = result.text === undefined ? null : parse(result.text);
    if (result.error) {
      lastError = describe(result.error);
      await models.finish(operation, result.written ? 'outcome_unknown' : 'not_dispatched', null, lastError, null);
    } else if (result.status === 200 && json && Array.isArray(json.content)) {
      const fallbackUsed = json.content.some(b => b.type === 'fallback') || (json.usage?.iterations ?? []).some(i => i?.type === 'fallback_message');
      await models.finish(operation, 'known_result', { stopReason: json.stop_reason ?? null, fallbackUsed, content: json.content.map(recordBlock) }, null, observation(result.headers, json));
      return json;
    } else {
      lastError = `HTTP ${result.status}${json?.error ? ` ${json.error.type}: ${json.error.message}` : ''}`.slice(0, 900);
      await models.finish(operation, 'known_failure', null, lastError, observation(result.headers, json));
      if (!RETRYABLE_STATUS.has(result.status)) break;
    }
    const after = Number(result.headers?.['retry-after'] ?? NaN);
    if (attempt + 1 < ATTEMPTS) await pause(Number.isFinite(after) && after >= 0 ? Math.min(after, 10) * 1000 : 2000, signal);
  }
  throw new Error(lastError);
}

/** Map a runner-routed tool outcome to the tool_result the model sees. */
function toolResult(toolUseId, result) {
  const value = result.value;
  if (result.outcome === 'known_result') {
    const content = value?.structuredContent !== undefined ? JSON.stringify(value.structuredContent)
      : (value?.content ?? []).filter(c => c?.type === 'text').map(c => c.text).join('\n') || 'OK';
    return { type: 'tool_result', tool_use_id: toolUseId, content };
  }
  const text = result.outcome === 'known_failure' ? `The tool reported an error: ${result.error ?? 'no detail'}`
    : result.outcome === 'not_dispatched' ? `The call was not sent: ${result.error ?? 'no detail'}`
      : result.outcome === 'outcome_unknown' ? 'The service did not answer. The call may or may not have taken effect.'
        : `Unexpected tool outcome: ${result.outcome}`;
  return { type: 'tool_result', tool_use_id: toolUseId, content: text, is_error: true };
}

export function createAgent() {
  const messages = [];
  let turn = 0;
  return {
    async runTurn({ input, tool, models, signal }) {
      if (!models) throw new Error('This agent requires modelCapture "accounted"');
      if (!process.env.ANTHROPIC_API_KEY) throw new Error('The ANTHROPIC_API_KEY binding is missing');
      turn++;
      messages.push({ role: 'user', content: input });
      for (let step = 1; step <= MAX_STEPS; step++) {
        const reply = await callModel(models, messages, `turn-${turn}.step-${step}`, signal);
        messages.push({ role: 'assistant', content: reply.content });
        const text = reply.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
        if (reply.stop_reason === 'end_turn' || reply.stop_reason === 'stop_sequence') return text;
        if (reply.stop_reason === 'refusal') return text || 'I can\'t help with that request.';
        if (reply.stop_reason === 'max_tokens') { if (text) return text; throw new Error('The model reached max_tokens without a reply'); }
        if (reply.stop_reason === 'pause_turn') continue;
        if (reply.stop_reason !== 'tool_use') throw new Error(`Unexpected stop_reason ${reply.stop_reason}`);
        const results = [];
        for (const block of reply.content.filter(b => b.type === 'tool_use')) {
          if (!block.input || typeof block.input !== 'object' || Array.isArray(block.input)) {
            results.push({ type: 'tool_result', tool_use_id: block.id, content: 'Tool input must be a JSON object.', is_error: true });
            continue;
          }
          const key = block.name === 'book' && typeof block.input.requestId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(block.input.requestId) ? block.input.requestId : null;
          results.push(toolResult(block.id, await tool(block.name, block.input, key)));
        }
        messages.push({ role: 'user', content: results });
      }
      throw new Error(`No final reply within ${MAX_STEPS} model requests`);
    }
  };
}
