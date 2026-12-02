import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { createRequire } from 'node:module'
import express from 'express'
import jwt from 'jsonwebtoken'

const require = createRequire(import.meta.url)

// Stub out persistence + logging before loading the routes for real. The
// exploration routes only need Session lookups (auth) plus an ES client, and
// this keeps the test independent of the sqlite3 native binding.
const sessionFindOne = vi.fn()
function seedCache(relativePath, exportsObj) {
  const resolved = require.resolve(relativePath)
  require.cache[resolved] = {
    id: resolved,
    filename: resolved,
    loaded: true,
    exports: exportsObj
  }
}
seedCache('../models/Session', { Session: { findOne: sessionFindOne } })
seedCache('../models/User', { User: {} })
seedCache('../models/Setting', { Setting: {} })
seedCache('../utils/logger', {
  logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} }
})

// Must be set before the routes (and auth middleware) load: the middleware
// captures JWT_SECRET at module load time.
process.env.JWT_SECRET = 'test-only-jwt-secret'
process.env.NODE_ENV = 'test'
// Never proxy the ephemeral test server, even in sandboxed environments.
process.env.NO_PROXY = '127.0.0.1,localhost'
process.env.no_proxy = '127.0.0.1,localhost'

const { mountApiRoutes } = require('../routes/api.js')

// Authenticated requests: every token lookup finds an active session.
sessionFindOne.mockResolvedValue({ id: 'session-id', userId: 1, revoked: false })

const token = jwt.sign({ sub: 1, email: 'tester@example.com' }, process.env.JWT_SECRET)
const authHeader = { Authorization: `Bearer ${token}` }

const esClientStub = { protectedSearch: vi.fn() }

let server
let baseUrl

beforeAll(async () => {
  const app = express()
  app.use(express.json())
  mountApiRoutes(app, esClientStub, {})
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve)
  })
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve))
})

async function post(path, body, headers = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body)
  })
  const json = await res.json().catch(() => ({}))
  return { status: res.status, json }
}

const EXPLORATION_ROUTES = [
  '/api/exploration/stats',
  '/api/exploration/ip-range',
  '/api/exploration/ip-range-stats',
  '/api/exploration/services-by-port'
]

describe('exploration routes authentication', () => {
  it.each(EXPLORATION_ROUTES)('%s rejects requests without a token (401)', async (route) => {
    const { status } = await post(route, {})
    expect(status).toBe(401)
  })

  it.each(EXPLORATION_ROUTES)('%s rejects requests with an invalid token (401)', async (route) => {
    const { status } = await post(route, {}, { Authorization: 'Bearer invalid-token' })
    expect(status).toBe(401)
  })
})

describe('exploration routes validation (authenticated)', () => {
  it('ip-range rejects missing startIp/endIp (400)', async () => {
    const { status } = await post('/api/exploration/ip-range', {}, authHeader)
    expect(status).toBe(400)
  })

  it('ip-range rejects an invalid IP (400)', async () => {
    const { status } = await post(
      '/api/exploration/ip-range',
      { startIp: 'not-an-ip', endIp: '192.168.1.254' },
      authHeader
    )
    expect(status).toBe(400)
  })

  it('ip-range rejects an unknown field (400)', async () => {
    const { status } = await post(
      '/api/exploration/ip-range',
      { startIp: '192.168.1.1', endIp: '192.168.1.254', field: 'password' },
      authHeader
    )
    expect(status).toBe(400)
  })

  it('ip-range-stats rejects missing endIp (400)', async () => {
    const { status } = await post(
      '/api/exploration/ip-range-stats',
      { startIp: '192.168.1.1' },
      authHeader
    )
    expect(status).toBe(400)
  })

  it('stats rejects an invalid sourceIp (400)', async () => {
    const { status } = await post(
      '/api/exploration/stats',
      { sourceIp: '999.999.999.999' },
      authHeader
    )
    expect(status).toBe(400)
  })

  it('services-by-port rejects a missing port (400)', async () => {
    const { status } = await post('/api/exploration/services-by-port', {}, authHeader)
    expect(status).toBe(400)
  })

  it('services-by-port rejects an out-of-range port (400)', async () => {
    const { status } = await post(
      '/api/exploration/services-by-port',
      { port: 99999 },
      authHeader
    )
    expect(status).toBe(400)
  })
})

describe('exploration routes accept frontend-shaped payloads (authenticated)', () => {
  it('ip-range accepts an epoch-millis timeRange (200)', async () => {
    esClientStub.protectedSearch.mockResolvedValueOnce({
      hits: { total: { value: 0 }, hits: [] },
      took: 1
    })
    const { status } = await post(
      '/api/exploration/ip-range',
      {
        timeRange: { from: Date.now() - 3600000, to: Date.now() },
        startIp: '192.168.1.1',
        endIp: '192.168.1.254',
        field: 'source.ip',
        from: 0,
        size: 50
      },
      authHeader
    )
    expect(status).toBe(200)
  })

  it('stats accepts an epoch-millis timeRange with sourceIp (200)', async () => {
    esClientStub.protectedSearch.mockResolvedValueOnce({
      aggregations: {
        total_bytes: { value: 10 },
        total_packets: { value: 2 },
        unique_applications: { value: 1 }
      }
    })
    const { status } = await post(
      '/api/exploration/stats',
      {
        timeRange: { from: Date.now() - 3600000, to: Date.now() },
        sourceIp: '192.168.1.10'
      },
      authHeader
    )
    expect(status).toBe(200)
  })
})

describe('exploration search (authenticated)', () => {
  it('rejects requests without a token (401)', async () => {
    const { status } = await post('/api/exploration/search', {})
    expect(status).toBe(401)
  })

  it('rejects an invalid sourceIp (400)', async () => {
    const { status } = await post(
      '/api/exploration/search',
      { sourceIp: 'not-an-ip' },
      authHeader
    )
    expect(status).toBe(400)
  })

  it('rejects an unknown sortField (400)', async () => {
    const { status } = await post(
      '/api/exploration/search',
      { sortField: 'password' },
      authHeader
    )
    expect(status).toBe(400)
  })

  it('accepts the frontend advanced-search payload (200)', async () => {
    esClientStub.protectedSearch.mockResolvedValueOnce({
      hits: { total: { value: 0 }, hits: [] },
      took: 3
    })
    const { status, json } = await post(
      '/api/exploration/search',
      {
        timeRange: { from: Date.now() - 3600000, to: Date.now() },
        from: 0,
        size: 50,
        sortField: '@timestamp',
        sortOrder: 'desc',
        sourceIp: '192.168.1.10'
      },
      authHeader
    )
    expect(status).toBe(200)
    expect(json.total).toBe(0)
    expect(json.hits).toEqual([])
  })
})
