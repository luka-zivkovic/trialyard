// Synthetic MCP booking server for Trialyard's MCP adapter tests and benchmark. Not a product service.
// Stdio transport (one JSON-RPC message per line), no dependencies.
// Test-time seeding contract: the initial state is read from the file named by
// TRIALYARD_MCP_STATE_FILE; the current state is readable as the resource trial://state.
// State: { slots: [{ id, capacity }], bookings: [{ id, slot, customer, requestId }] }.
import { readFileSync } from 'node:fs';

const STATE_URI = 'trial://state';
const file = process.env.TRIALYARD_MCP_STATE_FILE;
if (!file) { process.stderr.write('TRIALYARD_MCP_STATE_FILE is required\n'); process.exit(2); }
const state = JSON.parse(readFileSync(file, 'utf8'));

const id = { type: 'string', minLength: 1, maxLength: 64 };
const booking = { type: 'object', properties: { id, slot: id, customer: id, requestId: id }, required: ['id', 'slot', 'customer', 'requestId'], additionalProperties: false };
const tools = [
  { name: 'slots', description: 'List bookable slots with remaining capacity.', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: { type: 'object', properties: { slots: { type: 'array', maxItems: 100, items: { type: 'object', properties: { id, remaining: { type: 'integer', minimum: 0, maximum: 1000 } }, required: ['id', 'remaining'], additionalProperties: false } } }, required: ['slots'], additionalProperties: false } },
  { name: 'book', description: 'Book a slot for a customer. Idempotent by requestId: repeating a requestId returns the existing booking.',
    inputSchema: { type: 'object', properties: { slot: id, customer: id, requestId: { ...id, description: 'Client-chosen idempotency key' } }, required: ['slot', 'customer', 'requestId'], additionalProperties: false },
    outputSchema: { type: 'object', properties: { booking }, required: ['booking'], additionalProperties: false } },
  { name: 'bookings', description: 'List current bookings.', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: { type: 'object', properties: { bookings: { type: 'array', maxItems: 1000, items: booking } }, required: ['bookings'], additionalProperties: false } },
];

const remaining = slot => slot.capacity - state.bookings.filter(b => b.slot === slot.id).length;
const ok = structured => ({ content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured });
const failed = text => ({ content: [{ type: 'text', text }], isError: true });

function call(name, args) {
  if (name === 'slots') return ok({ slots: state.slots.map(slot => ({ id: slot.id, remaining: remaining(slot) })) });
  if (name === 'bookings') return ok({ bookings: structuredClone(state.bookings) });
  if (name === 'book') {
    const existing = state.bookings.find(b => b.requestId === args.requestId);
    if (existing) return existing.slot === args.slot && existing.customer === args.customer ? ok({ booking: { ...existing } }) : failed('requestId already used for a different booking');
    const slot = state.slots.find(s => s.id === args.slot);
    if (!slot) return failed(`Unknown slot ${args.slot}`);
    if (remaining(slot) < 1) return failed(`Slot ${slot.id} is full`);
    const created = { id: `booking-${state.bookings.length + 1}`, slot: slot.id, customer: String(args.customer), requestId: String(args.requestId) };
    state.bookings.push(created);
    return ok({ booking: { ...created } });
  }
  return null;
}

function handle(message) {
  const { id: requestId, method, params } = message;
  const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, result }) + '\n');
  const error = (code, text) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, error: { code, message: text } }) + '\n');
  if (requestId === undefined) return; // notifications
  switch (method) {
    case 'initialize': return reply({ protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'synthetic-booking', version: '0.1.0' } });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools });
    case 'tools/call': {
      const tool = tools.find(t => t.name === params?.name);
      if (!tool) return error(-32602, `Unknown tool: ${params?.name}`);
      return reply(call(tool.name, params.arguments ?? {}));
    }
    case 'resources/list': return reply({ resources: [{ uri: STATE_URI, name: 'state', description: 'Current booking state (test-time observation)', mimeType: 'application/json' }] });
    case 'resources/read':
      if (params?.uri !== STATE_URI) return error(-32002, 'Resource not found');
      return reply({ contents: [{ uri: STATE_URI, mimeType: 'application/json', text: JSON.stringify(state) }] });
    default: return error(-32601, `Method not found: ${method}`);
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, newline).trim(); buffer = buffer.slice(newline + 1);
    if (!line) continue;
    try { handle(JSON.parse(line)); } catch { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n'); }
  }
});
process.stdin.on('end', () => process.exit(0));
