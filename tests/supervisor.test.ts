import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import {
  SUPERVISOR_INTERVALS,
  WORKBENCH_HUB_UNAVAILABLE,
  executableNameFromPsComm,
  isProcessAlive,
  parseWorkbenchHubDeclaration,
  processExecutableName,
  readWorkbenchHubDeclaration,
  waitForWorkbenchHub,
  watchWorkbenchHub,
} from '../server/supervisor'

const roots: string[] = []

type ExitReporter = Mock<(reason: string) => void>

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root =>
    fs.rm(root, { recursive: true, force: true })))
})

async function workbenchDirectory(prefix: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(tmpdir(), `agent-trajectory-${prefix}-`))
  roots.push(root)
  return root
}

function declaration(pid: number, executable = 'WorkbenchHub'): string {
  return `${JSON.stringify({
    pid,
    executable,
    startedAt: '2026-11-29T00:00:00.000Z',
  })}\n`
}

/** 虚拟进程表：pid 对应可执行文件名；不在表里的 pid 视为不存在。 */
function fakeProcesses() {
  const table = new Map<number, string>()
  return {
    table,
    isAlive: vi.fn((pid: number) => table.has(pid)),
    executableName: vi.fn(async (pid: number) => table.get(pid)),
  }
}

type Sleep = { ms: number; keepProcessAlive: boolean }

/** 由休眠推进的虚拟时钟：每次 sleep 立即返回，并把时间拨快相应毫秒。 */
function fakeClock() {
  let time = 0
  const sleeps: Sleep[] = []
  return {
    sleeps,
    now: () => time,
    sleep: async (ms: number, keepProcessAlive: boolean) => {
      sleeps.push({ ms, keepProcessAlive })
      time += ms
    },
  }
}

/**
 * 可控时钟：巡检每走一步都由测试放行，不依赖真实时间，也没有“核对途中文件被改”
 * 的竞争。
 */
function controlledClock() {
  let time = 0
  let wake: (() => void) | undefined
  let waiting: (() => void) | undefined
  const sleeps: Sleep[] = []
  const sleep = (ms: number, keepProcessAlive: boolean) =>
    new Promise<void>(resolve => {
      sleeps.push({ ms, keepProcessAlive })
      wake = () => {
        wake = undefined
        time += ms
        resolve()
      }
      waiting?.()
      waiting = undefined
    })
  const turn = () => new Promise<void>(resolve => setImmediate(resolve))
  return {
    sleeps,
    now: () => time,
    sleep,
    /** 等巡检进入休眠。 */
    async settled(): Promise<void> {
      while (wake === undefined) {
        await new Promise<void>(resolve => {
          waiting = resolve
        })
      }
    },
    /** 只放行当前休眠，不等核对完成。 */
    release(): void {
      wake!()
    },
    /** 放行当前休眠，等这一轮核对结束：要么进入下一次休眠，要么报告消失。 */
    async tick(onExit: ExitReporter): Promise<void> {
      const sleepsBefore = sleeps.length
      const exitsBefore = onExit.mock.calls.length
      wake!()
      for (let turns = 0; sleeps.length === sleepsBefore
        && onExit.mock.calls.length === exitsBefore; turns++) {
        if (turns > 10_000) throw new Error('watch did not finish its check')
        await turn()
      }
    },
  }
}

