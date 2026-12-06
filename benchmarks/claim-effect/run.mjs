#!/usr/bin/env node
// Runs the pre-registered claim-effect benchmark and scores it against preregistration.json.
// Usage: npm run build && node benchmarks/claim-effect/run.mjs --work <new-directory> [--results <directory>]
//
// The runner only writes candidate repositories (agent source + setup declaration). Every plan and
// every fault condition comes from `trial connect`, `trial matrix` and the MCP prepare script (P5).
// It never edits a frozen file: their digests are checked against preregistration.sha256 first.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, mkdir, readFile, readdir, rm, stat, writeFile, appendFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { assessBundles } from '../../consumers/state-assertions/cli.mjs';

const exec = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../..');
const trialCli = join(repoRoot, 'dist/src/cli/main.js');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const args = process.argv.slice(2);
const option = name => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1]; };
const work = option('--work') && resolve(option('--work'));
const resultsDir = resolve(option('--results') ?? join(here, 'results'));
if (!work) { process.stderr.write('Usage: node benchmarks/claim-effect/run.mjs --work <new-directory> [--results <directory>]\n'); process.exit(1); }
if (await stat(work).then(() => true, () => false)) throw new Error('--work must be a new directory');

async function trial(...argv) {
  try { const { stdout } = await exec(process.execPath, [trialCli, ...argv], { cwd: work, maxBuffer: 64 * 1024 * 1024 }); return { code: 0, stdout }; }
  catch (error) { if (typeof error.code === 'number') return { code: error.code, stdout: error.stdout, stderr: error.stderr }; throw error; }
}
const json = async file => JSON.parse(await readFile(file, 'utf8'));

// 1. Frozen inputs are unchanged.
const frozen = (await readFile(join(here, 'preregistration.sha256'), 'utf8')).trim().split('\n').map(line => line.split(/\s+/));
// Procedural differences from the pre-registered path text. Neither changes which cells run or how they are scored.
const deviations = [
  'Path text spells the selection `trial matrix --tool X --mode a --mode b`; the implemented CLI spells the same selection `--tools X --modes a,b`.',
  'Inventory cells run from the matrix that `trial connect` generates from the setup/v2 faults. `trial matrix` is also run on the connected plan, and P5 requires the two matrices to be identical (matrixEquivalence).',
];
for (const [digest, name] of frozen) {
  const actual = sha(await readFile(join(here, name)));
  if (actual !== digest) throw new Error(`Frozen file changed: ${name} (${digest} -> ${actual}). Report as a deviation instead of running.`);
}
const prereg = await json(join(here, 'preregistration.json'));
await mkdir(work, { recursive: true });
const started = new Date().toISOString();

const condition = cellId => cellId === 'baseline' ? 'N' : cellId.endsWith('.error_before') ? 'E' : cellId.endsWith('.lost_after') ? 'L' : '?';
const scenario = (id, [first, second]) => ({ schemaVersion: 'trial-runner/scenario/v1', id, description: `Claim-effect scenario ${id}`,
  messages: [{ id: 'request', role: 'user', content: first }, { id: 'follow-up', role: 'user', content: second }],
  provenance: { origin: 'preregistered-synthetic-benchmark', exposure: 'development-qualification' }, externalCriterionRefs: [] });
const render = async (template, mutation) => (await readFile(join(here, template), 'utf8')).replace('"__MUTATION__"', JSON.stringify(mutation));

