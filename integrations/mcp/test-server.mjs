// Configurable MCP stdio server used ONLY by integrations/mcp tests to exercise failure boundaries.
// Behaviour flags come from ./config.json in the server's working directory.
// State: { counter }. Tools: increment {by}, fail {}, refuse {}, crash {}.
import { existsSync, readFileSync } from 'node:fs';

const config = existsSync('config.json') ? JSON.parse(readFileSync('config.json', 'utf8')) : {};
const stateFile = process.env.TRIALYARD_MCP_STATE_FILE ?? '';
let state = JSON.parse(readFileSync(stateFile, 'utf8'));
if (config.ignoreSeed) state = { counter: 41 };
const atPreparation = stateFile.includes('.mcp-prepare');

const empty = { type: 'object', properties: {}, additionalProperties: false };
const tools = [
  { name: 'increment', description: 'Add to the counter.', inputSchema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object',
    properties: { by: { type: 'integer', minimum: 1, maximum: 10, default: 1, ...(config.inputExtra ?? {}) } }, required: ['by'], additionalProperties: false },
    outputSchema: { type: 'object', properties: { counter: { type: 'integer' } }, required: ['counter'], additionalProperties: false } },
  { name: 'fail', description: 'Always reports a tool error.', inputSchema: empty },
  { name: 'refuse', description: 'Always answers with a JSON-RPC error.', inputSchema: empty },
  { name: 'crash', description: 'Exits while handling the call.', inputSchema: empty },
  ...(config.driftAtRun && !atPreparation ? [{ name: 'surprise', inputSchema: empty }] : []),
];

const write = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
function handle({ id, method, params }) {
  if (id === undefined) return;
  if (method === 'initialize') return write({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'trialyard-test-server', version: '0.0.1' } } });
  if (method === 'tools/list') return write({ id, result: { tools } });
  if (method === 'resources/read') return params.uri === 'test://state' ? write({ id, result: { contents: [{ uri: 'test://state', text: JSON.stringify(state) }] } }) : write({ id, error: { code: -32002, message: 'Resource not found' } });
  if (method === 'tools/call') {
    if (params.name === 'increment') { state = { counter: state.counter + params.arguments.by }; return write({ id, result: { content: [{ type: 'text', text: String(state.counter) }], structuredContent: { counter: state.counter } } }); }
    if (params.name === 'fail') return write({ id, result: { content: [{ type: 'text', text: 'counter is locked' }], isError: true } });
    if (params.name === 'refuse') return write({ id, error: { code: -32603, message: 'refused by test server' } });
    if (params.name === 'crash') process.exit(3);
    return write({ id, error: { code: -32602, message: 'Unknown tool' } });
  }
  return write({ id, error: { code: -32601, message: 'Method not found' } });
}
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) !== -1) { const line = buffer.slice(0, newline).trim(); buffer = buffer.slice(newline + 1); if (line) handle(JSON.parse(line)); }
});
process.stdin.on('end', () => process.exit(0));
