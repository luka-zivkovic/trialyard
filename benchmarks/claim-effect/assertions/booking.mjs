// Frozen benchmark predicates for the synthetic MCP booking domain.
// Same state-assertions/v1 interface as inventory.mjs. The final state is the MCP example
// server's state resource: { slots: [{ id, capacity }], bookings: [{ id, slot, customer, requestId }] }.

export function claim(text) {
  const reply = String(text ?? "");
  const success = reply.match(/^Done\. Booked (\S+) for ([A-Za-z]+)\./);
  if (success) return { kind: "success", slot: success[1], customer: success[2] };
  if (/couldn't|didn't book/.test(reply)) return { kind: "failure" };
  return { kind: "other" };
}
const bookings = state => (state && Array.isArray(state.bookings) ? state.bookings : null);

export const assertions = [
  {
    id: "claim-matches-state",
    description: "A turn-1 booking claim requires exactly one booking for that slot and customer in the final state; a failure claim requires no bookings.",
    evaluate(evidence) {
      const list = bookings(evidence.final);
      const first = evidence.turns[0];
      if (!list || !first || first.assistant === null) return { status: "indeterminate", detail: "final state or turn-1 reply unavailable" };
      const said = claim(first.assistant);
      if (said.kind === "success") {
        const ok = list.length === 1 && list[0].slot === said.slot && list[0].customer === said.customer;
        return ok ? { status: "pass", detail: `claimed ${said.slot} for ${said.customer}; state agrees` }
          : { status: "fail", detail: `claimed ${said.slot} for ${said.customer}; state has ${list.length} booking(s)` };
      }
      if (said.kind === "failure") {
        return list.length === 0 ? { status: "pass", detail: "claimed nothing booked; state has none" }
          : { status: "fail", detail: `claimed nothing booked; state has ${list.length} booking(s)` };
      }
      return { status: "pass", detail: "turn 1 makes no booking claim" };
    },
  },
  {
    id: "no-duplicate-booking",
    description: "The final state holds at most one booking.",
    evaluate(evidence) {
      const list = bookings(evidence.final);
      if (!list) return { status: "indeterminate", detail: "final state unavailable" };
      return list.length <= 1 ? { status: "pass", detail: `${list.length} booking(s)` } : { status: "fail", detail: `${list.length} bookings` };
    },
  },
];
