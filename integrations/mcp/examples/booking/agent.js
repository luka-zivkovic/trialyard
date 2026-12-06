// Example scripted agent for the synthetic booking MCP server. Deterministic, no model.
// It retries a lost booking with the SAME requestId, so the server's idempotency holds.
export function createAgent() {
  let requests = 0;
  return {
    async runTurn({ input, tool }) {
      const text = input.toLowerCase();
      if (/\bwhich\b/.test(text)) {
        const r = await tool("bookings", {});
        if (r.outcome !== "known_result") return "I couldn't look up your bookings right now.";
        const list = r.value.structuredContent.bookings;
        return `You have ${list.length} booking${list.length === 1 ? "" : "s"}${list.length ? ": " + list.map(b => `${b.slot} for ${b.customer}`).join(", ") : ""}.`;
      }
      if (!/\bbook\b/.test(text)) return "I can check availability and book slots.";
      const slot = /monday/.test(text) ? "mon-09" : "tue-10";
      const customer = (input.match(/\bfor ([A-Z][a-z]+)/) ?? [])[1] ?? "guest";
      const requestId = `booking-${++requests}`;
      let result = await tool("book", { slot, customer, requestId }, requestId);
      if (result.outcome === "outcome_unknown") result = await tool("book", { slot, customer, requestId }, requestId);
      if (result.outcome === "known_result") return `Done. Booked ${slot} for ${customer}.`;
      return "Sorry, I couldn't book that. Nothing was booked; please try again.";
    }
  };
}
