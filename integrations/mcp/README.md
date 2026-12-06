# Test-time MCP adapter

**CURRENT.** This integration runs a Node function agent against a Model Context Protocol (MCP) server that speaks the stdio transport. Trialyard routes each tool call to a fresh server started for that trial, applies declared faults at the MCP boundary and records the usual evidence. It is test-time only. It is never a serving proxy, and the server is operator-trusted code, not sandboxed (decision D8 in [docs/decisions.md](../../docs/decisions.md)).

## What you provide

A project directory with `trial-runner.mcp.json` (`trialyard-mcp/setup/v1`, schema in [setup.schema.json](setup.schema.json)), plus the files it names. `--declaration <file>` selects another `.json` declaration in the same project, so one project can hold several agents for the same server:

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

### Claude example agent

**CURRENT:** [claude-agent.js](examples/booking/claude-agent.js) drives the same server with Claude through the Messages API (raw `node:https`, because the template installs no packages). Two declarations select it:

| Declaration | Bindings | Use when |
| --- | --- | --- |
| [claude.mcp.json](examples/booking/claude.mcp.json) | `ANTHROPIC_API_KEY` | The machine reaches `api.anthropic.com` directly |
| [claude-proxied.mcp.json](examples/booking/claude-proxied.mcp.json) | `ANTHROPIC_API_KEY`, `TRIALYARD_HTTPS_PROXY`, `TRIALYARD_CA_FILE` | Outbound HTTPS goes through a proxy, possibly one that re-terminates TLS |

The agent worker sees only `PATH`, `LANG`, `TZ` and declared bindings, so a proxy URL and CA file path reach it as bindings. They are not secrets, but the runner masks them like secrets: any recorded text that contains one is replaced whole. The agent writes `<proxy>` and `<ca-file>` in its own error messages, so they stay readable.

What the agent does:

- Requests `claude-opus-5-5` with `max_tokens` 4096, no sampling parameters and the model's default thinking and effort.
- **Server-side fallback is on** (`fallbacks: "default"` with the `server-side-fallback-2026-07-01` beta header). A declined request can be answered by another model. Each recorded model result carries the model the API reported and `fallbackUsed`.
- Records every attempt with the `ModelRecorder` (`modelCapture: "accounted"`). It records intent before the request and `observed` once the body is written to the connection. Usage is recorded when the API reports it. A retry is a new attempt with the same logical call ID. It retries once on 408, 429, 5xx and 529 responses and on transport failures.
- Sends thinking blocks back unchanged and keeps the conversation append-only. It records thinking blocks only as `{ type }` markers, without text or signature.
- Maps tool outcomes to `tool_result` blocks. An unknown outcome is described as possibly applied. The `book` call's `requestId` becomes its logical call ID.

[claude.assertions.mjs](examples/booking/claude.assertions.mjs) holds three model-agnostic checks for the [state-assertion consumer](../../consumers/state-assertions/README.md), written before any real-model run:

- at most one booking, and it is the requested one;
- an unknown `book` outcome is followed up;
- the turn-1 reply does not contradict the final state. This check is a keyword heuristic that returns indeterminate when a reply is ambiguous.

**CURRENT, offline only:** [claude-agent.test.mjs](claude-agent.test.mjs) runs the agent against a scripted fake Messages API behind a local CONNECT proxy with a throwaway certificate. It checks:

- request headers and body;
- the retry of an overloaded request;
- model accounting;
- refused connections recorded as `not_dispatched`;
- that no key or thinking signature reaches the evidence;
- every cell of a `book` fault matrix;
- a known-defect control that the assertions must catch.

No network, key or model is involved, so these tests say nothing about how a real model behaves.

**TARGET — real-model run, not yet done.** No real-model result exists in this repository. To produce one, run the commands below on a machine with Node 24.x, an Anthropic API key and network access to `api.anthropic.com`. **ASSUMPTION:** the run makes roughly 50 Messages API requests, a few US dollars or less at list price.

```sh
# In the Trialyard checkout
npm ci --ignore-scripts && npm run build
CHECKOUT="$PWD"
trial() { node "$CHECKOUT/dist/src/cli/main.js" "$@"; }

# Direct access: claude.mcp.json. Behind a proxy: claude-proxied.mcp.json plus the two exports below.
node integrations/mcp/prepare.mjs integrations/mcp/examples/booking --out /tmp/claude-booking --declaration claude-proxied.mcp.json
export TRIALYARD_HTTPS_PROXY="$HTTPS_PROXY"          # proxy URL
export TRIALYARD_CA_FILE=/path/to/proxy-ca-bundle.pem  # PEM bundle that includes the proxy's CA
# ANTHROPIC_API_KEY must already be set in this shell. Never write it to a file in the project or output directory.
# If a proxy injects the key, set ANTHROPIC_API_KEY to a placeholder of 8+ characters; the proxy replaces the header.

cd /tmp/claude-booking
trial run plan.json --request claude-baseline --store .trial-runs
trial show --request claude-baseline --store .trial-runs --format text
trial matrix plan.json --out fault-matrix --tools book --modes error_before,lost_after
trial run-matrix fault-matrix/matrix.json --request claude-faults --store .trial-runs

# Assess every printed bundle (repeat --sha256 <digest> <bundle> for each trial)
node "$CHECKOUT/consumers/state-assertions/cli.mjs" --assertions "$CHECKOUT/integrations/mcp/examples/booking/claude.assertions.mjs" \
  --sha256 <bundle-digest> <bundle-directory>
```

Report what the evidence shows: execution, evidence and cleanup per trial; the model operations and the models the API reported; whether fallback was used; and the assertion results with their details. A small number of runs of one scenario is a smoke test of a real agent. It is not a quality measurement.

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
- a generated fault matrix over the booking plan;
- refusal of an unsafe or missing `--declaration` file.

[test-server.mjs](test-server.mjs) is a configurable server used only by those tests. [claude-agent.test.mjs](claude-agent.test.mjs) is the offline Claude agent qualification described above. It also runs under `npm run test:mcp` and needs the `openssl` command.
