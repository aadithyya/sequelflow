export type AstRecord = Record<string, unknown>;

export interface AstNodeRef {
  readonly type: string;
  readonly body: AstRecord;
}

const STATEMENT_NODE = /Stmt$/;

export function isRecord(value: unknown): value is AstRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown): AstRecord | undefined {
  return isRecord(value) ? value : undefined;
}

/**
 * PostgreSQL's JSON AST wraps every node in an object with exactly one key.
 * Arrays and scalar fields are not AST nodes.
 */
export function asNode(value: unknown): AstNodeRef | undefined {
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 1) return undefined;
  const type = keys[0];
  if (!type) return undefined;
  const body = asRecord(value[type]);
  if (!body) return undefined;
  return { type, body };
}

export function isStatementNode(value: unknown): AstNodeRef | undefined {
  const node = asNode(value);
  return node && STATEMENT_NODE.test(node.type) ? node : undefined;
}

export function stringValue(value: unknown): string | undefined {
  const node = asNode(value);
  if (!node || node.type !== 'String') return undefined;
  const sval = node.body.sval;
  return typeof sval === 'string' ? sval : undefined;
}

export function integerValue(value: unknown): number | undefined {
  const node = asNode(value);
  if (!node || node.type !== 'Integer') return undefined;
  const ival = node.body.ival;
  return typeof ival === 'number' ? ival : undefined;
}

export function nodeArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function isInlineRangeVar(value: unknown): value is AstRecord {
  return (
    isRecord(value) &&
    typeof value.relname === 'string' &&
    typeof value.relpersistence === 'string' &&
    typeof value.inh === 'boolean'
  );
}

export function nodeField(body: AstRecord, key: string): unknown {
  return body[key];
}

export function booleanField(body: AstRecord, key: string): boolean | undefined {
  const value = body[key];
  return typeof value === 'boolean' ? value : undefined;
}

export function textField(body: AstRecord, key: string): string | undefined {
  const value = body[key];
  return typeof value === 'string' ? value : undefined;
}

export interface WalkOptions {
  readonly maxNodes?: number;
  readonly maxDepth?: number;
  readonly visit?: (node: AstNodeRef, depth: number) => void;
}

export interface WalkResult {
  readonly nodeTypes: ReadonlyMap<string, number>;
  readonly truncated: boolean;
  readonly visited: number;
  readonly maxDepthReached: number;
}

const DEFAULT_MAX_NODES = 100_000;
const DEFAULT_MAX_DEPTH = 200;

/**
 * Walks an AST iteratively. The node and depth budgets are deliberate: parser
 * output is untrusted and must not be able to exhaust the extension host.
 */
export function walkAst(root: unknown, options: WalkOptions = {}): WalkResult {
  const maxNodes = options.maxNodes ?? DEFAULT_MAX_NODES;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const counts = new Map<string, number>();
  let visited = 0;
  let truncated = false;
  let maxDepthReached = 0;

  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item) break;
    if (item.depth > maxDepth) {
      truncated = true;
      continue;
    }
    maxDepthReached = Math.max(maxDepthReached, item.depth);
    if (visited >= maxNodes) {
      truncated = true;
      break;
    }
    visited += 1;

    if (Array.isArray(item.value)) {
      for (let i = item.value.length - 1; i >= 0; i -= 1) {
        stack.push({ value: item.value[i], depth: item.depth + 1 });
      }
      continue;
    }
    if (!isRecord(item.value)) continue;

    const node = asNode(item.value);
    if (node) {
      counts.set(node.type, (counts.get(node.type) ?? 0) + 1);
      options.visit?.(node, item.depth);
    } else if (isInlineRangeVar(item.value)) {
      // PostgreSQL embeds RangeVar as a plain object in relation/into fields
      // while wrapping it as {RangeVar: ...} in fromClause.
      counts.set('RangeVar', (counts.get('RangeVar') ?? 0) + 1);
      options.visit?.({ type: 'RangeVar', body: item.value }, item.depth);
    }
    // Still descend into node bodies and non-node objects. PostgreSQL node
    // wrappers have a single key; walking both preserves future compatibility.
    for (const value of Object.values(item.value)) {
      stack.push({ value, depth: item.depth + 1 });
    }
  }

  return { nodeTypes: counts, truncated, visited, maxDepthReached };
}