describe('workbench hub declaration', () => {
  it('accepts a complete declaration and ignores fields it does not need', () => {
    expect(parseWorkbenchHubDeclaration(declaration(4242))).toEqual({
      state: 'declared',
      declaration: { pid: 4242, executable: 'WorkbenchHub' },
    })
  })

  it('treats missing, empty, truncated, and malformed content as not ready', () => {
    for (const contents of [
      '',
      '\n',
      '{"pid":4242,"exec',
      'not json',
      'null',
      '[{"pid":4242,"executable":"WorkbenchHub"}]',
      '{}',
      '{"pid":"4242","executable":"WorkbenchHub"}',
      '{"pid":0,"executable":"WorkbenchHub"}',
      '{"pid":4242.5,"executable":"WorkbenchHub"}',
      '{"pid":-1,"executable":"WorkbenchHub"}',
      '{"pid":4242}',
      '{"pid":4242,"executable":""}',
    ]) {
      expect(parseWorkbenchHubDeclaration(contents), contents)
        .toEqual({ state: 'incomplete' })
    }
  })

  it('reads a missing file as missing and anything unreadable as incomplete', async () => {
    const root = await workbenchDirectory('hub-read')
    expect(await readWorkbenchHubDeclaration(path.join(root, 'absent.json')))
      .toEqual({ state: 'missing' })
    // 目录读不出内容：按“暂未就绪”处理而不是报错
    expect(await readWorkbenchHubDeclaration(root)).toEqual({ state: 'incomplete' })
    await fs.writeFile(path.join(root, 'hub.json'), '')
    expect(await readWorkbenchHubDeclaration(path.join(root, 'hub.json')))
      .toEqual({ state: 'incomplete' })
  })
})

describe('process probes', () => {
  it('takes the last path segment of ps comm output', () => {
    expect(executableNameFromPsComm(
      '  /Applications/WorkbenchHub.app/Contents/MacOS/WorkbenchHub\n',
    )).toBe('WorkbenchHub')
    expect(executableNameFromPsComm('WorkbenchHub\n')).toBe('WorkbenchHub')
    expect(executableNameFromPsComm('/Applications/My App.app/Contents/MacOS/My App\n'))
      .toBe('My App')
    expect(executableNameFromPsComm('')).toBeUndefined()
    expect(executableNameFromPsComm(' \n')).toBeUndefined()
  })

  it('checks liveness and executable name against this process only', async () => {
    expect(isProcessAlive(process.pid)).toBe(true)
    expect(isProcessAlive(2_147_483_647)).toBe(false)
    expect(await processExecutableName(process.pid))
      .toBe(path.basename(process.execPath))
    expect(await processExecutableName(2_147_483_647)).toBeUndefined()
  })
})

