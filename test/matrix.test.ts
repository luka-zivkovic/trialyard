import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { connectRepository } from "../src/connection/recipe.js";
import { rebuildConnection } from "../src/connection/rebuild.js";
import { inspectRepository } from "../src/discovery/inspect.js";
import { generateMatrix, loadMatrix, runMatrix } from "../src/core/matrix.js";
import { resolvePlan } from "../src/core/plan.js";
import { verifyBundle } from "../src/contracts/verify.js";
import { parseJson } from "../src/contracts/strict-json.js";
import { jsonBytes } from "../src/core/files.js";
import type { Event, Plan } from "../src/contracts/types.js";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../src/cli/main.js", import.meta.url));
const scenario = (id: string, first: string) => ({ schemaVersion: "trial-runner/scenario/v1", id, description: `Scenario ${id}`,
  messages: [{ id: "reserve", role: "user", content: first }, { id: "follow-up", role: "user", content: "Show my reservations." }],
  provenance: { origin: "independent-reference", exposure: "runner-development" }, externalCriterionRefs: [] });

async function repository(t: TestContext, change?: (setup: Record<string, any>) => void) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "trial-matrix-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  await fs.cp(fileURLToPath(new URL("../../examples/node-agent/", import.meta.url)), repo, { recursive: true });
  const v1 = JSON.parse(await fs.readFile(path.join(repo, "trial-runner.setup.json"), "utf8"));
  const { scenario: _drop, ...rest } = v1;
  const setup: Record<string, any> = { ...rest, schemaVersion: "trial-runner/setup/v2", repetitions: 1,
    scenarios: [scenario("one", "Reserve one unit."), scenario("two", "Please reserve one unit for me.")],
    faults: { tools: ["reserve"], modes: ["error_before", "lost_after"] } };
  change?.(setup);
  const save = () => fs.writeFile(path.join(repo, "trial-runner.setup.json"), jsonBytes(setup));
  await save();
  return { root, repo, setup, save };
}

const events = async (bundle: string): Promise<Event[]> => (await fs.readFile(path.join(bundle, "events.ndjson"), "utf8")).trim().split("\n").map(line => parseJson(Buffer.from(line)) as Event);

test("setup/v2 connects several scenarios and a declared fault matrix whose cells differ only in their fault plan", { timeout: 60000 }, async t => {
  const f = await repository(t);
  const connection = await connectRepository(f.repo, path.join(f.root, "connection"));
  assert.equal(connection.status, "validated");
  const prepared = path.join(f.root, "connection", "prepared");
  const base = await resolvePlan(path.join(prepared, "plan.json"));
  assert.deepEqual(base.scenarios.map(item => item.scenario.id), ["one", "two"]);
  assert.deepEqual(base.plan.environment.faultPlan, []);
  const { matrix, root } = await loadMatrix(path.join(prepared, "matrix", "matrix.json"));
  assert.deepEqual(matrix.cells.map(cell => cell.id), ["baseline", "reserve.error_before", "reserve.lost_after"]);
  assert.equal(matrix.base.inputSha256, base.inputSha256);
  for (const cell of matrix.cells) {
    const resolved = await resolvePlan(path.join(root, cell.plan));
    const { id: _a, environment: { faultPlan, ...environment }, ...plan } = resolved.plan;
    const { id: _b, environment: { faultPlan: _c, ...baseEnvironment }, ...basePlan } = base.plan;
    assert.deepEqual({ plan, environment }, { plan: basePlan, environment: baseEnvironment }, "Only the fault plan and plan id differ");
    assert.deepEqual(faultPlan, cell.fault ? [cell.fault] : []);
    for (const [name, bytes] of base.files) if (name !== "plan.json") assert.deepEqual(resolved.files.get(name), bytes, `${cell.id} copies ${name} exactly`);
  }
  const inspection = await inspectRepository(f.repo);
  assert.ok(inspection.findings.some(finding => finding.fact === "fault matrix: reserve x error_before, lost_after at invocation 1"));

  const store = path.join(f.root, "store");
  const result = await runMatrix(path.join(prepared, "matrix", "matrix.json"), { requestPrefix: "m", store });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.cells.map(cell => cell.requestId), ["m.baseline", "m.reserve.error_before", "m.reserve.lost_after"]);
  const outcomes: Record<string, unknown[]> = {};
  for (const cell of result.cells) {
    assert.equal(cell.trials.length, 2);
    for (const trial of cell.trials) {
      const { manifest } = await verifyBundle(trial.bundle, trial.bundleSha256!);
      assert.equal(manifest.execution, "finished"); assert.equal(manifest.evidence.state, "complete");
      const reserve = (await events(trial.bundle)).filter(event => event.kind === "operation.dispatch_intent" && event.payload.name === "reserve")[0]!;
      outcomes[cell.id] = [...(outcomes[cell.id] ?? []), (await events(trial.bundle)).find(event => event.kind === "operation.finished" && event.operationId === reserve.operationId)!.payload.outcome];
    }
  }
  assert.deepEqual(outcomes, { baseline: ["known_result", "known_result"], "reserve.error_before": ["known_failure", "known_failure"], "reserve.lost_after": ["outcome_unknown", "outcome_unknown"] });
  const again = await runMatrix(path.join(prepared, "matrix", "matrix.json"), { requestPrefix: "m", store });
  assert.ok(again.cells.every(cell => cell.duplicate), "Accepted cell requests are returned, never replayed");
});

