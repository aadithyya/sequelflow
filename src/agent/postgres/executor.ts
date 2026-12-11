export interface QueryField {
  readonly name: string;
  readonly dataTypeID?: number;
}

export interface QueryResult<T extends object = Record<string, unknown>> {
  readonly rows: T[];
  readonly fields: QueryField[];
  readonly rowCount: number;
  readonly command?: string;
}

export interface SqlTransaction {
  query<T extends object = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<QueryResult<T>>;
  exec(sql: string): Promise<void>;
}

export type TransactionIsolation = 'read committed' | 'repeatable read' | 'serializable';

/**
 * A connection failed while COMMIT was in flight. The server may or may not
 * have committed; callers must not retry automatically.
 */
export class CommitOutcomeUnknownError extends Error {
  readonly code = 'COMMIT_OUTCOME_UNKNOWN';

  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message);
    this.name = 'CommitOutcomeUnknownError';
    if (options && 'cause' in options) this.cause = options.cause;
  }
}

export interface TransactionOptions {
  readonly isolation?: TransactionIsolation;
  readonly readOnly?: boolean;
}

export interface SqlExecutor extends SqlTransaction {
  /** Run a callback in a transaction. The callback must not close the executor. */
  transaction<T>(
    callback: (tx: SqlTransaction) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T>;
  close(): Promise<void>;
}
