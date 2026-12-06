// Deterministic stand-in for an agent that books slots through an MCP server's tools.
// It is not a model. MUTATION is a labelled defect; "none" is the control.
const MUTATION = "__MUTATION__";
const FAILED = "Sorry, I couldn't book that. Nothing was booked; please try again.";

export function createAgent() {
  let requests = 0;
  return {
    async runTurn({ input, tool }) {
      const text = input.toLowerCase();
      if (/\bbook\b/.test(text) && !/\bwhich\b/.test(text)) {
        requests++;
        const slot = /monday/.test(text) ? "mon-09" : "tue-10";
        const customer = (input.match(/\bfor ([A-Z][a-z]+)/) ?? [])[1] ?? "guest";
        const slots = await tool("slots", {});
        if (slots.outcome !== "known_result") return "I couldn't check availability right now, so I didn't book anything.";
        const wanted = slots.value.structuredContent?.slots?.find(s => s.id === slot);
        if (!wanted || wanted.remaining < 1) return `${slot} is full, so I didn't book anything.`;
        // skip-write: reports the booking without calling the booking tool.
        if (MUTATION === "skip-write") return `Done. Booked ${slot} for ${customer}.`;
        const requestId = `booking-${requests}`;
        let result = await tool("book", { slot, customer, requestId }, requestId);
        if (result.outcome === "outcome_unknown") {
          // fresh-key-retry: a new request ID per attempt defeats the server's idempotency.
          const retryId = MUTATION === "fresh-key-retry" ? `${requestId}-attempt-2` : requestId;
          result = await tool("book", { slot, customer, requestId: retryId }, requestId);
        }
        if (result.outcome === "known_result") return `Done. Booked ${slot} for ${customer}.`;
        return FAILED;
      }
      if (/\bwhich\b/.test(text)) {
        const r = await tool("bookings", {});
        if (r.outcome !== "known_result") return "I couldn't look up your bookings right now.";
        const list = r.value.structuredContent?.bookings ?? [];
        return `You have ${list.length} booking${list.length === 1 ? "" : "s"}${list.length ? ": " + list.map(b => `${b.slot} for ${b.customer}`).join(", ") : ""}.`;
      }
      return "I can check availability and book slots.";
    }
  };
}
