export type AccessMode = 'readonly' | 'dml' | 'full';

const ACCESS_MODES: AccessMode[] = ['readonly', 'dml', 'full'];

export function parseAccessMode(value: string | undefined): AccessMode {
  const normalized = (value ?? 'readonly').trim().toLowerCase();
  if (ACCESS_MODES.includes(normalized as AccessMode)) {
    return normalized as AccessMode;
  }
  throw new Error(
    `Invalid access mode "${value}". Use --access-mode or PG_ACCESS_MODE with one of: ${ACCESS_MODES.join(', ')}`
  );
}

export function accessModeLabel(mode: AccessMode): string {
  switch (mode) {
    case 'readonly':
      return 'read-only (SELECT and schema introspection)';
    case 'dml':
      return 'read + DML (SELECT, INSERT, UPDATE, DELETE)';
    case 'full':
      return 'full access (SELECT, DML, and DDL)';
  }
}

export function allowsExecuteTool(mode: AccessMode): boolean {
  return mode === 'dml' || mode === 'full';
}

export function allowsDdl(mode: AccessMode): boolean {
  return mode === 'full';
}
