import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../server/cli'
import type { SupervisorTuning } from '../server/supervisor'
import { readRuntimeState, runtimeLockFile, runtimeStateFile } from '../server/runtime-state'

const roots: string[] = []
type SignalHandler = () => void
let signalBaseline: Record<'SIGINT' | 'SIGTERM', SignalHandler[]>

beforeEach(() => {
  signalBaseline = {
    SIGINT: process.listeners('SIGINT') as SignalHandler[],
    SIGTERM: process.listeners('SIGTERM') as SignalHandler[],
  }
})

afterEach(async () => {
  vi.restoreAllMocks()
  // start() 用 once 登记 SIGINT/SIGTERM；清掉本用例新增的，不碰测试运行器自己的
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    for (const listener of process.listeners(signal) as SignalHandler[]) {
      if (!signalBaseline[signal].includes(listener)) process.off(signal, listener)
    }
  }
  await Promise.all(roots.splice(0).map(root =>
    fs.rm(root, { recursive: true, force: true })))
})

// 缩短存活检查的时间参数。进程探测只认测试进程自己，不依赖外部进程。
const TUNING: SupervisorTuning = {
  pollIntervalMs: 5,
  gracePeriodMs: 1_500,
  watchIntervalMs: 10,
  isAlive: pid => pid === process.pid,
  executableName: async pid => pid === process.pid ? 'node' : undefined,
}

const HUB = {
  pid: process.pid,
  executable: 'node',
  startedAt: '2026-11-29T00:00:00.000Z',
}

async function workspace(): Promise<{ root: string; dataRoot: string; hubFile: string }> {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'agent-trajectory-supervised-'))
  roots.push(root)
  return {
    root,
    dataRoot: path.join(root, 'data'),
    hubFile: path.join(root, 'hub.json'),
  }
}

/** 把全部来源指向空目录，服务不会去扫真实的 Agent 会话。 */
function isolatedSources(root: string): string[] {
  return [
    '--dsh-dir', path.join(root, 'dsh-sessions'),
    '--claude-projects-dir', path.join(root, 'claude-projects'),
    '--codex-home', path.join(root, 'codex-home'),
    '--codex-sessions-dir', path.join(root, 'codex-sessions'),
    '--doubao-work-sessions-dir', path.join(root, 'doubao-sessions'),
    '--workbuddy-home', path.join(root, 'workbuddy'),
    '--qoder-projects-dir', path.join(root, 'qoder'),
    '--opencode-db', path.join(root, 'opencode.db'),
    '--zcode-db', path.join(root, 'zcode.sqlite'),
  ]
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

function captureLogs(): string[] {
  const lines: string[] = []
  vi.spyOn(console, 'log').mockImplementation(message => {
    lines.push(String(message))
  })
  return lines
}

async function waitUntilRunning(dataRoot: string) {
  await vi.waitFor(async () => expect(await readRuntimeState(dataRoot)).toBeDefined())
  return (await readRuntimeState(dataRoot))!
}

/** 像收到信号一样调用 start() 登记的处理器。 */
function deliver(signal: 'SIGINT' | 'SIGTERM'): void {
  const handler = (process.listeners(signal) as SignalHandler[]).at(-1)
  if (handler === undefined || signalBaseline[signal].includes(handler)) {
    throw new Error(`start() did not register a ${signal} handler`)
  }
  handler()
}

function start(workspace_: { dataRoot: string; root: string }) {
  return runCli(
    ['start', '--no-open', '--data-dir', workspace_.dataRoot, ...isolatedSources(workspace_.root)],
    TUNING,
  )
}

describe('start under WorkbenchHub', () => {
  it('serves only once the hub is ready and stops when the hub goes away', async () => {
    const { dataRoot, hubFile } = await workspace()
    const logs = captureLogs()
    let url: string | undefined
    await withHubFile(hubFile, async () => {
      const running = start({ dataRoot, root: path.dirname(hubFile) })

      // 宽限期内 Hub 还没宣告：不写运行状态，也不报“已启动”
      await new Promise(resolve => setTimeout(resolve, 200))
      expect(await readRuntimeState(dataRoot)).toBeUndefined()
      expect(logs).toEqual([])

      await fs.writeFile(hubFile, `${JSON.stringify(HUB)}\n`)
      const state = await waitUntilRunning(dataRoot)
      url = state.url
      expect(state.pid).toBe(process.pid)
      const health = await fetch(`${state.url}/api/health`)
      expect(health.status).toBe(200)
      expect(await health.json()).toEqual({ ok: true, pid: process.pid, busy: false })
      // 页面本身的 Cookie 门禁没有变化
      expect((await fetch(state.url)).status).toBe(401)
      expect(logs.join('\n')).toContain('已连接工作台中心（WorkbenchHub')

      // 工作台中心退出并撤掉宣告文件
      await fs.rm(hubFile)
      await running
    })

    expect(await readRuntimeState(dataRoot)).toBeUndefined()
    expect(await fs.stat(runtimeStateFile(dataRoot)).catch(() => undefined)).toBeUndefined()
    expect(await fs.stat(runtimeLockFile(dataRoot)).catch(() => undefined)).toBeUndefined()
    expect(logs.at(-1)).toContain('工作台中心已退出，工作台停止')
    // 端口随之关闭，没有留下监听中的服务
    await expect(fetch(`${url}/api/health`)).rejects.toThrow()
  })

  it('stops when the declared hub process is gone, even if its file remains', async () => {
    const { dataRoot, hubFile } = await workspace()
    const logs = captureLogs()
    await withHubFile(hubFile, async () => {
      await fs.writeFile(hubFile, `${JSON.stringify(HUB)}\n`)
      const running = start({ dataRoot, root: path.dirname(hubFile) })
      const state = await waitUntilRunning(dataRoot)
      expect((await fetch(`${state.url}/api/health`)).status).toBe(200)

      // 宣告文件换成了一个已经不存在的进程号
      await fs.writeFile(hubFile, `${JSON.stringify({ ...HUB, pid: 5151 })}\n`)
      await running
    })

    expect(await readRuntimeState(dataRoot)).toBeUndefined()
    expect(logs.at(-1)).toContain('工作台中心已退出，工作台停止')
    expect(logs.at(-1)).toContain('5151')
  })

  it('keeps today\'s SIGTERM behaviour when WORKBENCH_HUB_FILE is not set', async () => {
    const { dataRoot, hubFile } = await workspace()
    const logs = captureLogs()
    await withHubFile(undefined, async () => {
      // 没有宣告文件，也没有变量：不做存活检查，照常启动
      const running = start({ dataRoot, root: path.dirname(hubFile) })
      const state = await waitUntilRunning(dataRoot)
      await new Promise(resolve => setTimeout(resolve, TUNING.watchIntervalMs! * 5))
      expect((await fetch(`${state.url}/api/health`)).status).toBe(200)

      deliver('SIGTERM')
      await running
    })

    expect(await readRuntimeState(dataRoot)).toBeUndefined()
    expect(logs.join('\n')).not.toContain('工作台中心')
  })
})
