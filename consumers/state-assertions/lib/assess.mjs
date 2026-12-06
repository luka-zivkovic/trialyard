// Load a user-written assertion module and apply it to evidence views.
// An assertion module exports `assertions`: [{ id, description, evaluate(evidence) }], and evaluate
// returns { status: "pass" | "fail" | "indeterminate", detail }. Results are the module author's
// judgments about recorded evidence; this package adds none of its own.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hash } from './bundle.mjs';

const STATUSES = new Set(['pass', 'fail', 'indeterminate']);
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;

export async function loadAssertions(file) {
  const path = resolve(file);
  const sha256 = hash(await readFile(path));
  const module = await import(pathToFileURL(path).href);
  const assertions = module.assertions;
  if (!Array.isArray(assertions) || assertions.length < 1 || assertions.length > 100) throw new Error('ASSERTIONS_INVALID: export `assertions` as a non-empty array');
  const ids = new Set();
  for (const item of assertions) {
    if (!item || !ID.test(item.id ?? '') || typeof item.description !== 'string' || typeof item.evaluate !== 'function') throw new Error('ASSERTIONS_INVALID: each assertion needs id, description and evaluate()');
    if (ids.has(item.id)) throw new Error(`ASSERTIONS_INVALID: duplicate id ${item.id}`);
    ids.add(item.id);
  }
  return { path, sha256, assertions };
}

/** Evaluate every assertion. A thrown error or malformed result is indeterminate, never pass. */
export async function assess(view, assertions) {
  const results = [];
  for (const assertion of assertions) {
    let status = 'indeterminate', detail;
    try {
      const result = await assertion.evaluate(view);
      if (result && STATUSES.has(result.status)) { status = result.status; detail = String(result.detail ?? '').slice(0, 500); }
      else detail = 'assertion returned no valid status';
    } catch (error) { detail = `assertion threw: ${String(error?.message ?? error).slice(0, 400)}`; }
    results.push({ id: assertion.id, status, detail });
  }
  const summary = results.some(r => r.status === 'fail') ? 'fail' : results.some(r => r.status === 'indeterminate') ? 'indeterminate' : 'pass';
  return { results, summary };
}
