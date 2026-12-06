#!/usr/bin/env node
// Prepare a runnable Trialyard plan that routes a Node function agent's tool calls to a test-time
// MCP stdio server. Usage: node integrations/mcp/prepare.mjs <project-directory> --out <new-directory> [--declaration <file>]
//
// The project directory holds trial-runner.mcp.json (or the --declaration file; trialyard-mcp/setup/v1), the agent files,
// the server files and the fixture. Preparation EXECUTES the declared server once, to list its tools
// and read its seeded state: that is operator-trusted local execution, not a sandbox. No agent code runs.
// Requires a built checkout (npm run build): core templates and validators are reused from dist/.
import { readFile, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { createRequire } from 'node:module';
import { McpStdioClient } from './client.mjs';
import { normalizeTools } from './schema.mjs';

const integration = dirname(fileURLToPath(import.meta.url));
const load = async name => {
  try { return await import(new URL(`../../dist/src/${name}`, import.meta.url).href); }
  catch (error) { throw new Error(`MCP_CORE_NOT_BUILT: run npm run build in the Trialyard checkout first (${error.code ?? error.message})`); }
};
const { templateFiles } = await load('discovery/inspect.js');
const { readPublic, repositoryRoot, record, publicPath, FILE_LIMIT, TOTAL_LIMIT } = await load('discovery/safe.js');
const { contract, dataValidator } = await load('contracts/validate.js');
const { parseJson } = await load('contracts/strict-json.js');
const { hash, jsonBytes, writeAtomic } = await load('core/files.js');
const { resolvePlan } = await load('core/plan.js');
const { validateSecretBindings } = await load('core/privacy.js');
const Ajv2020 = createRequire(import.meta.url)('ajv/dist/2020.js').default;

export class McpPreparationError extends Error {
  constructor(code, detail) { super(`${code}${detail ? `: ${detail}` : ''}`); this.name = 'McpPreparationError'; this.code = code; }
}
const fail = (code, detail) => { throw new McpPreparationError(code, detail); };
const setupValidator = new Ajv2020({ strict: true, strictTuples: false, allErrors: false }).compile(JSON.parse(await readFile(join(integration, 'setup.schema.json'), 'utf8')));
const STATE_FILE_VARIABLE = 'TRIALYARD_MCP_STATE_FILE';

export const DEFAULT_DECLARATION = 'trial-runner.mcp.json';

/** Read, check and normalize a trialyard-mcp/setup/v1 declaration and every file it names. */
export async function readDeclaration(root, declaration = DEFAULT_DECLARATION) {
  if (typeof declaration !== 'string' || !declaration.endsWith('.json')) fail('MCP_UNSAFE_PATH', 'the declaration must be a .json file inside the project');
  try { publicPath(declaration); } catch { fail('MCP_UNSAFE_PATH', JSON.stringify(declaration)); }
  const declarationBytes = await readPublic(root, declaration).catch(() => fail('MCP_SETUP_MISSING', `${declaration} is missing or unsafe`));
  let setup;
  try { setup = parseJson(declarationBytes); } catch { fail('MCP_SETUP_INVALID', `${declaration} is not strict JSON`); }
  if (!setupValidator(setup)) fail('MCP_SETUP_INVALID', `${setupValidator.errors[0].instancePath || '/'} ${setupValidator.errors[0].message}`);
  const scenarios = setup.scenarios.map((scenario, i) => { try { return contract('scenario', scenario); } catch { return fail('MCP_SETUP_INVALID', `/scenarios/${i} is not a trial-runner/scenario/v1`); } });
  if (new Set(scenarios.map(s => s.id)).size !== scenarios.length) fail('MCP_SETUP_INVALID', 'scenario IDs must be unique');
  if (setup.limits !== undefined) { try { contract('limits', setup.limits); } catch { fail('MCP_SETUP_INVALID', '/limits is not a valid limits object'); } }
  try { validateSecretBindings(setup.agent.secretBindings.map(name => ({ name, recipient: 'agent' }))); } catch (error) { fail('MCP_SETUP_INVALID', error.message); }
  if (!setup.agent.files.includes(setup.agent.entrypoint)) fail('MCP_SETUP_INVALID', 'agent.entrypoint must be listed in agent.files');
  if (!setup.server.files.includes(setup.server.argv[1])) fail('MCP_SETUP_INVALID', 'server.argv[1] must be listed in server.files');
  const names = [...setup.agent.files, ...setup.server.files, setup.fixture.initialState, setup.fixture.schema];
  for (const name of names) { try { publicPath(name); } catch { fail('MCP_UNSAFE_PATH', JSON.stringify(name)); } }
  const read = new Map();
  let total = 0;
  for (const name of new Set(names)) {
    const bytes = await readPublic(root, name, FILE_LIMIT).catch(() => fail('MCP_FILE_UNREADABLE', `${name} is missing, linked or too large`));
    total += bytes.length; if (total > TOTAL_LIMIT) fail('MCP_BYTE_LIMIT');
    read.set(name, bytes);
  }
  let fixture, fixtureSchema;
  try { fixture = parseJson(read.get(setup.fixture.initialState)); fixtureSchema = parseJson(read.get(setup.fixture.schema)); } catch { fail('MCP_FIXTURE_INVALID', 'fixture files must be strict JSON'); }
  let validateFixture;
  try { validateFixture = dataValidator(fixtureSchema); } catch (error) { fail('MCP_FIXTURE_INVALID', error.message); }
  if (!validateFixture(fixture)) fail('MCP_FIXTURE_INVALID', 'initial state violates the declared fixture schema');
  return { setup, scenarios, declarationBytes, read, fixture };
}

/** Prepare into a NEW directory. Returns the preparation record; the directory is removed on any failure. */
export async function prepareMcp(project, output, { declaration = DEFAULT_DECLARATION } = {}) {
  const root = await repositoryRoot(project).catch(() => fail('MCP_UNSAFE_PROJECT'));
  const destination = resolve(output);
  if (await stat(destination).then(() => true, () => false)) fail('MCP_OUTPUT_EXISTS', 'output must be a new directory');
  const { setup, scenarios, declarationBytes, read, fixture } = await readDeclaration(root, declaration);
  const template = await templateFiles();
  const files = new Map();
  for (const name of ['package.json', 'src/sdk/peer.js', 'src/sdk/models.js', 'candidate/trial-adapter.js']) files.set(name, template.files.get(name));
  for (const name of setup.agent.files) files.set(`candidate/${name}`, read.get(name));
  files.set('candidate/package.json', jsonBytes({ private: true, type: 'module' }));
  for (const [from, to] of [['environment.mjs', 'mcp/environment.js'], ['client.mjs', 'mcp/client.js'], ['schema.mjs', 'mcp/schema.js']]) files.set(to, await readFile(join(integration, from)));
  for (const name of setup.server.files) files.set(`mcp/server/${name}`, read.get(name));
  files.set('fixture.json', read.get(setup.fixture.initialState));
  files.set('fixture.schema.json', read.get(setup.fixture.schema));

  let created = false;
  try {
    await import('node:fs/promises').then(fs => fs.mkdir(dirname(destination), { recursive: true }).then(() => fs.mkdir(destination, { mode: 0o700 })));
    created = true;
    for (const [name, bytes] of files) await writeAtomic(join(destination, name), bytes);

    // Start the declared server once against a private copy of the fixture: list tools, read the seeded state.
    const probeDir = join(destination, '.mcp-prepare');
    await writeAtomic(join(probeDir, 'state.json'), Buffer.from(JSON.stringify(fixture)));
    let listed, seeded, serverInfo;
    const client = await McpStdioClient.start({ argv: setup.server.argv, cwd: join(destination, 'mcp', 'server'), env: { [STATE_FILE_VARIABLE]: join(probeDir, 'state.json') }, timeoutMs: setup.server.callTimeoutMs })
      .catch(error => fail('MCP_SERVER_START_FAILED', error.message));
    try {
      serverInfo = client.serverInfo;
      listed = await client.request('tools/list', {}, setup.server.callTimeoutMs);
      const resource = await client.request('resources/read', { uri: setup.server.stateResource }, setup.server.callTimeoutMs);
      const content = resource?.contents?.find?.(item => item?.uri === setup.server.stateResource && typeof item.text === 'string');
      if (!content) fail('MCP_STATE_RESOURCE_INVALID', 'the state resource returned no text content');
      seeded = JSON.parse(content.text);
    } catch (error) { if (error instanceof McpPreparationError) throw error; fail('MCP_SERVER_PROBE_FAILED', error.message); }
    finally { await client.close(); }
    if (client.running) fail('MCP_SERVER_DID_NOT_EXIT');
    await rm(probeDir, { recursive: true, force: true });
    if (!isDeepStrictEqual(seeded, fixture)) fail('MCP_STATE_SEED_MISMATCH', 'the server state resource does not equal the declared initial state');
    let normalized;
    try { normalized = normalizeTools(listed); for (const tool of normalized.tools) { dataValidator(tool.input); dataValidator(tool.output); } }
    catch (error) { fail('MCP_TOOLS_UNSUPPORTED', error.message); }

    const plan = parseJson(template.files.get('plan.json'));
    const profile = parseJson(template.files.get('profile.json'));
    const settings = { server: { argv: setup.server.argv, cwd: 'mcp/server' }, stateResource: setup.server.stateResource, callTimeoutMs: setup.server.callTimeoutMs };
    plan.id = 'prepared-mcp';
    plan.agent = { adapterId: 'template.node-function', adapterVersion: '1.0.0', argv: ['node', 'trial-adapter.js'], cwd: 'candidate', artifactManifest: 'agent-artifact.json',
      capabilities: ['scripted-turns', 'routed-tools', 'conversation-events', ...(setup.agent.modelCapture === 'not_applicable' ? [] : [`model-${setup.agent.modelCapture}`])], settingsSchema: 'agent-settings.schema.json', settings: { entrypoint: setup.agent.entrypoint } };
    plan.environment = { adapterId: 'mcp.stdio', adapterVersion: '0.1.0', argv: ['node', 'mcp/environment.js'], cwd: '.', artifactManifest: 'environment-artifact.json',
      capabilities: ['fresh-lease', 'state-snapshot', 'routed-tools', 'verified-cleanup'], settingsSchema: 'environment-settings.schema.json', settings,
      initialState: 'fixture.json', fixtureSchema: 'fixture.schema.json', toolSchemas: 'tools.json', clock: { mode: 'real', instant: null }, faultPlan: [] };
    plan.scenarios = scenarios.map((scenario, i) => { files.set(`scenario-${i + 1}.json`, jsonBytes(scenario)); return { path: `scenario-${i + 1}.json` }; });
    plan.repetitions = setup.repetitions;
    if (setup.limits) plan.limits = setup.limits;
    plan.secretBindings = setup.agent.secretBindings.map(name => ({ name, recipient: 'agent' }));
    profile.id = 'prepared-mcp-evidence';
    profile.captureBoundary = 'Candidate-declared Node function; runner-routed tools forwarded to a test-time MCP stdio server started fresh for each trial; state observed through the server\'s declared state resource';
    profile.modelCapture = setup.agent.modelCapture;
    profile.modelCaptureReason = setup.agent.modelCaptureReason;
    if (setup.agent.requireUsage) profile.required.modelUsage = true;
    const constSchema = value => ({ type: 'object', properties: Object.fromEntries(Object.entries(value).map(([key, v]) => [key, { const: v }])), required: Object.keys(value), additionalProperties: false });
    files.set('tools.json', jsonBytes(normalized.tools));
    files.set('agent-settings.schema.json', jsonBytes(constSchema(plan.agent.settings)));
    files.set('environment-settings.schema.json', jsonBytes(constSchema(settings)));
    files.set('plan.json', jsonBytes(contract('plan', plan)));
    files.set('profile.json', jsonBytes(contract('profile', profile)));
    const artifact = names => jsonBytes({ schemaVersion: 'trial-runner/artifact/v1', files: names.sort().map(name => record(name, files.get(name))) });
    files.set('agent-artifact.json', artifact([...files.keys()].filter(name => name.startsWith('candidate/') || name.startsWith('src/sdk/') || name === 'package.json')));
    files.set('environment-artifact.json', artifact([...files.keys()].filter(name => name.startsWith('mcp/') || name === 'src/sdk/peer.js' || name === 'package.json')));
    files.set('GETTING_STARTED.md', Buffer.from(`# Prepared MCP trial\n\nRun from this directory with your installed Trialyard command:\n\n- trial validate plan.json\n- trial run plan.json --request first-trial --store .trial-runs\n- trial show --request first-trial --store .trial-runs --format text\n- trial matrix plan.json --out fault-matrix --tools <tool> --modes error_before,lost_after, then trial run-matrix fault-matrix/matrix.json --request first-matrix --store .trial-runs\n\nEach trial starts a fresh MCP server under mcp/server/ seeded from fixture.json through ${STATE_FILE_VARIABLE}, forwards routed tool calls to it, observes state through ${setup.server.stateResource} and stops it at cleanup. tools.json pins the tools the server listed during preparation; a server that later lists different tools is refused.\n\nThis is test-time execution of operator-trusted local code. It is not a sandbox and not a serving proxy. Evidence completeness is not a quality verdict.\n`));
    for (const name of ['tools.json', 'agent-settings.schema.json', 'environment-settings.schema.json', 'plan.json', 'profile.json', 'agent-artifact.json', 'environment-artifact.json', 'GETTING_STARTED.md', ...plan.scenarios.map(s => s.path)])
      await writeAtomic(join(destination, name), files.get(name));
    const resolved = await resolvePlan(join(destination, 'plan.json'));
    const result = { schemaVersion: 'trialyard-mcp/preparation/v1', status: 'prepared', declaration, declarationSha256: hash(declarationBytes),
      sources: [...read].map(([name, bytes]) => record(name, bytes)).sort((a, b) => a.path < b.path ? -1 : 1),
      server: { argv: setup.server.argv, stateResource: setup.server.stateResource, serverInfo: serverInfo ?? null, toolsListSha256: hash(jsonBytes(listed)), tools: normalized.tools.map(tool => tool.name), droppedAnnotations: normalized.dropped },
      plan: { path: 'plan.json', inputSha256: resolved.inputSha256 },
      execution: 'The declared MCP server ran once to list tools and read its seeded state. No agent code ran.',
      trust: 'Operator-trusted local processes. Not a sandbox, not a serving proxy, and no authenticity claim.',
      outputs: [...files].map(([name, bytes]) => record(name, bytes)).sort((a, b) => a.path < b.path ? -1 : 1) };
    await writeAtomic(join(destination, 'mcp-preparation.json'), jsonBytes(result));
    return result;
  } catch (error) {
    if (created) await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [project, flag, output, declarationFlag, declaration] = process.argv.slice(2);
  const withDeclaration = process.argv.length === 7 && declarationFlag === '--declaration' && Boolean(declaration);
  if (!project || flag !== '--out' || !output || !(process.argv.length === 5 || withDeclaration)) {
    process.stderr.write('Usage: node integrations/mcp/prepare.mjs <project-directory> --out <new-directory> [--declaration <file>]\n');
    process.exit(1);
  }
  try { process.stdout.write(JSON.stringify(await prepareMcp(project, output, withDeclaration ? { declaration } : {}), null, 2) + '\n'); }
  catch (error) { process.stderr.write(`${error instanceof McpPreparationError ? error.message : `MCP_PREPARATION_FAILED: ${error.message}`}\n`); process.exit(2); }
}
