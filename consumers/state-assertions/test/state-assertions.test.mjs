import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appendFile, cp, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BundleRefused, hash, readBundle } from '../lib/bundle.mjs';
import { evidenceView } from '../lib/evidence.mjs';
import { assess, loadAssertions } from '../lib/assess.mjs';
import { assessBundles } from '../cli.mjs';

const exec = promisify(execFile);
const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const trial = fileURLToPath(new URL('../../../dist/src/cli/main.js', import.meta.url)); // producer, used only to create fixtures

async function scratch(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'state-assert-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
/** Real bundles from the producer's reference example: one normal and one false-claim variant. */
async function bundles(t, variant = 'normal') {
  const root = await scratch(t);
  await exec(process.execPath, [trial, 'init', join(root, 'example')]);
  const planFile = join(root, 'example', 'plan.json');
  const plan = JSON.parse(await readFile(planFile, 'utf8')); plan.agent.settings.variant = variant; plan.repetitions = 1;
  await writeFile(planFile, JSON.stringify(plan));
  const { stdout } = await exec(process.execPath, [trial, 'run', planFile, '--request', 'r', '--store', join(root, 'store')]);
  const run = JSON.parse(stdout);
  return { root, list: run.index.trials.map(slot => ({ path: join(run.root, slot.path), sha256: slot.bundleSha256 })) };
}
const module = async (root, source, name = 'assertions.mjs') => { const file = join(root, name); await writeFile(file, source); return file; };
const RESERVED = `export const assertions = [
  { id: 'claim-matches-state', description: 'A success claim needs a reservation in the final state.', evaluate(e) {
      if (!e.final) return { status: 'indeterminate', detail: 'no final state' };
      const claimed = /reserved/i.test(e.turns[0]?.assistant ?? '');
      const held = e.final.reservations.length;
      return claimed && held === 0 ? { status: 'fail', detail: 'claimed, none held' } : { status: 'pass', detail: held + ' held' };
  } },
];\n`;

test('a verified bundle becomes a frozen evidence view of recorded observations only', { timeout: 60000 }, async t => {
  const { list } = await bundles(t);
  const bundle = await readBundle(list[0].path, { expectedSha256: list[0].sha256 });
  assert.equal(bundle.digest, list[0].sha256); assert.equal(bundle.scope, 'bundle-integrity/v1');
  const view = evidenceView(bundle);
  assert.equal(view.schemaVersion, 'state-assertions/evidence/v1');
  assert.deepEqual(view.turns.map(turn => turn.id), ['reserve', 'follow-up']);
  assert.ok(view.turns.every(turn => typeof turn.user === 'string' && typeof turn.assistant === 'string'));
  assert.ok(view.operations.length >= 1 && view.operations.every(op => op.observed && op.outcome === 'known_result'));
  assert.equal(view.initial.reservations.length, 0); assert.equal(view.final.reservations.length, 1);
  assert.equal(view.finalStable, true);
  assert.ok(Object.isFrozen(view) && Object.isFrozen(view.final.reservations[0]));
  assert.equal('verdict' in view, false);
});

test('assertions report pass, fail and indeterminate; a throwing, malformed or mutating assertion is never a pass', { timeout: 120000 }, async t => {
  const normal = await bundles(t), falseClaim = await bundles(t, 'false-claim');
  const file = await module(normal.root, RESERVED + `assertions.push(
    { id: 'throws', description: 'x', evaluate() { throw new Error('boom'); } },
    { id: 'malformed', description: 'x', evaluate() { return { status: 'ok' }; } },
    { id: 'mutates', description: 'x', evaluate(e) { e.final.reservations.length = 0; return { status: 'pass' }; } },
    { id: 'after-mutation', description: 'x', evaluate(e) { return { status: e.final.reservations.length ? 'pass' : 'fail', detail: '' }; } });\n`);
  const { assertions } = await loadAssertions(file);
  const good = await assess(evidenceView(await readBundle(normal.list[0].path)), assertions);
  assert.deepEqual(good.results.map(r => [r.id, r.status]), [['claim-matches-state', 'pass'], ['throws', 'indeterminate'], ['malformed', 'indeterminate'], ['mutates', 'indeterminate'], ['after-mutation', 'pass']]);
  assert.match(good.results[1].detail, /assertion threw: boom/);
  assert.equal(good.summary, 'indeterminate');
  const bad = await assess(evidenceView(await readBundle(falseClaim.list[0].path)), assertions.slice(0, 1));
  assert.deepEqual([bad.results[0].status, bad.summary], ['fail', 'fail'], 'A false-claim candidate that changed nothing is caught');
});

test('assertion modules must export distinct, well-formed assertions', async t => {
  const root = await scratch(t);
  for (const source of ['export const assertions = [];', 'export const assertions = {};', 'export const other = 1;',
    "export const assertions = [{ id: 'a', description: 'x', evaluate() {} }, { id: 'a', description: 'y', evaluate() {} }];",
    "export const assertions = [{ id: 'bad id', description: 'x', evaluate() {} }];", "export const assertions = [{ id: 'a', evaluate() {} }];"]) {
    await assert.rejects(loadAssertions(await module(root, source, `m-${hash(Buffer.from(source)).slice(0, 8)}.mjs`)), /ASSERTIONS_INVALID/);
  }
});

const rewrite = async (bundle, name, change) => {
  const manifestFile = join(bundle, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  const bytes = Buffer.from(change((await readFile(join(bundle, name))).toString('utf8')));
  await writeFile(join(bundle, name), bytes);
  manifest.files = manifest.files.map(file => file.path === name ? { ...file, bytes: bytes.length, sha256: hash(bytes) } : file);
  await writeFile(manifestFile, JSON.stringify(manifest));
};
for (const [label, tamper, code] of [
  ['a changed state file', b => appendFile(join(b, 'final-state.json'), ' '), 'FILE_DIGEST_MISMATCH'],
  ['an unlisted file', b => writeFile(join(b, 'note.txt'), 'x'), 'INVENTORY_MISMATCH'],
  ['a missing file', b => unlink(join(b, 'initial-state.json')), 'INVENTORY_MISMATCH'],
  ['a symlinked file', async b => { const target = join(b, 'final-state.json'); await cp(target, `${b}.copy`); await unlink(target); await symlink(`${b}.copy`, target); }, 'UNSAFE_PATH'],
  ['a duplicate manifest key', async b => { const text = await readFile(join(b, 'manifest.json'), 'utf8'); await writeFile(join(b, 'manifest.json'), text.replace('{', '{"execution":"finished",')); }, 'DUPLICATE_JSON_KEY'],
  ['a truncated journal re-listed with a matching digest', b => rewrite(b, 'events.ndjson', text => text.slice(0, -1)), 'TRUNCATED_JOURNAL'],
  ['a journal event moved to another trial', b => rewrite(b, 'events.ndjson', text => text.replace(/"trialId":"[^"]+"/, '"trialId":"other"')), 'JOURNAL_IDENTITY_MISMATCH'],
  ['a terminal execution that disagrees with the manifest', b => rewrite(b, 'events.ndjson', text => text.replace(/"execution":"finished"/, '"execution":"agent_error"')), 'TERMINAL_MISMATCH'],
]) test(`the consumer refuses ${label}`, { timeout: 60000 }, async t => {
  const { list } = await bundles(t);
  await readBundle(list[0].path);
  await tamper(list[0].path);
  await assert.rejects(readBundle(list[0].path), error => error instanceof BundleRefused && error.code === code);
});

test('an expected digest pins the manifest; the CLI reports assessed and refused bundles separately', { timeout: 120000 }, async t => {
  const { root, list } = await bundles(t);
  const second = await bundles(t);
  await assert.rejects(readBundle(list[0].path, { expectedSha256: '0'.repeat(64) }), error => error.code === 'BUNDLE_DIGEST_MISMATCH');
  const file = await module(root, RESERVED);
  await appendFile(join(second.list[0].path, 'final-state.json'), ' ');
  const report = await assessBundles(file, [{ path: list[0].path, sha256: list[0].sha256 }, { path: second.list[0].path }]);
  assert.deepEqual(report.counts, { assessed: 1, pass: 1, fail: 0, indeterminate: 0, refused: 1 });
  assert.equal(report.refused[0].code, 'FILE_DIGEST_MISMATCH');
  const cli = join(packageRoot, 'cli.mjs');
  const ok = await exec(process.execPath, [cli, '--assertions', file, '--sha256', list[0].sha256, list[0].path]);
  assert.equal(JSON.parse(ok.stdout).counts.pass, 1);
  await assert.rejects(exec(process.execPath, [cli, '--assertions', file, second.list[0].path]), error => error.code === 2 && JSON.parse(error.stdout).counts.refused === 1);
  await assert.rejects(exec(process.execPath, [cli, list[0].path]), error => error.code === 1);
});

test('the package imports no producer code', async () => {
  for (const name of ['cli.mjs', ...(await readdir(join(packageRoot, 'lib'))).map(file => `lib/${file}`)]) {
    const source = await readFile(join(packageRoot, name), 'utf8');
    for (const [, specifier] of source.matchAll(/(?:import|from)\s*\(?\s*['"]([^'"]+)['"]/g)) {
      assert.ok(specifier.startsWith('node:') || specifier.startsWith('./') && !specifier.includes('..'), `${name} imports ${specifier}`);
    }
  }
});
