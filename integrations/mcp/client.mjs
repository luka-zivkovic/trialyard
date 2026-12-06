// Minimal MCP stdio client (JSON-RPC 2.0, one message per line) for TEST-TIME use only.
// No dependencies. It starts one server process, speaks only the requests a trial needs
// (initialize, tools/list, tools/call, resources/read) and closes the process it started.
// It is not a serving proxy and it does not sandbox the server.
import { spawn } from 'node:child_process';
import { dirname } from 'node:path';

export const PROTOCOL_VERSION = '2025-06-18';
const LINE_LIMIT = 4 * 1024 * 1024;

export class McpError extends Error {
  constructor(message, code = null) { super(message); this.name = 'McpError'; this.code = code; }
}

/** A JSON-RPC error response from the server: an explicit answer, not a lost one. */
export class McpRemoteError extends McpError {}

export class McpStdioClient {
  #child; #buffer = Buffer.alloc(0); #next = 1; #pending = new Map(); #exited = null; #stderr = '';

  /** argv[0] must be "node"; it is resolved to the running Node executable, never through PATH. */
  static async start({ argv, cwd, env = {}, timeoutMs = 10000, clientInfo = { name: 'trialyard-mcp', version: '0.1.0' } }) {
    if (!Array.isArray(argv) || argv.length < 2 || argv[0] !== 'node') throw new McpError('MCP server argv must be ["node", <file>, ...args]');
    const client = new McpStdioClient(argv, cwd, env);
    try {
      const result = await client.request('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo }, timeoutMs);
      if (!result || typeof result !== 'object' || typeof result.protocolVersion !== 'string') throw new McpError('MCP server returned an invalid initialize result');
      client.serverInfo = result.serverInfo ?? null; client.protocolVersion = result.protocolVersion; client.capabilities = result.capabilities ?? {};
      client.notify('notifications/initialized');
      return client;
    } catch (error) { await client.close(); throw error; }
  }

  constructor(argv, cwd, env) {
    this.#child = spawn(process.execPath, argv.slice(1), { cwd, env: { PATH: dirname(process.execPath), LANG: 'C.UTF-8', TZ: 'UTC', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    this.pid = this.#child.pid;
    this.exited = new Promise(resolve => this.#child.once('close', (code, signal) => { this.#exited = { code, signal }; this.#failAll(new McpError(`MCP server exited (${signal ?? code})`)); resolve(this.#exited); }));
    this.#child.once('error', error => this.#failAll(new McpError(`MCP server could not start: ${error.message}`)));
    this.#child.stdin.on('error', () => {});
    this.#child.stderr.on('data', chunk => { this.#stderr = (this.#stderr + chunk.toString('utf8')).slice(-4096); });
    this.#child.stdout.on('data', chunk => this.#receive(chunk));
  }

  /** Last bytes of the server's stderr, for diagnostics only. */
  get stderr() { return this.#stderr; }
  get running() { return this.#exited === null; }

  request(method, params = {}, timeoutMs = 10000) {
    if (!this.running) return Promise.reject(new McpError('MCP server is not running'));
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.#pending.delete(id); reject(new McpError(`MCP ${method} timed out after ${timeoutMs} ms`)); }, timeoutMs);
      this.#pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
      this.#write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method, params) { if (this.running) this.#write({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }); }

  /** Close stdin, then escalate. Resolves only once the started process has exited. */
  async close(graceMs = 2000) {
    if (!this.running) return this.#exited;
    this.#child.stdin.end();
    const waited = await Promise.race([this.exited, new Promise(resolve => setTimeout(() => resolve(null), graceMs))]);
    if (waited) return waited;
    this.#child.kill('SIGTERM');
    const terminated = await Promise.race([this.exited, new Promise(resolve => setTimeout(() => resolve(null), graceMs))]);
    if (terminated) return terminated;
    this.#child.kill('SIGKILL');
    return this.exited;
  }

  #write(message) { this.#child.stdin.write(JSON.stringify(message) + '\n'); }

  #failAll(error) { for (const pending of this.#pending.values()) pending.reject(error); this.#pending.clear(); }

  #receive(chunk) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    let newline;
    while ((newline = this.#buffer.indexOf(10)) !== -1) {
      const line = this.#buffer.subarray(0, newline).toString('utf8').trim(); this.#buffer = this.#buffer.subarray(newline + 1);
      if (line) this.#message(line);
    }
    if (this.#buffer.length > LINE_LIMIT) { this.#failAll(new McpError('MCP message exceeds the line limit')); this.#child.kill('SIGKILL'); }
  }

  #message(line) {
    let message;
    try { message = JSON.parse(line); } catch { this.#failAll(new McpError('MCP server wrote a non-JSON line to stdout')); this.#child.kill('SIGKILL'); return; }
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') return;
    if ('id' in message && 'method' in message) {
      // Server-initiated request: answer ping, refuse everything else (no sampling, roots or elicitation).
      if (message.method === 'ping') this.#write({ jsonrpc: '2.0', id: message.id, result: {} });
      else this.#write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Not supported by the Trialyard test client' } });
      return;
    }
    if (!('id' in message)) return; // notifications (logging, list_changed) are ignored
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    if (message.error) pending.reject(new McpRemoteError(`MCP error ${message.error.code}: ${String(message.error.message ?? '').slice(0, 500)}`, message.error.code));
    else pending.resolve(message.result);
  }
}
