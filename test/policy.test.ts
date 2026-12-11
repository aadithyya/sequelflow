import { describe, expect, it } from 'vitest';
import { analyzeSql } from '../src/core/policy/analyze';
import type { SqlParser } from '../src/core/sql/parser';
import { PostgresSqlParser } from '../src/core/sql/parser';

const parser = new PostgresSqlParser();

async function analyze(sql: string) {
  return analyzeSql(parser, sql);
}

describe('SequelFlow SQL policy engine', () => {
  it('allows a plain SELECT in the sandbox only', async () => {
    const result = await analyze('SELECT id, lower(name) FROM users WHERE active = true');
    expect(result.execution.eligible).toBe(true);
    expect(result.execution.requiresExplicitRun).toBe(false);
    expect(result.statements[0]?.policy).toMatchObject({
      category: 'read',
      risk: 'none',
      allowedInSandbox: true,
      allowedForPromotion: false,
    });
  });

  it('treats a data-modifying CTE as a write, not a read', async () => {
    const result = await analyze(
      'WITH removed AS (DELETE FROM users WHERE id = 1 RETURNING *) SELECT * FROM removed',
    );
    const statement = result.statements[0];
    expect(statement?.nodeType).toBe('SelectStmt');
    expect(statement?.facts.hasDataModifyingCte).toBe(true);
    expect(statement?.policy.category).toBe('data-mutation');
    expect(statement?.policy.allowedInSandbox).toBe(true);
    expect(statement?.policy.requiresExplicitRun).toBe(true);
    expect(statement?.policy.allowedForPromotion).toBe(false);
    expect(result.execution.eligible).toBe(true);
  });

  it('blocks multiple statements from a single execution', async () => {
    const result = await analyze('SELECT 1; DELETE FROM users;');
    expect(result.statements).toHaveLength(2);
    expect(result.execution.eligible).toBe(false);
    expect(result.execution.reason).toContain('exactly one statement');
  });

  it.each([
    ['COPY TO PROGRAM', "COPY users TO PROGRAM 'curl https://example.invalid'"],
    ['COPY FROM PROGRAM', "COPY users FROM PROGRAM 'cat /etc/passwd'"],
    ['DO block', "DO $$ BEGIN EXECUTE 'DELETE FROM users'; END $$"],
    ['dynamic EXECUTE', 'EXECUTE delete_everything'],
    ['PREPARE', 'PREPARE p AS DELETE FROM users'],
    ['CALL procedure', 'CALL do_dangerous()'],
    ['CREATE FUNCTION', 'CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$ BEGIN END $$'],
    [
      'SECURITY DEFINER function',
      'CREATE FUNCTION f() RETURNS int SECURITY DEFINER LANGUAGE sql AS $$ SELECT 1 $$',
    ],
    ['trigger creation', 'CREATE TRIGGER t BEFORE INSERT ON users EXECUTE FUNCTION f()'],
    ['rule creation', 'CREATE RULE r AS ON INSERT TO users DO ALSO DELETE FROM audit'],
    ['extension', 'CREATE EXTENSION hstore'],
    ['foreign data wrapper', 'CREATE FOREIGN DATA WRAPPER w'],
    ['foreign table', 'CREATE FOREIGN TABLE ft (id int) SERVER s'],
    ['publication', 'CREATE PUBLICATION p FOR ALL TABLES'],
    ['subscription', "CREATE SUBSCRIPTION s CONNECTION 'x' PUBLICATION p"],
    ['ALTER SYSTEM', "ALTER SYSTEM SET shared_buffers = '1GB'"],
    ['SET ROLE', 'SET ROLE postgres'],
    ['SET SESSION AUTHORIZATION', 'SET SESSION AUTHORIZATION postgres'],
    ['GRANT', 'GRANT ALL ON users TO public'],
    ['CREATE ROLE', 'CREATE ROLE attacker SUPERUSER'],
    ['ALTER OWNER', 'ALTER TABLE users OWNER TO attacker'],
    ['transaction control', 'BEGIN'],
    ['VACUUM', 'VACUUM FULL users'],
    ['EXPLAIN ANALYZE DELETE', 'EXPLAIN ANALYZE DELETE FROM users'],
    ['lock', 'LOCK TABLE users IN ACCESS EXCLUSIVE MODE'],
    ['LISTEN', 'LISTEN channel'],
    ['cursor', 'DECLARE c CURSOR FOR SELECT * FROM users'],
    ['SET search_path', 'SET search_path = attacker, public'],
    ['unapproved define statement', 'CREATE TEXT SEARCH CONFIGURATION c (COPY = simple)'],
  ])('blocks %s', async (_label, sql) => {
    const result = await analyze(sql);
    const statement = result.statements[0];
    expect(statement).toBeDefined();
    expect(statement?.policy.allowedInSandbox).toBe(false);
    expect(result.execution.eligible).toBe(false);
    expect(statement?.policy.sandboxBlockers.length).toBeGreaterThan(0);
  });

  it.each([
    ['file read', "SELECT pg_read_file('/etc/passwd')"],
    ['file write', "SELECT pg_write_file('/tmp/x', 'x')"],
    ['large object import', "SELECT lo_import('/etc/passwd')"],
    ['dblink', "SELECT * FROM dblink('host=example', 'SELECT 1') AS t(x int)"],
    ['sequence mutation', "SELECT nextval('users_id_seq')"],
    ['advisory lock', 'SELECT pg_advisory_lock(1)'],
    ['session config mutation', "SELECT set_config('search_path', 'attacker', false)"],
    ['sleep-based resource abuse', 'SELECT pg_sleep(60)'],
  ])('blocks boundary-crossing function: %s', async (_label, sql) => {
    const result = await analyze(sql);
    const statement = result.statements[0];
    expect(statement?.policy.allowedInSandbox).toBe(false);
    expect(
      statement?.policy.sandboxBlockers.some((reason) =>
        ['DANGEROUS_FUNCTION', 'UNVERIFIED_FUNCTION'].includes(reason.code),
      ),
    ).toBe(true);
  });

  it('blocks unverified user-defined functions', async () => {
    const result = await analyze('SELECT public.unknown_function(id) FROM users');
    expect(result.statements[0]?.policy.allowedInSandbox).toBe(false);
    expect(result.statements[0]?.facts.unknownFunctions).toHaveLength(1);
  });

  it('allows verified built-ins including schema-qualified pg_catalog functions', async () => {
    const result = await analyze(
      'SELECT pg_catalog.lower(name), count(*) FROM users GROUP BY name',
    );
    expect(result.statements[0]?.policy.allowedInSandbox).toBe(true);
    expect(result.statements[0]?.facts.unknownFunctions).toHaveLength(0);
  });

  it('blocks unverified custom operators but allows built-ins', async () => {
    const custom = await analyze('SELECT 1 OPERATOR(public.===) 2');
    expect(custom.statements[0]?.policy.allowedInSandbox).toBe(false);
    const builtin = await analyze('SELECT 1 OPERATOR(pg_catalog.+) 2');
    expect(builtin.statements[0]?.policy.allowedInSandbox).toBe(true);
    const between = await analyze('SELECT 1 BETWEEN 0 AND 2');
    expect(between.statements[0]?.policy.allowedInSandbox).toBe(true);
  });

  it('marks unbounded UPDATE and DELETE as destructive and unpromotable', async () => {
    for (const sql of ['UPDATE users SET active = false', 'DELETE FROM users']) {
      const result = await analyze(sql);
      const statement = result.statements[0];
      expect(statement?.policy.category).toBe('destructive');
      expect(statement?.facts.unboundedMutation).toBe(true);
      expect(statement?.policy.allowedInSandbox).toBe(true);
      expect(statement?.policy.allowedForPromotion).toBe(false);
    }
  });

  it('marks DROP and TRUNCATE as destructive sandbox-only operations', async () => {
    for (const sql of ['DROP TABLE users', 'TRUNCATE users']) {
      const result = await analyze(sql);
      expect(result.statements[0]?.policy.category).toBe('destructive');
      expect(result.statements[0]?.policy.allowedInSandbox).toBe(true);
      expect(result.statements[0]?.policy.allowedForPromotion).toBe(false);
    }
  });

  it('allows supported DML to be captured for promotion', async () => {
    for (const sql of [
      'INSERT INTO users (name) VALUES ($1)',
      'UPDATE users SET name = $1 WHERE id = $2',
      'DELETE FROM users WHERE id = $1',
    ]) {
      const result = await analyze(sql);
      expect(result.statements[0]?.policy.allowedInSandbox).toBe(true);
      expect(result.statements[0]?.policy.allowedForPromotion).toBe(true);
      expect(result.statements[0]?.policy.requiresExplicitRun).toBe(true);
    }
  });

  it('disables promotion for DML calling functions because effects are not row diffs', async () => {
    const result = await analyze('UPDATE users SET name = lower(name) WHERE id = 1');
    expect(result.statements[0]?.policy.allowedInSandbox).toBe(true);
    expect(result.statements[0]?.policy.allowedForPromotion).toBe(false);
    expect(
      result.statements[0]?.policy.promotionBlockers.some(
        (reason) => reason.code === 'PROMOTION_FUNCTION_SIDE_EFFECTS',
      ),
    ).toBe(true);
  });

  it('disables promotion for MERGE and explicit nested multi-write statements', async () => {
    const merge = await analyze(
      'MERGE INTO users u USING incoming i ON u.id = i.id WHEN MATCHED THEN UPDATE SET name = i.name',
    );
    expect(merge.statements[0]?.policy.category).toBe('data-mutation');
    expect(merge.statements[0]?.policy.allowedForPromotion).toBe(false);

    const multi = await analyze(
      'WITH a AS (DELETE FROM one WHERE id = 1 RETURNING *), b AS (INSERT INTO two VALUES (1) RETURNING *) SELECT * FROM a, b',
    );
    expect(multi.statements[0]?.policy.allowedForPromotion).toBe(false);
    expect(
      multi.statements[0]?.policy.promotionBlockers.some(
        (reason) => reason.code === 'PROMOTION_MULTIPLE_WRITES',
      ),
    ).toBe(true);
  });

  it('allows schema experiments in the sandbox but never promotion', async () => {
    for (const sql of [
      'CREATE TABLE users (id int primary key)',
      'ALTER TABLE users ADD COLUMN email text',
      'CREATE INDEX users_name_idx ON users (name)',
      'CREATE VIEW active_users AS SELECT * FROM users WHERE active',
    ]) {
      const result = await analyze(sql);
      expect(result.statements[0]?.policy.category).toBe('schema-mutation');
      expect(result.statements[0]?.policy.allowedInSandbox).toBe(true);
      expect(result.statements[0]?.policy.allowedForPromotion).toBe(false);
    }
  });

  it('detects SELECT INTO as schema mutation', async () => {
    const result = await analyze('SELECT * INTO archived_users FROM users');
    expect(result.statements[0]?.policy.category).toBe('schema-mutation');
    expect(result.statements[0]?.facts.selectInto).toBe(true);
    expect(result.statements[0]?.facts.writeTargets).toContainEqual({ name: 'archived_users' });
  });

  it('blocks before execution when the AST budget is exhausted', async () => {
    const result = await analyzeSql(
      parser,
      'SELECT lower(lower(lower(lower(lower(lower(name)))))) FROM users',
      { maxNodes: 5 },
    );
    expect(result.statements[0]?.facts.walkTruncated).toBe(true);
    expect(result.statements[0]?.policy.allowedInSandbox).toBe(false);
  });

  it('fails closed for an AST statement type added by a future parser', async () => {
    const fakeParser: SqlParser = {
      parse: async () => ({
        ok: true,
        parserVersion: 999,
        statements: [
          {
            index: 0,
            nodeType: 'FutureDangerousStmt',
            text: 'FUTURE dangerous',
            startOffset: 0,
            endOffset: 16,
            ast: { FutureDangerousStmt: { action: 'unknown' } },
          },
        ],
      }),
    };
    const result = await analyzeSql(fakeParser, 'FUTURE dangerous');
    expect(result.statements[0]?.policy.category).toBe('unsupported');
    expect(result.statements[0]?.policy.allowedInSandbox).toBe(false);
    expect(result.execution.eligible).toBe(false);
  });

  it('fails closed on parse errors', async () => {
    const result = await analyze('DELETE FROM users WHERE');
    expect(result.execution.eligible).toBe(false);
    expect(result.documentRisk).toBe('high');
    expect(result.statements).toHaveLength(0);
  });

  it('recognizes SHOW as a safe read', async () => {
    const result = await analyze('SHOW search_path');
    expect(result.statements[0]?.policy.category).toBe('read');
    expect(result.statements[0]?.policy.allowedInSandbox).toBe(true);
  });

  it('does not confuse comments, strings, or dollar quotes with executable syntax', async () => {
    const result = await analyze(
      "SELECT 'DELETE FROM users' AS note, $$ DROP TABLE users $$ AS body /* DELETE FROM users */",
    );
    expect(result.statements).toHaveLength(1);
    expect(result.statements[0]?.policy.category).toBe('read');
    expect(result.statements[0]?.policy.allowedInSandbox).toBe(true);
  });
});
