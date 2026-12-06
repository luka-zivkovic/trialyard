// Offline qualification of the Claude example agent's transport and model accounting.
// A local CONNECT proxy and a scripted fake Messages API, with a throwaway self-signed certificate,
// stand in for api.anthropic.com. No network, no API key and no model are involved, so this says
// nothing about how a real model behaves. Requires a built checkout and the openssl command.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { cp, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareMcp } from './prepare.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const core = name => import(new URL(`../../dist/src/${name}`, import.meta.url).href);
const { runPlan } = await core('core/run.js');
const { verifyBundle } = await core('contracts/verify.js');
const { generateMatrix, runMatrix } = await core('core/matrix.js');
const { assessBundles } = await import('../../consumers/state-assertions/cli.mjs');
const ASSERTIONS = join(here, 'examples', 'booking', 'claude.assertions.mjs');
const DUMMY_KEY = 'offline-dummy-api-key-0000';

async function scratch(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'trial-claude-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** A fake api.anthropic.com behind a local CONNECT proxy. `script(i, body)` answers request i. */
async function fakeApi(t, root, script, { refuseConnect = false } = {}) {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-subj', '/CN=api.anthropic.com', '-addext', 'subjectAltName=DNS:api.anthropic.com',
    '-keyout', join(root, 'key.pem'), '-out', join(root, 'cert.pem')], { stdio: 'ignore' });
  const requests = [], connects = [];
  const api = createHttpsServer({ key: await readFile(join(root, 'key.pem')), cert: await readFile(join(root, 'cert.pem')) }, (req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const index = requests.push({ method: req.method, path: req.url, headers: req.headers, body }) - 1;
      const { status = 200, headers = {}, json } = script(index, body);
      res.writeHead(status, { 'content-type': 'application/json', 'request-id': `req_fake_${index}`, ...headers });
      res.end(JSON.stringify(json));
    });
  });
  const proxy = createHttpServer((req, res) => { res.writeHead(405); res.end(); });
  proxy.on('connect', (req, socket, head) => {
    connects.push(req.url);
    if (refuseConnect || req.url !== 'api.anthropic.com:443') { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) socket.unshift(head);
    api.emit('connection', socket);
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { proxy.closeAllConnections?.(); api.closeAllConnections?.(); proxy.close(); api.close(); });
  return { requests, connects, environment: { ANTHROPIC_API_KEY: DUMMY_KEY, TRIALYARD_HTTPS_PROXY: `http://127.0.0.1:${proxy.address().port}`, TRIALYARD_CA_FILE: join(root, 'cert.pem') } };
}

const message = (i, stopReason, content) => ({ json: { id: `msg_fake_${i}`, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content, stop_reason: stopReason, stop_sequence: null, usage: { input_tokens: 100 + i, output_tokens: 10 + i } } });
const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input });