describe('waitForWorkbenchHub', () => {
  it('polls until the declaration file appears', async () => {
    const root = await workbenchDirectory('hub-appear')
    const file = path.join(root, 'hub.json')
    const clock = fakeClock()
    const processes = fakeProcesses()
    processes.table.set(4242, 'WorkbenchHub')
    const hub = await waitForWorkbenchHub({
      file,
      pollIntervalMs: 250,
      gracePeriodMs: 10_000,
      now: clock.now,
      sleep: async (ms, keepProcessAlive) => {
        await clock.sleep(ms, keepProcessAlive)
        // 第一次轮询落空之后，Hub 才写出宣告文件
        await fs.writeFile(file, declaration(4242))
      },
      isAlive: processes.isAlive,
      executableName: processes.executableName,
    })

    expect(hub).toEqual({ pid: 4242, executable: 'WorkbenchHub' })
    // 等待期间的休眠保持进程存活
    expect(clock.sleeps).toEqual([{ ms: 250, keepProcessAlive: true }])
    expect(processes.isAlive).toHaveBeenCalledTimes(1)
    expect(processes.executableName).toHaveBeenCalledWith(4242)
  })

  it('keeps waiting while the declaration is incomplete', async () => {
    const root = await workbenchDirectory('hub-partial')
    const file = path.join(root, 'hub.json')
    const clock = fakeClock()
    const processes = fakeProcesses()
    processes.table.set(4242, 'WorkbenchHub')
    await fs.writeFile(file, '')
    const partial = ['{"pid":4242,"exec', '{"pid":4242}']
    const hub = await waitForWorkbenchHub({
      file,
      pollIntervalMs: 250,
      gracePeriodMs: 10_000,
      now: clock.now,
      sleep: async (ms, keepProcessAlive) => {
        await clock.sleep(ms, keepProcessAlive)
        const next = partial.shift()
        await fs.writeFile(file, next === undefined ? declaration(4242) : next)
      },
      isAlive: processes.isAlive,
      executableName: processes.executableName,
    })

    expect(hub).toEqual({ pid: 4242, executable: 'WorkbenchHub' })
    expect(clock.sleeps).toHaveLength(3)
    // 内容不完整时不探测进程，只等
    expect(processes.isAlive).toHaveBeenCalledTimes(1)
  })

  it('keeps waiting while the process is dead or is not the declared executable', async () => {
    const root = await workbenchDirectory('hub-mismatch')
    const file = path.join(root, 'hub.json')
    const clock = fakeClock()
    const processes = fakeProcesses()
    await fs.writeFile(file, declaration(4242))
    const { table } = processes
    const hub = await waitForWorkbenchHub({
      file,
      pollIntervalMs: 250,
      gracePeriodMs: 10_000,
      now: clock.now,
      sleep: async (ms, keepProcessAlive) => {
        await clock.sleep(ms, keepProcessAlive)
        table.set(4242, table.size === 0 ? 'node' : 'WorkbenchHub')
      },
      isAlive: processes.isAlive,
      executableName: processes.executableName,
    })

    expect(hub).toEqual({ pid: 4242, executable: 'WorkbenchHub' })
    expect(clock.sleeps).toHaveLength(2)
    // 三次核对存活；进程不存活的那一次没有去查可执行文件名
    expect(processes.isAlive).toHaveBeenCalledTimes(3)
    expect(processes.executableName).toHaveBeenCalledTimes(2)
  })

  it('refuses once the grace period passes without a hub', async () => {
    const root = await workbenchDirectory('hub-absent')
    const file = path.join(root, 'hub.json')
    const clock = fakeClock()
    const processes = fakeProcesses()
    const sleep = vi.fn(clock.sleep)
    const waiting = waitForWorkbenchHub({
      file,
      pollIntervalMs: 250,
      gracePeriodMs: 1_000,
      now: clock.now,
      sleep,
      isAlive: processes.isAlive,
      executableName: processes.executableName,
    })

    await expect(waiting).rejects.toThrow(WORKBENCH_HUB_UNAVAILABLE)
    const failure = await waiting.then(
      () => {
        throw new Error('expected the wait to be refused')
      },
      (error: unknown) => error as Error,
    )
    const message = failure.message
    expect(message).toContain('工作台中心（WorkbenchHub）未运行，轨迹评测工作台不启动。')
    expect(message).toContain('请打开 WorkbenchHub 并从中启动。')
    expect(message).toContain('等待 1000ms 后仍未就绪')
    expect(message).toContain(file)
    // t=0、250、500、750、1000 各查一次：整个宽限期都在轮询，不提前放弃
    expect(sleep).toHaveBeenCalledTimes(4)
    expect(clock.sleeps).toEqual([250, 250, 250, 250].map(ms => ({
      ms,
      keepProcessAlive: true,
    })))
  })

  it('uses the contract intervals unless told otherwise', async () => {
    expect(SUPERVISOR_INTERVALS).toEqual({
      pollIntervalMs: 250,
      watchIntervalMs: 2_000,
      gracePeriodMs: 10_000,
    })
    const root = await workbenchDirectory('hub-defaults')
    const clock = fakeClock()
    const processes = fakeProcesses()
    await expect(waitForWorkbenchHub({
      file: path.join(root, 'hub.json'),
      now: clock.now,
      sleep: clock.sleep,
      isAlive: processes.isAlive,
      executableName: processes.executableName,
    })).rejects.toThrow(WORKBENCH_HUB_UNAVAILABLE)
    // 10 秒宽限内每 250ms 轮询一次
    expect(clock.sleeps).toHaveLength(40)
    expect([...new Set(clock.sleeps.map(entry => entry.ms))]).toEqual([250])
    expect(clock.now()).toBe(10_000)
  })

  it('walks the default sleep with real timers', async () => {
    const root = await workbenchDirectory('hub-real-sleep')
    const processes = fakeProcesses()
    await expect(waitForWorkbenchHub({
      file: path.join(root, 'hub.json'),
      pollIntervalMs: 5,
      gracePeriodMs: 40,
      isAlive: processes.isAlive,
      executableName: processes.executableName,
    })).rejects.toThrow(WORKBENCH_HUB_UNAVAILABLE)
  })
})

