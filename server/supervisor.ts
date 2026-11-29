import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * 工作台中心（WorkbenchHub）存活检查。
 *
 * 只有环境变量 `WORKBENCH_HUB_FILE` 指向宣告文件时才启用；宣告文件是 Hub 写入的
 * `{"pid": <int>, "executable": "WorkbenchHub", "startedAt": "<ISO8601>"}`。
 * 文件可能暂时不存在、为空或正在被原子替换，读到不完整内容一律按“暂未就绪”处理。
 *
 * - 启动时：`waitForWorkbenchHub` 轮询到 Hub 就绪为止，宽限期过后仍未就绪则拒绝启动。
 * - 运行中：`watchWorkbenchHub` 定期核对，Hub 消失时回调恰好一次。
 *
 * 进程探测与时间参数都可以注入，测试不依赖真实进程。
 */

export interface WorkbenchHubProcess {
  pid: number
  executable: string
}

export interface SupervisorOptions {
  /** 宣告文件的绝对路径。 */
  file: string
  /** 启动时的轮询间隔，默认 250ms。 */
  pollIntervalMs?: number
  /** 运行中的巡检间隔，默认 2s。 */
  watchIntervalMs?: number
  /** 启动时等待 Hub 就绪的宽限时长，默认 10s。 */
  gracePeriodMs?: number
  now?: () => number
  /**
   * 休眠。`keepProcessAlive` 为 true 时休眠期间保持事件循环存活；为 false 时不阻止
   * 进程退出，服务关闭后残留的巡检不会拖住进程。
   */
  sleep?: (ms: number, keepProcessAlive: boolean) => Promise<void>
  isAlive?: (pid: number) => boolean
  /** 进程可执行文件名；查不到时返回 undefined。 */
  executableName?: (pid: number) => Promise<string | undefined>
}

/** 调用方可覆盖的探测与时间参数，不含宣告文件路径。 */
export type SupervisorTuning = Pick<
  SupervisorOptions,
  'pollIntervalMs' | 'watchIntervalMs' | 'gracePeriodMs' | 'isAlive' | 'executableName'
>

export const SUPERVISOR_INTERVALS = {
  pollIntervalMs: 250,
  watchIntervalMs: 2_000,
  gracePeriodMs: 10_000,
} as const

export const WORKBENCH_HUB_UNAVAILABLE =
  '工作台中心（WorkbenchHub）未运行，轨迹评测工作台不启动。请打开 WorkbenchHub 并从中启动。'

export interface WorkbenchHubWatch {
  stop(): void
}

type Reading =
  | Readonly<{ state: 'missing' }>
  | Readonly<{ state: 'incomplete' }>
  | Readonly<{ state: 'declared'; declaration: WorkbenchHubProcess }>

type Outcome =
  | Readonly<{ state: 'ready'; process: WorkbenchHubProcess }>
  | Readonly<{ state: 'pending'; reason: string }>

