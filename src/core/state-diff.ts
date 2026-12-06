import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { contract, snapshotContract } from "../contracts/validate.js";
import { parseJson } from "../contracts/strict-json.js";
import { verifyBundle } from "../contracts/verify.js";
import type { Manifest, Snapshot } from "../contracts/types.js";
import { hash, safeFile } from "./files.js";

export interface StateChange { path: string; change: "added" | "removed" | "changed"; before?: unknown; after?: unknown }
export interface StateDiff {
  schemaVersion: "trial-runner/state-diff/v1";
  trialId: string; scenarioId: string; repetition: number;
  comparison: "compared" | "not_available";
  reason: null | "bundle_not_verified" | "initial_state_missing" | "final_state_missing";
  /** A snapshot was redacted: compared values may be the whole-value REDACTED marker. */
  redacted: boolean;
  finalStable: boolean | null;
  changes: StateChange[]; truncated: boolean;
}

export const STATE_DIFF_LIMIT = 200;
const pointer = (segment: string | number): string => `/${String(segment).replace(/~/g, "~0").replace(/\//g, "~1")}`;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Structural difference between two JSON values as RFC 6901 paths. Arrays compare by index;
 * object keys compare in sorted order. Pure presentation of two environment observations: no verdict. */
export function stateChanges(before: unknown, after: unknown, limit = STATE_DIFF_LIMIT): { changes: StateChange[]; truncated: boolean } {
  const changes: StateChange[] = [];
  let truncated = false;
  const push = (change: StateChange): void => { if (changes.length < limit) changes.push(change); else truncated = true; };
  const walk = (a: unknown, b: unknown, at: string): void => {
    if (truncated) return;
    if (isRecord(a) && isRecord(b)) {
      for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
        const next = at + pointer(key);
        if (!Object.hasOwn(b, key)) push({ path: next, change: "removed", before: a[key] });
        else if (!Object.hasOwn(a, key)) push({ path: next, change: "added", after: b[key] });
        else walk(a[key], b[key], next);
      }
    } else if (Array.isArray(a) && Array.isArray(b)) {
      for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const next = at + pointer(i);
        if (i >= b.length) push({ path: next, change: "removed", before: a[i] });
        else if (i >= a.length) push({ path: next, change: "added", after: b[i] });
        else walk(a[i], b[i], next);
      }
    } else if (!isDeepStrictEqual(a, b)) push({ path: at, change: "changed", before: a, after: b });
  };
  walk(before, after, "");
  return { changes, truncated };
}

/** Diff the environment-observed initial and final snapshot states of a verified bundle. */
export async function bundleStateDiff(root: string, expectedSha256?: string): Promise<StateDiff> {
  const { manifest } = await verifyBundle(root, expectedSha256);
  return stateDiffFromManifest(root, manifest);
}

export async function stateDiffFromManifest(root: string, manifest: Manifest): Promise<StateDiff> {
  const read = async (name: string): Promise<Snapshot | null> => {
    const record = manifest.files.find(file => file.path === name);
    if (!record) return null;
    const bytes = await safeFile(root, name);
    if (bytes.length !== record.bytes || hash(bytes) !== record.sha256) throw new Error("Evidence changed during presentation");
    return snapshotContract(parseJson(bytes));
  };
  const initial = await read("initial-state.json"), final = await read("final-state.json");
  const base = { schemaVersion: "trial-runner/state-diff/v1" as const, trialId: manifest.trialId, scenarioId: manifest.scenarioId, repetition: manifest.repetition,
    redacted: ["initial-state.json", "final-state.json"].some(name => manifest.evidence.redactedPaths.includes(name)), finalStable: final ? final.stable : null };
  if (!initial || !final) return contract<StateDiff>("stateDiff", { ...base, comparison: "not_available", reason: initial ? "final_state_missing" : "initial_state_missing", changes: [], truncated: false });
  return contract<StateDiff>("stateDiff", { ...base, comparison: "compared", reason: null, ...stateChanges(initial.state, final.state) });
}

/** A state diff for a trial whose bundle could not be verified: nothing is compared. */
export function unavailableStateDiff(slot: { trialId: string; scenarioId: string; repetition: number }): StateDiff {
  return contract<StateDiff>("stateDiff", { schemaVersion: "trial-runner/state-diff/v1", trialId: slot.trialId, scenarioId: slot.scenarioId, repetition: slot.repetition,
    comparison: "not_available", reason: "bundle_not_verified", redacted: false, finalStable: null, changes: [], truncated: false });
}

/** State diffs for every trial of an inspected run, in index order. Only verified, finalized bundles are compared. */
export async function runStateDiffs(runRoot: string, trials: { trialId: string; scenarioId: string; repetition: number; path: string }[],
  inspected: { state: string; bundle: { sha256: string | null; verified: boolean } }[]): Promise<StateDiff[]> {
  const diffs: StateDiff[] = [];
  for (const [i, slot] of trials.entries()) {
    const observed = inspected[i]!;
    if (observed.state !== "finalized" || !observed.bundle.verified) { diffs.push(unavailableStateDiff(slot)); continue; }
    diffs.push(await bundleStateDiff(path.join(runRoot, slot.path), observed.bundle.sha256!));
  }
  return diffs;
}
