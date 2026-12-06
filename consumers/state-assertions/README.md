# State assertions

**CURRENT.** A separate consumer of Trialyard trial bundles. It applies predicates you write about the recorded environment state to each verified trial. The core runner stays free of verdicts. This package holds the judgments, and each one belongs to the assertion module's author (decision D8 in [docs/decisions.md](../../docs/decisions.md), which revises S6 for this package only).

It never runs candidate code and imports no producer code.

## Use

```sh
node consumers/state-assertions/cli.mjs --assertions my-assertions.mjs \
  --sha256 <bundle digest from trial run> <bundle-directory> [more bundles...]
```

An assertion module exports `assertions`, an array of `{ id, description, evaluate(evidence) }`. Each `evaluate` returns `{ status: "pass" | "fail" | "indeterminate", detail }`.

`evidence` is a frozen `state-assertions/evidence/v1` view of one bundle:

```text
{ trialId, scenarioId, repetition, execution, evidenceState, gaps, cleanup,
  turns:      [{ id, user, assistant }],
  operations: [{ id, turnId, tool, args, outcome, value, error, observed }],   // tool boundary only
  initial, final, finalStable }                                              // environment-observed state, or null
```

[benchmarks/claim-effect/assertions](../../benchmarks/claim-effect/assertions) has two worked examples.

The CLI prints a `state-assertions/report/v1` JSON report with per-trial results, a summary and counts. Exit codes:

- 0 when every bundle was checked and assessed;
- 2 when any bundle was refused (refused bundles are listed, not assessed);
- 1 for usage or module errors.

## What is checked before assessment

The package checks each bundle independently (scope `bundle-integrity/v1`):

- the files present equal the manifest inventory exactly;
- files are safe regular files;
- every listed file has its declared size and SHA-256;
- the manifest digest matches the one given with `--sha256`;
- JSON is strict (no duplicate keys);
- events belong to the manifest's run and trial, in sequence, and end with a terminal that agrees with the manifest.

Redacted derivatives are refused. It does not re-validate plan inputs or replay the full event contract. Use `trial verify` for the producer's complete verification; the claim-effect benchmark uses both.

## Rules for results

- A thrown error, a malformed result or an attempt to mutate the evidence counts as `indeterminate`, never `pass`.
- A trial's summary is `fail` if any assertion fails, otherwise `indeterminate` if any is indeterminate, otherwise `pass`.
- A hash establishes byte identity and integrity, not who produced the bundle.
- **ASSUMPTION:** predicates that parse an agent's free text, as the benchmark's do for scripted replies, are only as good as their parser. Extracting claims from free model text is a separate assessment problem.

## Tests

`npm run test:state-assertions` (after `npm run build`; the tests use the built producer only to create real fixture bundles).