function pending(reason: string): Outcome {
  return { state: 'pending', reason }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // 无权限发送信号说明进程存在
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

let psCommand: Promise<string> | undefined

async function resolvePsCommand(): Promise<string> {
  // 优先绝对路径：launchd 拉起的进程 PATH 可能不含 ps 所在目录。
  try {
    await fs.access('/bin/ps', fs.constants.X_OK)
    return '/bin/ps'
  } catch {
    return 'ps'
  }
}

/** `ps -o comm=` 的输出取最后一段路径；空输出返回 undefined。 */
export function executableNameFromPsComm(output: string): string | undefined {
  const name = output.trim().split('/').pop() ?? ''
  return name === '' ? undefined : name
}

/** `ps -p <pid> -o comm=` 输出的最后一段路径；查不到进程时返回 undefined。 */
export function processExecutableName(pid: number): Promise<string | undefined> {
  psCommand ??= resolvePsCommand()
  return psCommand.then(command => new Promise(resolve => {
    execFile(
      command,
      ['-p', String(pid), '-o', 'comm='],
      { timeout: 5_000 },
      (error, stdout) => {
        resolve(error === null ? executableNameFromPsComm(stdout) : undefined)
      },
    )
  }))
}

export function parseWorkbenchHubDeclaration(contents: string): Reading {
  let value: unknown
  try {
    value = JSON.parse(contents)
  } catch {
    return { state: 'incomplete' }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { state: 'incomplete' }
  }
  const { pid, executable } = value as Record<string, unknown>
  return typeof pid === 'number'
    && Number.isInteger(pid)
    && pid > 0
    && typeof executable === 'string'
    && executable !== ''
    ? { state: 'declared', declaration: { pid, executable } }
    : { state: 'incomplete' }
}

/** 读宣告文件。只有“文件不存在”是确定的消失信号，其余读不到的情况都是暂未就绪。 */
export async function readWorkbenchHubDeclaration(file: string): Promise<Reading> {
  let contents: string
  try {
    contents = await fs.readFile(file, 'utf8')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { state: 'missing' }
      : { state: 'incomplete' }
  }
  return parseWorkbenchHubDeclaration(contents)
}

function sleepFor(ms: number, keepProcessAlive: boolean): Promise<void> {
  // 启动等待期间必须保持事件循环存活，否则进程会在等待中以未决的顶层 await 退出。
  // 巡检期间不阻止退出，服务关闭后残留的巡检不会拖住进程。
  return delay(ms, undefined, { ref: keepProcessAlive })
}

interface Settings {
  file: string
  gracePeriodMs: number
  pollIntervalMs: number
  watchIntervalMs: number
  now(): number
  sleep(ms: number, keepProcessAlive: boolean): Promise<void>
  isAlive(pid: number): boolean
  executableName(pid: number): Promise<string | undefined>
}

function settingsFor(options: SupervisorOptions): Settings {
  return {
    file: options.file,
    pollIntervalMs: options.pollIntervalMs ?? SUPERVISOR_INTERVALS.pollIntervalMs,
    watchIntervalMs: options.watchIntervalMs ?? SUPERVISOR_INTERVALS.watchIntervalMs,
    gracePeriodMs: options.gracePeriodMs ?? SUPERVISOR_INTERVALS.gracePeriodMs,
    now: options.now ?? Date.now,
    sleep: options.sleep ?? sleepFor,
    isAlive: options.isAlive ?? isProcessAlive,
    executableName: options.executableName ?? processExecutableName,
  }
}

/** 核对宣告的进程：存活，且可执行文件名与宣告一致。 */
async function verify(
  settings: Settings,
  declaration: WorkbenchHubProcess,
): Promise<Outcome> {
  if (!settings.isAlive(declaration.pid)) {
    return pending(`进程 ${declaration.pid} 已不存在`)
  }
  const name = await settings.executableName(declaration.pid)
  return name === declaration.executable
    ? { state: 'ready', process: declaration }
    : pending(`进程 ${declaration.pid} 的可执行文件是 ${name ?? '未知'}，不是 ${
      declaration.executable
    }`)
}

/**
 * 等待工作台中心就绪：宣告文件可解析、进程存活、可执行文件名相符。
 * 宽限期过后仍未就绪则抛出面向用户的错误。
 */
export async function waitForWorkbenchHub(
  options: SupervisorOptions,
): Promise<WorkbenchHubProcess> {
  const settings = settingsFor(options)
  const startedAt = settings.now()
  let reason = ''
  for (;;) {
    const reading = await readWorkbenchHubDeclaration(settings.file)
    const outcome = reading.state === 'missing'
      ? pending(`宣告文件 ${settings.file} 不存在`)
      : reading.state === 'incomplete'
        ? pending(`宣告文件 ${settings.file} 内容不完整`)
        : await verify(settings, reading.declaration)
    if (outcome.state === 'ready') return outcome.process
    reason = outcome.reason
    if (settings.now() - startedAt >= settings.gracePeriodMs) break
    await settings.sleep(settings.pollIntervalMs, true)
  }
  throw new Error([
    WORKBENCH_HUB_UNAVAILABLE,
    `等待 ${settings.gracePeriodMs}ms 后仍未就绪：${reason}`,
  ].join('\n'))
}

type Verdict =
  | Readonly<{ state: 'present' }>
  | Readonly<{ state: 'pending' }>
  | Readonly<{ state: 'gone'; reason: string }>

/**
 * 运行中巡检工作台中心。进程号没变时只核对存活；进程号变了才重新核对可执行文件名，
 * 防止进程号被别的进程复用。Hub 消失时回调恰好一次。
 */
export function watchWorkbenchHub(
  target: WorkbenchHubProcess,
  onExit: (reason: string) => void,
  options: SupervisorOptions,
): WorkbenchHubWatch {
  const settings = settingsFor(options)
  let confirmed = target
  let stopped = false

  const inspect = async (): Promise<Verdict> => {
    let reading: Reading
    try {
      reading = await readWorkbenchHubDeclaration(settings.file)
    } catch {
      return { state: 'pending' }
    }
    // 运行期间以“宣告文件不存在”作为 Hub 已退出的信号；读到空文件或半截内容说明
    // 文件正在重写，按“暂未就绪”留到下一次巡检，不报错也不触发关闭。
    if (reading.state === 'missing') return { state: 'gone', reason: '宣告文件已不存在' }
    if (reading.state === 'incomplete') return { state: 'pending' }
    const declaration = reading.declaration
    if (declaration.pid !== confirmed.pid
      || declaration.executable !== confirmed.executable) {
      // 进程号（或声明的可执行文件）变了：可能是 Hub 重启，也可能是进程号被复用，
      // 重新核对可执行文件名后才跟随新进程。
      const outcome = await verify(settings, declaration)
      if (outcome.state !== 'ready') return { state: 'gone', reason: outcome.reason }
      confirmed = declaration
      return { state: 'present' }
    }
    // 进程号没变：只核对存活，不重复调用 ps
    return settings.isAlive(confirmed.pid)
      ? { state: 'present' }
      : { state: 'gone', reason: `进程 ${confirmed.pid} 已不存在` }
  }

  const loop = async (): Promise<void> => {
    while (!stopped) {
      await settings.sleep(settings.watchIntervalMs, false)
      if (stopped) return
      let verdict: Verdict
      try {
        verdict = await inspect()
      } catch {
        // 探测本身的意外失败按暂未就绪处理，不报错，留到下一次巡检
        verdict = { state: 'pending' }
      }
      // 核对期间被 stop()（如先收到 SIGTERM）：不再回调，关闭已由对方负责
      if (stopped) return
      if (verdict.state === 'gone') {
        stopped = true
        onExit(verdict.reason)
        return
      }
    }
  }
  // onExit 自身的异常不吞掉：Hub 已经消失，巡检已停，不能让服务悄悄失去约束。
  void loop()
  return {
    stop() {
      stopped = true
    },
  }
}