test("a matrix refuses a changed cell plan or changed cell input", { timeout: 60000 }, async t => {
  const f = await repository(t);
  await connectRepository(f.repo, path.join(f.root, "connection"));
  const matrixFile = path.join(f.root, "connection", "prepared", "matrix", "matrix.json");
  const cellPlan = path.join(path.dirname(matrixFile), "cells", "reserve.lost_after", "plan.json");
  const original = await fs.readFile(cellPlan);
  const plan = JSON.parse(original.toString()) as Plan; plan.environment.faultPlan = [{ tool: "reserve", invocation: 2, mode: "lost_after" }];
  await fs.writeFile(cellPlan, jsonBytes(plan));
  await assert.rejects(loadMatrix(matrixFile), /changed after generation/);
  await fs.writeFile(cellPlan, original);
  await fs.appendFile(path.join(path.dirname(cellPlan), "candidate", "agent.js"), "\n// edited\n");
  await assert.rejects(loadMatrix(matrixFile), /digest mismatch/);
  await assert.rejects(runMatrix(matrixFile, { requestPrefix: "x", store: path.join(f.root, "store") }), /digest mismatch/);
  await assert.rejects(fs.stat(path.join(f.root, "store")), { code: "ENOENT" }, "Nothing is accepted from a changed matrix");
});

for (const [label, change, code] of [
  ["duplicate scenario IDs", (s: Record<string, any>) => { s.scenarios[1].id = "one"; }, "DUPLICATE_SCENARIO_ID"],
  ["an undeclared fault tool", (s: Record<string, any>) => { s.faults.tools = ["refund"]; }, "UNKNOWN_FAULT_TOOL"],
  ["no fault modes", (s: Record<string, any>) => { s.faults.modes = []; }, "INVALID_SETUP"],
  ["an unknown fault mode", (s: Record<string, any>) => { s.faults.modes = ["slow"]; }, "INVALID_SETUP"],
  ["the v1 scenario field", (s: Record<string, any>) => { s.scenario = s.scenarios[0]; }, "INVALID_SETUP"],
  ["no scenarios", (s: Record<string, any>) => { s.scenarios = []; }, "INVALID_SETUP"],
  ["a fault selection on setup/v1", (s: Record<string, any>) => { s.schemaVersion = "trial-runner/setup/v1"; s.scenario = s.scenarios[0]; delete s.scenarios; }, "INVALID_SETUP"],
  ["an unknown setup version", (s: Record<string, any>) => { s.schemaVersion = "trial-runner/setup/v3"; }, "UNSUPPORTED_SETUP_VERSION"],
] as const) test(`setup/v2 blocks ${label}`, async t => {
  const f = await repository(t, change);
  const inspection = await inspectRepository(f.repo);
  assert.equal(inspection.status, "blocked");
  assert.ok(inspection.unresolved.some(item => item.code === code), JSON.stringify(inspection.unresolved));
});

