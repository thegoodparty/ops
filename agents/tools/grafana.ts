import { tool } from 'ai'
import { z } from 'zod'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { World } from '../types'

const LOGS_DATASOURCE_UID = 'grafanacloud-logs'
const GRAFANA_URL = 'https://goodparty.grafana.net'

const LOKI_PAGE_LIMIT = 5000

const LOKI_RETENTION_DAYS = 30

export type LogLine = {
  timestamp: string
  line: string
  labels: Record<string, string>
}

export type LogWindow = {
  selector: string
  from: string
  to: string
  limit?: number
}

type LokiStreams = {
  data: {
    result: { stream: Record<string, string>; values: [string, string][] }[]
  }
}

export const queryLoki = async (
  window: LogWindow,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LogLine[]> => {
  const token = env.GRAFANA_SERVICE_ACCOUNT_TOKEN
  if (!token) {
    throw new Error(
      'GRAFANA_SERVICE_ACCOUNT_TOKEN is not set, so Loki cannot be queried.',
    )
  }
  const params = new URLSearchParams({
    query: window.selector,
    start: `${new Date(window.from).getTime()}000000`,
    end: `${new Date(window.to).getTime()}000000`,
    limit: String(window.limit ?? LOKI_PAGE_LIMIT),
    direction: 'forward',
  })
  const response = await fetch(
    `${GRAFANA_URL}/api/datasources/proxy/uid/${LOGS_DATASOURCE_UID}/loki/api/v1/query_range?${params}`,
    { headers: { Authorization: `Bearer ${token}` } },
  )
  if (!response.ok) {
    throw new Error(
      `Loki answered ${response.status}: ${(await response.text()).slice(0, 300)}`,
    )
  }
  const body = (await response.json()) as LokiStreams
  return body.data.result.flatMap((stream) =>
    stream.values.map(([nanos, line]) => ({
      timestamp: new Date(Number(nanos) / 1e6).toISOString(),
      line,
      labels: stream.stream,
    })),
  )
}

const execFileAsync = promisify(execFile)

export const queryArchive = async (
  window: LogWindow,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LogLine[]> => {
  const bucket = env.LOG_ARCHIVE_BUCKET
  if (!bucket) {
    throw new Error(
      'LOG_ARCHIVE_BUCKET is not set, so the log archive cannot be read.',
    )
  }
  const args = [
    'query',
    window.selector,
    `--from=${window.from}`,
    `--to=${window.to}`,
    `--limit=${window.limit ?? LOKI_PAGE_LIMIT}`,
    '--output=jsonl',
  ]
  let stdout: string
  try {
    ;({ stdout } = await execFileAsync('logcli', args, {
      env: {
        ...env,
        LOKI_STORAGE_TYPE: 's3',
        LOKI_S3_BUCKET: bucket,
        LOKI_S3_REGION: 'us-east-1',
      },
      maxBuffer: 32 * 1024 * 1024,
    }))
  } catch (error) {
    throw new Error(
      `logcli could not read the archive: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return stdout
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const entry = JSON.parse(line) as {
        timestamp: string
        line: string
        labels?: Record<string, string>
      }
      return {
        timestamp: entry.timestamp,
        line: entry.line,
        labels: entry.labels ?? {},
      }
    })
}

export const legFor = (
  instant: string,
  now: Date = new Date(),
): 'loki' | 'archive' => {
  const ageDays =
    (now.getTime() - new Date(instant).getTime()) / (1000 * 60 * 60 * 24)
  return ageDays <= LOKI_RETENTION_DAYS ? 'loki' : 'archive'
}

export const queryLogs = async (
  window: LogWindow,
  instant: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LogLine[]> =>
  legFor(instant) === 'loki'
    ? queryLoki(window, env)
    : queryArchive(window, env)

export const grafanaTools = (world: World) => ({
  logs: tool({
    description:
      "Read log lines for a service in a time window. Answers as of the moment this run is about, so you do not need to know how old the incident is.",
    inputSchema: z.object({
      selector: z
        .string()
        .describe(
          'a Loki stream selector, e.g. {service_name="gp-api", deployment_environment_name="prod"}',
        ),
      fromHoursAgo: z
        .number()
        .describe('how many hours before the run moment the window starts'),
      toHoursAgo: z
        .number()
        .describe('how many hours before the run moment the window ends'),
    }),
    execute: async ({ selector, fromHoursAgo, toHoursAgo }) => {
      const moment = new Date(world.instant).getTime()
      const window: LogWindow = {
        selector,
        from: new Date(moment - fromHoursAgo * 3600_000).toISOString(),
        to: new Date(moment - toHoursAgo * 3600_000).toISOString(),
      }
      return queryLogs(window, world.instant)
    },
  }),
})
