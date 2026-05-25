import { parseAccessMode, type AccessMode } from './access-mode.js';

export interface CliOptions {
  accessMode?: string;
  help: boolean;
}

export function parseCliArgs(argv: string[]): CliOptions {
  const options: CliOptions = { help: false };
  const args = argv.slice(2);

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }

    if (arg === '--access-mode') {
      const value = args[++i];
      if (!value || value.startsWith('-')) {
        throw new Error('--access-mode requires a value (readonly, dml, or full)');
      }
      options.accessMode = value;
      continue;
    }

    if (arg.startsWith('--access-mode=')) {
      const value = arg.slice('--access-mode='.length);
      if (!value) {
        throw new Error('--access-mode requires a value (readonly, dml, or full)');
      }
      options.accessMode = value;
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }

  return options;
}

/** CLI flag overrides PG_ACCESS_MODE environment variable. */
export function resolveAccessMode(argv: string[]): AccessMode {
  const cli = parseCliArgs(argv);
  return parseAccessMode(cli.accessMode ?? process.env.PG_ACCESS_MODE);
}

export function printCliHelp(): void {
  console.error(`mcp-postgres-secure — PostgreSQL MCP server

Usage:
  mcp-postgres-secure [options]

Options:
  --access-mode <mode>   Permission level: readonly, dml, or full (default: readonly)
  -h, --help             Show this help

Environment:
  PG_ACCESS_MODE         Same as --access-mode (CLI flag takes precedence)
  PG_HOST, PG_PORT, PG_USER, PG_PASSWORD, PG_DATABASE
  PG_LOCK_CONNECTION     Lock connection to env config (default: true when env is set)

Examples:
  mcp-postgres-secure --access-mode readonly
  PG_ACCESS_MODE=dml mcp-postgres-secure
`);
}
