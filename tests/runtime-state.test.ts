import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  acquireRuntimeLock,
  readRuntimeState,
  runtimeLockFile,
  runtimeStateFile,
  writeRuntimeState,
} from '../server/runtime-state'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root =>
    fs.rm(root, { recursive: true, force: true })))
})

describe('runtime instance lock', () => {
  it('allows only one owner and lets the owner release the lock', async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'agent-trajectory-lock-'))
    roots.push(root)

    const first = await acquireRuntimeLock(root)
    const second = await acquireRuntimeLock(root)

    expect(first).toBeDefined()
    expect(second).toBeUndefined()
    await first!.release()
    expect(await acquireRuntimeLock(root)).toBeDefined()
  })

  it('recovers a lock whose owner process no longer exists', async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'agent-trajectory-stale-lock-'))
    roots.push(root)
    await fs.writeFile(runtimeLockFile(root), `${JSON.stringify({
      pid: 2_147_483_647,
      token: 'stale-owner',
      startedAt: new Date(0).toISOString(),
    })}\n`)

    const lock = await acquireRuntimeLock(root)

    expect(lock).toBeDefined()
    await lock!.release()
  })
})

describe('runtime instance state', () => {
  it('persists and reads back an optional session token', async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'agent-trajectory-state-'))
    roots.push(root)

    const base = {
      pid: process.pid,
      url: 'http://127.0.0.1:58865',
      hookToken: 'hook-token',
      startedAt: new Date(0).toISOString(),
    }
    await writeRuntimeState(root, { ...base, sessionToken: 'browser-token' })
    expect((await readRuntimeState(root))?.sessionToken).toBe('browser-token')

    await writeRuntimeState(root, base)
    expect((await readRuntimeState(root))?.sessionToken).toBeUndefined()
  })

  it('keeps the state usable when the session token is malformed', async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'agent-trajectory-state-'))
    roots.push(root)
    await fs.writeFile(runtimeStateFile(root), `${JSON.stringify({
      pid: process.pid,
      url: 'http://127.0.0.1:58865',
      hookToken: 'hook-token',
      sessionToken: 42,
      startedAt: new Date(0).toISOString(),
    })}\n`)

    const state = await readRuntimeState(root)

    expect(state).toBeDefined()
    expect(state?.sessionToken).toBeUndefined()
  })
})
