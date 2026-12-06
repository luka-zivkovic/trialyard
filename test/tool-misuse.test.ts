import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { prepareRepository } from "../src/discovery/prepare.js";
import { runPlan } from "../src/core/run.js";
import { REJECTED_PREFIX, verifyBundle } from "../src/contracts/verify.js";
import { verifyEvents } from "../src/contracts/events.js";
import { parseJson } from "../src/contracts/strict-json.js";
import { jsonBytes } from "../src/core/files.js";
import type { Event } from "../src/contracts/types.js";

async function prepared(t: TestContext, agent: string, mutate?: (setup: Record<string, any>) => void) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "trial-misuse-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  await fs.cp(fileURLToPath(new URL("../../examples/node-agent/", import.meta.url)), repo, { recursive: true });
  await fs.writeFile(path.join(repo, "agent.js"), agent);
  if (mutate) {
    const setup = JSON.parse(await fs.readFile(path.join(repo, "trial-runner.setup.json"), "utf8"));
    mutate(setup); await fs.writeFile(path.join(repo, "trial-runner.setup.json"), jsonBytes(setup));
  }
  await prepareRepository(repo, path.join(root, "out"));
  const run = (secretEnvironment?: NodeJS.ProcessEnv) => runPlan(path.join(root, "out", "plan.json"), { requestId: "misuse", store: path.join(root, "store"), secretEnvironment });
  const trial = async (result: Awaited<ReturnType<typeof run>>, index: number) => {
    const bundle = path.join(result.root, result.index.trials[index]!.path);
    const { manifest } = await verifyBundle(bundle);
    const events = (await fs.readFile(path.join(bundle, "events.ndjson"), "utf8")).trim().split("\n").map(line => parseJson(Buffer.from(line)) as Event);
    return { manifest, events };
  };
  const patchPlan = async (change: (plan: Record<string, any>) => void) => {
    const file = path.join(root, "out", "plan.json");
    const plan = JSON.parse(await fs.readFile(file, "utf8")); change(plan); await fs.writeFile(file, jsonBytes(plan));
  };
  return { run, trial, patchPlan };
}

const misusing = `export function createAgent() {
  return { async runTurn({ input, tool }) {
    if (!input.toLowerCase().includes("reserve")) return JSON.stringify(await tool("reservations", {}));
    const unknown = await tool("reserve_units", { key: "k", quantity: 1 });
    const invalid = await tool("reserve", { key: "k", quantity: "1" });
    const valid = await tool("reserve", { key: "k", quantity: 1 });
    return JSON.stringify({ unknown, invalid, valid: valid.outcome });
  } };
}
`;

test("D8 an unknown tool or schema-invalid arguments are recorded, never dispatched, returned to the agent, and the run continues", { timeout: 30000 }, async t => {
  const f = await prepared(t, misusing);
  const result = await f.run();
  assert.equal(result.index.exitCode, 0);
  assert.deepEqual(result.index.trials.map(slot => slot.execution), ["finished", "finished"]);
  for (const index of [0, 1]) {
    const { manifest, events } = await f.trial(result, index);
    assert.equal(manifest.evidence.state, "complete");
    const rejected = events.filter(event => event.kind === "operation.finished" && event.payload.outcome === "not_dispatched");
    assert.deepEqual(rejected.map(event => event.payload.error), [`${REJECTED_PREFIX} unknown tool`, `${REJECTED_PREFIX} arguments do not match the tool's input schema`]);
    for (const closure of rejected) {
      assert.equal(closure.source, "runner_observed");
      const intent = events.find(event => event.kind === "operation.dispatch_intent" && event.operationId === closure.operationId)!;
      assert.equal(intent.source, "runner_observed");
      assert.ok(!events.some(event => event.kind === "operation.dispatch_observed" && event.operationId === closure.operationId), "A rejected call is never dispatched");
    }
    const intents = events.filter(event => event.kind === "operation.dispatch_intent");
    assert.deepEqual(intents.map(event => event.payload.name), ["reserve_units", "reserve", "reserve", "reservations"]);
    assert.deepEqual(intents[1]!.payload.args, { key: "k", quantity: "1" }, "The invalid arguments are retained exactly as attempted");
    const reply = JSON.parse(String(events.find(event => event.kind === "assistant.turn")!.payload.content));
    assert.equal(reply.unknown.outcome, "not_dispatched"); assert.equal(reply.invalid.outcome, "not_dispatched"); assert.equal(reply.valid, "known_result");
    assert.equal(reply.unknown.value, null); assert.match(reply.invalid.error, /^Rejected before dispatch:/);
    // The independent replay accepts the vocabulary without a contract change.
    assert.doesNotThrow(() => verifyEvents(events, manifest.runId, manifest.trialId));
    assert.equal(manifest.operations.filter(operation => operation.outcome === "not_dispatched" && !operation.observed).length, 2);
  }
});

