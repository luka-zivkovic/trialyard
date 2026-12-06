#!/usr/bin/env node
// trial-assert --assertions <module.mjs> [--sha256 <manifest digest>] <bundle-directory>...
// Prints a state-assertions/report/v1 JSON report. Exit 0 when every bundle was checked and assessed,
// 2 when any bundle is refused (nothing is reported for a refused bundle), 1 for usage errors.
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readBundle, BundleRefused } from './lib/bundle.mjs';
import { evidenceView } from './lib/evidence.mjs';
import { assess, loadAssertions } from './lib/assess.mjs';

export async function assessBundles(assertionFile, bundles) {
  const loaded = await loadAssertions(assertionFile);
  const trials = [], refused = [];
  for (const { path, sha256 } of bundles) {
    try {
      const bundle = await readBundle(path, { expectedSha256: sha256 });
      const view = evidenceView(bundle);
      trials.push({ bundle: path, bundleSha256: bundle.digest, integrity: bundle.scope, trialId: view.trialId, scenarioId: view.scenarioId, repetition: view.repetition,
        execution: view.execution, evidenceState: view.evidenceState, ...(await assess(view, loaded.assertions)) });
    } catch (error) {
      if (!(error instanceof BundleRefused)) throw error;
      refused.push({ bundle: path, code: error.code, message: error.message });
    }
  }
  const count = status => trials.filter(trial => trial.summary === status).length;
  return { schemaVersion: 'state-assertions/report/v1', assertions: { path: loaded.path, sha256: loaded.sha256, ids: loaded.assertions.map(a => a.id) },
    counts: { assessed: trials.length, pass: count('pass'), fail: count('fail'), indeterminate: count('indeterminate'), refused: refused.length },
    trials, refused, notice: 'Results are the assertion module\'s judgments of recorded evidence. Bundle integrity is checked independently; hashes establish byte identity, not authorship.' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  const args = process.argv.slice(2), bundles = [];
  let assertionFile = null, pendingSha = undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--assertions') assertionFile = args[++i];
    else if (args[i] === '--sha256') pendingSha = args[++i];
    else if (args[i].startsWith('--')) { process.stderr.write(`Unknown option ${args[i]}\n`); process.exit(1); }
    else { bundles.push({ path: args[i], sha256: pendingSha }); pendingSha = undefined; }
  }
  if (!assertionFile || !bundles.length || pendingSha !== undefined) {
    process.stderr.write('Usage: trial-assert --assertions <module.mjs> [--sha256 <digest>] <bundle-directory> [[--sha256 <digest>] <bundle-directory>...]\n');
    process.exit(1);
  }
  try {
    const report = await assessBundles(assertionFile, bundles);
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    process.exitCode = report.refused.length ? 2 : 0;
  } catch (error) { process.stderr.write(`${error.message}\n`); process.exit(1); }
}