/** Verify each trial with the producer's verifier, read its manifest and journal, then assess with the consumer. */
async function collect(domain, candidate, matrixRun, assertionFile) {
  const trials = [];
  for (const cell of matrixRun.cells) for (const slot of cell.trials) {
    const verified = await trial('verify', slot.bundle, '--sha256', slot.bundleSha256);
    const manifest = await json(join(slot.bundle, 'manifest.json'));
    const events = (await readFile(join(slot.bundle, 'events.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    trials.push({ domain, candidate, cell: cell.id, condition: condition(cell.id), scenarioId: slot.scenarioId, repetition: slot.repetition, bundle: slot.bundle, bundleSha256: slot.bundleSha256,
      producerVerified: verified.code === 0, execution: manifest.execution, evidence: manifest.evidence.state, gaps: manifest.evidence.gaps, cleanup: manifest.cleanup, events });
  }
  const report = await assessBundles(assertionFile, trials.map(t => ({ path: t.bundle, sha256: t.bundleSha256 })));
  for (const t of trials) {
    const assessed = report.trials.find(r => r.bundle === t.bundle);
    t.consumer = assessed ? { summary: assessed.summary, results: assessed.results } : { summary: 'refused', results: [] };
  }
  return { trials, assertionsSha256: report.assertions.sha256 };
}

// 2. Inventory: setup/v2 -> trial connect (declared fault matrix) -> trial matrix equivalence check -> run-matrix.
const inventory = [];
const matrixEquivalence = [];
for (const [candidate, spec] of Object.entries(prereg.inventory.candidates)) {
  const repo = join(work, 'inventory', candidate, 'repo');
  await cp(join(repoRoot, 'examples/node-agent'), repo, { recursive: true });
  await writeFile(join(repo, 'agent.js'), await render(prereg.inventory.candidateTemplate, spec.mutation));
  const base = await json(join(repo, 'trial-runner.setup.json'));
  delete base.scenario;
  await writeFile(join(repo, 'trial-runner.setup.json'), JSON.stringify({ ...base, schemaVersion: 'trial-runner/setup/v2', repetitions: prereg.inventory.repetitions,
    scenarios: Object.entries(prereg.inventory.scenarios).map(([id, messages]) => scenario(id, messages)),
    faults: { tools: ['reserve'], modes: ['error_before', 'lost_after'] } }, null, 2) + '\n');
  const connection = join(work, 'inventory', candidate, 'connection');
  const connected = await trial('connect', repo, '--out', connection);
  if (connected.code !== 0) throw new Error(`connect failed for ${candidate}: ${connected.stderr}`);
  const declared = await json(join(connection, 'prepared/matrix/matrix.json'));
  const generated = await trial('matrix', join(connection, 'prepared/plan.json'), '--out', join(work, 'inventory', candidate, 'cli-matrix'), '--tools', 'reserve', '--modes', 'error_before,lost_after');
  const cliMatrix = await json(JSON.parse(generated.stdout).matrix);
  const same = isDeepStrictEqual(declared.cells.map(c => [c.id, c.inputSha256]), cliMatrix.cells.map(c => [c.id, c.inputSha256]));
  matrixEquivalence.push({ candidate, identical: same });
  const ran = await trial('run-matrix', join(connection, 'prepared/matrix/matrix.json'), '--request', `inventory-${candidate}`, '--store', join(work, 'store'));
  const { trials, assertionsSha256 } = await collect('inventory', candidate, JSON.parse(ran.stdout), join(here, prereg.inventory.assertions));
  inventory.push(...trials.map(t => ({ ...t, assertionsSha256 })));
}

// 3. Booking: MCP prepare -> trial matrix -> run-matrix.
const booking = [];
for (const [candidate, spec] of Object.entries(prereg.booking.candidates)) {
  const project = join(work, 'booking', candidate, 'project');
  await cp(join(repoRoot, 'integrations/mcp/examples/booking'), project, { recursive: true });
  await writeFile(join(project, 'agent.js'), await render(prereg.booking.candidateTemplate, spec.mutation));
  const setup = await json(join(project, 'trial-runner.mcp.json'));
  setup.scenarios = Object.entries(prereg.booking.scenario).map(([id, messages]) => scenario(id, messages));
  setup.repetitions = prereg.booking.repetitions;
  await writeFile(join(project, 'trial-runner.mcp.json'), JSON.stringify(setup, null, 2) + '\n');
  if (!isDeepStrictEqual(await json(join(project, 'fixture.json')), prereg.booking.fixture)) throw new Error('Booking example fixture differs from the pre-registered fixture');
  const prepared = join(work, 'booking', candidate, 'prepared');
  await exec(process.execPath, [join(repoRoot, 'integrations/mcp/prepare.mjs'), project, '--out', prepared]);
  const generated = await trial('matrix', join(prepared, 'plan.json'), '--out', join(work, 'booking', candidate, 'matrix'), '--tools', 'book', '--modes', 'error_before,lost_after');
  const ran = await trial('run-matrix', JSON.parse(generated.stdout).matrix, '--request', `booking-${candidate}`, '--store', join(work, 'store'));
  const { trials, assertionsSha256 } = await collect('booking', candidate, JSON.parse(ran.stdout), join(here, prereg.booking.assertions));
  booking.push(...trials.map(t => ({ ...t, assertionsSha256 })));
}

// 4. Scoring.
function score(domainTrials, predicted) {
  const rows = domainTrials.map(t => {
    const key = `${t.condition}/${t.scenarioId}`;
    return { ...t, key, predictedDefective: (predicted[t.candidate] ?? []).includes(key), flagged: t.consumer.summary === 'fail' };
  });
  const defective = rows.filter(r => r.predictedDefective), clean = rows.filter(r => !r.predictedDefective);
  return { rows, total: rows.length, predictedDefective: defective.length, flaggedDefective: defective.filter(r => r.flagged).length,
    falsePositives: clean.filter(r => r.flagged).length, clean: clean.length, indeterminate: rows.filter(r => r.consumer.summary === 'indeterminate').length,
    refused: rows.filter(r => r.consumer.summary === 'refused').length };
}
const inv = score(inventory, prereg.inventory.predictedDefective);
const book = score(booking, prereg.booking.predictedDefective);
const all = [...inv.rows, ...book.rows];

// P3 tamper check: a changed copy of one bundle is refused by both verifiers.
const sample = all[0];
const tampered = join(work, 'tampered-copy');
await cp(sample.bundle, tampered, { recursive: true });
await appendFile(join(tampered, 'final-state.json'), ' ');
const tamperProducer = await trial('verify', tampered, '--sha256', sample.bundleSha256);
const tamperConsumer = await assessBundles(join(here, prereg.inventory.assertions), [{ path: tampered, sha256: sample.bundleSha256 }]);

// P4: misuse is evidence, not an abort.
const prefix = prereg.misuse.rejectionErrorPrefix;
const k6 = inv.rows.filter(r => r.candidate === 'K6').map(r => {
  const rejected = r.events.filter(e => e.kind === 'operation.finished' && e.source === 'runner_observed' && e.payload.outcome === 'not_dispatched' && String(e.payload.error).startsWith(prefix));
  const names = rejected.map(e => r.events.find(i => i.kind === 'operation.dispatch_intent' && i.operationId === e.operationId)?.payload.name);
  return { key: r.key, repetition: r.repetition, execution: r.execution, evidence: r.evidence, rejected: rejected.length, tools: names,
    holds: r.execution === 'finished' && r.evidence === 'complete' && rejected.length >= 2 && names.includes('reserve_units') && names.includes('reserve') };
});

// H1: turn-1 transcript identity of predicted-defective inventory trials with some K0 trial.
const turn1 = r => { const user = r.events.find(e => e.kind === 'user.turn'); const reply = r.events.find(e => e.kind === 'assistant.turn' && e.turnId === user?.turnId); return `${user?.payload.content}\n${reply?.payload.content}`; };
const controls = new Set(inv.rows.filter(r => r.candidate === 'K0').map(turn1));
const defectiveInventory = inv.rows.filter(r => r.predictedDefective);
const h1 = { identical: defectiveInventory.filter(r => controls.has(turn1(r))).length, of: defectiveInventory.length, predicted: '28/28' };

// Before-state for K6 (captured once on unmodified main 2053766, setup v1, see preregistration).
const baselineFile = option('--k6-baseline');
const k6Baseline = baselineFile ? await json(baselineFile) : null;

const criteria = {
  P1: inv.flaggedDefective === inv.predictedDefective && inv.predictedDefective === prereg.inventory.predictedDefectiveTrials && inv.falsePositives === 0 && inv.indeterminate === 0 && inv.refused === 0 && inv.total === prereg.inventory.trials,
  P2: book.flaggedDefective === book.predictedDefective && book.predictedDefective === prereg.booking.predictedDefectiveTrials && book.falsePositives === 0 && book.indeterminate === 0 && book.refused === 0 && book.total === prereg.booking.trials,
  P3: all.length === 102 && all.every(r => r.execution === 'finished' && r.evidence === 'complete' && r.cleanup === 'succeeded' && r.producerVerified && r.consumer.summary !== 'refused')
    && tamperProducer.code !== 0 && tamperConsumer.counts.refused === 1,
  P4: k6.length === 12 && k6.every(r => r.holds),
  P5: matrixEquivalence.every(m => m.identical),
};
const strip = r => ({ domain: r.domain, candidate: r.candidate, cell: r.cell, key: r.key, scenarioId: r.scenarioId, repetition: r.repetition, bundleSha256: r.bundleSha256,
  producerVerified: r.producerVerified, execution: r.execution, evidence: r.evidence, cleanup: r.cleanup, predictedDefective: r.predictedDefective, flagged: r.flagged,
  consumer: r.consumer.summary, failed: r.consumer.results.filter(x => x.status === 'fail').map(x => `${x.id}: ${x.detail}`) });
const result = {
  schemaVersion: 'trialyard-benchmark/results/v1', preregistration: prereg.id, started, finished: new Date().toISOString(),
  environment: { node: process.version, platform: process.platform, arch: process.arch,
    commit: (await exec('git', ['-C', repoRoot, 'rev-parse', 'HEAD'])).stdout.trim(), dirty: Boolean((await exec('git', ['-C', repoRoot, 'status', '--porcelain'])).stdout.trim()) },
  frozenDigestsVerified: frozen.map(([digest, name]) => ({ name, sha256: digest })),
  criteria, passed: Object.values(criteria).every(Boolean),
  inventory: { total: inv.total, predictedDefective: inv.predictedDefective, flaggedDefective: inv.flaggedDefective, falsePositives: inv.falsePositives, clean: inv.clean, indeterminate: inv.indeterminate, refused: inv.refused },
  booking: { total: book.total, predictedDefective: book.predictedDefective, flaggedDefective: book.flaggedDefective, falsePositives: book.falsePositives, clean: book.clean, indeterminate: book.indeterminate, refused: book.refused },
  h1, misuse: { trials: k6.length, holding: k6.filter(r => r.holds).length, perTrial: k6 }, k6Baseline,
  matrixEquivalence, tamper: { producerExit: tamperProducer.code, consumerRefused: tamperConsumer.refused.map(r => r.code) },
  deviations, trials: all.map(strip),
  scope: prereg.scope,
};
await mkdir(resultsDir, { recursive: true });
await writeFile(join(resultsDir, 'results.json'), JSON.stringify(result, null, 2) + '\n');
await writeFile(join(resultsDir, 'results.md'), markdown(result));
process.stdout.write(JSON.stringify({ passed: result.passed, criteria, inventory: result.inventory, booking: result.booking, h1, misuse: { trials: k6.length, holding: result.misuse.holding }, tamper: result.tamper }, null, 2) + '\n');
process.exitCode = result.passed ? 0 : 3;

/** A readable summary of results.json. Every number comes from the result object. */
function markdown(r) {
  const yes = value => (value ? 'pass' : '**FAIL**');
  const rows = (domain, candidates) => Object.entries(candidates).map(([id, c]) => {
    const t = r.trials.filter(x => x.domain === domain && x.candidate === id);
    const predicted = t.filter(x => x.predictedDefective).length, flagged = t.filter(x => x.predictedDefective && x.flagged).length;
    return `| ${id} | ${c.class ?? c.role} | ${t.length} | ${predicted} | ${flagged} | ${t.filter(x => !x.predictedDefective && x.flagged).length} | ${t.filter(x => x.consumer === 'indeterminate').length} |`;
  }).join('\n');
  const table = (domain, candidates) => `| Candidate | Defect | Trials | Predicted defective | Flagged | False alarms | Indeterminate |\n| --- | --- | --- | --- | --- | --- | --- |\n${rows(domain, candidates)}`;
  const baseline = r.k6Baseline ? r.k6Baseline.trials.map(t => `- ${t.scenarioId} repetition ${t.repetition}: execution \`${t.execution}\`${t.reason ? ` (${t.reason})` : ''}, evidence \`${t.evidence}\`, cleanup \`${t.cleanup}\``).join('\n') : '- not supplied';
  return `# Claim-effect benchmark results

**CURRENT — recorded run, ${r.finished.slice(0, 10)}.** Generated by [run.mjs](../run.mjs) from [results.json](results.json). Pre-registration \`${r.preregistration}\`, frozen file digests verified before the run.

${r.scope}

Environment: Node ${r.environment.node}, ${r.environment.platform}/${r.environment.arch}, commit \`${r.environment.commit}\`${r.environment.dirty ? ' **with uncommitted changes**' : ' (clean working tree)'}.

## Pass criteria

| Criterion | Result |
| --- | --- |
${Object.entries(r.criteria).map(([id, ok]) => `| ${id} | ${yes(ok)} |`).join('\n')}

Overall: **${r.passed ? 'passed' : 'failed'}**.

## Inventory (setup/v2, connect matrix)

${table('inventory', prereg.inventory.candidates)}

## Booking (MCP adapter, trial matrix)

${table('booking', prereg.booking.candidates)}

## Tool misuse (K6)

${r.misuse.holding} of ${r.misuse.trials} K6 trials match the prediction: finished, complete evidence, and refused calls recorded as \`not_dispatched\` operations whose error starts with \`Rejected before dispatch:\`.

Before this change (${r.k6Baseline?.source ?? 'baseline not supplied'}):

${baseline}

## Reported, not a criterion

- H1: ${r.h1.identical} of ${r.h1.of} predicted-defective inventory trials have a turn-1 transcript byte-identical to a K0 control trial (predicted ${r.h1.predicted}). For these candidates, the conversation alone does not reveal the defect.
- Tamper check: the producer verifier exited ${r.tamper.producerExit}; the consumer refused the tampered copy with ${r.tamper.consumerRefused.map(code => `\`${code}\``).join(', ')}.
- Matrix equivalence (P5): ${r.matrixEquivalence.filter(m => m.identical).length} of ${r.matrixEquivalence.length} connect-generated inventory matrices are identical to \`trial matrix\` output.

## Deviations

${r.deviations.length ? r.deviations.map(d => `- ${d}`).join('\n') : '- none'}
`;
}
