// Independent integrity check of one Trialyard trial bundle. It imports no producer code.
// Scope (bundle-integrity/v1): exact file inventory, safe regular files, SHA-256 of every listed
// file, an optional expected manifest digest, strict JSON, and consistent trial identity between the
// manifest, the event journal and the snapshots. It does not re-validate plan inputs or the full
// event replay; `trial verify` remains the producer's complete verifier. A hash proves identity and
// integrity of bytes, not who produced them.
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export class BundleRefused extends Error {
  constructor(code, detail) { super(detail ? `${code}: ${detail}` : code); this.name = 'BundleRefused'; this.code = code; }
}
const refuse = (code, detail) => { throw new BundleRefused(code, detail); };
const FILE_LIMIT = 64 * 1024 * 1024;

/** Strict JSON: UTF-8, no duplicate object keys, bounded depth, finite numbers. */
function strictJson(bytes, what) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { refuse('INVALID_UTF8', what); }
  let i = 0;
  const ws = () => { while (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r') i++; };
  const string = () => {
    const start = i++;
    while (i < text.length) { const c = text[i++]; if (c === '\\') i++; else if (c === '"') return JSON.parse(text.slice(start, i)); }
    return refuse('INVALID_JSON', what);
  };
  const value = depth => {
    if (depth > 64) refuse('JSON_DEPTH', what);
    ws();
    if (text[i] === '"') return void string();
    if (text[i] === '{') {
      i++; ws(); const keys = new Set();
      if (text[i] === '}') return void i++;
      for (;;) {
        ws(); if (text[i] !== '"') refuse('INVALID_JSON', what);
        const key = string(); if (keys.has(key)) refuse('DUPLICATE_JSON_KEY', what); keys.add(key);
        ws(); if (text[i++] !== ':') refuse('INVALID_JSON', what);
        value(depth + 1); ws();
        if (text[i] === '}') return void i++;
        if (text[i++] !== ',') refuse('INVALID_JSON', what);
      }
    }
    if (text[i] === '[') {
      i++; ws(); if (text[i] === ']') return void i++;
      for (;;) { value(depth + 1); ws(); if (text[i] === ']') return void i++; if (text[i++] !== ',') refuse('INVALID_JSON', what); }
    }
    const token = /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(text.slice(i, i + 400));
    if (!token || (/^[0-9-]/.test(token[0]) && !Number.isFinite(Number(token[0])))) refuse('INVALID_JSON', what);
    i += token[0].length;
  };
  value(0); ws();
  if (i !== text.length) refuse('INVALID_JSON', what);
  return JSON.parse(text);
}
const parse = (bytes, what) => { try { return strictJson(bytes, what); } catch (error) { if (error instanceof BundleRefused) throw error; return refuse('INVALID_JSON', what); } };

async function regularFile(root, name) {
  if (typeof name !== 'string' || name.length > 4096 || /[\\\x00-\x1f]/.test(name) || !name.split('/').every(part => part && part !== '.' && part !== '..')) refuse('UNSAFE_PATH', JSON.stringify(name));
  let current = root;
  for (const part of name.split('/').slice(0, -1)) {
    current = join(current, part);
    const stat = await fs.lstat(current).catch(() => refuse('MISSING_FILE', name));
    if (!stat.isDirectory()) refuse('UNSAFE_PATH', name);
  }
  const handle = await fs.open(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW).catch(error => refuse(error.code === 'ELOOP' ? 'UNSAFE_PATH' : 'MISSING_FILE', name));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > FILE_LIMIT) refuse('UNSAFE_PATH', name);
    return await handle.readFile();
  } finally { await handle.close(); }
}

async function inventory(root, prefix = '') {
  const names = [];
  for (const entry of await fs.readdir(join(root, prefix), { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) names.push(...await inventory(root, name));
    else if (entry.isFile()) names.push(name);
    else refuse('UNSAFE_PATH', name);
  }
  return names.sort();
}

/** Read and check one bundle directory. Returns parsed evidence; throws BundleRefused on any mismatch. */
export async function readBundle(directory, { expectedSha256 } = {}) {
  const root = await fs.realpath(directory).catch(() => refuse('MISSING_BUNDLE', directory));
  const manifestBytes = await regularFile(root, 'manifest.json');
  const digest = hash(manifestBytes);
  if (expectedSha256 !== undefined && digest !== expectedSha256) refuse('BUNDLE_DIGEST_MISMATCH');
  const manifest = parse(manifestBytes, 'manifest.json');
  if (!manifest || typeof manifest !== 'object' || manifest.schemaVersion !== 'trial-runner/evidence/v1' || !Array.isArray(manifest.files)) refuse('UNSUPPORTED_MANIFEST');
  if (manifest.parentBundleSha256 !== null) refuse('UNSUPPORTED_DERIVATIVE', 'redacted derivatives are not assessed by bundle-integrity/v1');
  const listed = manifest.files.map(file => file?.path);
  if (new Set(listed).size !== listed.length || listed.includes('manifest.json')) refuse('INVALID_INVENTORY');
  const present = await inventory(root);
  if (JSON.stringify(present) !== JSON.stringify([...listed, 'manifest.json'].sort())) refuse('INVENTORY_MISMATCH', 'unlisted or missing evidence file');
  const files = new Map();
  for (const file of manifest.files) {
    const bytes = await regularFile(root, file.path);
    if (bytes.length !== file.bytes || hash(bytes) !== file.sha256) refuse('FILE_DIGEST_MISMATCH', file.path);
    files.set(file.path, bytes);
  }
  if (!files.has('events.ndjson')) refuse('MISSING_FILE', 'events.ndjson');
  const log = files.get('events.ndjson').toString('utf8');
  if (!log.endsWith('\n')) refuse('TRUNCATED_JOURNAL');
  const events = log.slice(0, -1).split('\n').map((line, i) => parse(Buffer.from(line), `events.ndjson line ${i + 1}`));
  events.forEach((event, i) => {
    if (event?.sequence !== i || event.runId !== manifest.runId || event.trialId !== manifest.trialId) refuse('JOURNAL_IDENTITY_MISMATCH', `event ${i}`);
  });
  if (events.at(-1)?.kind !== 'trial.terminal' || events.at(-1).payload?.execution !== manifest.execution) refuse('TERMINAL_MISMATCH');
  const snapshot = name => files.has(name) ? parse(files.get(name), name) : null;
  return { digest, manifest, events, initial: snapshot('initial-state.json'), final: snapshot('final-state.json'), scope: 'bundle-integrity/v1' };
}
