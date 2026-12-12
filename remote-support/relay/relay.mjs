import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:https'
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const leaseMs = 2 * 60 * 60 * 1000
const pairingMs = 10 * 60 * 1000
const commandMs = 60 * 1000
const onlineMs = 30 * 1000
const minuteMs = 60 * 1000
const maxBody = 16 * 1024
const maxDevices = 128
const maxPairings = 32
const maxRateEntries = 512
const tokenPattern = /^[A-Za-z0-9_-]{43}$/
const codePattern = /^[A-Za-z0-9_-]{22}$/
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const hashPattern = /^[a-f0-9]{64}$/
const operations = new Set(['status', 'collect_diagnostics', 'open_app'])
const booleanFields = ['appRunning', 'cleanExit', 'bootstrapCleanExit']
const numericFields = ['currentUptimeMs', 'previousUptimeMs', 'memoryMb', 'windowsErrorId', 'windowsErrorAt']

const assets = new Map([
    ['/', ['text/html; charset=utf-8', 'dashboard.html']],
    ['/dashboard.js', ['text/javascript; charset=utf-8', 'dashboard.js']],
    ['/dashboard.css', ['text/css; charset=utf-8', 'dashboard.css']],
].map(([route, [type, filename]]) => [route, { type, data: readFileSync(new URL(filename, import.meta.url)) }]))

const headers = {
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
}

class RequestError extends Error {
    constructor(status, code) {
        super(code)
        this.status = status
    }
}

const hash = value => createHash('sha256').update(value).digest('hex')
const randomToken = () => randomBytes(32).toString('base64url')
const isRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value)
const isTime = value => Number.isSafeInteger(value) && value >= 0

function badRequest(code = 'invalid_request') {
    return new RequestError(400, code)
}

function requireShape(value, required = [], optional = []) {
    if (!isRecord(value) || required.some(key => !Object.hasOwn(value, key))
        || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) {
        throw badRequest()
    }
    return value
}

function reply(response, status, body) {
    response.writeHead(status, {
        ...headers,
        'Content-Type': 'application/json; charset=utf-8',
    })
    response.end(JSON.stringify(body))
}

async function readJson(request) {
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
        throw new RequestError(415, 'json_required')
    }
    const declared = Number(request.headers['content-length'])
    if (declared > maxBody) throw new RequestError(413, 'request_too_large')
    const chunks = []
    let length = 0
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        length += chunk.length
        if (length > maxBody) throw new RequestError(413, 'request_too_large')
        chunks.push(chunk)
    }
    try {
        return JSON.parse(Buffer.concat(chunks, length).toString('utf8'))
    } catch {
        throw badRequest()
    }
}

function requireSameOrigin(request) {
    if (request.headers['sec-fetch-site'] === 'cross-site') {
        throw new RequestError(403, 'cross_origin')
    }
    if (request.headers.origin === undefined) return
    try {
        const expected = new URL(`${request.socket.encrypted ? 'https' : 'http'}://${request.headers.host}`)
        if (request.headers.origin === expected.origin) return
    } catch {
        // Invalid host or origin always fails closed.
    }
    throw new RequestError(403, 'cross_origin')
}

function readBearer(request) {
    const raw = request.headers.authorization ?? ''
    const matched = /^Bearer ([A-Za-z0-9_-]{1,128})$/i.exec(raw)
    if (!matched) throw new RequestError(401, 'unauthorized')
    return matched[1]
}

function validateDiagnostics(value) {
    if (value == null) return undefined
    requireShape(value, [], [...booleanFields, ...numericFields])
    for (const key of booleanFields) {
        if (value[key] != null && typeof value[key] !== 'boolean') throw badRequest('invalid_diagnostics')
    }
    for (const key of numericFields) {
        const number = value[key]
        if (number == null) continue
        const whole = key === 'windowsErrorId' || key === 'windowsErrorAt'
        if (typeof number !== 'number' || !Number.isFinite(number) || number < 0
            || number > Number.MAX_SAFE_INTEGER || (whole && !Number.isInteger(number))) {
            throw badRequest('invalid_diagnostics')
        }
    }
    return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry != null))
}

