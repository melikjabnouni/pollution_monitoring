import { api, unwrap } from '@/lib/api/axios'
import { endpoints } from '@/lib/api/endpoints'
import type { Reading, ReadingQuery } from '../types/reading.types'

type RawPolluantRef = {
  _id: string
  name?: string
  code?: string
  formula?: string
}

let polluantCodeToIdCache: Record<string, string> | null = null

// Reset cache on module reload (dev HMR) or explicit call
export function resetPolluantCache() {
  polluantCodeToIdCache = null
}

function normalizePolluantKey(value: string): string {
  return String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
}

function isMongoObjectId(value: string): boolean {
  return /^[a-f\d]{24}$/i.test(value)
}

async function resolvePolluantId(pollutantOrId: string): Promise<string> {
  if (isMongoObjectId(pollutantOrId)) return pollutantOrId

  const wantedKey = normalizePolluantKey(pollutantOrId)
  if (!wantedKey) return pollutantOrId

  if (polluantCodeToIdCache?.[wantedKey]) {
    return polluantCodeToIdCache[wantedKey]
  }

  const resp = await api.get<ApiSuccess<RawPolluantRef[]>>(endpoints.polluants.base)
  const polluants = unwrap(resp.data) ?? []

  const map: Record<string, string> = {}
  for (const p of polluants) {
    if (!p?._id) continue
    // Map by name, code, and formula — all normalized to uppercase
    const keys = [p.name, p.code, p.formula].filter((k): k is string => Boolean(k))
    for (const key of keys) {
      const normalized = normalizePolluantKey(key)
      if (normalized) map[normalized] = p._id
    }
  }
  // Legacy alias PM → PM25 (zones / anciennes configs)
  if (map['PM25'] && !map['PM']) map['PM'] = map['PM25']
  if (map['PM'] && !map['PM25']) map['PM25'] = map['PM']

  polluantCodeToIdCache = map
  return map[wantedKey] ?? pollutantOrId
}

/**
 * Shape actually returned by `GET /api/readings` (flat, one row per pollutant
 * sample — backend populates `PolluantId` with { name, unit, regulatoryLimit }).
 */
interface BackendReading {
  _id: string
  sensorId?:
    | string
    | {
        _id?: string
        name?: string
        model?: string
        type?: string
      }
  PolluantId?:
    | string
    | {
        _id?: string
        name?: string
        unit?: string
        regulatoryLimit?: number
      }
  nodeId?: string
  value: number
  unit?: string
  timestamp: string
  createdAt?: string   // Mongoose auto-field — unique per document, used for chart x-axis
}

interface BackendLatestReadingGroup {
  _id: string
  latestReading?: BackendReading
}

/**
 * Normalize backend pollutant names to the codes the UI expects.
 * Backend uses: CO2, NOX, SO2, COV, PM25, PM10, TEMPERATURE, HUMIDITY.
 */
function normalizePollutantCode(name: string | undefined): string | undefined {
  if (!name) return undefined
  const upper = name.toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (upper === 'PM' || upper === 'PM2') return 'PM25'
  if (upper === 'PM25') return 'PM25'
  if (upper === 'PM10') return 'PM10'
  return upper
}

function getPollutantObject(
  p: BackendReading['PolluantId'],
): { name?: string; unit?: string } | undefined {
  return typeof p === 'object' && p !== null ? p : undefined
}

function getSensorId(s: BackendReading['sensorId']): string {
  if (!s) return ''
  if (typeof s === 'string') return s
  return s._id ?? ''
}

/**
 * Collapse the flat per-pollutant rows into `Reading` objects grouped by
 * (30s timestamp bucket, node). Each group exposes a `measurements` map
 * keyed by pollutant code (CO2, NOX, …).
 *
 * The backend /latest endpoint now returns one row per pollutant (grouped
 * by PolluantId), so bucketing will almost always produce a single group.
 * We keep the bucketing for backward compatibility but always take the
 * first (most recent) occurrence of each code per bucket.
 */
