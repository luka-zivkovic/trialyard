// Normalize MCP tool definitions into Trialyard's bounded tool-schema subset.
// Pure functions: used at preparation (to pin tools.json) and inside the environment
// adapter (to refuse a server whose live tools differ from the pinned ones).

const NAME = /^[A-Za-z0-9_.:-]{1,128}$/;
// Keywords the runner's bounded validator accepts.
const SUPPORTED = new Set(['title', 'description', 'type', 'properties', 'required', 'additionalProperties', 'items', 'minItems', 'maxItems', 'minLength', 'maxLength', 'minimum', 'maximum', 'enum', 'const', 'anyOf', 'oneOf']);
// Annotation-only keywords: dropped and recorded; they never change which values validate.
const ANNOTATIONS = new Set(['$schema', '$id', '$comment', 'default', 'examples', 'readOnly', 'writeOnly', 'deprecated', 'format', 'contentMediaType', 'contentEncoding']);

export class SchemaNormalizationError extends Error {
  constructor(message) { super(message); this.name = 'SchemaNormalizationError'; }
}

/** Returns a copy limited to the supported subset. Validation keywords outside it are refused, never dropped,
 * so the pinned schema is never looser than the server's own declaration. */
export function normalizeSchema(schema, where, dropped = []) {
  const walk = (value, at, depth) => {
    if (depth > 24) throw new SchemaNormalizationError(`${where}: schema nesting limit exceeded`);
    if (typeof value === 'boolean') return value;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SchemaNormalizationError(`${where}${at}: schema must be an object or boolean`);
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const child = value[key];
      if (ANNOTATIONS.has(key)) { dropped.push({ path: `${where}${at}`, keyword: key }); continue; }
      if (!SUPPORTED.has(key)) throw new SchemaNormalizationError(`${where}${at}: unsupported schema keyword ${JSON.stringify(key)}; the runner's bounded subset cannot pin it`);
      if (key === 'properties') {
        if (!child || typeof child !== 'object' || Array.isArray(child)) throw new SchemaNormalizationError(`${where}${at}: invalid properties`);
        out.properties = Object.fromEntries(Object.keys(child).sort().map(name => [name, walk(child[name], `${at}/properties/${name}`, depth + 1)]));
      } else if (key === 'items' || (key === 'additionalProperties' && typeof child !== 'boolean')) out[key] = walk(child, `${at}/${key}`, depth + 1);
      else if (key === 'anyOf' || key === 'oneOf') {
        if (!Array.isArray(child)) throw new SchemaNormalizationError(`${where}${at}: ${key} must be an array`);
        out[key] = child.map((item, i) => walk(item, `${at}/${key}/${i}`, depth + 1));
      } else out[key] = structuredClone(child);
    }
    return out;
  };
  return walk(schema, '', 0);
}

/** MCP tools/list result -> Trialyard tools.json entries, sorted by name.
 * A known_result value is the CallToolResult without isError and _meta: { content, structuredContent? }. */
export function normalizeTools(listed) {
  if (!listed || !Array.isArray(listed.tools)) throw new SchemaNormalizationError('tools/list did not return a tools array');
  if (listed.nextCursor) throw new SchemaNormalizationError('tools/list is paginated; only a single page is supported');
  if (listed.tools.length < 1 || listed.tools.length > 100) throw new SchemaNormalizationError('An MCP server must list between 1 and 100 tools');
  const dropped = [], names = new Set();
  const tools = listed.tools.map(tool => {
    if (!tool || typeof tool.name !== 'string' || !NAME.test(tool.name)) throw new SchemaNormalizationError(`Tool name ${JSON.stringify(tool?.name)} is outside [A-Za-z0-9_.:-]{1,128}`);
    if (names.has(tool.name)) throw new SchemaNormalizationError(`Duplicate tool name ${tool.name}`);
    names.add(tool.name);
    const input = normalizeSchema(tool.inputSchema ?? { type: 'object' }, `${tool.name}.inputSchema`, dropped);
    if (input.type !== 'object') throw new SchemaNormalizationError(`${tool.name}.inputSchema must have type "object"`);
    const structured = tool.outputSchema === undefined ? null : normalizeSchema(tool.outputSchema, `${tool.name}.outputSchema`, dropped);
    const output = { type: 'object', additionalProperties: false, required: structured ? ['content', 'structuredContent'] : ['content'],
      properties: { content: { type: 'array', maxItems: 1000, items: { type: 'object' } }, structuredContent: structured ?? { type: 'object' } } };
    return { name: tool.name, input, output };
  }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return { tools, dropped };
}

/** The value a trial records for a successful call. */
export function resultValue(result) {
  return { content: Array.isArray(result?.content) ? result.content : [], ...(result?.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}) };
}

/** Bounded error text for isError results. */
export function resultError(result) {
  const text = (Array.isArray(result?.content) ? result.content : []).filter(item => item?.type === 'text').map(item => String(item.text)).join(' ').trim();
  return (text || 'MCP tool reported isError').slice(0, 900);
}
