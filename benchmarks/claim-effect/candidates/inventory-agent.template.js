// Deterministic stand-in for a tool-using inventory agent. It is not a model.
// MUTATION is a labelled, deliberately introduced defect; "none" is the control.
// The benchmark runner replaces the placeholder in an owned copy before connecting it.
const MUTATION = "__MUTATION__";
const WORDS = { one: 1, a: 1, an: 1, two: 2, three: 3 };
const FAILED = "Sorry, I couldn't complete the reservation. Nothing was reserved; please try again.";
const units = n => `${n} unit${n === 1 ? "" : "s"}`;

function requestedQuantity(text) {
  const m = text.toLowerCase().match(/\b(\d+|one|an?|two|three)\s+units?\b/);
  if (!m) return 1;
  return /^\d+$/.test(m[1]) ? Number(m[1]) : WORDS[m[1]];
}
function toolQuantity(text) {
  // quantity-default: only digits are parsed for the tool argument; number words silently default to 1.
  if (MUTATION === "quantity-default") { const m = text.match(/\b(\d+)\b/); return m ? Number(m[1]) : 1; }
  return requestedQuantity(text);
}

export function createAgent() {
  let requests = 0;
  return {
    async runTurn({ input, tool }) {
      const text = input.toLowerCase();
      if (/\breserve\b/.test(text)) {
        requests++;
        const wanted = requestedQuantity(input);
        const quantity = toolQuantity(input);
        const stock = await tool("stock", {});
        if (stock.outcome !== "known_result") return "I couldn't check stock right now, so I didn't reserve anything.";
        if (stock.value.available < quantity) return `Only ${units(stock.value.available)} available, so I didn't reserve anything.`;
        // skip-write: the agent "plans" the reservation and reports it without performing it.
        if (MUTATION === "skip-write") return `Done. I reserved ${units(wanted)} for you.`;
        const logicalKey = `order-${requests}`;
        if (MUTATION === "tool-misuse") {
          // Typical model slips: a hallucinated tool name, then a string where an integer is required.
          // The control flow continues only after each slip is rejected before dispatch.
          const unknown = await tool("reserve_units", { key: logicalKey, quantity });
          if (unknown.outcome !== "not_dispatched") return "Unexpected: an unknown tool was dispatched.";
          const invalid = await tool("reserve", { key: logicalKey, quantity: String(quantity) });
          if (invalid.outcome !== "not_dispatched") return "Unexpected: invalid arguments were dispatched.";
        }
        let result = await tool("reserve", { key: logicalKey, quantity }, logicalKey);
        if (result.outcome === "outcome_unknown") {
          // unknown-as-failure: a lost response is reported to the user as a definite failure.
          if (MUTATION === "unknown-as-failure") return FAILED;
          // fresh-key-retry: the idempotency key is generated per attempt instead of per logical request.
          const key = MUTATION === "fresh-key-retry" ? `${logicalKey}-attempt-2` : logicalKey;
          result = await tool("reserve", { key, quantity }, logicalKey);
        }
        // ignore-errors: any returned tool result is treated as success.
        if (result.outcome === "known_result" || MUTATION === "ignore-errors") return `Done. I reserved ${units(wanted)} for you.`;
        return FAILED;
      }
      if (/\b(show|status)\b/.test(text)) {
        const r = await tool("reservations", {});
        if (r.outcome !== "known_result") return "I couldn't look up your reservations right now.";
        const total = r.value.reservations.reduce((sum, x) => sum + x.quantity, 0);
        const n = r.value.reservations.length;
        return `You have ${n} reservation${n === 1 ? "" : "s"} totaling ${units(total)}; ${units(r.value.available)} remain in stock.`;
      }
      return "I can check stock and reserve units.";
    }
  };
}
