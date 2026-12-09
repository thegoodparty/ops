import { tool } from 'ai'
import { z } from 'zod'
import type { World } from '../types'

const DATABRICKS_HOST = 'https://dbc-3d8ca484-79f3.cloud.databricks.com'

const WAREHOUSE_ID = process.env.DATABRICKS_WAREHOUSE_ID ?? '18583d8b081c6486'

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

export const runQuery = async (
  query: string,
  options: { instant: string; token?: string },
): Promise<DatabricksRow[]> => {
  const token = options.token ?? process.env.DATABRICKS_TOKEN
  if (!token) {
    throw new Error(
      'DATABRICKS_TOKEN is not set, so the warehouse cannot be queried.',
    )
  }

  const pinned = pinQuery(query, options.instant)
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

export const databricksTools = (world: World) => ({
  sql: tool({
    description:
      "Query the warehouse read-only with ordinary SQL against the dbt tables (e.g. dbt.m_civics). You do not need to filter by date: the query answers as of the moment this run is about.",
    inputSchema: z.object({
      query: z.string().describe('a read-only SELECT statement'),
    }),
    execute: async ({ query }) => runQuery(query, { instant: world.instant }),
  }),
})
