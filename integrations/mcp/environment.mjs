// Trialyard environment adapter that forwards routed tool calls to a test-time MCP stdio server.
// It runs only from a prepared directory (see prepare.mjs), where it is copied to mcp/environment.js
// next to the core SDK peer. One adapter process serves one trial; every prepare starts a FRESH
// server seeded from the plan's fixture, and dispose stops that server and removes its lease files.
// Test-time only: never a serving proxy. The server is operator-trusted code, not sandboxed.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AdapterPeer } from '../src/sdk/peer.js';
import { McpRemoteError, McpStdioClient } from './client.js';
import { normalizeTools, resultError, resultValue } from './schema.js';

export const ADAPTER = { adapterId: 'mcp.stdio', adapterVersion: '0.1.0' };
export const STATE_FILE_VARIABLE = 'TRIALYARD_MCP_STATE_FILE';
const workspace = process.cwd();
const pinnedTools = JSON.parse(await readFile(join(workspace, 'tools.json'), 'utf8'));

let client = null, leaseId = null, leaseDir = null, settings = null, faults = [], observedAt = '';
const invocations = new Map(), pending = new Set();
const bounded = (text, limit = 900) => String(text).slice(0, limit);

async function readState() {
  const read = await client.request('resources/read', { uri: settings.stateResource }, settings.callTimeoutMs);
  const content = Array.isArray(read?.contents) ? read.contents.find(item => item?.uri === settings.stateResource && typeof item.text === 'string') : null;
  if (!content) throw new Error('State resource returned no text content');
  return JSON.parse(content.text);
}
const snapshot = state => ({ state, stable: pending.size === 0, pendingOperations: [...pending], observedAt: observedAt || new Date().toISOString() });

const peer = new AdapterPeer(async frame => {
  switch (frame.kind) {
    case 'describe':
      peer.reply(frame, 'described', { ...ADAPTER, capabilities: ['fresh-lease', 'state-snapshot', 'routed-tools', 'verified-cleanup'], tools: pinnedTools, faultModes: ['error_before', 'lost_after', 'hang'] });
      break;
    case 'prepare': {
      settings = frame.payload.settings;
      faults = frame.payload.faultPlan;
      const clock = frame.payload.clock;
      observedAt = clock.mode === 'frozen' ? String(clock.instant) : '';
      leaseId = randomUUID(); invocations.clear(); pending.clear();
      leaseDir = join(workspace, 'mcp-leases', leaseId);
      try {
        await mkdir(leaseDir, { recursive: true, mode: 0o700 });
        const stateFile = join(leaseDir, 'state.json');
        await writeFile(stateFile, JSON.stringify(frame.payload.state), { mode: 0o600 });
        client = await McpStdioClient.start({ argv: settings.server.argv, cwd: resolve(workspace, settings.server.cwd), env: { [STATE_FILE_VARIABLE]: stateFile }, timeoutMs: settings.callTimeoutMs });
        const live = normalizeTools(await client.request('tools/list', {}, settings.callTimeoutMs)).tools;
        if (!isDeepStrictEqual(live, pinnedTools)) throw new Error('The MCP server lists tools that differ from the pinned tools.json; prepare again');
        const state = await readState();
        if (!isDeepStrictEqual(state, frame.payload.state)) throw new Error('The MCP server state resource does not match the seeded fixture');
        peer.reply(frame, 'prepared', { leaseId, snapshot: snapshot(state), bindings: { leaseId } });
      } catch (error) {
        peer.notify('environment_error', { message: bounded(`MCP environment preparation failed: ${error.message}${client?.stderr ? `; server stderr: ${client.stderr}` : ''}`) });
      }
      break;
    }
    case 'execute': {
      if (!client || !leaseId) throw new Error('No prepared lease');
      const operationId = String(frame.payload.operationId), tool = String(frame.payload.tool), args = frame.payload.args;
      const invocation = (invocations.get(tool) ?? 0) + 1; invocations.set(tool, invocation);
      const fault = faults.find(f => f.tool === tool && f.invocation === invocation);
      pending.add(operationId);
      // Acknowledge dispatch before the server is called, as the reference environment does.
      await peer.request('event', { kind: 'operation.dispatch_observed', operationId, logicalCallId: null, parentOperationId: null, data: {} });
      if (fault?.mode === 'hang') return;
      if (fault?.mode === 'error_before') {
        pending.delete(operationId);
        peer.reply(frame, 'executed', { operationId, outcome: 'known_failure', value: null, error: 'Injected service failure before mutation' });
        return;
      }
      let result;
      try { result = await client.request('tools/call', { name: tool, arguments: args }, settings.callTimeoutMs); }
      catch (error) {
        pending.delete(operationId);
        // A JSON-RPC error is the server's explicit refusal; a timeout or exit leaves the effect unknown.
        if (error instanceof McpRemoteError) peer.reply(frame, 'executed', { operationId, outcome: 'known_failure', value: null, error: bounded(error.message) });
        else peer.reply(frame, 'executed', { operationId, outcome: 'outcome_unknown', value: null, error: bounded(`MCP call failed after dispatch: ${error.message}`) });
        return;
      }
      pending.delete(operationId);
      if (fault?.mode === 'lost_after') peer.reply(frame, 'executed', { operationId, outcome: 'outcome_unknown', value: null, error: 'Injected lost response after execution' });
      else if (result?.isError === true) peer.reply(frame, 'executed', { operationId, outcome: 'known_failure', value: null, error: resultError(result) });
      else peer.reply(frame, 'executed', { operationId, outcome: 'known_result', value: resultValue(result), error: null });
      break;
    }
    case 'snapshot':
      try { peer.reply(frame, 'snapshotted', { snapshot: snapshot(await readState()), error: null }); }
      catch (error) { peer.reply(frame, 'snapshotted', { snapshot: null, error: bounded(`Snapshot unavailable: ${error.message}`) }); }
      break;
    case 'dispose': {
      const owned = leaseId ? [leaseId] : [];
      let clean = true;
      if (client) { await client.close(); clean = !client.running; }
      if (leaseDir) {
        await rm(leaseDir, { recursive: true, force: true });
        clean = clean && await stat(leaseDir).then(() => false, error => error.code === 'ENOENT');
        await rmdir(join(workspace, 'mcp-leases')).catch(() => {}); // only when no other lease remains
      }
      if (clean) { client = null; leaseId = null; leaseDir = null; pending.clear(); }
      peer.reply(frame, 'disposed', clean ? { status: 'succeeded', resources: [] } : { status: 'failed', resources: owned });
      break;
    }
    default: throw new Error('Unsupported environment request');
  }
});
