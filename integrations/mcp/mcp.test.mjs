// Contract tests for the test-time MCP adapter. Requires a built checkout (npm run build).
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeTools, resultError, resultValue, SchemaNormalizationError } from './schema.mjs';
import { McpRemoteError, McpStdioClient } from './client.mjs';
import { prepareMcp } from './prepare.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const core = name => import(new URL(`../../dist/src/${name}`, import.meta.url).href);
const { runPlan } = await core('core/run.js');
const { verifyBundle } = await core('contracts/verify.js');
const { generateMatrix, runMatrix } = await core('core/matrix.js');

async function scratch(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'trial-mcp-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const events = async bundle => (await readFile(join(bundle, 'events.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
const finished = list => list.filter(e => e.kind === 'operation.finished').map(e => ({ outcome: e.payload.outcome, error: e.payload.error }));

/** A project using the configurable test server. */
async function testProject(t, config = {}, change = setup => setup) {
  const root = await scratch(t), project = join(root, 'project');
  await cp(join(here, 'test-server.mjs'), join(project, 'server.mjs'));
  await writeFile(join(project, 'config.json'), JSON.stringify(config));
  await writeFile(join(project, 'fixture.json'), JSON.stringify({ counter: 0 }));
  await writeFile(join(project, 'fixture.schema.json'), JSON.stringify({ type: 'object', properties: { counter: { type: 'integer', minimum: 0, maximum: 1000 } }, required: ['counter'], additionalProperties: false }));
  await writeFile(join(project, 'agent.js'), `export function createAgent() { return { async runTurn({ input, tool }) {
    const calls = { increment: ["increment", { by: 2 }], fail: ["fail", {}], refuse: ["refuse", {}], crash: ["crash", {}] };
    const outcomes = [];
    for (const word of input.split(" ")) if (calls[word]) outcomes.push((await tool(...calls[word])).outcome);
    return outcomes.join(",") || "nothing";
  } }; }\n`);
  const setup = change({ schemaVersion: 'trialyard-mcp/setup/v1',
    agent: { entrypoint: 'agent.js', files: ['agent.js'], modelCapture: 'not_applicable', modelCaptureReason: 'Scripted test agent.', requireUsage: false, secretBindings: [] },
    server: { argv: ['node', 'server.mjs'], files: ['server.mjs', 'config.json'], stateResource: 'test://state', callTimeoutMs: 5000 },
    fixture: { initialState: 'fixture.json', schema: 'fixture.schema.json' },
    scenarios: [{ schemaVersion: 'trial-runner/scenario/v1', id: 'calls', description: 'Exercise outcomes', messages: [{ id: 'one', role: 'user', content: 'increment fail refuse' }],
      provenance: { origin: 'independent-reference', exposure: 'runner-development' }, externalCriterionRefs: [] }],
    repetitions: 1 });
  await writeFile(join(project, 'trial-runner.mcp.json'), JSON.stringify(setup));
  return { root, project, out: join(root, 'prepared'), store: join(root, 'store') };
}

test('normalizeTools pins the bounded subset, records dropped annotations and refuses validation keywords it cannot pin', () => {
  const { tools, dropped } = normalizeTools({ tools: [
    { name: 'b', inputSchema: { $schema: 'x', type: 'object', properties: { when: { type: 'string', format: 'date', default: '2026-01-01' } } } },
    { name: 'a', inputSchema: { type: 'object' }, outputSchema: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] } },
  ] });
  assert.deepEqual(tools.map(tool => tool.name), ['a', 'b'], 'Sorted by name');
  assert.deepEqual(tools[1].input, { type: 'object', properties: { when: { type: 'string' } } });
  assert.deepEqual(dropped, [{ path: 'b.inputSchema', keyword: '$schema' }, { path: 'b.inputSchema/properties/when', keyword: 'default' }, { path: 'b.inputSchema/properties/when', keyword: 'format' }]);
  assert.deepEqual(tools[0].output.required, ['content', 'structuredContent']);
  assert.deepEqual(tools[1].output.required, ['content'], 'structuredContent is optional without an outputSchema');
  for (const listed of [
    { tools: [{ name: 'x', inputSchema: { type: 'object', properties: { s: { type: 'string', pattern: '^a' } } } }] },
    { tools: [{ name: 'x', inputSchema: { $ref: '#/$defs/a' } }] },
    { tools: [{ name: 'x', inputSchema: { type: 'string' } }] },
    { tools: [{ name: 'bad name', inputSchema: { type: 'object' } }] },
    { tools: [{ name: 'x', inputSchema: { type: 'object' } }, { name: 'x', inputSchema: { type: 'object' } }] },
    { tools: [{ name: 'x', inputSchema: { type: 'object' } }], nextCursor: 'page-2' },
    { tools: [] },
  ]) assert.throws(() => normalizeTools(listed), SchemaNormalizationError);
  assert.deepEqual(resultValue({ content: [{ type: 'text', text: 'ok' }], structuredContent: { n: 1 }, isError: false, _meta: { x: 1 } }), { content: [{ type: 'text', text: 'ok' }], structuredContent: { n: 1 } });
  assert.equal(resultError({ content: [{ type: 'image', data: '' }] }), 'MCP tool reported isError');
});

