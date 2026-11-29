import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startAgentTrajectoryServer } from '../server/app'
import { parseCliArguments, runningState, runCli } from '../server/cli'
import {
  acquireRuntimeLock,
  runtimeLockFile,
  runtimeStateFile,
  writeRuntimeState,
  type RuntimeState,
} from '../server/runtime-state'

// show 与等不到 Hub 的 start 都绝不能拉起新实例：把两个会拉起实例的入口换成 spy，
// 直接断言它们没有被调用。
vi.mock('../server/app', () => ({ startAgentTrajectoryServer: vi.fn() }))
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn: vi.fn() }
})

const roots: string[] = []
const servers: ReturnType<typeof createServer>[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const server of servers.splice(0)) {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  await Promise.all(roots.splice(0).map(root =>
    fs.rm(root, { recursive: true, force: true })))
})

async function dataDirectory(): Promise<string> {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'agent-trajectory-show-'))
  roots.push(root)
  return path.join(root, 'data')
}

/** 假的运行实例：只响应集成端点，并记录收到的请求。 */
async function fakeInstance(
  hookToken: string,
  options: { showStatus?: number } = {},
): Promise<{
  requests: { method: string; pathname: string; authorization: string | undefined }[]
  state: RuntimeState
  close(): Promise<void>
}> {
  const requests: { method: string; pathname: string; authorization: string | undefined }[] = []
  const server = createServer((request, response) => {
    const [pathname] = (request.url ?? '').split('?')
    const authorization = request.headers.authorization
    requests.push({
      method: request.method ?? '',
      pathname,
      authorization,
    })
    const authorized = authorization === `Bearer ${hookToken}`
    const status = !authorized ? 401
      : pathname === '/api/integrations/show'
        ? options.showStatus ?? 202
        : 200
    response.writeHead(status, { 'Content-Type': 'application/json' })
    response.end(authorized ? '{"ok":true}' : '{"error":"unauthorized"}')
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    requests,
    state: {
      pid: process.pid,
      url,
      hookToken,
      startedAt: '2026-11-29T00:00:00.000Z',
    },
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

/** 没有拉起新实例：两个入口都没被调用，也没有留下运行锁。 */
async function nothingWasStarted(dataRoot: string): Promise<void> {
  expect(startAgentTrajectoryServer).not.toHaveBeenCalled()
  expect(spawn).not.toHaveBeenCalled()
  expect(await fs.stat(runtimeLockFile(dataRoot)).catch(() => undefined)).toBeUndefined()
}

async function withHubFile<T>(file: string | undefined, run: () => Promise<T>): Promise<T> {
  const previous = process.env.WORKBENCH_HUB_FILE
  if (file === undefined) delete process.env.WORKBENCH_HUB_FILE
  else process.env.WORKBENCH_HUB_FILE = file
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.WORKBENCH_HUB_FILE
    else process.env.WORKBENCH_HUB_FILE = previous
  }
}

describe('command line parsing', () => {
  it('accepts show as a command and keeps start as the default', () => {
    expect(parseCliArguments(['show'])).toMatchObject({ command: 'show' })
    expect(parseCliArguments(['show', '--no-open'])).toMatchObject({
      command: 'show',
      noOpen: true,
    })
    expect(parseCliArguments([])).toMatchObject({ command: 'start' })
    expect(() => parseCliArguments(['shwo'])).toThrow('unknown command: shwo')
  })

  it('enables the hub check only when WORKBENCH_HUB_FILE names a file', () => {
    const environment: NodeJS.ProcessEnv = {}
    expect(parseCliArguments(['start'], environment)).not.toHaveProperty('workbenchHubFile')
    environment.WORKBENCH_HUB_FILE = ''
    expect(parseCliArguments(['start'], environment)).not.toHaveProperty('workbenchHubFile')
    environment.WORKBENCH_HUB_FILE = '/run/workbench-hub/trajectory.json'
    expect(parseCliArguments(['start'], environment)).toMatchObject({
      workbenchHubFile: '/run/workbench-hub/trajectory.json',
    })
  })
})

describe('runningState', () => {
  it('returns nothing without runtime state', async () => {
    expect(await runningState(await dataDirectory())).toBeUndefined()
  })

  it('returns the state only while the recorded instance answers the ping', async () => {
    const dataRoot = await dataDirectory()
    const instance = await fakeInstance('hook-token')
    await writeRuntimeState(dataRoot, instance.state)
    expect(await runningState(dataRoot)).toEqual(instance.state)
    expect(instance.requests).toEqual([{
      method: 'POST',
      pathname: '/api/integrations/ping',
      authorization: 'Bearer hook-token',
    }])

    await instance.close()
    expect(await runningState(dataRoot)).toBeUndefined()
  })
})

describe('show command', () => {
  it('fails without a running instance and never starts one', async () => {
    const dataRoot = await dataDirectory()
    await expect(runCli(['show', '--data-dir', dataRoot]))
      .rejects.toThrow(/is not running/)
    await nothingWasStarted(dataRoot)
    expect(await fs.stat(runtimeStateFile(dataRoot)).catch(() => undefined)).toBeUndefined()
  })

  it('does not trust a leftover runtime state whose instance is gone', async () => {
    const dataRoot = await dataDirectory()
    const instance = await fakeInstance('stale-token')
    await writeRuntimeState(dataRoot, instance.state)
    await instance.close()

    await expect(runCli(['show', '--data-dir', dataRoot]))
      .rejects.toThrow(/is not running/)
    await nothingWasStarted(dataRoot)
  })

  it('asks the running instance to open its page and prints its address', async () => {
    const dataRoot = await dataDirectory()
    const instance = await fakeInstance('hook-token')
    await writeRuntimeState(dataRoot, instance.state)
    const output: string[] = []
    vi.spyOn(console, 'log').mockImplementation(message => {
      output.push(String(message))
    })

    await runCli(['show', '--data-dir', dataRoot])

    // 先 ping 确认实例在运行，再让它打开页面；两次都带上运行状态里的令牌
    expect(instance.requests).toEqual([
      {
        method: 'POST',
        pathname: '/api/integrations/ping',
        authorization: 'Bearer hook-token',
      },
      {
        method: 'POST',
        pathname: '/api/integrations/show',
        authorization: 'Bearer hook-token',
      },
    ])
    expect(output).toEqual([`Agent Trajectory: ${instance.state.url}`])
    await nothingWasStarted(dataRoot)
  })

  it('treats an instance that rejects the ping as not running', async () => {
    const dataRoot = await dataDirectory()
    const instance = await fakeInstance('actual-token')
    await writeRuntimeState(dataRoot, { ...instance.state, hookToken: 'wrong-token' })

    await expect(runCli(['show', '--data-dir', dataRoot]))
      .rejects.toThrow(/is not running/)
    expect(instance.requests.map(request => request.pathname))
      .toEqual(['/api/integrations/ping'])
    await nothingWasStarted(dataRoot)
  })

  it('fails when the instance cannot open its page instead of starting another', async () => {
    const dataRoot = await dataDirectory()
    const instance = await fakeInstance('hook-token', { showStatus: 500 })
    await writeRuntimeState(dataRoot, instance.state)

    await expect(runCli(['show', '--data-dir', dataRoot]))
      .rejects.toThrow(/did not open its page \(500\)/)
    await nothingWasStarted(dataRoot)
  })
})

describe('start under WorkbenchHub', () => {
  it('gives up after the grace period without listening or leaving runtime files', async () => {
    const dataRoot = await dataDirectory()
    const hubFile = path.join(path.dirname(dataRoot), 'hub.json')
    await withHubFile(hubFile, async () => {
      await expect(runCli(['start', '--no-open', '--data-dir', dataRoot], {
        pollIntervalMs: 5,
        gracePeriodMs: 60,
      })).rejects.toThrow('工作台中心（WorkbenchHub）未运行，轨迹评测工作台不启动。')
    })

    await nothingWasStarted(dataRoot)
    // 运行锁已经放开，下一次启动可以立即重试
    const lock = await acquireRuntimeLock(dataRoot)
    expect(lock).toBeDefined()
    await lock!.release()
    expect(await fs.stat(runtimeLockFile(dataRoot)).catch(() => undefined)).toBeUndefined()
    expect(await fs.stat(runtimeStateFile(dataRoot)).catch(() => undefined)).toBeUndefined()
  })
})