function loadDevices(stateFile) {
    if (stateFile === undefined) return new Map()
    try {
        const stat = lstatSync(stateFile)
        if (!stat.isFile() || stat.size > maxDevices * 512) throw new Error('Invalid relay state file')
    } catch (error) {
        if (error.code === 'ENOENT') return new Map()
        throw error
    }
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'))
    if (saved?.version !== 1 || !Array.isArray(saved.devices) || saved.devices.length > maxDevices) {
        throw new Error('Invalid relay state file')
    }
    const devices = new Map()
    const ids = new Set()
    for (const entry of saved.devices) {
        if (!isRecord(entry) || !uuidPattern.test(entry.deviceId) || !hashPattern.test(entry.tokenHash)
            || !isTime(entry.createdAt) || devices.has(entry.tokenHash) || ids.has(entry.deviceId)) {
            throw new Error('Invalid relay state device')
        }
        const { deviceId, tokenHash, createdAt } = entry
        devices.set(tokenHash, { deviceId, tokenHash, createdAt })
        ids.add(deviceId)
    }
    return devices
}

function saveDevices(stateFile, devices) {
    if (stateFile === undefined) return
    const tempPath = resolve(dirname(stateFile), `.remote-support-state-${randomUUID()}.tmp`)
    const fd = openSync(tempPath, 'wx', 0o600)
    try {
        try {
            writeFileSync(fd, JSON.stringify({ version: 1, devices: [...devices.values()] }), 'utf8')
            fsyncSync(fd)
        } finally {
            closeSync(fd)
        }
        renameSync(tempPath, stateFile)
    } finally {
        rmSync(tempPath, { force: true })
    }
}

