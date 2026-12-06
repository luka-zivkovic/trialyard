import * as fs from "node:fs/promises";
import * as path from "node:path";
import { contract } from "../contracts/validate.js";
import { parseJson } from "../contracts/strict-json.js";
import type { Fault, Plan } from "../contracts/types.js";
import { hash, jsonBytes, readJson, writeAtomic } from "./files.js";
import { resolvePlan, type ResolvedPlan } from "./plan.js";
import { runPlan, type RunResult } from "./run.js";

export interface MatrixSelection { tools: string[]; modes: Fault["mode"][]; invocation: number; }
export interface MatrixCell { id: string; fault: Fault | null; plan: string; inputSha256: string; }
export interface Matrix {
  schemaVersion: "trial-runner/matrix/v1";
  base: { planSha256: string; inputSha256: string };
  selection: MatrixSelection; cells: MatrixCell[];
}

const cellId = (fault: Fault | null): string => fault ? `${fault.tool}.${fault.mode}` : "baseline";

/** Pure expansion of a fault-free base plan into one plan per (tool, mode), plus a fault-free baseline cell.
 * Every cell is an ordinary plan: a copy of the base inputs whose only difference is environment.faultPlan. */
export function matrixCells(resolved: ResolvedPlan, selection: MatrixSelection, planName = "plan.json"): { files: Map<string, Buffer>; cells: Omit<MatrixCell, "inputSha256">[] } {
  if (resolved.plan.environment.faultPlan.length) throw new Error("A fault matrix needs a base plan without declared faults");
  const declared = resolved.tools.map(tool => tool.name);
  if (!selection.tools.length || !selection.modes.length) throw new Error("A fault matrix needs at least one tool and one mode");
  for (const tool of selection.tools) if (!declared.includes(tool)) throw new Error(`Fault matrix tool is not declared by the environment: ${tool}`);
  if (new Set(selection.tools).size !== selection.tools.length || new Set(selection.modes).size !== selection.modes.length) throw new Error("Fault matrix tools and modes must be distinct");
  if (!Number.isInteger(selection.invocation) || selection.invocation < 1 || selection.invocation > 10000) throw new Error("Fault invocation must be an integer from 1 to 10000");
  const faults: (Fault | null)[] = [null, ...selection.tools.flatMap(tool => selection.modes.map(mode => ({ tool, invocation: selection.invocation, mode })))];
  const files = new Map<string, Buffer>();
  const cells: Omit<MatrixCell, "inputSha256">[] = [];
  for (const fault of faults) {
    const id = cellId(fault), prefix = `cells/${id}/`;
    for (const [name, bytes] of resolved.files) if (name !== planName) files.set(prefix + name, bytes);
    const plan = parseJson(resolved.planBytes) as Plan;
    plan.id = `${plan.id}.${id}`.slice(0, 128);
    plan.environment.faultPlan = fault ? [fault] : [];
    files.set(prefix + planName, jsonBytes(contract<Plan>("plan", plan)));
    cells.push({ id, fault, plan: prefix + planName });
  }
  return { files, cells };
}

/** Write a matrix into a NEW directory. matrix.json is published last and pins each cell's resolved inputs. */
export async function generateMatrix(planFile: string, output: string, selection: Partial<MatrixSelection> & Pick<MatrixSelection, "modes">): Promise<{ matrix: Matrix; file: string }> {
  const resolved = await resolvePlan(planFile);
  const destination = path.resolve(output);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.mkdir(destination, { mode: 0o700 }).catch(error => { throw (error as NodeJS.ErrnoException).code === "EEXIST" ? new Error("Matrix output must be a new directory") : error; });
  try {
    const full: MatrixSelection = { tools: selection.tools ?? resolved.tools.map(tool => tool.name), modes: selection.modes, invocation: selection.invocation ?? 1 };
    const { files, cells } = matrixCells(resolved, full, path.basename(planFile));
    for (const [name, bytes] of files) await writeAtomic(path.join(destination, name), bytes);
    const matrix = await describeMatrix(destination, resolved, full, cells);
    const file = path.join(destination, "matrix.json");
    await writeAtomic(file, jsonBytes(matrix));
    return { matrix, file };
  } catch (error) { await fs.rm(destination, { recursive: true, force: true }); throw error; }
}

/** Resolve each written cell; the matrix records the exact input identity each cell must keep. */
export async function describeMatrix(root: string, base: ResolvedPlan, selection: MatrixSelection, cells: Omit<MatrixCell, "inputSha256">[]): Promise<Matrix> {
  const described: MatrixCell[] = [];
  for (const cell of cells) described.push({ ...cell, inputSha256: (await resolvePlan(path.join(root, cell.plan))).inputSha256 });
  return contract<Matrix>("matrix", { schemaVersion: "trial-runner/matrix/v1", base: { planSha256: hash(base.planBytes), inputSha256: base.inputSha256 }, selection, cells: described });
}

/** Load a matrix and confirm every cell still resolves to its recorded input identity. */
export async function loadMatrix(file: string): Promise<{ matrix: Matrix; root: string }> {
  const root = path.dirname(path.resolve(file));
  const matrix = contract<Matrix>("matrix", await readJson(root, path.basename(file)));
  if (new Set(matrix.cells.map(cell => cell.id)).size !== matrix.cells.length) throw new Error("Duplicate matrix cell");
  for (const cell of matrix.cells) {
    if (cell.id !== cellId(cell.fault)) throw new Error("Matrix cell identity does not match its fault");
    const resolved = await resolvePlan(path.join(root, cell.plan));
    if (resolved.inputSha256 !== cell.inputSha256) throw new Error(`Matrix cell ${cell.id} changed after generation`);
    const declared = resolved.plan.environment.faultPlan;
    if (JSON.stringify(declared) !== JSON.stringify(cell.fault ? [cell.fault] : [])) throw new Error(`Matrix cell ${cell.id} fault plan differs from the matrix`);
  }
  return { matrix, root };
}

export interface MatrixRunCell {
  id: string; fault: Fault | null; requestId: string; runId: string; exitCode: number | null; duplicate: boolean;
  trials: { scenarioId: string; repetition: number; execution: string; bundleSha256: string | null; bundle: string }[];
}

/** Run every cell sequentially with request IDs `<prefix>.<cell>`. Accepted requests are never replayed. */
export async function runMatrix(file: string, options: { requestPrefix: string; store: string; signal?: AbortSignal; secretEnvironment?: NodeJS.ProcessEnv }): Promise<{ exitCode: number; cells: MatrixRunCell[] }> {
  const { matrix, root } = await loadMatrix(file);
  const cells: MatrixRunCell[] = [];
  let exitCode = 0;
  for (const cell of matrix.cells) {
    if (options.signal?.aborted) { exitCode = 130; break; }
    const requestId = `${options.requestPrefix}.${cell.id}`;
    const result: RunResult = await runPlan(path.join(root, cell.plan), { requestId, store: options.store, signal: options.signal, secretEnvironment: options.secretEnvironment });
    cells.push({ id: cell.id, fault: cell.fault, requestId, runId: result.index.runId, exitCode: result.index.exitCode, duplicate: result.duplicate,
      trials: result.index.trials.map(trial => ({ scenarioId: trial.scenarioId, repetition: trial.repetition, execution: trial.execution, bundleSha256: trial.bundleSha256, bundle: path.join(result.root, trial.path) })) });
    if (result.index.exitCode === 130) { exitCode = 130; break; }
    if (result.index.exitCode !== 0) exitCode = 2;
  }
  return { exitCode, cells };
}
