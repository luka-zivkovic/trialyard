// The state-assertions/v1 evidence view: a read-only projection of one checked bundle.
// It contains recorded observations only. Nothing in it is a verdict.

const freeze = value => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.freeze(value); for (const child of Object.values(value)) freeze(child); }
  return value;
};

/** Build the frozen view from readBundle()'s result. */
export function evidenceView({ manifest, events, initial, final }) {
  const turns = [];
  for (const event of events) {
    if (event.kind === 'user.turn') turns.push({ id: event.turnId, user: event.payload.content, assistant: null });
    else if (event.kind === 'assistant.turn') { const turn = turns.findLast(t => t.id === event.turnId); if (turn) turn.assistant = event.payload.content; }
  }
  const operations = [];
  for (const event of events) {
    if (event.kind !== 'operation.dispatch_intent' || event.payload.boundary !== 'tool') continue;
    const closure = events.find(e => e.kind === 'operation.finished' && e.operationId === event.operationId);
    operations.push({ id: event.operationId, turnId: event.turnId, tool: event.payload.name, args: event.payload.args,
      outcome: closure?.payload.outcome ?? null, value: closure?.payload.value ?? null, error: closure?.payload.error ?? null,
      observed: events.some(e => e.kind === 'operation.dispatch_observed' && e.operationId === event.operationId) });
  }
  return freeze(structuredClone({
    schemaVersion: 'state-assertions/evidence/v1',
    trialId: manifest.trialId, scenarioId: manifest.scenarioId, repetition: manifest.repetition,
    execution: manifest.execution, evidenceState: manifest.evidence.state, gaps: manifest.evidence.gaps, cleanup: manifest.cleanup,
    turns, operations, initial: initial?.state ?? null, final: final?.state ?? null, finalStable: final ? final.stable : null,
  }));
}
