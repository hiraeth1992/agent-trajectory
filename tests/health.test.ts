import { request as httpRequest } from 'node:http'
import { promises as fs } from 'node:fs'
import type { IncomingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  startAgentTrajectoryServer,
  type AgentTrajectoryServer,
} from '../server/app'
import type { ApiRegistry } from '../server/api'
import { BrowserSession } from '../server/browser-session'

const disposers: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose()
})

const SESSION_TOKEN = 'health-test-session-token'
const COOKIE = { cookie: `agent_trajectory=${SESSION_TOKEN}` }

async function startServer(
  browserSession?: BrowserSession,
): Promise<AgentTrajectoryServer> {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'agent-trajectory-health-'))
  const staticRoot = path.join(root, 'static')
  await fs.mkdir(staticRoot)
  await fs.writeFile(path.join(staticRoot, 'index.html'), '<!doctype html><title>t</title>')
  const registry: ApiRegistry = {
    listSources: async () => [],
    listSessions: async () => [],
    load: async () => undefined,
    fingerprint: async () => 'v1',
  }
  const server = await startAgentTrajectoryServer({
    root,
    staticRoot,
    port: 0,
    registry,
    dataRoot: path.join(root, 'data'),
    browserSession,
  })
  disposers.push(async () => {
    await server.close()
    await fs.rm(root, { recursive: true, force: true })
  })
  return server
}

function send(
  base: string,
  method: string,
  pathname: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  const target = new URL(base)
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: target.hostname,
      port: target.port,
      method,
      path: pathname,
      headers,
    }, response => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    request.on('error', reject)
    request.end()
  })
}

const HEALTH = { ok: true, pid: process.pid, busy: false }

describe('GET /api/health', () => {
  it('answers without a cookie or launch token and reports this process', async () => {
    const server = await startServer(new BrowserSession(SESSION_TOKEN))
    const response = await send(server.url, 'GET', '/api/health')

    expect(response.status).toBe(200)
    expect(JSON.parse(response.body)).toEqual(HEALTH)
    // 键与顺序和运行契约一致
    expect(response.body).toBe(JSON.stringify(HEALTH))
    expect(response.headers['content-type']).toBe('application/json; charset=utf-8')
    expect(response.headers['set-cookie']).toBeUndefined()
  })

  it('ignores a stray launch token instead of demanding one', async () => {
    const server = await startServer(new BrowserSession(SESSION_TOKEN))
    const response = await send(server.url, 'GET', '/api/health?launch=not-a-token')
    expect(response.status).toBe(200)
    expect(JSON.parse(response.body)).toEqual(HEALTH)
  })

  it('answers HEAD without a body', async () => {
    const server = await startServer(new BrowserSession(SESSION_TOKEN))
    const response = await send(server.url, 'HEAD', '/api/health')
    expect(response.status).toBe(200)
    expect(response.body).toBe('')
    expect(Number(response.headers['content-length']))
      .toBe(Buffer.byteLength(JSON.stringify(HEALTH)))
  })

  it('still rejects a foreign Host header, with or without a cookie', async () => {
    const server = await startServer(new BrowserSession(SESSION_TOKEN))
    const port = new URL(server.url).port
    for (const host of ['evil.example.com', `127.0.0.1:${Number(port) + 1}`]) {
      for (const headers of [{ host }, { host, ...COOKIE }]) {
        const response = await send(server.url, 'GET', '/api/health', headers)
        expect(response.status, `${host} ${JSON.stringify(headers)}`).toBe(403)
        expect(JSON.parse(response.body)).toEqual({ error: 'forbidden local request' })
      }
    }
  })

  it('keeps the browser gate on every other path', async () => {
    const server = await startServer(new BrowserSession(SESSION_TOKEN))
    const gate = { error: 'browser authorization required' }
    // 页面与其它 API 仍然需要 Cookie
    for (const pathname of ['/', '/api/sources', '/api/metrics', '/api/integrations/activations']) {
      const response = await send(server.url, 'GET', pathname)
      expect(response.status, pathname).toBe(401)
      expect(JSON.parse(response.body), pathname).toEqual(gate)
    }
    // 只有这一个路径免 Cookie：多一个斜杠也不行
    for (const pathname of ['/api/health/', '/api/Health', '/api/healthz']) {
      const response = await send(server.url, 'GET', pathname)
      expect(response.status, pathname).toBe(401)
    }
    // 只有 GET/HEAD 免 Cookie
    const post = await send(server.url, 'POST', '/api/health')
    expect(post.status).toBe(401)
    expect(JSON.parse(post.body)).toEqual(gate)
  })

  it('keeps the same-origin mutation check for other methods', async () => {
    const server = await startServer(new BrowserSession(SESSION_TOKEN))
    // 带 Cookie 但不是同源发起的变更请求，仍然被拒
    const response = await send(server.url, 'POST', '/api/health', COOKIE)
    expect(response.status).toBe(403)
    expect(JSON.parse(response.body)).toEqual({ error: 'forbidden cross-origin mutation' })
  })

  it('still accepts a valid cookie everywhere else', async () => {
    const server = await startServer(new BrowserSession(SESSION_TOKEN))
    expect((await send(server.url, 'GET', '/', COOKIE)).status).toBe(200)
    const sources = await send(server.url, 'GET', '/api/sources', COOKIE)
    expect(sources.status).toBe(200)
    expect(JSON.parse(sources.body)).toEqual([])
    const health = await send(server.url, 'GET', '/api/health', COOKIE)
    expect(health.status).toBe(200)
    expect(JSON.parse(health.body)).toEqual(HEALTH)
  })

  it('also answers when no browser session is configured', async () => {
    const server = await startServer()
    const response = await send(server.url, 'GET', '/api/health')
    expect(response.status).toBe(200)
    expect(JSON.parse(response.body)).toEqual(HEALTH)
  })
})
