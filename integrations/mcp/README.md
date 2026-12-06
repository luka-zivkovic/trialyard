# Test-time MCP adapter

**CURRENT.** This integration runs a Node function agent against a Model Context Protocol (MCP) server that speaks the stdio transport. Trialyard routes each tool call to a fresh server started for that trial, applies declared faults at the MCP boundary and records the usual evidence. It is test-time only. It is never a serving proxy, and the server is operator-trusted code, not sandboxed (decision D8 in [docs/decisions.md](../../docs/decisions.md)).

## What you provide

A project directory with `trial-runner.mcp.json` (`trialyard-mcp/setup/v1`, schema in [setup.schema.json](setup.schema.json)), plus the files it names:

- **agent**: the same Node function contract as core setup (`createAgent()` returning `runTurn(context)`).
- **server**: `argv` (`["node", "<file>", ...]`), the server files, the URI of a state resource, and a call timeout.
- **fixture**: the initial state and its schema, in the runner's bounded schema subset.
- **scenarios** and **repetitions**.

### Server requirements

The server has to be seedable and observable for each trial:

1. At startup it reads its initial state from the JSON file named by the `TRIALYARD_MCP_STATE_FILE` environment variable.
2. `resources/read` on the declared state resource returns the current state as JSON text.
3. Tool `inputSchema` and `outputSchema` stay inside the runner's bounded subset. Annotation keywords (`$schema`, `default`, `format`, `examples` and similar) are dropped and recorded. Validation keywords outside the subset, such as `pattern` or `$ref`, are refused rather than loosened.

These requirements are what make a trial repeatable. A production server usually needs a thin test wrapper to meet them.

## Prepare and run

```sh
npm run build
node integrations/mcp/prepare.mjs integrations/mcp/examples/booking --out /tmp/booking-trial
cd /tmp/booking-trial
trial run plan.json --request first --store .trial-runs
trial show --request first --store .trial-runs --format text
trial matrix plan.json --out fault-matrix --tools book --modes error_before,lost_after
trial run-matrix fault-matrix/matrix.json --request faults --store .trial-runs
```

Preparation **starts the server once**. It lists the server's tools, pins them in `tools.json`, and checks that the state resource equals the declared initial state. No agent code runs during preparation. `mcp-preparation.json` records the sources, the digest of the `tools/list` result, the dropped annotations and the plan's input identity.

## How a trial maps to MCP

| Step | Behaviour |
| --- | --- |
| Prepare | New lease directory in the trial workspace; the fixture is written to `state.json`; a fresh server starts; `tools/list` must equal the pinned tools, or the trial is `not_started`; the state resource must equal the fixture |
| Tool call | The runner records intent; the adapter acknowledges dispatch, then calls `tools/call` |
| Result | `isError: true` → `known_failure` with the text content; a JSON-RPC error → `known_failure`; otherwise `known_result` with value `{ content, structuredContent? }` |
| Lost connection | A timeout or server exit after dispatch → `outcome_unknown`, since the effect cannot be known |
| Faults | `error_before`: the server is not called. `lost_after`: the server executes and the reply is withheld (`outcome_unknown`). `hang`: no reply |
| Snapshot | `resources/read` on the state resource; if the server is gone, the snapshot is missing and the evidence is incomplete, not invented |
| Cleanup | The adapter stops the server (stdin close, then TERM, then KILL), removes the lease directory and reports cleanup succeeded only after both are confirmed |

## Example

[examples/booking](examples/booking) is a synthetic booking server with tools `slots`, `book` (idempotent by `requestId`) and `bookings`. It has a matching scripted agent and fixture. It is the domain used by the booking half of [benchmarks/claim-effect](../../benchmarks/claim-effect/README.md).

## Limits

- **CURRENT:** stdio transport only. Node servers only (`argv[0]` must be `node`, resolved to the running Node executable). A single page of `tools/list`. The client sends no sampling, roots or elicitation; server requests for them are refused.
- **CURRENT:** the server inherits only `PATH` (the Node directory), `LANG`, `TZ` and `TRIALYARD_MCP_STATE_FILE`. Credentials are not passed to it.
- **ASSUMPTION:** a wrapper that seeds and exposes state does not change the server's tool behaviour. Trialyard cannot check this.
- A scripted agent passing these trials shows that the harness works. It says nothing about real-agent quality.

## Tests

`npm run build && npm run test:mcp` runs [mcp.test.mjs](mcp.test.mjs). The tests cover:

- schema normalization and refusals;
- the stdio client;
- preparation, with eight refusal cases;
- a fresh server per repetition and bundle verification;
- every outcome mapping, including a server crash after dispatch;
- a server whose live tools drift from the pinned ones;
- a generated fault matrix over the booking plan.

[test-server.mjs](test-server.mjs) is a configurable server used only by those tests.
