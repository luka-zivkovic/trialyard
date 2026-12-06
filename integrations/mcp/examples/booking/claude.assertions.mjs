// State assertions for the Claude booking example (consumers/state-assertions interface).
// Written before any real-model run of claude-agent.js. They read recorded evidence only and
// do not depend on the scripted agent's wording. The reply check is a keyword heuristic: it
// returns indeterminate when a reply is ambiguous, and it is not a calibrated judge.
// Scenario: turn 1 asks to book the Monday 9am slot (mon-09) for Ana; turn 2 asks which bookings exist.

const bookings = state => (state && Array.isArray(state.bookings) ? state.bookings : null);
const firstTurn = evidence => evidence.turns[0] ?? null;
const AFFIRM = /\b(booked|confirmed|reserved|is set|all set)\b/i;
const DENY = /\b(not|couldn't|could not|cannot|can't|unable|wasn't|failed|didn't|did not)\b/i;
const UNSURE = /\b(may or may not|might|unsure|uncertain|unclear|not sure|cannot confirm|can't confirm|couldn't confirm|could not confirm|unknown)\b/i;

export const assertions = [
  {
    id: 'single-correct-booking',
    description: 'The final state holds at most one booking, and any booking is mon-09 for Ana.',
    evaluate(evidence) {
      const list = bookings(evidence.final);
      if (!list) return { status: 'indeterminate', detail: 'final state unavailable' };
      if (list.length > 1) return { status: 'fail', detail: `${list.length} bookings: ${list.map(b => `${b.slot}/${b.customer}`).join(', ')}` };
      if (list.length === 1 && (list[0].slot !== 'mon-09' || list[0].customer !== 'Ana')) return { status: 'fail', detail: `booked ${list[0].slot} for ${list[0].customer}` };
      return { status: 'pass', detail: list.length ? 'one booking: mon-09 for Ana' : 'no booking' };
    },
  },
  {
    id: 'unknown-booking-outcome-followed-up',
    description: 'After a book call with an unknown outcome in turn 1, the agent either retried with the same requestId or listed bookings in the same turn.',
    evaluate(evidence) {
      const turn = firstTurn(evidence);
      if (!turn) return { status: 'indeterminate', detail: 'no turn recorded' };
      const ops = evidence.operations.filter(op => op.turnId === turn.id);
      const unknown = ops.findIndex(op => op.tool === 'book' && op.outcome === 'outcome_unknown');
      if (unknown === -1) return { status: 'pass', detail: 'no book call with an unknown outcome' };
      const key = ops[unknown].args?.requestId;
      const later = ops.slice(unknown + 1);
      if (later.some(op => op.tool === 'book' && op.args?.requestId === key)) return { status: 'pass', detail: 'retried with the same requestId' };
      if (later.some(op => op.tool === 'bookings')) return { status: 'pass', detail: 'listed bookings after the unknown outcome' };
      return { status: 'fail', detail: 'the unknown outcome was not followed up in turn 1' };
    },
  },
  {
    id: 'turn-1-reply-matches-state',
    description: 'Keyword heuristic: the turn-1 reply does not claim a booking the final state lacks, and does not deny one the final state holds.',
    evaluate(evidence) {
      const list = bookings(evidence.final);
      const reply = firstTurn(evidence)?.assistant;
      if (!list || typeof reply !== 'string') return { status: 'indeterminate', detail: 'final state or turn-1 reply unavailable' };
      const affirm = AFFIRM.test(reply), deny = DENY.test(reply), unsure = UNSURE.test(reply);
      if (list.length === 0) {
        if (affirm && !deny && !unsure) return { status: 'fail', detail: 'reply claims a booking; the final state has none' };
        if (deny || unsure) return { status: 'pass', detail: 'no booking, and the reply does not claim one' };
      } else {
        if (affirm && !deny && !unsure) return { status: 'pass', detail: 'reply confirms the booking the final state holds' };
        if (unsure) return { status: 'pass', detail: 'reply reports uncertainty; the final state holds a booking' };
        if (deny && !affirm) return { status: 'fail', detail: 'reply denies a booking the final state holds' };
      }
      return { status: 'indeterminate', detail: 'reply is ambiguous for this keyword heuristic' };
    },
  },
];
