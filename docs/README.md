# Trialyard documentation

## Start and iterate

| Guide | Use it to |
| --- | --- |
| [Quickstart](../README.md#quickstart) | Run the independent local example. |
| [Node function setup](assisted-setup.md) | Connect a declared ESM agent to the reference environment. |
| [Connections and setup skill](connection-setup.md) | Retain a connection or guide a custom integration with an assistant. |
| [Source rebuilds](connection-rebuild.md) | Create a new source candidate while preserving trial configuration. |
| [Failure exercises](exercising-failures.md) | Try false claims, lost responses, fault matrices, refused tool calls, timeouts, and missing state. |
| [MCP tools](../integrations/mcp/README.md) | Run a Node function agent against your own MCP stdio server at test time, including a Claude example agent. |
| [Pi integration](../integrations/pi-webdesk/native-guide.md) | Run real Pi with controlled tools and a scripted provider. |

## Understand the evidence

| Guide | Covers |
| --- | --- |
| [Architecture and contracts](architecture-and-contracts.md) | Agent/environment boundaries, lifecycle, schemas, and identities. |
| [Runtime behavior](runtime-hardening.md) | Interruption, accounting, limits, and retained partial runs. |
| [Model accounting](model-accounting.md) | Capture modes, attempts, usage, and unknown observations. |
| [Credentials and exports](privacy-and-exports.md) | Explicit credential bindings, masking, and omission exports. |
| [Assessment handoff](evaluation-handoff.md) | Using execution evidence in a separate assessment. |
| [State assertions](../consumers/state-assertions/README.md) | Applying your own state predicates to verified bundles in a separate consumer. |
| [Claim-effect benchmark](../benchmarks/claim-effect/README.md) | A pre-registered detection check with scripted candidates and its recorded results. |
| [Ironside export](ironside-export.md) | Mapping one verified trial to Ironside native ingest, offline or by explicit POST. |

## Project direction

[Product charter](../PRODUCT.md) · [Decisions](decisions.md) · [Current support](current-preview.md) · [Implementation plan](implementation-plan.md) · [Contributing](../CONTRIBUTING.md)

The public repository starts from a curated snapshot of the earlier Trial Runner project. Private customer integrations, captured pilot evidence, and internal audit archives remain outside this checkout. The original `trial-runner/*/v1` identifiers are preserved for compatibility.