export function createRelayHandler({ adminToken, now = Date.now, stateFile, onError = () => {} } = {}) {
    if (typeof adminToken !== 'string' || !tokenPattern.test(adminToken)) {
        throw new Error('A 32-byte base64url administrator token is required')
    }
    const adminHash = Buffer.from(hash(adminToken), 'hex')
    const pairings = new Map()
    const sessions = new Map()
    const rates = new Map()
    let devices = loadDevices(stateFile)

    function commitDevices(next) {
        saveDevices(stateFile, next)
        devices = next
    }

    function prune(time) {
        for (const [key, expiresAt] of pairings) {
            if (expiresAt <= time) pairings.delete(key)
        }
        for (const [key, session] of sessions) {
            if (session.expiresAt <= time) sessions.delete(key)
        }
    }

    function rateLimit(request, category, limit) {
        const time = now()
        const key = `${category}:${request.socket.remoteAddress ?? 'unknown'}`
        const current = rates.get(key)
        if (current && current.expiresAt > time) {
            if (current.count >= limit) throw new RequestError(429, 'rate_limited')
            current.count++
            return
        }
        for (const [entry, rate] of rates) {
            if (rate.expiresAt <= time) rates.delete(entry)
        }
        if (rates.size >= maxRateEntries) throw new RequestError(429, 'rate_limited')
        rates.set(key, { count: 1, expiresAt: time + minuteMs })
    }

    function requireAdmin(request) {
        const candidate = Buffer.from(hash(readBearer(request)), 'hex')
        if (!timingSafeEqual(candidate, adminHash)) throw new RequestError(401, 'unauthorized')
    }

    function clearDeviceSessions(id) {
        for (const [key, session] of sessions) {
            if (session.deviceId === id) sessions.delete(key)
        }
    }

    function resolveCommand(session, time) {
        if (session.command?.expiresAt <= time) {
            const { id, operation } = session.command
            session.lastResult = { id, operation, ok: false, at: time, outcome: 'timed_out' }
            session.command = null
        }
        return session.command
    }

    async function adminRoute(request, pathname) {
        rateLimit(request, 'admin', 240)
        requireAdmin(request)
        if (request.method === 'GET' && pathname === '/api/admin/sessions') {
            const time = now()
            prune(time)
            return {
                devices: [...devices.values()].map(({ deviceId, createdAt }) => ({ deviceId, createdAt })),
                sessions: [...sessions.values()].map(session => {
                    const { deviceId, sessionId, expiresAt, lastSeenAt, lastResult } = session
                    const command = resolveCommand(session, time)
                    return {
                        deviceId, sessionId, expiresAt, lastSeenAt, lastResult,
                        connected: time - lastSeenAt < onlineMs,
                        command: command ? { id: command.id, operation: command.operation, delivered: command.delivered } : null,
                    }
                }),
            }
        }
        if (request.method !== 'POST') throw new RequestError(405, 'method_not_allowed')
        const json = await readJson(request)
        const time = now()
        prune(time)
        if (pathname === '/api/admin/pairings') {
            requireShape(json)
            if (pairings.size >= maxPairings || devices.size >= maxDevices) {
                throw new RequestError(409, 'capacity_reached')
            }
            const code = randomBytes(16).toString('base64url')
            const expiresAt = time + pairingMs
            pairings.set(hash(code), expiresAt)
            return { code, expiresAt }
        }
        if (pathname === '/api/admin/revoke') {
            const { deviceId } = requireShape(json, ['deviceId'])
            if (!uuidPattern.test(deviceId)) throw badRequest('invalid_device')
            const entry = [...devices].find(([, value]) => value.deviceId === deviceId)
            if (entry) {
                const next = new Map(devices)
                next.delete(entry[0])
                commitDevices(next)
                clearDeviceSessions(deviceId)
            }
            return { ok: true }
        }
        if (pathname === '/api/admin/commands') {
            const { sessionId, operation } = requireShape(json, ['sessionId', 'operation'])
            if (!uuidPattern.test(sessionId) || !operations.has(operation)) throw badRequest('invalid_command')
            const session = [...sessions.values()].find(value => value.sessionId === sessionId)
            if (!session) throw new RequestError(404, 'session_unavailable')
            if (time - session.lastSeenAt >= onlineMs) throw new RequestError(409, 'device_disconnected')
            if (resolveCommand(session, time)) throw new RequestError(409, 'command_pending')
            const id = randomUUID()
            session.command = { id, operation, expiresAt: time + commandMs, delivered: false }
            return { id }
        }
        throw new RequestError(404, 'not_found')
    }

    async function deviceRoute(request, pathname) {
        if (request.method !== 'POST') throw new RequestError(405, 'method_not_allowed')
        if (pathname === '/api/device/enroll') {
            rateLimit(request, 'enroll', 20)
            const { code } = requireShape(await readJson(request), ['code'])
            if (typeof code !== 'string' || !codePattern.test(code)) throw badRequest('invalid_pairing')
            const time = now()
            prune(time)
            const codeHash = hash(code)
            if (!pairings.has(codeHash)) throw new RequestError(401, 'invalid_pairing')
            if (devices.size >= maxDevices) throw new RequestError(409, 'capacity_reached')
            const deviceId = randomUUID()
            const deviceToken = randomToken()
            const tokenHash = hash(deviceToken)
            const next = new Map(devices)
            next.set(tokenHash, { deviceId, tokenHash, createdAt: time })
            commitDevices(next)
            pairings.delete(codeHash)
            return { deviceId, deviceToken }
        }
        const token = readBearer(request)
        if (!tokenPattern.test(token)) throw new RequestError(401, 'unauthorized')
        const tokenHash = hash(token)
        // Authenticate before reading a body, then recheck after it has finished arriving.
        const source = pathname === '/api/device/open' ? devices : sessions
        if (!source.has(tokenHash)) throw new RequestError(401, 'unauthorized')
        const json = await readJson(request)
        const time = now()
        prune(time)
        if (pathname === '/api/device/open') {
            requireShape(json)
            const device = devices.get(tokenHash)
            if (!device) throw new RequestError(401, 'unauthorized')
            clearDeviceSessions(device.deviceId)
            const sessionId = randomUUID()
            const sessionToken = randomToken()
            const expiresAt = time + leaseMs
            sessions.set(hash(sessionToken), {
                deviceId: device.deviceId, sessionId, expiresAt, lastSeenAt: time, command: null, lastResult: null,
            })
            return { sessionId, sessionToken, expiresAt }
        }
        const session = sessions.get(tokenHash)
        if (!session) throw new RequestError(401, 'unauthorized')
        if (pathname === '/api/device/poll') {
            requireShape(json)
            session.lastSeenAt = time
            const command = resolveCommand(session, time)
            if (command === null || command.delivered) return { command: null, expiresAt: session.expiresAt }
            // Never redeliver an operation whose outcome could already have taken effect.
            command.delivered = true
            return { command: { id: command.id, operation: command.operation }, expiresAt: session.expiresAt }
        }
        if (pathname === '/api/device/result') {
            const { id, ok, diagnostics } = requireShape(json, ['id', 'ok'], ['diagnostics'])
            if (!uuidPattern.test(id) || typeof ok !== 'boolean') throw badRequest('invalid_result')
            const command = resolveCommand(session, time)
            if (!command?.delivered || command.id !== id) throw new RequestError(409, 'command_unavailable')
            const payload = validateDiagnostics(diagnostics)
            session.lastSeenAt = time
            session.lastResult = { id, operation: command.operation, ok, at: time, outcome: 'completed', diagnostics: payload }
            session.command = null
            if (ok) session.expiresAt = time + leaseMs
            return { expiresAt: session.expiresAt }
        }
        if (pathname === '/api/device/close') {
            requireShape(json)
            sessions.delete(tokenHash)
            return { ok: true }
        }
        throw new RequestError(404, 'not_found')
    }

    return async (request, response) => {
        try {
            requireSameOrigin(request)
            const pathname = request.url ?? '/'
            if (pathname.includes('?') || pathname.length > 128) throw badRequest()
            const asset = assets.get(pathname)
            if (asset && (request.method === 'GET' || request.method === 'HEAD')) {
                response.writeHead(200, { ...headers, 'Content-Type': asset.type })
                response.end(request.method === 'GET' ? asset.data : undefined)
                return
            }
            if (pathname.startsWith('/api/admin/')) {
                reply(response, 200, await adminRoute(request, pathname))
                return
            }
            if (pathname.startsWith('/api/device/')) {
                reply(response, 200, await deviceRoute(request, pathname))
                return
            }
            throw new RequestError(404, 'not_found')
        } catch (error) {
            if (response.writableEnded || response.destroyed) return
            if (error instanceof RequestError) {
                request.resume()
                if (error.status === 413) response.setHeader('Connection', 'close')
                reply(response, error.status, { error: error.message })
                return
            }
            onError('Relay request failed')
            reply(response, 500, { error: 'internal_error' })
        }
    }
}

