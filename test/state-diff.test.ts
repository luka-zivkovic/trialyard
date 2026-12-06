import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { bundleStateDiff, stateChanges, stateDiffFromManifest, unavailableStateDiff } from "../src/core/state-diff.js";
import { formatStateDiff } from "../src/cli/format-run.js";
import { contract } from "../src/contracts/validate.js";
import { verifyBundle } from "../src/contracts/verify.js";
import type { RunResult } from "../src/core/run.js";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../src/cli/main.js", import.meta.url));

test("stateChanges reports added, removed and changed JSON pointer paths in a stable order", () => {
  const before = { available: 3, reservations: [{ id: "r1", quantity: 1 }], "a/b~c": 1, gone: { x: 1 }, kind: { nested: true } };
  const after = { available: 2, reservations: [{ id: "r1", quantity: 2 }, { id: "r2", quantity: 1 }], "a/b~c": 1, kind: [true], fresh: null };
  assert.deepEqual(stateChanges(before, after).changes, [
    { path: "/available", change: "changed", before: 3, after: 2 },
    { path: "/fresh", change: "added", after: null },
    { path: "/gone", change: "removed", before: { x: 1 } },
    { path: "/kind", change: "changed", before: { nested: true }, after: [true] },
    { path: "/reservations/0/quantity", change: "changed", before: 1, after: 2 },
    { path: "/reservations/1", change: "added", after: { id: "r2", quantity: 1 } },
  ]);
  assert.deepEqual(stateChanges({ "a/b~c": 1 }, { "a/b~c": 2 }).changes[0]!.path, "/a~1b~0c", "RFC 6901 escaping");
  assert.deepEqual(stateChanges([1, 2, 3], [1]).changes.map(change => change.path), ["/1", "/2"]);
  assert.deepEqual(stateChanges({ same: [1, { a: null }] }, { same: [1, { a: null }] }), { changes: [], truncated: false });
  assert.deepEqual(stateChanges(1, "1").changes, [{ path: "", change: "changed", before: 1, after: "1" }], "A root type change has the empty pointer");
  const wide = stateChanges({}, Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`k${String(i).padStart(3, "0")}`, i])));
  assert.equal(wide.changes.length, 200); assert.equal(wide.truncated, true);
  assert.equal(stateChanges({}, { a: 1, b: 2 }, 2).truncated, false, "Exactly the limit is not truncated");
});

test("state-diff/v1 is a closed contract", () => {
  const valid = { schemaVersion: "trial-runner/state-diff/v1", trialId: "t", scenarioId: "s", repetition: 0, comparison: "compared", reason: null, redacted: false, finalStable: true,
    changes: [{ path: "/a", change: "added", after: 1 }], truncated: false };
  assert.doesNotThrow(() => contract("stateDiff", valid));
  assert.doesNotThrow(() => contract("stateDiff", unavailableStateDiff({ trialId: "t", scenarioId: "s", repetition: 1 })));
  for (const invalid of [
    { ...valid, verdict: "pass" },
    { ...valid, reason: "looked_wrong" },
    { ...valid, changes: [{ path: "/a", change: "moved" }] },
    { ...valid, changes: [{ path: "/a", change: "added", score: 1 }] },
    { ...valid, changes: Array.from({ length: 201 }, () => ({ path: "/a", change: "added" })) },
    { ...valid, schemaVersion: "trial-runner/state-diff/v2" },
  ]) assert.throws(() => contract("stateDiff", invalid));
});

test("formatStateDiff renders the comparison as evidence and bounds its output", () => {
  const base = { schemaVersion: "trial-runner/state-diff/v1" as const, trialId: "t", scenarioId: "s", repetition: 0, reason: null, redacted: false, finalStable: true, truncated: false };
  assert.deepEqual(formatStateDiff({ ...base, comparison: "compared", changes: [] }), ["State change (initial -> final environment observations; evidence, not a verdict): none"]);
  const lines = formatStateDiff({ ...base, comparison: "compared", finalStable: false, redacted: true,
    changes: Array.from({ length: 20 }, (_, i) => ({ path: `/k${i}\u001b[31m`, change: "changed" as const, before: i, after: i + 1 })) });
  assert.match(lines[0]!, /a snapshot was redacted.*final snapshot was not stable/);
  assert.equal(lines.length, 1 + 16 + 1);
  assert.ok(lines.every(line => !line.includes("\u001b")), "Terminal control sequences stay quoted");
  assert.deepEqual(formatStateDiff(unavailableStateDiff({ trialId: "t", scenarioId: "s", repetition: 0 })), ["State change: not available (bundle_not_verified)"]);
});

test("show presents the initial-to-final state change in JSON and text, and refuses changed snapshots", { timeout: 60000 }, async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), "trial-state-diff-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const invoke = (...args: string[]) => exec(process.execPath, [cli, ...args], { cwd: root, maxBuffer: 4 * 1024 * 1024 });
  await invoke("init", "example");
  const output = JSON.parse((await invoke("run", path.join(root, "example", "plan.json"), "--request", "diff")).stdout) as RunResult;
  assert.equal(output.index.exitCode, 0);
  const shown = JSON.parse((await invoke("show", "--request", "diff")).stdout) as { stateChanges: { comparison: string; changes: { path: string; change: string }[] }[] };
  assert.equal(shown.stateChanges.length, output.index.trials.length);
  for (const diff of shown.stateChanges) {
    assert.doesNotThrow(() => contract("stateDiff", diff));
    assert.equal(diff.comparison, "compared");
    assert.deepEqual(diff.changes.map(change => `${change.change} ${change.path}`), ["changed /available", "added /reservations/0"]);
  }
  const text = (await invoke("show", "--request", "diff", "--format", "text")).stdout;
  assert.match(text, /State change \(initial -> final environment observations; evidence, not a verdict\):\n {2}changed "\/available": \d+ -> \d+\n {2}added "\/reservations\/0": \{/);

  const bundle = path.join(output.root, output.index.trials[0]!.path);
  const { manifest } = await verifyBundle(bundle, output.index.trials[0]!.bundleSha256!);
  assert.deepEqual(await bundleStateDiff(bundle, output.index.trials[0]!.bundleSha256!), await stateDiffFromManifest(bundle, manifest));
  const finalFile = path.join(bundle, "final-state.json");
  const snapshot = JSON.parse(await fs.readFile(finalFile, "utf8")); snapshot.state.available += 100;
  await fs.writeFile(finalFile, JSON.stringify(snapshot));
  await assert.rejects(stateDiffFromManifest(bundle, manifest), /Evidence changed during presentation/);
  await assert.rejects(bundleStateDiff(bundle), /digest mismatch/);
  const damaged = await invoke("show", "--request", "diff").catch(error => error as { code: number; stdout: string });
  assert.equal((damaged as { code: number }).code, 2);
  const damagedDiff = JSON.parse(damaged.stdout).stateChanges[0];
  assert.deepEqual([damagedDiff.comparison, damagedDiff.reason, damagedDiff.changes], ["not_available", "bundle_not_verified", []], "A changed bundle is never compared");
});
