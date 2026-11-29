import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import { BrowserSession } from '../server/browser-session'

function stubRequest(cookie?: string): IncomingMessage {
  const headers: Record<string, string> = {}
  if (cookie !== undefined) headers.cookie = cookie
  return { method: 'GET', headers } as unknown as IncomingMessage
}

function stubResponse(): ServerResponse & { written: Record<string, string> } {
  const written: Record<string, string> = {}
  return {
    written,
    writeHead(_status: number, headers: Record<string, string>) {
      Object.assign(written, headers)
    },
    end() {},
  } as unknown as ServerResponse & { written: Record<string, string> }
}

describe('browser session', () => {
  it('authorizes a cookie carrying the token given at construction', () => {
    const session = new BrowserSession('persisted-token')
    const response = stubResponse()

    expect(session.authorize(
      stubRequest('agent_trajectory=persisted-token'),
      response,
      new URL('http://127.0.0.1:58865/'),
    )).toBe('allowed')
  })

  it('rejects cookies that do not match the token', () => {
    const session = new BrowserSession('persisted-token')
    const response = stubResponse()

    expect(session.authorize(
      stubRequest('agent_trajectory=other-token'),
      response,
      new URL('http://127.0.0.1:58865/'),
    )).toBe('rejected')
  })

  it('still grants a fresh cookie through a one-time launch URL', () => {
    const session = new BrowserSession('persisted-token')
    const launchUrl = new URL(session.createLaunchUrl('http://127.0.0.1:58865'))
    const response = stubResponse()

    expect(session.authorize(stubRequest(), response, launchUrl)).toBe('handled')
    expect(response.written['Set-Cookie']).toContain('agent_trajectory=')
  })
})
