import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRelayHandler, createRelayServer } from './relay.mjs'

const twoHours = 7_200_000

async function fixture(t, { stateFile, adminToken = randomBytes(32).toString('base64url') } = {}) {
    let time = 1_800_000_000_000
    const server = createServer(createRelayHandler({ adminToken, stateFile, now: () => time }))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => new Promise(resolve => {
        server.close(resolve)
        server.closeAllConnections()
    }))
    const url = `http://127.0.0.1:${server.address().port}`
    async function call(path, json, { token, origin, contentType = 'application/json' } = {}) {
        const headers = {}
        if (token) headers.Authorization = `Bearer ${token}`
        if (origin) headers.Origin = origin
        if (json !== undefined) headers['Content-Type'] = contentType
        const response = await fetch(`${url}/api/${path}`, {
            method: json === undefined ? 'GET' : 'POST', headers,
            body: json === undefined ? undefined : JSON.stringify(json),
        })
        return { status: response.status, data: await response.json() }
    }
    const admin = (path, json) => call(`admin/${path}`, json, { token: adminToken })
    const device = (path, json, token) => call(`device/${path}`, json, { token })
    async function pair() {
        const issued = await admin('pairings', {})
        assert.equal(issued.status, 200)
        const enrolled = await device('enroll', { code: issued.data.code })
        assert.equal(enrolled.status, 200)
        return enrolled.data
    }
    async function open(deviceToken) {
        const opened = await device('open', {}, deviceToken)
        assert.equal(opened.status, 200)
        return opened.data
    }
    return { admin, adminToken, call, device, open, pair, url, advance: dt => { time += dt }, now: () => time }
}

test('dashboard is same-origin and endpoints require credential and bounded JSON', async t => {
    const f = await fixture(t)
    const homepage = await fetch(f.url)
    assert.equal(homepage.status, 200)
    assert.equal(homepage.headers.get('cache-control'), 'no-store')
    assert.match(homepage.headers.get('content-security-policy'), /frame-ancestors 'none'/)
    assert.doesNotMatch(await homepage.text(), new RegExp(f.adminToken))
    assert.equal((await f.call('admin/sessions')).status, 401)
    assert.equal((await f.call('admin/sessions', undefined, { token: f.adminToken, origin: 'https://unrelated.example' })).status, 403)
    assert.equal((await f.call('admin/sessions', undefined, { token: f.adminToken, origin: f.url })).status, 200)
    assert.equal((await f.call('admin/pairings', {}, { token: f.adminToken, contentType: 'text/plain' })).status, 415)
    assert.equal((await f.admin('pairings', { tooBig: 'x'.repeat(17 * 1024) })).status, 413)
    assert.throws(() => createRelayServer({ adminToken: f.adminToken }), /TLS certificate/)
})

test('pairing is one-use, expires, and authenticates only device open', async t => {
    const f = await fixture(t)
    const stale = (await f.admin('pairings', {})).data
    f.advance(600_000)
    assert.equal((await f.device('enroll', { code: stale.code })).status, 401)
    const current = (await f.admin('pairings', {})).data
    const attempts = await Promise.all([f.device('enroll', { code: current.code }), f.device('enroll', { code: current.code })])
    assert.deepEqual(attempts.map(entry => entry.status).sort(), [200, 401])
    const { deviceToken } = attempts.find(entry => entry.status === 200).data
    const session = await f.open(deviceToken)
    assert.equal(session.expiresAt, f.now() + twoHours)
    assert.equal((await f.device('open', {}, session.sessionToken)).status, 401)
    assert.equal((await f.device('poll', {}, deviceToken)).status, 401)
})

test('polling and operator listing do not touch the two-hour deadline', async t => {
    const f = await fixture(t)
    const { deviceToken } = await f.pair()
    const { sessionToken, expiresAt } = await f.open(deviceToken)
    f.advance(twoHours - 1)
    assert.deepEqual((await f.device('poll', {}, sessionToken)).data, { command: null, expiresAt })
    assert.equal((await f.admin('sessions')).data.sessions[0].expiresAt, expiresAt)
    f.advance(1)
    assert.equal((await f.device('poll', {}, sessionToken)).status, 401)
    assert.deepEqual((await f.admin('sessions')).data.sessions, [])
})

