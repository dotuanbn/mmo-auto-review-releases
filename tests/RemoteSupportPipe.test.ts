import { randomUUID } from 'node:crypto'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { remoteSupportStartSchema } from '../src/shared/remote-support-contracts'
import { requestSupportHelper } from '../src/main/services/RemoteSupportService'

vi.mock('electron', () => ({ app: {} }))
vi.mock('../src/main/services/RuntimeHealthService', () => ({ resolveBootstrapLogPath: vi.fn() }))
vi.mock('../src/main/services/DataRootService', () => ({ resolveSmokeDataRootOverride: vi.fn() }))

const active = { available: true, active: true, paired: true, connected: true,
    expiresAt: 2_000_000_000_000, relayUrl: 'https://example.test', error: null }

async function withPipe<T>(response: (socket: Socket, request: string) => void, test: (pipe: string) => Promise<T>): Promise<T> {
    const name = `mmo-support-test-${randomUUID()}`
    const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : join(tmpdir(), name)
    const server = createServer(socket => {
        socket.setEncoding('utf8')
        let request = ''
        socket.on('data', data => {
            request += data
            if (request.endsWith('\n')) response(socket, request)
        })
    })
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(pipe, resolve))
    try {
        return await test(pipe)
    } finally {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
}

describe('remote support handshake', () => {
    it('accepts only an HTTPS origin and a complete first-time pairing', () => {
        const pairingCode = 'valid-one-time-code'
        expect(remoteSupportStartSchema.parse({ relayUrl: 'https://EXAMPLE.test:443/', pairingCode })).toEqual({ relayUrl: 'https://example.test', pairingCode })
        expect(remoteSupportStartSchema.parse(undefined)).toBeUndefined()
        for (const relayUrl of ['http://example.test', 'https://user@example.test', 'https://example.test/?token=example', 'https://example.test/api']) {
            expect(remoteSupportStartSchema.safeParse({ relayUrl, pairingCode }).success).toBe(false)
        }
        expect(remoteSupportStartSchema.safeParse({ pairingCode }).success).toBe(false)
    })

    it('reads a framed helper state and strips unexpected response data', async () => {
        const requests: unknown[] = []
        await withPipe((socket, request) => {
            requests.push(JSON.parse(request))
            const message = JSON.stringify({ ...active, unknownField: true })
            socket.write(message.slice(0, 24))
            socket.end(message.slice(24) + '\n')
        }, async pipe => expect(await requestSupportHelper(pipe, { op: 'status' }, 2000)).toEqual(active))
        expect(requests).toEqual([{ op: 'status' }])
    })

    it('rejects malformed, oversize and stalled responses', async () => {
        await withPipe(socket => socket.end('{}\n'), async pipe => {
            await expect(requestSupportHelper(pipe, { op: 'stop' }, 2000)).rejects.toThrow('Invalid support helper reply')
        })
        await withPipe(socket => socket.end('x'.repeat(17 * 1024)), async pipe => {
            await expect(requestSupportHelper(pipe, { op: 'stop' }, 2000)).rejects.toThrow('too large')
        })
        await withPipe(() => undefined, async pipe => {
            await expect(requestSupportHelper(pipe, { op: 'stop' }, 50)).rejects.toThrow('timed out')
        })
    })
})