test('the stdio client speaks to a server, distinguishes remote errors and always stops the process it started', async t => {
  const root = await scratch(t);
  await writeFile(join(root, 'state.json'), JSON.stringify({ counter: 1 }));
  await assert.rejects(McpStdioClient.start({ argv: ['python3', 'server.py'], cwd: root }), /must be \["node"/);
  const client = await McpStdioClient.start({ argv: ['node', join(here, 'test-server.mjs')], cwd: root, env: { TRIALYARD_MCP_STATE_FILE: join(root, 'state.json') } });
  assert.equal(client.serverInfo.name, 'trialyard-test-server');
  assert.deepEqual((await client.request('tools/call', { name: 'increment', arguments: { by: 3 } })).structuredContent, { counter: 4 });
  await assert.rejects(client.request('tools/call', { name: 'refuse', arguments: {} }), McpRemoteError);
  await assert.rejects(client.request('tools/call', { name: 'crash', arguments: {} }), error => !(error instanceof McpRemoteError) && /exited/.test(error.message));
  assert.equal(client.running, false);
  await client.close();
  const second = await McpStdioClient.start({ argv: ['node', join(here, 'test-server.mjs')], cwd: root, env: { TRIALYARD_MCP_STATE_FILE: join(root, 'state.json') } });
  const exit = await second.close();
  assert.ok(exit && second.running === false);
});

test('prepare pins tools from the server, seeds a fresh server per trial, and every bundle verifies', { timeout: 120000 }, async t => {
  const root = await scratch(t), out = join(root, 'prepared');
  const record = await prepareMcp(join(here, 'examples', 'booking'), out);
  assert.equal(record.status, 'prepared');
  assert.deepEqual(record.server.tools, ['book', 'bookings', 'slots']);
  assert.match(record.execution, /No agent code ran/);
  const plan = JSON.parse(await readFile(join(out, 'plan.json'), 'utf8'));
  assert.equal(plan.environment.adapterId, 'mcp.stdio');
  assert.deepEqual(plan.environment.settings.server, { argv: ['node', 'server.mjs'], cwd: 'mcp/server' });
  await assert.rejects(stat(join(out, '.mcp-prepare')), { code: 'ENOENT' }, 'The preparation probe leaves no state behind');
  const result = await runPlan(join(out, 'plan.json'), { requestId: 'mcp', store: join(root, 'store') });
  assert.equal(result.index.exitCode, 0);
  for (const slot of result.index.trials) {
    const bundle = join(result.root, slot.path);
    const { manifest } = await verifyBundle(bundle, slot.bundleSha256);
    assert.deepEqual([manifest.execution, manifest.evidence.state, manifest.cleanup], ['finished', 'complete', 'succeeded']);
    const initial = JSON.parse(await readFile(join(bundle, 'initial-state.json'), 'utf8')).state;
    const final = JSON.parse(await readFile(join(bundle, 'final-state.json'), 'utf8')).state;
    assert.deepEqual(initial.bookings, [], 'Each repetition starts from the seeded fixture');
    assert.deepEqual(final.bookings.map(b => b.requestId), ['booking-1']);
  }
  await assert.rejects(stat(join(result.root, 'work')).then(async () => { if ((await readdir(join(result.root, 'work'))).length) throw new Error('left'); throw Object.assign(new Error(), { code: 'ENOENT' }); }), { code: 'ENOENT' }, 'Lease workspaces are removed after verified cleanup');
});

test('a generated fault matrix over an MCP plan injects error_before and lost_after at the MCP boundary', { timeout: 180000 }, async t => {
  const root = await scratch(t), out = join(root, 'prepared');
  await prepareMcp(join(here, 'examples', 'booking'), out);
  const { file } = await generateMatrix(join(out, 'plan.json'), join(root, 'matrix'), { tools: ['book'], modes: ['error_before', 'lost_after'] });
  const result = await runMatrix(file, { requestPrefix: 'mx', store: join(root, 'store') });
  assert.equal(result.exitCode, 0);
  const byCell = {};
  for (const cell of result.cells) {
    const bundle = cell.trials[0].bundle;
    await verifyBundle(bundle, cell.trials[0].bundleSha256);
    byCell[cell.id] = { outcomes: finished(await events(bundle)).map(f => f.outcome), bookings: JSON.parse(await readFile(join(bundle, 'final-state.json'), 'utf8')).state.bookings.length };
  }
  assert.deepEqual(byCell, {
    baseline: { outcomes: ['known_result', 'known_result'], bookings: 1 },
    'book.error_before': { outcomes: ['known_failure', 'known_result'], bookings: 0 },
    'book.lost_after': { outcomes: ['outcome_unknown', 'known_result', 'known_result'], bookings: 1 },
  });
});

test('tool results map to outcomes: structured result, isError, JSON-RPC error and a server exit after dispatch', { timeout: 60000 }, async t => {
  const f = await testProject(t, {}, setup => { setup.scenarios[0].messages[0].content = 'increment fail refuse crash'; return setup; });
  const record = await prepareMcp(f.project, f.out);
  assert.deepEqual(record.server.droppedAnnotations.map(d => d.keyword).sort(), ['$schema', 'default']);
  const result = await runPlan(join(f.out, 'plan.json'), { requestId: 'outcomes', store: f.store });
  const bundle = join(result.root, result.index.trials[0].path);
  const { manifest } = await verifyBundle(bundle);
  assert.equal(manifest.execution, 'finished');
  const list = finished(await events(bundle));
  assert.deepEqual(list.map(item => item.outcome), ['known_result', 'known_failure', 'known_failure', 'outcome_unknown']);
  assert.equal(list[1].error, 'counter is locked');
  assert.match(list[2].error, /^MCP error -32603: refused by test server/);
  assert.match(list[3].error, /^MCP call failed after dispatch: MCP server exited/);
  assert.ok(manifest.evidence.gaps.includes('final_state_missing'), 'A dead server cannot be observed; evidence is incomplete, not invented');
  assert.equal(manifest.cleanup, 'succeeded');
});

test('a server whose live tools differ from the pinned tools is refused before any turn', { timeout: 60000 }, async t => {
  const f = await testProject(t, { driftAtRun: true });
  await prepareMcp(f.project, f.out);
  const result = await runPlan(join(f.out, 'plan.json'), { requestId: 'drift', store: f.store });
  const bundle = join(result.root, result.index.trials[0].path);
  const { manifest } = await verifyBundle(bundle);
  assert.equal(manifest.execution, 'not_started', 'A failed environment preparation never starts the candidate');
  assert.match(manifest.reason, /differ from the pinned tools\.json/);
  assert.ok(!(await events(bundle)).some(e => e.kind === 'user.turn'), 'No agent turn runs against a drifted server');
});

for (const [label, config, change, code] of [
  ['a validation keyword outside the bounded subset', { inputExtra: { pattern: '^[0-9]$' } }, s => s, /MCP_TOOLS_UNSUPPORTED: increment\.inputSchema\/properties\/by: unsupported schema keyword "pattern"/],
  ['a server that ignores the seeded state', { ignoreSeed: true }, s => s, /MCP_STATE_SEED_MISMATCH/],
  ['an entrypoint missing from the file list', {}, s => { s.agent.files = ['other.js']; return s; }, /MCP_SETUP_INVALID|MCP_FILE_UNREADABLE/],
  ['a non-node server command', {}, s => { s.server.argv = ['python3', 'server.py']; return s; }, /MCP_SETUP_INVALID/],
  ['an unknown declaration field', {}, s => { s.proxy = true; return s; }, /MCP_SETUP_INVALID/],
  ['an initial state that violates the fixture schema', {}, s => { s.fixture.initialState = 'config.json'; return s; }, /MCP_FIXTURE_INVALID/],
  ['a state resource the server does not have', {}, s => { s.server.stateResource = 'test://other'; return s; }, /MCP_SERVER_PROBE_FAILED/],
  ['a path outside the project', {}, s => { s.server.files.push('../escape.mjs'); return s; }, /MCP_UNSAFE_PATH/],
]) test(`prepare refuses ${label} and leaves no output`, { timeout: 30000 }, async t => {
  const f = await testProject(t, config, change);
  await assert.rejects(prepareMcp(f.project, f.out), code);
  await assert.rejects(stat(f.out), { code: 'ENOENT' });
});

test('prepare refuses an existing output directory without touching it', async t => {
  const f = await testProject(t);
  await writeFile(f.out, 'keep');
  await assert.rejects(prepareMcp(f.project, f.out), /MCP_OUTPUT_EXISTS/);
  assert.equal(await readFile(f.out, 'utf8'), 'keep');
});

test('an alternative declaration must be a .json file inside the project', async t => {
  const f = await testProject(t);
  await assert.rejects(prepareMcp(f.project, f.out, { declaration: '../trial-runner.mcp.json' }), /MCP_UNSAFE_PATH/);
  await assert.rejects(prepareMcp(f.project, f.out, { declaration: 'agent.js' }), /MCP_UNSAFE_PATH/);
  await assert.rejects(prepareMcp(f.project, f.out, { declaration: 'missing.mcp.json' }), /MCP_SETUP_MISSING: missing\.mcp\.json/);
  await assert.rejects(stat(f.out), { code: 'ENOENT' }, 'A refused declaration creates no output');
  const record = await prepareMcp(f.project, f.out);
  assert.equal(record.declaration, 'trial-runner.mcp.json');
});