test('one delivery, bounded typed diagnostics, renewal by successful result only', async t => {
    const f = await fixture(t)
    const { deviceToken } = await f.pair()
    const { sessionToken, sessionId, expiresAt } = await f.open(deviceToken)
    assert.equal((await f.admin('commands', { sessionId, operation: 'invalid' })).status, 400)
    const firstId = (await f.admin('commands', { sessionId, operation: 'open_app' })).data.id
    assert.equal((await f.admin('commands', { sessionId, operation: 'status' })).status, 409)
    assert.equal((await f.device('result', { id: firstId, ok: true }, sessionToken)).status, 409)
    const polls = await Promise.all([f.device('poll', {}, sessionToken), f.device('poll', {}, sessionToken)])
    assert.deepEqual(polls.map(call => call.data.command).filter(Boolean), [{ id: firstId, operation: 'open_app' }])
    f.advance(500)
    assert.equal((await f.device('result', { id: firstId, ok: false }, sessionToken)).data.expiresAt, expiresAt)

    const secondId = (await f.admin('commands', { sessionId, operation: 'collect_diagnostics' })).data.id
    const delivered = (await f.device('poll', {}, sessionToken)).data
    assert.equal(delivered.expiresAt, expiresAt)
    assert.equal(delivered.command.id, secondId)
    assert.equal((await f.device('result', { id: secondId, ok: true, diagnostics: { unexpected: 'fixture' } }, sessionToken)).status, 400)
    const diagnostics = { appRunning: false, memoryMb: 5.5, windowsErrorId: 1000, windowsErrorAt: f.now() }
    const completed = await f.device('result', { id: secondId, ok: true, diagnostics }, sessionToken)
    assert.equal(completed.data.expiresAt, f.now() + twoHours)
    assert.ok(completed.data.expiresAt > expiresAt)
    assert.equal((await f.device('result', { id: secondId, ok: true }, sessionToken)).status, 409)
    const { lastResult } = (await f.admin('sessions')).data.sessions[0]
    assert.deepEqual(lastResult.diagnostics, diagnostics)
})

test('stale commands are never sent after reconnect and closed sessions cannot renew', async t => {
    const f = await fixture(t)
    const { deviceToken } = await f.pair()
    const { sessionToken, sessionId } = await f.open(deviceToken)
    const command = (await f.admin('commands', { sessionId, operation: 'open_app' })).data.id
    f.advance(31_000)
    assert.equal((await f.admin('commands', { sessionId, operation: 'status' })).status, 409)
    f.advance(30_000)
    assert.equal((await f.device('poll', {}, sessionToken)).data.command, null)
    assert.equal((await f.device('result', { id: command, ok: true }, sessionToken)).status, 409)
    assert.equal((await f.admin('sessions')).data.sessions[0].lastResult.outcome, 'timed_out')
    const second = await f.open(deviceToken)
    assert.equal((await f.device('poll', {}, sessionToken)).status, 401)
    assert.equal((await f.device('close', {}, second.sessionToken)).status, 200)
    assert.equal((await f.device('result', { id: command, ok: true }, second.sessionToken)).status, 401)
    assert.deepEqual((await f.admin('sessions')).data.sessions, [])
})

test('relay persists only hashes and revocation across restart', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'mmo-support-test-'))
    const stateFile = join(directory, 'devices.json')
    t.after(async () => {
        await unlink(stateFile).catch(error => { if (error.code !== 'ENOENT') throw error })
        await rmdir(directory)
    })
    const f = await fixture(t, { stateFile })
    const { deviceId, deviceToken } = await f.pair()
    const session = await f.open(deviceToken)
    const raw = await readFile(stateFile, 'utf8')
    assert.ok(!raw.includes(deviceToken) && !raw.includes(f.adminToken) && !raw.includes(session.sessionToken))
    assert.deepEqual(JSON.parse(raw).devices.map(entry => entry.tokenHash), [createHash('sha256').update(deviceToken).digest('hex')])
    const afterRestart = await fixture(t, { stateFile, adminToken: f.adminToken })
    assert.equal((await afterRestart.device('poll', {}, session.sessionToken)).status, 401)
    const opened = await afterRestart.open(deviceToken)
    assert.equal((await afterRestart.admin('revoke', { deviceId })).status, 200)
    assert.equal((await afterRestart.device('poll', {}, opened.sessionToken)).status, 401)
    assert.equal((await afterRestart.device('open', {}, deviceToken)).status, 401)
    assert.deepEqual(JSON.parse(await readFile(stateFile, 'utf8')).devices, [])
})
