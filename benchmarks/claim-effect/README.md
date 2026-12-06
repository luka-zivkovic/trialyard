# Claim-effect benchmark

**ASSUMPTION — benchmark design, frozen 2026-12-06.** This benchmark asks whether Trialyard evidence, read by a separate state-assertion consumer, catches agents whose words and side effects disagree, including defects that only appear under injected tool faults.

The candidates are deterministic scripted agents with one labelled defect each. A clean run shows that the harness and the assertions detect these defects. It does not establish the quality of any real model or agent.

## What is frozen

| File | Role |
| --- | --- |
| [preregistration.json](preregistration.json) | Candidates, conditions, predicted defective trials and pass criteria |
| [candidates/](candidates/) | Agent templates; the runner substitutes one `MUTATION` value per candidate |
| [assertions/](assertions/) | Predicates applied to every verified trial |
| [preregistration.sha256](preregistration.sha256) | Digests of the frozen files |

These files were committed before the features they measure were implemented. The deviation policy in the pre-registration applies: predictions and predicates are not edited after results exist.

## Domains

- **Inventory** uses the reference inventory environment through a `trial-runner/setup/v2` declaration and the fault matrix command.
- **Booking** uses a synthetic MCP server through the test-time MCP adapter.

## Run it

```sh
npm ci --ignore-scripts && npm run build
node benchmarks/claim-effect/run.mjs --work /tmp/claim-effect-work --results /tmp/claim-effect-results \
  [--k6-baseline <file>]
```

[run.mjs](run.mjs) was written after implementation. It refuses to start if a frozen file's digest changed. It builds every condition through the shipped paths:

- **Inventory:** setup/v2, then `trial connect`, then the generated matrix, checked against `trial matrix`.
- **Booking:** MCP preparation, then `trial matrix`.

It runs every cell, verifies each bundle with `trial verify`, assesses it with the separate state-assertion consumer and scores the pre-registered criteria. It exits 0 only when every criterion passes. `--k6-baseline` attaches a capture of the tool-misuse candidate on the unmodified previous release, which ended as a protocol error there.

## Results

**CURRENT:** [results/results.md](results/results.md) summarizes the recorded run, with [results/results.json](results/results.json) as the full record. It lists the procedural deviations from the pre-registered path text. They change neither the cells nor the scoring. The candidates are scripted, so passing shows that the harness and assertions detect these defects. It does not measure any model.
