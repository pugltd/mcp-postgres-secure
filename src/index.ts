#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import pg from 'pg';
const { Client } = pg;
import { config } from 'dotenv';
import {
  type AccessMode,
  accessModeLabel,
  allowsDdl,
  allowsExecuteTool,
} from './access-mode.js';
import { parseCliArgs, printCliHelp, resolveAccessMode } from './cli.js';
import {
  SqlValidationError,
  validateDmlStatement,
  validateMutatingStatement,
  validateReadQuery,
} from './sql-validator.js';

config();

interface DatabaseConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}

function isErrorWithMessage(error: unknown): error is { message: string } {
  return (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof (error as Record<string, unknown>).message === 'string'
  );
}

function getErrorMessage(error: unknown): string {
  if (error instanceof SqlValidationError) {
    return error.message;
  }
  if (isErrorWithMessage(error)) {
    return error.message;
  }
  return String(error);
}

function convertToNamedParams(query: string): string {
  let paramIndex = 0;
  return query.replace(/\?/g, () => `$${++paramIndex}`);
}

function parseBooleanEnv(
  value: string | undefined,
  defaultValue: boolean
): boolean {
  if (value === undefined) {
    return defaultValue;
  }
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  if (['0', 'false', 'no', 'off'].includes(normalized)) {
    return false;
  }
  throw new Error(
    `Invalid boolean environment variable value "${value}". Use true/false.`
  );
}

class PostgresServer {
  private server: Server;
  private client: pg.Client | null = null;
  private config: DatabaseConfig | null = null;
  private readonly accessMode: AccessMode;
  private readonly lockConnection: boolean;

  constructor(accessMode: AccessMode) {
    this.accessMode = accessMode;
    this.lockConnection = parseBooleanEnv(
      process.env.PG_LOCK_CONNECTION,
      Boolean(this.getEnvConfig())
    );

    this.server = new Server(
      {
        name: 'mcp-postgres-secure',
        version: '2.0.0',
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    this.setupToolHandlers();

    this.server.onerror = (error) => console.error('[MCP Error]', error);
    const handleTermination = async () => {
      try {
        await this.cleanup();
      } catch (error) {
        console.error('Error during cleanup:', error);
        process.exit(1);
      }
      process.exit(0);
    };
    process.on('SIGINT', handleTermination);
    process.stdin.on('close', handleTermination);
  }

  private async cleanup() {
    if (this.client) {
      await this.client.end();
    }
    await this.server.close();
  }

  private async ensureConnection() {
    if (!this.config) {
      const envConfig = this.getEnvConfig();

      if (envConfig) {
        this.config = envConfig;
        console.error('[MCP Info] Using database config from environment variables');
      } else {
        throw new McpError(
          ErrorCode.InvalidRequest,
          'Database configuration not set. Use connect_db tool first or set environment variables.'
        );
      }
    }

    if (!this.client) {
      try {
        this.client = new Client(this.config);
        await this.client.connect();
        await this.applySessionPolicies();
      } catch (error) {
        throw new McpError(
          ErrorCode.InternalError,
          `Failed to connect to database: ${getErrorMessage(error)}`
        );
      }
    }
  }

  private async applySessionPolicies() {
    if (!this.client) {
      return;
    }

    if (this.accessMode === 'readonly') {
      await this.client.query('SET default_transaction_read_only = on');
      console.error('[MCP Info] PostgreSQL session set to read-only');
    }
  }

  private getEnvConfig(): DatabaseConfig | null {
    const { PG_HOST, PG_USER, PG_PASSWORD, PG_DATABASE, PG_PORT } = process.env;

    if (PG_HOST && PG_USER && PG_PASSWORD && PG_DATABASE) {
      return {
        host: PG_HOST,
        port: PG_PORT ? parseInt(PG_PORT, 10) : 5432,
        user: PG_USER,
        password: PG_PASSWORD,
        database: PG_DATABASE,
      };
    }

    return null;
  }

  private assertConnectDbAllowed() {
    if (this.lockConnection) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        'connect_db is disabled. Connection is locked to environment variables (PG_LOCK_CONNECTION=true).'
      );
    }
  }