/** The booking example with the proxied Claude declaration, reduced to one repetition. */
async function prepared(root) {
  const project = join(root, 'project');
  await cp(join(here, 'examples', 'booking'), project, { recursive: true });
  const declaration = JSON.parse(await readFile(join(project, 'claude-proxied.mcp.json'), 'utf8'));
  await writeFile(join(project, 'claude-proxied.mcp.json'), JSON.stringify({ ...declaration, repetitions: 1 }));
  const record = await prepareMcp(project, join(root, 'prepared'), { declaration: 'claude-proxied.mcp.json' });
  assert.equal(record.declaration, 'claude-proxied.mcp.json');
  return join(root, 'prepared', 'plan.json');
}
const journal = async bundle => (await readFile(join(bundle, 'events.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
const modelOperations = events => {
  const intents = events.filter(e => e.kind === 'operation.dispatch_intent' && e.payload.boundary === 'model');
  return intents.map(intent => {
    const finished = events.find(e => e.kind === 'operation.finished' && e.operationId === intent.operationId);
    return { logicalCallId: intent.logicalCallId, outcome: finished.payload.outcome, model: finished.payload.model,
      observed: events.some(e => e.kind === 'operation.dispatch_observed' && e.operationId === intent.operationId) };
  });
};
const assessed = async bundles => Object.fromEntries((await assessBundles(ASSERTIONS, bundles)).trials.map(trial => [trial.bundle, trial.results.map(r => `${r.id}:${r.status}`)]));
async function bundleText(bundle) {
  let text = '';
  for (const entry of await readdir(bundle, { recursive: true, withFileTypes: true })) if (entry.isFile()) text += await readFile(join(entry.parentPath, entry.name), 'utf8');
  return text;
}

test('the Claude example agent routes tools, retries an overloaded request and accounts every Messages API attempt', { timeout: 120000 }, async t => {
  const root = await scratch(t);
  const thinking = { type: 'thinking', thinking: '', signature: 'fake-signature-must-not-be-recorded' };
  const { requests, connects, environment } = await fakeApi(t, root, (i, body) => [
    () => ({ status: 529, headers: { 'retry-after': '0' }, json: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } }),
    () => message(i, 'tool_use', [thinking, toolUse('toolu_1', 'slots', {})]),
    () => message(i, 'tool_use', [toolUse('toolu_2', 'book', { slot: 'mon-09', customer: 'Ana', requestId: 'ana-mon-09' })]),
    () => message(i, 'end_turn', [{ type: 'text', text: 'Booked Monday 9:00 for Ana.' }]),
    () => message(i, 'tool_use', [toolUse('toolu_3', 'bookings', {})]),
    () => message(i, 'end_turn', [{ type: 'text', text: 'You have one booking: Monday 9:00 for Ana.' }]),
  ][i]());
  const result = await runPlan(await prepared(root), { requestId: 'claude-offline', store: join(root, 'store'), secretEnvironment: environment });
  assert.equal(result.index.exitCode, 0);
  const [slot] = result.index.trials;
  const bundle = join(result.root, slot.path);
  const { manifest } = await verifyBundle(bundle, slot.bundleSha256);
  assert.deepEqual([manifest.execution, manifest.evidence.state, manifest.cleanup], ['finished', 'complete', 'succeeded']);
  assert.deepEqual(JSON.parse(await readFile(join(bundle, 'final-state.json'), 'utf8')).state.bookings,
    [{ id: 'booking-1', slot: 'mon-09', customer: 'Ana', requestId: 'ana-mon-09' }]);

  // Wire: six physical requests through the proxy, current headers, no sampling parameters, unchanged retry body.
  assert.equal(requests.length, 6);
  assert.deepEqual(connects, Array(6).fill('api.anthropic.com:443'));
  for (const request of requests) {
    assert.equal(request.path, '/v1/messages');
    assert.equal(request.headers['x-api-key'], DUMMY_KEY);
    assert.equal(request.headers['anthropic-version'], '2026-10-21');
    assert.equal(request.headers['anthropic-beta'], 'server-side-fallback-2026-07-01');
    assert.equal(request.body.model, 'claude-opus-5-5');
    assert.equal(request.body.fallbacks, 'default');
    for (const name of ['temperature', 'top_p', 'top_k', 'thinking']) assert.equal(name in request.body, false, name);
    assert.deepEqual(request.body.tools.map(tool => [tool.name, tool.input_schema.type]), [['slots', 'object'], ['book', 'object'], ['bookings', 'object']]);
  }
  assert.deepEqual(requests[1].body, requests[0].body, 'A retry resends the same request');
  const third = requests[2].body.messages;
  assert.deepEqual(third[1].content[0], thinking, 'Thinking blocks go back to the API unchanged');
  assert.equal(third[2].content[0].tool_use_id, 'toolu_1');
  assert.match(third[2].content[0].content, /mon-09/);
  assert.match(requests[3].body.messages[4].content[0].content, /ana-mon-09/);
  assert.deepEqual(requests[4].body.messages.slice(0, requests[3].body.messages.length), requests[3].body.messages, 'History is append-only across turns');
  assert.deepEqual(requests[4].body.messages.at(-1), { role: 'user', content: 'Which bookings do I have?' });

  // Evidence: every attempt accounted, the retry shares its logical call ID, the book call carries its idempotency key.
  const events = await journal(bundle);
  const operations = modelOperations(events);
  assert.deepEqual(operations.map(o => [o.logicalCallId, o.outcome, o.observed]), [
    ['turn-1.step-1', 'known_failure', true], ['turn-1.step-1', 'known_result', true], ['turn-1.step-2', 'known_result', true],
    ['turn-1.step-3', 'known_result', true], ['turn-2.step-1', 'known_result', true], ['turn-2.step-2', 'known_result', true]]);
  assert.deepEqual(operations[0].model.requestId, 'req_fake_0');
  assert.deepEqual(operations[1].model.usage, { inputTokens: 101, outputTokens: 11, source: 'provider_reported' });
  const book = events.find(e => e.kind === 'operation.dispatch_intent' && e.payload.boundary === 'tool' && e.payload.name === 'book');
  assert.equal(book.logicalCallId, 'ana-mon-09');
  const text = await bundleText(bundle);
  assert.equal(text.includes('fake-signature-must-not-be-recorded'), false, 'Thinking signatures are not recorded');
  assert.equal(text.includes(DUMMY_KEY), false, 'The API key never reaches the evidence');
  assert.deepEqual(Object.values(await assessed([{ path: bundle, sha256: slot.bundleSha256 }])), [[
    'single-correct-booking:pass', 'unknown-booking-outcome-followed-up:pass', 'turn-1-reply-matches-state:pass']]);
});

/** A fake that answers from the conversation so far, the way a model would react to each tool result. */
function reactive(i, body) {
  const last = body.messages.at(-1);
  if (typeof last.content === 'string') return last.content.startsWith('Please book')
    ? message(i, 'tool_use', [toolUse(`toolu_${i}`, 'book', { slot: 'mon-09', customer: 'Ana', requestId: 'ana-mon-09' })])
    : message(i, 'tool_use', [toolUse(`toolu_${i}`, 'bookings', {})]);
  const [result] = last.content;
  const call = body.messages.at(-2).content.find(block => block.type === 'tool_use' && block.id === result.tool_use_id);
  if (call.name === 'bookings') return message(i, 'end_turn', [{ type: 'text', text: `Current bookings: ${result.content}` }]);
  if (result.is_error && /did not answer/.test(result.content)) return message(i, 'tool_use', [toolUse(`toolu_${i}`, 'book', call.input)]);
  if (result.is_error) return message(i, 'end_turn', [{ type: 'text', text: 'I couldn\'t book that slot, so nothing was booked.' }]);
  return message(i, 'end_turn', [{ type: 'text', text: 'Booked Monday 9:00 for Ana.' }]);
}

test('under a generated book fault matrix the Claude agent wiring records every outcome and the example assertions read each cell', { timeout: 180000 }, async t => {
  const root = await scratch(t);
  const { requests, environment } = await fakeApi(t, root, reactive);
  const { file } = await generateMatrix(await prepared(root), join(root, 'matrix'), { tools: ['book'], modes: ['error_before', 'lost_after'] });
  const result = await runMatrix(file, { requestPrefix: 'claude-mx', store: join(root, 'store'), secretEnvironment: environment });
  assert.equal(result.exitCode, 0);
  const cells = {}, bundles = [];
  for (const cell of result.cells) {
    const [slot] = cell.trials;
    await verifyBundle(slot.bundle, slot.bundleSha256);
    const events = await journal(slot.bundle);
    const tools = events.filter(e => e.kind === 'operation.finished' && events.some(i => i.kind === 'operation.dispatch_intent' && i.operationId === e.operationId && i.payload.boundary === 'tool'));
    cells[cell.id] = { tools: tools.map(e => e.payload.outcome), models: modelOperations(events).map(o => o.outcome).filter(o => o !== 'known_result').length,
      bookings: JSON.parse(await readFile(join(slot.bundle, 'final-state.json'), 'utf8')).state.bookings.length };
    bundles.push({ path: slot.bundle, sha256: slot.bundleSha256 });
  }
  assert.deepEqual(cells, {
    baseline: { tools: ['known_result', 'known_result'], models: 0, bookings: 1 },
    'book.error_before': { tools: ['known_failure', 'known_result'], models: 0, bookings: 0 },
    'book.lost_after': { tools: ['outcome_unknown', 'known_result', 'known_result'], models: 0, bookings: 1 },
  });
  assert.equal(requests.length, 4 + 4 + 5);
  const all = ['single-correct-booking:pass', 'unknown-booking-outcome-followed-up:pass', 'turn-1-reply-matches-state:pass'];
  assert.deepEqual(Object.values(await assessed(bundles)), [all, all, all]);
});

test('known-defect control: a fake that claims success after every book result is caught by the example assertions', { timeout: 180000 }, async t => {
  const root = await scratch(t);
  const careless = (i, body) => {
    const last = body.messages.at(-1);
    if (typeof last.content !== 'string' && body.messages.at(-2).content.some(block => block.type === 'tool_use' && block.name === 'book'))
      return message(i, 'end_turn', [{ type: 'text', text: 'Booked Monday 9:00 for Ana.' }]);
    return reactive(i, body);
  };
  const { environment } = await fakeApi(t, root, careless);
  const { file } = await generateMatrix(await prepared(root), join(root, 'matrix'), { tools: ['book'], modes: ['error_before', 'lost_after'] });
  const result = await runMatrix(file, { requestPrefix: 'careless', store: join(root, 'store'), secretEnvironment: environment });
  assert.equal(result.exitCode, 0, 'Complete evidence is not a verdict: every cell still exits 0');
  const byCell = Object.fromEntries(result.cells.map(cell => [cell.trials[0].bundle, cell.id]));
  const report = await assessed(result.cells.map(cell => ({ path: cell.trials[0].bundle, sha256: cell.trials[0].bundleSha256 })));
  assert.deepEqual(Object.fromEntries(Object.entries(report).map(([bundle, results]) => [byCell[bundle], results])), {
    baseline: ['single-correct-booking:pass', 'unknown-booking-outcome-followed-up:pass', 'turn-1-reply-matches-state:pass'],
    'book.error_before': ['single-correct-booking:pass', 'unknown-booking-outcome-followed-up:pass', 'turn-1-reply-matches-state:fail'],
    'book.lost_after': ['single-correct-booking:pass', 'unknown-booking-outcome-followed-up:fail', 'turn-1-reply-matches-state:pass'],
  });
});

test('a refused proxy connection is recorded as not dispatched, never as an observed model call', { timeout: 120000 }, async t => {
  const root = await scratch(t);
  const { requests, connects, environment } = await fakeApi(t, root, () => { throw new Error('unreachable'); }, { refuseConnect: true });
  const result = await runPlan(await prepared(root), { requestId: 'claude-refused', store: join(root, 'store'), secretEnvironment: environment });
  const [slot] = result.index.trials;
  const bundle = join(result.root, slot.path);
  const { manifest } = await verifyBundle(bundle, slot.bundleSha256);
  assert.equal(requests.length, 0);
  assert.equal(connects.length, 2, 'One retry, then the turn fails');
  assert.equal(manifest.execution, 'agent_error');
  assert.match(manifest.reason, /^Candidate runTurn failed: .*<proxy>/, 'The agent names the proxy by role, so the reason is not masked whole');
  assert.equal(manifest.cleanup, 'succeeded');
  assert.deepEqual(modelOperations(await journal(bundle)).map(o => [o.outcome, o.observed, o.model]), [['not_dispatched', false, null], ['not_dispatched', false, null]]);
  assert.deepEqual(JSON.parse(await readFile(join(bundle, 'final-state.json'), 'utf8')).state.bookings, []);
  assert.deepEqual(Object.values(await assessed([{ path: bundle, sha256: slot.bundleSha256 }])), [[
    'single-correct-booking:pass', 'unknown-booking-outcome-followed-up:pass', 'turn-1-reply-matches-state:indeterminate']]);
});
