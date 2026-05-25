export type SqlStatementKind = 'read' | 'dml' | 'ddl' | 'other';

const READ_KEYWORDS = new Set([
  'SELECT',
  'WITH',
  'EXPLAIN',
  'SHOW',
  'TABLE',
  'VALUES',
]);

const DML_KEYWORDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE']);

const DDL_KEYWORDS = new Set([
  'ALTER',
  'COMMENT',
  'CREATE',
  'DROP',
  'GRANT',
  'RENAME',
  'REVOKE',
  'TRUNCATE',
]);

const BLOCKED_OTHER_KEYWORDS = new Set([
  'ANALYZE',
  'CALL',
  'CLUSTER',
  'COPY',
  'DO',
  'LOCK',
  'REINDEX',
  'REFRESH',
  'SECURITY',
  'SET',
  'VACUUM',
]);

export class SqlValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SqlValidationError';
  }
}

function stripSqlComments(sql: string): string {
  let result = '';
  let i = 0;

  while (i < sql.length) {
    if (sql.startsWith('--', i)) {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') {
        i++;
      }
      continue;
    }

    if (sql.startsWith('/*', i)) {
      i += 2;
      while (i < sql.length && !sql.startsWith('*/', i)) {
        i++;
      }
      i += 2;
      continue;
    }

    result += sql[i];
    i++;
  }

  return result;
}

function getFirstKeyword(sql: string): string {
  const stripped = stripSqlComments(sql).trim();
  const match = stripped.match(/^([a-zA-Z_][a-zA-Z0-9_]*)/);
  if (!match) {
    throw new SqlValidationError('SQL statement is empty or invalid');
  }
  return match[1].toUpperCase();
}

export function assertSingleStatement(sql: string): void {
  const stripped = stripSqlComments(sql).trim();
  if (!stripped) {
    throw new SqlValidationError('SQL statement is empty');
  }

  const withoutTrailingSemicolon = stripped.replace(/;\s*$/, '');
  if (withoutTrailingSemicolon.includes(';')) {
    throw new SqlValidationError(
      'Multiple SQL statements are not allowed. Submit one statement at a time.'
    );
  }
}

export function classifyStatement(sql: string): SqlStatementKind {
  assertSingleStatement(sql);

  const keyword = getFirstKeyword(sql);

  if (READ_KEYWORDS.has(keyword)) {
    return 'read';
  }
  if (DML_KEYWORDS.has(keyword)) {
    return 'dml';
  }
  if (DDL_KEYWORDS.has(keyword)) {
    return 'ddl';
  }
  if (BLOCKED_OTHER_KEYWORDS.has(keyword)) {
    return 'other';
  }

  return 'other';
}

export function validateReadQuery(sql: string): void {
  const kind = classifyStatement(sql);
  if (kind !== 'read') {
    throw new SqlValidationError(
      `Only read queries are allowed (SELECT, WITH, EXPLAIN, SHOW, TABLE, VALUES). Got: ${getFirstKeyword(sql)}`
    );
  }
}

export function validateDmlStatement(sql: string): void {
  const kind = classifyStatement(sql);
  if (kind !== 'dml') {
    throw new SqlValidationError(
      `Only DML statements are allowed (INSERT, UPDATE, DELETE, MERGE). Got: ${getFirstKeyword(sql)}`
    );
  }
}

export function validateMutatingStatement(sql: string, allowDdl: boolean): void {
  const kind = classifyStatement(sql);

  if (kind === 'read') {
    throw new SqlValidationError('Use the query tool for read statements');
  }

  if (kind === 'ddl' && !allowDdl) {
    throw new SqlValidationError(
      'DDL statements are not allowed in the current access mode. Use PG_ACCESS_MODE=full for DDL.'
    );
  }

  if (kind === 'other') {
    throw new SqlValidationError(
      `Statement type "${getFirstKeyword(sql)}" is not allowed in the current access mode`
    );
  }
}