function adaptReadings(rows: BackendReading[]): Reading[] {
  if (!Array.isArray(rows)) return []

  const groups = new Map<string, Reading>()
  const BUCKET = 30_000

  for (const row of rows) {
    if (!row || typeof row.value !== 'number') continue

    const ts = new Date(row.timestamp)
    if (Number.isNaN(ts.getTime())) continue

    const bucket = new Date(Math.floor(ts.getTime() / BUCKET) * BUCKET).toISOString()

    // Normalize nodeId — MongoDB ObjectId arrives as an object via JSON,
    // toString() gives "new ObjectId(...)" instead of the hex string.
    // Always extract the actual 24-char hex string to avoid split keys.
    const rawNodeId = row.nodeId
    const nodeId: string =
      rawNodeId == null                          ? '' :
      typeof rawNodeId === 'string'              ? rawNodeId :
      typeof (rawNodeId as {$oid?: string}).$oid === 'string' ? (rawNodeId as {$oid: string}).$oid :
      typeof (rawNodeId as {id?: string}).id     === 'string' ? (rawNodeId as {id: string}).id :
      String((rawNodeId as {toString?: () => string}).toString?.() ?? '')
        .replace(/^new ObjectId\('(.+)'\)$/, '$1')

    const key = `${bucket}|${nodeId}`

    let reading = groups.get(key)
    if (!reading) {
      reading = {
        id: key,
        sensorId: getSensorId(row.sensorId),
        nodeId: nodeId || undefined,
        timestamp: bucket,
        measurements: {},
      }
      groups.set(key, reading)
    }

    const pollutant = getPollutantObject(row.PolluantId)
    let pollutantName = pollutant?.name

    if (!pollutantName && typeof row.PolluantId === 'string' && row.unit) {
      const unitMap: Record<string, string> = {
        ppm: 'CO2',
        'mg/Nm³': 'NOX',
        'µg/m³': 'PM25',
        '°C': 'TEMPERATURE',
        '%RH': 'HUMIDITY',
        '%': 'HUMIDITY',
      }
      pollutantName = unitMap[row.unit]
    }

    const code = normalizePollutantCode(pollutantName)
    if (!code) continue

    // First occurrence wins — rows sorted newest-first so first = most recent.
    if (!reading.measurements[code]) {
      reading.measurements[code] = {
        value: row.value,
        unit: row.unit ?? pollutant?.unit ?? '',
      }
    }
  }

  return Array.from(groups.values()).sort(
    (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
  )
}

async function buildQuery(params: ReadingQuery, defaultLimit: number) {
  const qp: Record<string, string | number> = { limit: params.limit ?? defaultLimit }
  if (params.sensorId) qp.sensorId = params.sensorId
  if (params.siteId) qp.siteId = params.siteId
  if (params.zoneId) qp.zoneId = params.zoneId
  if (params.nodeId) qp.nodeId = params.nodeId
  if (params.pollutant) qp.polluantId = await resolvePolluantId(params.pollutant)
  if (params.from) qp.from = params.from
  if (params.to) qp.to = params.to
  return qp
}

export const readingApi = {
  async latest(params: ReadingQuery = {}): Promise<Reading[]> {
    const qp: Record<string, string | number> = { limit: params.limit ?? 200 }
    if (params.siteId) qp.siteId = params.siteId
    if (params.zoneId) qp.zoneId = params.zoneId
    if (params.nodeId) qp.nodeId = params.nodeId
    else if (params.sensorId) qp.sensorId = params.sensorId
    if (params.pollutant) qp.polluantId = await resolvePolluantId(params.pollutant)

    const resp = await api.get<ApiSuccess<Array<BackendReading | BackendLatestReadingGroup>>>(
      endpoints.readings.latest,
      {
        params: qp,
      },
    )
    const rawRows = unwrap(resp.data) ?? []
    const rows = rawRows
      .map((row) =>
        row && typeof row === 'object' && 'latestReading' in row && row.latestReading
          ? row.latestReading
          : (row as BackendReading),
      )
      .filter((row): row is BackendReading => Boolean(row && row.timestamp))
    return adaptReadings(rows)
  },
  async history(params: ReadingQuery = {}): Promise<Reading[]> {
    // Use the dedicated aggregated history endpoint which buckets readings
    // server-side — returns ~300 averaged points regardless of time range,
    // one point per time bucket averaged across all nodes.
    if (!params.pollutant || !params.from || !params.to) return []

    const polluantId = await resolvePolluantId(params.pollutant)

    const qp: Record<string, string | number> = {
      polluantId,
      from: params.from,
      to: params.to,
      buckets: 300,
    }
    if (params.zoneId) qp.zoneId = params.zoneId

    interface HistoryPoint {
      timestamp: string
      avg: number
      min: number
      max: number
      count: number
    }

    const resp = await api.get<ApiSuccess<HistoryPoint[]>>(
      endpoints.readings.history,
      { params: qp },
    )
    const points = unwrap(resp.data) ?? []

    // Map aggregated points to the Reading shape the History page expects
    const code = params.pollutant.toUpperCase()
    return points.map((p) => ({
      id: p.timestamp,
      sensorId: '',
      timestamp: p.timestamp,
      measurements: {
        [code]: { value: p.avg, unit: '' },
      },
    }))
  },

  /**
   * GET /api/readings — flat raw readings for the Overview sparkline/curve.
   * Returns up to `limit` readings sorted by timestamp DESC, then adapted
   * into bucketed Reading objects so the chart has multiple time points.
   */
  async recent(params: ReadingQuery = {}): Promise<Reading[]> {
    const qp = await buildQuery(params, 500)
    const resp = await api.get<ApiSuccess<BackendReading[]>>(
      endpoints.readings.base,
      { params: qp },
    )
    const rows = unwrap(resp.data) ?? []
    return adaptReadings(rows as BackendReading[])
  },
}