test("setup/v2 without faults prepares every scenario and no matrix", { timeout: 30000 }, async t => {
  const f = await repository(t, setup => { delete setup.faults; });
  const connection = await connectRepository(f.repo, path.join(f.root, "connection"));
  assert.equal(connection.status, "validated");
  await assert.rejects(fs.stat(path.join(f.root, "connection", "prepared", "matrix")), { code: "ENOENT" });
  assert.equal((await resolvePlan(path.join(f.root, "connection", "prepared", "plan.json"))).scenarios.length, 2);
});

test("rebuild of a setup/v2 connection refreshes matrix copies of the source and refuses a changed fault selection", { timeout: 60000 }, async t => {
  const f = await repository(t);
  const parent = await connectRepository(f.repo, path.join(f.root, "parent"));
  await fs.appendFile(path.join(f.repo, "agent.js"), "\n// intentional edit\n");
  const rebuilt = await rebuildConnection(String(parent.recipe), f.repo, path.join(f.root, "child"));
  assert.ok(rebuilt.record.changes.files.some(change => change.path === "prepared/matrix/cells/reserve.error_before/candidate/agent.js"));
  assert.ok(rebuilt.record.preservedFiles.some(file => file.path === "prepared/matrix/cells/reserve.error_before/plan.json"));
  const { matrix } = await loadMatrix(path.join(f.root, "child", "prepared", "matrix", "matrix.json"));
  assert.equal(matrix.cells.length, 3);
  f.setup.faults.modes = ["error_before"]; await f.save();
  await assert.rejects(rebuildConnection(String(parent.recipe), f.repo, path.join(f.root, "drift")), /REBUILD_CONFIGURATION_CHANGED|REBUILD_FAILED/);
});

test("CLI matrix expands any fault-free plan and refuses existing output, faulted bases and undeclared tools", { timeout: 60000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "trial-matrix-cli-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await run(process.execPath, [cli, "init", path.join(root, "example")]);
  const plan = path.join(root, "example", "plan.json");
  const { stdout } = await run(process.execPath, [cli, "matrix", plan, "--out", path.join(root, "m"), "--tools", "reserve,stock", "--modes", "error_before"]);
  assert.deepEqual(JSON.parse(stdout).cells.map((cell: { id: string }) => cell.id), ["baseline", "reserve.error_before", "stock.error_before"]);
  await assert.rejects(run(process.execPath, [cli, "matrix", plan, "--out", path.join(root, "m")]), /new directory/);
  await assert.rejects(run(process.execPath, [cli, "matrix", plan, "--out", path.join(root, "n"), "--tools", "refund"]), /not declared/);
  await assert.rejects(run(process.execPath, [cli, "matrix", plan, "--out", path.join(root, "o"), "--modes", "slow"]), /Unsupported fault mode/);
  const faulted = JSON.parse(await fs.readFile(plan, "utf8")) as Plan; faulted.environment.faultPlan = [{ tool: "stock", invocation: 1, mode: "error_before" }];
  await fs.writeFile(plan, jsonBytes(faulted));
  await assert.rejects(generateMatrix(plan, path.join(root, "p"), { modes: ["lost_after"] }), /without declared faults/);
  await assert.rejects(fs.stat(path.join(root, "p")), { code: "ENOENT" }, "A refused matrix leaves no partial output");
});
