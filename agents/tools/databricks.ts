import { tool } from 'ai'
import { z } from 'zod'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
import type { World } from '../types'

const DATABRICKS_HOST = 'https://dbc-3d8ca484-79f3.cloud.databricks.com'

const WAREHOUSE_ID = process.env.DATABRICKS_WAREHOUSE_ID ?? '18583d8b081c6486'

// Only the product data is reachable. `mart_gp_api` is what gp-api itself reads,
// so an inspector judging a user-visible bug is looking at the same rows the app
// looks at. Every other schema is off limits, and a reference to one fails rather
// than silently querying something the agent had no business reading.
export const ALLOWED_SCHEMA = 'goodparty_data_catalog.mart_gp_api'

const REFERENCES = /\b(?:from|join)\s+([a-z_][\w.]*)/gi

// A query naming a table outside the allowed schema is rejected before it runs.
export const assertAllowed = (sql: string): void => {
  for (const match of sql.matchAll(REFERENCES)) {
    const ref = match[1]
    if (!ref) continue
    const [schema, table] = ref.includes('.')
      ? [ref.split('.').slice(-2, -1)[0], ref.split('.').at(-1)]
      : ['', ref]
    if (schema === '' ) {
      // A bare table name resolves against the allowed schema, so it is fine.
      continue
    }
    if (`goodparty_data_catalog.${schema}` !== ALLOWED_SCHEMA && schema !== 'mart_gp_api') {
      throw new Error(
        `this agent can only read ${ALLOWED_SCHEMA}. "${ref}" is outside it.`,
      )
    }
    void table
  }
}

// An unqualified table is given the allowed schema, so an agent can write
// `gp_api_voters` or `mart_gp_api.gp_api_voters` and mean the same thing.
//
// A CTE name is left alone. `with recent as (...) select * from recent` names the
// query's own earlier result, and qualifying it produces a table that does not
// exist — which reads as a broken tool rather than as a mistake in this rewrite.
export const qualifyCatalog = (sql: string): string => {
  const ctes = cteNames(sql)
  return sql.replace(REFERENCES, (match, ref: string) =>
    ref.includes('.') || ctes.has(ref.toLowerCase())
      ? match
      : match.replace(ref, `${ALLOWED_SCHEMA}.${ref}`),
  )
}

// Any `name as (` introduced by `with` or a comma, which is how a CTE is spelled.
const cteNames = (sql: string): Set<string> =>
  new Set(
    [...sql.matchAll(/(?:\bwith|,)\s+([A-Za-z_]\w*)\s+as\s*\(/gi)].map((m) =>
      (m[1] ?? '').toLowerCase(),
    ),
  )

export const pinQuery = (sql: string, instant: string): string =>
  sql.replace(
    /\b(FROM|JOIN)\s+([A-Za-z_][\w.]*)(\s+TIMESTAMP\s+AS\s+OF\s+'[^']*')?/gi,
    (match, keyword: string, table: string, existing?: string) => {
      if (existing) return match
      if (isCteReference(sql, table)) return match
      return `${keyword} ${table} TIMESTAMP AS OF '${instant}'`
    },
  )

const isCteReference = (sql: string, table: string): boolean => {
  if (table.includes('.')) return false
  const names = new Set(
    [...sql.matchAll(/(?:\bwith|,)\s+([A-Za-z_]\w*)\s+as\s*\(/gi)].map((match) =>
      match[1]!.toLowerCase(),
    ),
  )
  return names.has(table.toLowerCase())
}

export type DatabricksRow = Record<string, unknown>

type StatementResponse = {
  statement_id: string
  status: { state: 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELED' | 'CLOSED' }
  manifest?: {
    schema?: { columns?: { name: string; type_name: string }[] }
    total_row_count?: number
  }
  result?: { data_array?: unknown[][] }
}

const request = async <T>(
  path: string,
  init: RequestInit,
  token: string,
): Promise<T> => {
  const response = await fetch(`${DATABRICKS_HOST}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  })
  if (!response.ok) {
    throw new Error(
      `Databricks answered ${response.status} for ${path}: ${(await response.text()).slice(0, 400)}`,
    )
  }
  return (await response.json()) as T
}

const toRows = (statement: StatementResponse): DatabricksRow[] => {
  const columns = statement.manifest?.schema?.columns ?? []
  const rows = statement.result?.data_array ?? []
  return rows.map((row) =>
    Object.fromEntries(columns.map((column, index) => [column.name, row[index]])),
  )
}

const tokenCache = new Map<string, Promise<string>>()

const databricksToken = async (): Promise<string> => {
  const cached = tokenCache.get(DATABRICKS_HOST)
  if (cached) return cached
  const pending = (async () => {
    if (process.env.DATABRICKS_TOKEN) return process.env.DATABRICKS_TOKEN
    const { stdout } = await execFileAsync(
      'databricks',
      ['auth', 'token', '--host', DATABRICKS_HOST],
    )
    return (JSON.parse(stdout) as { access_token: string }).access_token
  })()
  tokenCache.set(DATABRICKS_HOST, pending)
  return pending
}

export const runQuery = async (
  query: string,
  options: { instant: string; token?: string },
): Promise<DatabricksRow[]> => {
  const token = options.token ?? (await databricksToken())

  assertAllowed(query)
  // A pin later than a table's latest commit is rejected by Delta rather than
  // treated as "the newest version". An eval case built today asks about a table
  // last written last week, so the pin is clamped to now and Delta resolves each
  // table to its own latest version at or before it.
  const instant = new Date(options.instant) > new Date() ? new Date().toISOString() : options.instant
  const pinned = pinQuery(qualifyCatalog(query), instant)
  const created = await request<StatementResponse>(
    '/api/2.0/sql/statements',
    {
      method: 'POST',
      body: JSON.stringify({
        warehouse_id: WAREHOUSE_ID,
        statement: pinned,
        wait_timeout: '30s',
        disposition: 'INLINE',
        format: 'JSON_ARRAY',
      }),
    },
    token,
  )

  if (created.status.state === 'SUCCEEDED') return toRows(created)

  let statement = created
  for (let attempt = 0; attempt < 30; attempt++) {
    if (statement.status.state === 'SUCCEEDED') return toRows(statement)
    if (statement.status.state === 'FAILED' || statement.status.state === 'CANCELED') {
      throw new Error(`the warehouse failed the query: ${JSON.stringify(statement.status)}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 2000))
    statement = await request<StatementResponse>(
      `/api/2.0/sql/statements/${created.statement_id}`,
      { method: 'GET' },
      token,
    )
  }
  throw new Error('the warehouse did not finish the query within 60 seconds')
}

export const sqlTool = (world: World) =>
  tool({
    description:
      "Query the warehouse read-only. You do not need to filter by date: the query answers as of the moment this run is about.",
    inputSchema: z.object({
      query: z.string().describe('a read-only SELECT statement'),
    }),
    execute: async ({ query }) => runQuery(query, { instant: world.instant }),
  })