test("D8 a rejected call does not consume a declared fault invocation", { timeout: 30000 }, async t => {
  const f = await prepared(t, misusing);
  // The fault targets the first DISPATCHED reserve; the two rejected attempts never reach the environment.
  await f.patchPlan(plan => { plan.environment.faultPlan = [{ tool: "reserve", invocation: 1, mode: "error_before" }]; });
  const result = await f.run();
  const { manifest, events } = await f.trial(result, 0);
  assert.equal(manifest.execution, "finished");
  const finished = events.filter(event => event.kind === "operation.finished").map(event => event.payload.outcome);
  assert.deepEqual(finished, ["not_dispatched", "not_dispatched", "known_failure", "known_result"]);
});

test("D8 a runTurn exception keeps its bounded message", { timeout: 30000 }, async t => {
  const f = await prepared(t, `export function createAgent() { return { async runTurn() { throw new TypeError("lookup failed: " + "x".repeat(2000)); } }; }\n`);
  const result = await f.run();
  const { manifest, events } = await f.trial(result, 0);
  assert.equal(manifest.execution, "agent_error");
  const message = String(events.find(event => event.kind === "agent.error")!.payload.message);
  assert.match(message, /^Candidate runTurn failed: TypeError: lookup failed: x+/);
  assert.ok(Buffer.byteLength(JSON.stringify(message)) <= 1024, "Terminal text stays bounded");
});

test("D8 a runTurn exception that contains a bound secret is redacted whole, never partially", { timeout: 30000 }, async t => {
  const secret = "s3cret-value-for-test";
  const f = await prepared(t, `export function createAgent() { return { async runTurn() { throw new Error("auth failed with " + process.env.TEST_TOKEN); } }; }\n`,
    setup => { setup.agent.secretBindings = ["TEST_TOKEN"]; });
  const result = await f.run({ TEST_TOKEN: secret });
  const { manifest, events } = await f.trial(result, 0);
  assert.equal(manifest.execution, "agent_error");
  assert.equal(events.find(event => event.kind === "agent.error")!.payload.message, "REDACTED");
  assert.ok(manifest.evidence.gaps.includes("required_content_redacted"));
  assert.ok(!(await fs.readFile(path.join(result.root, result.index.trials[0]!.path, "events.ndjson"), "utf8")).includes(secret));
});

async function rewriteEvents(bundle: string, change: (events: Event[]) => void): Promise<void> {
  const file = path.join(bundle, "events.ndjson");
  const events = (await fs.readFile(file, "utf8")).trim().split("\n").map(line => JSON.parse(line) as Event);
  change(events);
  const bytes = Buffer.from(events.map(event => JSON.stringify(event)).join("\n") + "\n");
  await fs.writeFile(file, bytes);
  const manifestFile = path.join(bundle, "manifest.json");
  const manifest = JSON.parse(await fs.readFile(manifestFile, "utf8"));
  const { hash } = await import("../src/core/files.js");
  manifest.files = manifest.files.map((entry: { path: string }) => entry.path === "events.ndjson" ? { ...entry, bytes: bytes.length, sha256: hash(bytes) } : entry);
  await fs.writeFile(manifestFile, jsonBytes(manifest));
}

for (const [label, change, expected] of [
  ["a rejection forged onto a valid call", (events: Event[]) => {
    const intent = events.find(event => event.kind === "operation.dispatch_intent" && event.payload.name === "reserve")!;
    intent.payload.args = { key: "k", quantity: 1 };
  }, /Runner rejection recorded for a valid tool call/],
  ["an undeclared tool closed without the runner rejection", (events: Event[]) => {
    const intent = events.find(event => event.kind === "operation.dispatch_intent" && event.payload.name === "reserve_units")!;
    events.find(event => event.kind === "operation.finished" && event.operationId === intent.operationId)!.payload.error = "Stopped before environment dispatch";
  }, /Tool is not declared in pinned environment/],
  ["schema-invalid arguments closed without the runner rejection", (events: Event[]) => {
    const intent = events.find(event => event.kind === "operation.dispatch_intent" && event.payload.name === "reserve")!;
    events.find(event => event.kind === "operation.finished" && event.operationId === intent.operationId)!.payload.error = "Some other reason";
  }, /Tool arguments violate pinned schema/],
] as const) test(`D8 bundle verification rejects ${label}`, { timeout: 30000 }, async t => {
  const f = await prepared(t, misusing);
  const result = await f.run();
  const bundle = path.join(result.root, result.index.trials[0]!.path);
  await verifyBundle(bundle);
  await rewriteEvents(bundle, change);
  await assert.rejects(verifyBundle(bundle), expected);
});
