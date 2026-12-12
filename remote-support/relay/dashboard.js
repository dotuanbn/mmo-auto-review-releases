'use strict'

const login = document.getElementById('login')
const adminKey = document.getElementById('admin-key')
const workspace = document.getElementById('workspace')
const lock = document.getElementById('lock')
const notice = document.getElementById('notice')
const devices = document.getElementById('devices')
const createPairing = document.getElementById('new-pairing')
const pairing = document.getElementById('pairing')
const refresh = document.getElementById('refresh')

const operationLabels = {
    status: 'Lấy trạng thái app',
    collect_diagnostics: 'Lấy chẩn đoán đã lọc',
    open_app: 'Mở lại app',
}

const errorLabels = {
    unauthorized: 'Khóa quản trị sai hoặc đã thay đổi.',
    rate_limited: 'Đã gửi quá nhiều yêu cầu. Hãy thử lại sau.',
    capacity_reached: 'Đã đạt giới hạn mã ghép cặp hoặc thiết bị.',
    command_pending: 'Thiết bị đang xử lý một lệnh khác.',
    device_disconnected: 'Thiết bị đang mất kết nối.',
    session_unavailable: 'Phiên hỗ trợ đã kết thúc.',
}

const formats = new Intl.DateTimeFormat('vi-VN', { dateStyle: 'short', timeStyle: 'medium' })
let token = ''
let generation = 0
let busy = false
let pairingExpiryTimer
let snapshotIdentity = ''

async function api(path, data) {
    const response = await fetch(`/api/admin/${path}`, {
        method: data === undefined ? 'GET' : 'POST',
        cache: 'no-store',
        redirect: 'error',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: data === undefined ? undefined : JSON.stringify(data),
        signal: AbortSignal.timeout(10_000),
    })
    const result = await response.json()
    if (!response.ok) throw new Error(errorLabels[result.error] ?? 'Không thực hiện được yêu cầu.')
    return result
}

function element(tag, value, className = '') {
    const node = document.createElement(tag)
    node.textContent = value
    if (className) node.className = className
    return node
}

function button(label, action, className = '') {
    const control = element('button', label, className)
    control.type = 'button'
    control.addEventListener('click', action)
    return control
}

function render(snapshot) {
    const identity = JSON.stringify(snapshot, (key, value) => key === 'lastSeenAt' ? undefined : value)
    if (identity === snapshotIdentity) return
    snapshotIdentity = identity
    const sessionByDevice = new Map(snapshot.sessions.map(session => [session.deviceId, session]))
    const cards = snapshot.devices.map(device => {
        const session = sessionByDevice.get(device.deviceId)
        const card = element('article', '', 'device')
        card.append(element('h3', device.deviceId))
        const text = session
            ? `${session.connected ? 'Đang kết nối' : 'Mất kết nối'} · Hết hạn ${formats.format(session.expiresAt)}`
            : 'Chưa bật phiên hỗ trợ'
        card.append(element('p', text, 'details'))
        const actions = element('div', '', 'row')
        if (session) {
            for (const [operation, label] of Object.entries(operationLabels)) {
                const control = button(label, () => run(async () => {
                    await api('commands', { operation, sessionId: session.sessionId })
                    return 'Đã gửi lệnh đến phiên hỗ trợ.'
                }))
                control.disabled = !session.connected || session.command !== null
                actions.append(control)
            }
            if (session.command) {
                card.append(element('p', `Đang chờ kết quả: ${operationLabels[session.command.operation]}.`, 'details'))
            }
            if (session.lastResult) {
                const result = session.lastResult
                const outcome = result.outcome === 'timed_out'
                    ? 'Hết thời gian chờ, chưa rõ kết quả'
                    : (result.ok ? 'Hoàn tất' : 'Không thành công')
                card.append(element('p', `${operationLabels[result.operation]} · ${outcome} · ${formats.format(result.at)}`, 'details'))
                if (result.diagnostics) card.append(element('pre', JSON.stringify(result.diagnostics, null, 2)))
            }
        }
        actions.append(button('Thu hồi ghép cặp', () => {
            if (!window.confirm('Kết thúc phiên hiện tại và yêu cầu ghép cặp lại thiết bị này?')) return
            return run(async () => {
                await api('revoke', { deviceId: device.deviceId })
                return 'Đã thu hồi quyền hỗ trợ của thiết bị.'
            })
        }, 'danger'))
        card.append(actions)
        return card
    })
    if (cards.length === 0) cards.push(element('p', 'Chưa có thiết bị nào được ghép cặp.', 'details'))
    devices.replaceChildren(...cards)
}

async function run(action, { quiet = false } = {}) {
    if (!token) return
    if (busy) {
        if (action) notice.textContent = 'Đang đồng bộ. Hãy thử lại sau giây lát.'
        return
    }
    const started = generation
    busy = true
    if (!quiet) notice.textContent = ''
    try {
        const message = action ? await action() : undefined
        if (started !== generation) return
        if (message) notice.textContent = message
        const snapshot = await api('sessions')
        if (started === generation) render(snapshot)
    } catch (error) {
        if (started === generation) notice.textContent = error.message
    } finally {
        if (started === generation) busy = false
    }
}

login.addEventListener('submit', async event => {
    event.preventDefault()
    if (busy) return
    const candidate = adminKey.value.trim()
    adminKey.value = ''
    if (!/^[A-Za-z0-9_-]{43}$/.test(candidate)) {
        notice.textContent = 'Khóa quản trị phải có 43 ký tự base64url.'
        return
    }
    busy = true
    token = candidate
    notice.textContent = ''
    try {
        render(await api('sessions'))
        login.hidden = true
        workspace.hidden = false
        lock.hidden = false
    } catch (error) {
        token = ''
        notice.textContent = error.message
        adminKey.focus()
    } finally {
        busy = false
    }
})

lock.addEventListener('click', () => {
    ++generation
    busy = false
    token = ''
    snapshotIdentity = ''
    clearTimeout(pairingExpiryTimer)
    devices.replaceChildren()
    pairing.replaceChildren()
    notice.textContent = ''
    workspace.hidden = true
    lock.hidden = true
    login.hidden = false
    adminKey.focus()
})

createPairing.addEventListener('click', () => run(async () => {
    const started = generation
    const result = await api('pairings', {})
    if (started !== generation) return
    clearTimeout(pairingExpiryTimer)
    pairing.replaceChildren(element('code', result.code), document.createTextNode(` · Hết hạn ${formats.format(result.expiresAt)}`))
    pairingExpiryTimer = setTimeout(() => { pairing.textContent = 'Mã đã hết hạn.' }, Math.max(0, result.expiresAt - Date.now()))
}))

refresh.addEventListener('click', () => run())
setInterval(() => run(undefined, { quiet: true }), 5000)