export function createRelayServer({ tls, ...options }) {
    if (!tls?.key || !tls?.cert) throw new Error('TLS certificate and key are required')
    const server = createServer({
        ...tls,
        minVersion: 'TLSv1.2',
        headersTimeout: 10_000,
        requestTimeout: 20_000,
        keepAliveTimeout: 5_000,
        maxHeaderSize: 8_192,
    }, createRelayHandler(options))
    server.maxConnections = 128
    server.setTimeout(20_000, socket => socket.destroy())
    return server
}

function requiredEnv(name) {
    const value = process.env[name]
    if (!value) throw new Error(`Set ${name}`)
    return value
}

function main() {
    const host = process.env.MMO_SUPPORT_HOST ?? '127.0.0.1'
    const port = Number(process.env.MMO_SUPPORT_PORT ?? '8443')
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid MMO_SUPPORT_PORT')
    const stateFile = resolve(requiredEnv('MMO_SUPPORT_STATE_FILE'))
    const adminToken = readFileSync(requiredEnv('MMO_SUPPORT_ADMIN_TOKEN_FILE'), 'utf8').trim()
    const tls = {
        key: readFileSync(requiredEnv('MMO_SUPPORT_TLS_KEY')),
        cert: readFileSync(requiredEnv('MMO_SUPPORT_TLS_CERT')),
    }
    const server = createRelayServer({ tls, stateFile, adminToken, onError: message => console.error(message) })
    server.on('error', () => {
        console.error('Could not start relay HTTPS listener')
        process.exitCode = 1
    })
    server.listen(port, host, () => console.log(`Remote support relay listening on HTTPS port ${port}`))
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    try {
        main()
    } catch (error) {
        // Leave paths, supplied values, and TLS material out of ordinary logs.
        const known = /^(Set MMO_SUPPORT_[A-Z_]+|Invalid MMO_SUPPORT_PORT|A 32-byte base64url administrator token is required)$/
        console.error(known.test(error.message) ? error.message : 'Could not load relay configuration')
        process.exitCode = 1
    }
}