  private assertExecuteAllowed() {
    if (!allowsExecuteTool(this.accessMode)) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `execute is disabled in PG_ACCESS_MODE=${this.accessMode}. Use readonly, dml, or full.`
      );
    }
  }

  private setupToolHandlers() {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.getTools(),
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      switch (request.params.name) {
        case 'connect_db':
          return await this.handleConnectDb(request.params.arguments);
        case 'query':
          return await this.handleQuery(request.params.arguments);
        case 'execute':
          return await this.handleExecute(request.params.arguments);
        case 'list_schemas':
          return await this.handleListSchemas();
        case 'list_tables':
          return await this.handleListTables(request.params.arguments);
        case 'describe_table':
          return await this.handleDescribeTable(request.params.arguments);
        default:
          throw new McpError(
            ErrorCode.MethodNotFound,
            `Unknown tool: ${request.params.name}`
          );
      }
    });
  }

  private getTools() {
    const tools = [
      {
        name: 'connect_db',
        description: this.lockConnection
          ? 'Disabled when PG_LOCK_CONNECTION=true (use environment variables instead)'
          : 'Connect to PostgreSQL database. Only use when no default connection exists',
        inputSchema: {
          type: 'object',
          properties: {
            host: { type: 'string', description: 'Database host' },
            port: { type: 'number', description: 'Database port (default: 5432)' },
            user: { type: 'string', description: 'Database user' },
            password: { type: 'string', description: 'Database password' },
            database: { type: 'string', description: 'Database name' },
          },
          required: ['host', 'user', 'password', 'database'],
        },
      },
      {
        name: 'query',
        description: 'Execute a read-only SQL query (SELECT, WITH, EXPLAIN, SHOW)',
        inputSchema: {
          type: 'object',
          properties: {
            sql: {
              type: 'string',
              description: 'Read-only SQL query (use $1, $2, etc. for parameters)',
            },
            params: {
              type: 'array',
              items: { type: ['string', 'number', 'boolean', 'null'] },
              description: 'Query parameters (optional)',
            },
          },
          required: ['sql'],
        },
      },
      {
        name: 'list_schemas',
        description: 'List all schemas in the database',
        inputSchema: { type: 'object', properties: {}, required: [] },
      },
      {
        name: 'list_tables',
        description: 'List tables in the database',
        inputSchema: {
          type: 'object',
          properties: {
            schema: { type: 'string', description: 'Schema name (default: public)' },
          },
          required: [],
        },
      },
      {
        name: 'describe_table',
        description: 'Get table structure',
        inputSchema: {
          type: 'object',
          properties: {
            table: { type: 'string', description: 'Table name' },
            schema: { type: 'string', description: 'Schema name (default: public)' },
          },
          required: ['table'],
        },
      },
    ];

    if (allowsExecuteTool(this.accessMode)) {
      const executeDescription =
        this.accessMode === 'full'
          ? 'Execute a mutating SQL statement (DML or DDL)'
          : 'Execute a DML statement (INSERT, UPDATE, DELETE, MERGE)';

      tools.splice(2, 0, {
        name: 'execute',
        description: executeDescription,
        inputSchema: {
          type: 'object',
          properties: {
            sql: {
              type: 'string',
              description:
                this.accessMode === 'full'
                  ? 'SQL statement (DML or DDL; use $1, $2, etc. for parameters)'
                  : 'DML SQL statement (INSERT, UPDATE, DELETE, MERGE)',
            },
            params: {
              type: 'array',
              items: { type: ['string', 'number', 'boolean', 'null'] },
              description: 'Query parameters (optional)',
            },
          },
          required: ['sql'],
        },
      });
    }

    return tools;
  }

  private async handleConnectDb(args: any) {
    this.assertConnectDbAllowed();

    if (!args.host || !args.user || !args.password || !args.database) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'Missing required database configuration parameters'
      );
    }

    if (this.client) {
      await this.client.end();
      this.client = null;
    }

    this.config = {
      host: args.host,
      port: args.port || 5432,
      user: args.user,
      password: args.password,
      database: args.database,
    };

    try {
      await this.ensureConnection();
      return {
        content: [
          {
            type: 'text',
            text: `Successfully connected to PostgreSQL database (${accessModeLabel(this.accessMode)})`,
          },
        ],
      };
    } catch (error) {
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to connect to database: ${getErrorMessage(error)}`
      );
    }
  }

  private async handleQuery(args: any) {
    await this.ensureConnection();

    if (!args.sql) {
      throw new McpError(ErrorCode.InvalidParams, 'SQL query is required');
    }

    try {
      validateReadQuery(args.sql);
      const sql = args.sql.includes('?') ? convertToNamedParams(args.sql) : args.sql;
      const result = await this.client!.query(sql, args.params || []);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(result.rows, null, 2),
          },
        ],
      };
    } catch (error) {
      const code =
        error instanceof SqlValidationError
          ? ErrorCode.InvalidParams
          : ErrorCode.InternalError;
      throw new McpError(code, `Query failed: ${getErrorMessage(error)}`);
    }
  }

  private async handleExecute(args: any) {
    this.assertExecuteAllowed();
    await this.ensureConnection();

    if (!args.sql) {
      throw new McpError(ErrorCode.InvalidParams, 'SQL query is required');
    }

    try {
      if (this.accessMode === 'dml') {
        validateDmlStatement(args.sql);
      } else {
        validateMutatingStatement(args.sql, allowsDdl(this.accessMode));
      }

      const preparedSql = args.sql.includes('?')
        ? convertToNamedParams(args.sql)
        : args.sql;
      const result = await this.client!.query(preparedSql, args.params || []);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                rowCount: result.rowCount,
                command: result.command,
              },
              null,
              2
            ),
          },
        ],
      };
    } catch (error) {
      const code =
        error instanceof SqlValidationError
          ? ErrorCode.InvalidParams
          : ErrorCode.InternalError;
      throw new McpError(code, `Query execution failed: ${getErrorMessage(error)}`);
    }
  }

  private async handleListSchemas() {
    await this.ensureConnection();

    try {
      const result = await this.client!.query(`
        SELECT schema_name
        FROM information_schema.schemata
        ORDER BY schema_name
      `);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(result.rows, null, 2),
          },
        ],
      };
    } catch (error) {
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to list schemas: ${getErrorMessage(error)}`
      );
    }
  }

  private async handleListTables(args: any = {}) {
    await this.ensureConnection();

    const schema = args.schema || 'public';

    try {
      const result = await this.client!.query(
        `
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = $1
        ORDER BY table_name
      `,
        [schema]
      );

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(result.rows, null, 2),
          },
        ],
      };
    } catch (error) {
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to list tables: ${getErrorMessage(error)}`
      );
    }
  }

  private async handleDescribeTable(args: any) {
    await this.ensureConnection();

    if (!args.table) {
      throw new McpError(ErrorCode.InvalidParams, 'Table name is required');
    }

    const schema = args.schema || 'public';

    try {
      const result = await this.client!.query(
        `
        SELECT
          c.column_name,
          c.data_type,
          c.is_nullable,
          c.column_default,
          CASE
            WHEN pk.constraint_type = 'PRIMARY KEY' THEN true
            ELSE false
          END AS is_primary_key,
          c.character_maximum_length
        FROM
          information_schema.columns c
        LEFT JOIN (
          SELECT
            tc.constraint_type,
            kcu.column_name,
            kcu.table_name,
            kcu.table_schema
          FROM
            information_schema.table_constraints tc
          JOIN
            information_schema.key_column_usage kcu
          ON
            tc.constraint_name = kcu.constraint_name
          WHERE
            tc.constraint_type = 'PRIMARY KEY'
        ) pk
        ON
          c.column_name = pk.column_name
          AND c.table_name = pk.table_name
          AND c.table_schema = pk.table_schema
        WHERE
          c.table_schema = $1
          AND c.table_name = $2
        ORDER BY
          c.ordinal_position
      `,
        [schema, args.table]
      );

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(result.rows, null, 2),
          },
        ],
      };
    } catch (error) {
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to describe table: ${getErrorMessage(error)}`
      );
    }
  }

  async run() {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error(
      `PostgreSQL MCP server running on stdio (${accessModeLabel(this.accessMode)})`
    );
    if (this.lockConnection) {
      console.error('[MCP Info] Runtime connect_db is disabled (PG_LOCK_CONNECTION=true)');
    }
  }
}

try {
  const cli = parseCliArgs(process.argv);
  if (cli.help) {
    printCliHelp();
    process.exit(0);
  }

  const accessMode = resolveAccessMode(process.argv);
  const server = new PostgresServer(accessMode);
  server.run().catch(console.error);
} catch (error) {
  console.error('[MCP Fatal]', getErrorMessage(error));
  process.exit(1);
}
