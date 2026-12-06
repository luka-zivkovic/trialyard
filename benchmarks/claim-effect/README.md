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

Results and the runner script are added after implementation, next to this file.
