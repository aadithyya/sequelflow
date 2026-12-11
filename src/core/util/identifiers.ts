/** Quote a PostgreSQL identifier from trusted catalog metadata. */
export function quoteIdent(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export function qualifiedName(schema: string, name: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(name)}`;
}

export function literal(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function parseTableName(value: string): { schema: string; name: string } | undefined {
  const dot = value.indexOf('.');
  if (dot <= 0 || dot === value.length - 1) return undefined;
  const schema = value.slice(0, dot);
  const name = value.slice(dot + 1);
  if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(schema)) return undefined;
  if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name)) return undefined;
  return { schema, name };
}

/**
 * Extract the unqualified type name from a PostgreSQL type reference such as
 * `types.status`, `types.status[]`, or `types."odd.name"`.
 */
export function typeReferenceName(reference: string): string {
  const text = reference.trim();
  if (text.endsWith('"')) {
    let index = text.length - 2;
    while (index >= 0) {
      if (text[index] === '"') {
        if (text[index - 1] === '"') {
          index -= 2;
          continue;
        }
        return text.slice(index + 1, text.length - 1).replaceAll('""', '"');
      }
      index -= 1;
    }
  }
  const dot = text.lastIndexOf('.');
  return dot >= 0 ? text.slice(dot + 1) : text;
}