const HUB = { pid: 4242, executable: 'WorkbenchHub' } as const

/** 巡检夹具：写好初始宣告，启动巡检，用例结束时务必停掉。 */
async function watched(
  prefix: string,
  processes: ReturnType<typeof fakeProcesses>,
  onExit: ExitReporter,
  run: (context: {
    file: string
    clock: ReturnType<typeof controlledClock>
    watch: ReturnType<typeof watchWorkbenchHub>
  }) => Promise<void>,
): Promise<void> {
  const root = await workbenchDirectory(prefix)
  const file = path.join(root, 'hub.json')
  await fs.writeFile(file, declaration(4242))
  processes.table.set(4242, 'WorkbenchHub')
  const clock = controlledClock()
  // 不传间隔：验证默认的 2s
  const watch = watchWorkbenchHub(HUB, onExit, {
    file,
    now: clock.now,
    sleep: clock.sleep,
    isAlive: processes.isAlive,
    executableName: processes.executableName,
  })
  try {
    await clock.settled()
    await run({ file, clock, watch })
  } finally {
    watch.stop()
  }
}

describe('watchWorkbenchHub', () => {
  it('reports a dead hub exactly once', async () => {
    const processes = fakeProcesses()
    const onExit = vi.fn()
    await watched('hub-watch-dead', processes, onExit, async ({ clock }) => {
      // Hub 仍在：每 2s 只核对存活，不重复查可执行文件名
      for (let check = 0; check < 3; check++) await clock.tick(onExit)
      expect(processes.isAlive).toHaveBeenCalledTimes(3)
      expect(processes.executableName).not.toHaveBeenCalled()
      expect(onExit).not.toHaveBeenCalled()
      expect(clock.sleeps).toEqual([1, 2, 3, 4].map(() => ({
        ms: 2_000,
        keepProcessAlive: false,
      })))

      processes.table.delete(4242)
      await clock.tick(onExit)
      expect(onExit).toHaveBeenCalledTimes(1)
      expect(String(onExit.mock.calls[0]![0])).toContain('4242')
      // 巡检已退出：不再休眠，也不再核对，之后再等也不会有第二次回调
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(clock.sleeps).toHaveLength(4)
      // 三次例行核对，加上发现进程消失的那一次
      expect(processes.isAlive).toHaveBeenCalledTimes(4)
      expect(onExit).toHaveBeenCalledTimes(1)
    })
  })

  it('reports a removed declaration file', async () => {
    const processes = fakeProcesses()
    const onExit = vi.fn()
    await watched('hub-watch-removed', processes, onExit, async ({ file, clock }) => {
      await clock.tick(onExit)
      expect(onExit).not.toHaveBeenCalled()
      await fs.rm(file)
      await clock.tick(onExit)
      expect(onExit).toHaveBeenCalledTimes(1)
      // 进程还活着也不算：宣告文件没了就是端消失
      expect(processes.table.has(4242)).toBe(true)
      expect(processes.isAlive).toHaveBeenCalledTimes(1)
    })
  })

  it('treats a reused pid with a different executable as gone', async () => {
    const processes = fakeProcesses()
    processes.table.set(5151, 'node')
    const onExit = vi.fn()
    await watched('hub-watch-reused', processes, onExit, async ({ file, clock }) => {
      // 进程号变了，但新进程不是声明的可执行文件：视为消失
      await fs.writeFile(file, declaration(5151))
      await clock.tick(onExit)
      expect(onExit).toHaveBeenCalledTimes(1)
      expect(processes.executableName).toHaveBeenCalledTimes(1)
      expect(processes.executableName).toHaveBeenCalledWith(5151)
      expect(String(onExit.mock.calls[0]![0])).toContain('node')
    })
  })

  it('follows a new hub process with the declared executable', async () => {
    const processes = fakeProcesses()
    processes.table.set(5151, 'WorkbenchHub')
    const onExit = vi.fn()
    await watched('hub-watch-follow', processes, onExit, async ({ file, clock }) => {
      await fs.writeFile(file, declaration(5151))
      // 进程号变了：重新核对可执行文件名，通过后跟随新进程
      await clock.tick(onExit)
      expect(onExit).not.toHaveBeenCalled()
      expect(processes.executableName).toHaveBeenCalledTimes(1)
      expect(processes.executableName).toHaveBeenCalledWith(5151)
      // 之后只核对新进程的存活
      await clock.tick(onExit)
      await clock.tick(onExit)
      expect(processes.executableName).toHaveBeenCalledTimes(1)
      expect(processes.isAlive).toHaveBeenLastCalledWith(5151)
      expect(onExit).not.toHaveBeenCalled()

      processes.table.delete(5151)
      await clock.tick(onExit)
      expect(onExit).toHaveBeenCalledTimes(1)
      expect(String(onExit.mock.calls[0]![0])).toContain('5151')
    })
  })

  it('skips a check while the declaration is being rewritten', async () => {
    const processes = fakeProcesses()
    const onExit = vi.fn()
    await watched('hub-watch-rewrite', processes, onExit, async ({ file, clock }) => {
      // 原子替换途中读到空文件、半截 JSON：按“暂未就绪”处理，不报错也不触发关闭
      for (const partial of ['', '{"pid":4242,"exec', '{"pid":4242}']) {
        await fs.writeFile(file, partial)
        await clock.tick(onExit)
        expect(onExit).not.toHaveBeenCalled()
      }
      expect(processes.isAlive).not.toHaveBeenCalled()
      // 恢复完整后照常核对
      await fs.writeFile(file, declaration(4242))
      await clock.tick(onExit)
      expect(processes.isAlive).toHaveBeenCalledTimes(1)
      expect(onExit).not.toHaveBeenCalled()

      processes.table.delete(4242)
      await clock.tick(onExit)
      expect(onExit).toHaveBeenCalledTimes(1)
    })
  })

  it('does not report after stop', async () => {
    const processes = fakeProcesses()
    const onExit = vi.fn()
    await watched('hub-watch-stop', processes, onExit, async ({ clock, watch }) => {
      await clock.tick(onExit)
      watch.stop()
      processes.table.delete(4242)
      clock.release()
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(onExit).not.toHaveBeenCalled()
      expect(processes.isAlive).toHaveBeenCalledTimes(1)
    })
  })

  it('does not report when stopped in the middle of a check', async () => {
    const root = await workbenchDirectory('hub-watch-midcheck')
    const file = path.join(root, 'hub.json')
    await fs.writeFile(file, declaration(5151))
    const processes = fakeProcesses()
    processes.table.set(5151, 'WorkbenchHub')
    // 新进程的可执行文件名查询挂起，直到测试放行
    let unblock!: () => void
    const gate = new Promise<void>(resolve => {
      unblock = resolve
    })
    const executableName = vi.fn(async () => {
      await gate
      return 'node'
    })
    const onExit = vi.fn()
    const clock = controlledClock()
    const watch = watchWorkbenchHub(HUB, onExit, {
      file,
      now: clock.now,
      sleep: clock.sleep,
      isAlive: processes.isAlive,
      executableName,
    })
    try {
      await clock.settled()
      clock.release()
      // 进程号变了，巡检走到挂起的可执行文件名查询
      await vi.waitFor(() => expect(executableName).toHaveBeenCalledWith(5151))
      // 核对途中先收到停止：放行后的“不符”不再回调
      watch.stop()
      unblock()
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(onExit).not.toHaveBeenCalled()
    } finally {
      watch.stop()
    }
  })
})
