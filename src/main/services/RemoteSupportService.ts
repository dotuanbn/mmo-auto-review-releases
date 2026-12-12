import { app } from 'electron'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createConnection } from 'node:net'
import { dirname, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'
import { remoteSupportStateSchema, type RemoteSupportStartInput, type RemoteSupportState } from '../../shared/remote-support-contracts'
import { resolveBootstrapLogPath } from './RuntimeHealthService'
import { resolveSmokeDataRootOverride } from './DataRootService'

const runFile = promisify(execFile)
const maximumPipeBytes = 16 * 1024

// Register an inert, on-demand task for the current interactive user. Paths are passed as data.
const taskCommand = String.raw`
$ErrorActionPreference = 'Stop'
$name = $env:MMO_SUPPORT_TASK_NAME
$exe = $env:MMO_SUPPORT_HELPER_PATH
$key = $env:MMO_SUPPORT_PIPE_KEY
$task = Get-ScheduledTask -TaskPath '\' -TaskName $name -ErrorAction SilentlyContinue
if ($task -and ($task.Actions.Count -ne 1 -or $task.Actions[0].Execute -ine $exe -or $task.Actions[0].Arguments -cne $key)) {
    throw 'Unexpected existing support task'
}
if ($env:MMO_SUPPORT_TASK_ACTION -eq 'inspect') {
    if ($task -and $task.State -eq 'Running') { Write-Output 'running' }
    return
}
if ($env:MMO_SUPPORT_TASK_ACTION -eq 'stop') {
    if ($task -and $task.State -eq 'Running') { Stop-ScheduledTask -InputObject $task }
    return
}
if (!$task) {
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $action = New-ScheduledTaskAction -Execute $exe -Argument $key -WorkingDirectory (Split-Path -LiteralPath $exe)
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    $task = Register-ScheduledTask -TaskPath '\' -TaskName $name -Action $action -Principal $principal -Settings $settings -Description 'Starts only when the customer requests temporary MMO Auto Review support.'
}
if ($task.State -ne 'Running') { Start-ScheduledTask -InputObject $task }
`

function emptyState(available: boolean, paired = false): RemoteSupportState {
    return { available, active: false, paired, connected: false, expiresAt: null, relayUrl: null, error: null }
}

export function requestSupportHelper(pipePath: string, payload: object, timeoutMs: number): Promise<RemoteSupportState> {
    return new Promise((resolve, reject) => {
        const socket = createConnection(pipePath)
        let received = Buffer.alloc(0)
        const timer = setTimeout(() => fail(new Error('Support helper reply timed out')), timeoutMs)

        function fail(error: Error): void {
            clearTimeout(timer)
            socket.destroy()
            reject(error)
        }

        socket.once('error', fail)
        socket.once('end', () => fail(new Error('Support helper disconnected')))
        socket.once('connect', () => socket.write(JSON.stringify(payload) + '\n'))
        socket.on('data', (data: Buffer) => {
            if (received.length + data.length > maximumPipeBytes) {
                fail(new Error('Support helper reply is too large'))
                return
            }
            received = Buffer.concat([received, data])
            const newline = received.indexOf(10)
            if (newline < 0) return
            try {
                const state = remoteSupportStateSchema.parse(JSON.parse(received.subarray(0, newline).toString('utf8')))
                clearTimeout(timer)
                socket.destroy()
                resolve(state)
            } catch {
                fail(new Error('Invalid support helper reply'))
            }
        })
    })
}

class RemoteSupportService {
    private key?: Promise<string>
    private launching?: Promise<void>
    private starting?: Promise<RemoteSupportState>
    private stopping?: Promise<RemoteSupportState>
    private lastState?: RemoteSupportState
    private revision = 0

    private helperPath(): string | null {
        if (process.platform !== 'win32' || !app.isPackaged || process.env.PORTABLE_EXECUTABLE_FILE || process.env.PORTABLE_EXECUTABLE_DIR) return null
        const bundledHelper = join(process.resourcesPath, 'remote-support', 'MmoRemoteSupport.exe')
        return existsSync(bundledHelper) ? bundledHelper : null
    }

    private getKey(): Promise<string> {
        if (!this.key) {
            const whoami = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe')
            this.key = runFile(whoami, ['/user', '/fo', 'csv', '/nh'], { windowsHide: true, timeout: 3000 }).then(({ stdout }) => {
                const sid = stdout.match(/"(S-\d+(?:-\d+)+)"/)?.[1]
                if (!sid) throw new Error('Windows user identity unavailable')
                return createHash('sha256').update(sid, 'utf8').digest('hex').slice(0, 24)
            }).catch((error: unknown) => {
                this.key = undefined
                throw error
            })
        }
        return this.key
    }

    private localState(available: boolean): RemoteSupportState {
        const localAppData = process.env.LOCALAPPDATA
        const directory = localAppData ? join(localAppData, 'MMO Auto Review', 'Remote Support') : null
        const paired = !!directory && existsSync(join(directory, 'profile.dpapi')) && !existsSync(join(directory, 'pairing-required'))
        return emptyState(available, paired)
    }

    private async pipe(): Promise<string> {
        return '\\\\.\\pipe\\mmo-auto-review-remote-support-' + await this.getKey()
    }

    private async runTask(helper: string, action: 'start' | 'stop' | 'inspect'): Promise<string> {
        const pipeKey = await this.getKey()
        const installKey = createHash('sha256').update(helper.toLowerCase()).digest('hex').slice(0, 12)
        const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        const { stdout } = await runFile(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', taskCommand], {
            windowsHide: true,
            timeout: 12_000,
            maxBuffer: 16 * 1024,
            cwd: dirname(helper),
            env: {
                ...process.env,
                MMO_SUPPORT_TASK_NAME: `MMO Auto Review Remote Support ${pipeKey}-${installKey}`,
                MMO_SUPPORT_HELPER_PATH: helper,
                MMO_SUPPORT_PIPE_KEY: pipeKey,
                MMO_SUPPORT_TASK_ACTION: action,
            },
        })
        return stdout.trim()
    }

    async getState(): Promise<RemoteSupportState> {
        const helper = this.helperPath()
        if (!helper) return this.localState(false)
        try {
            this.lastState = await requestSupportHelper(await this.pipe(), { op: 'status' }, 750)
            return this.lastState
        } catch {
            if (this.lastState?.active) {
                try {
                    if (await this.runTask(helper, 'inspect') !== 'running') {
                        this.lastState = this.localState(true)
                        return this.lastState
                    }
                } catch {
                    // A confirmed active session remains stoppable until its status can be reconciled.
                }
                return { ...this.lastState, connected: false }
            }
            return this.localState(true)
        }
    }

    start(input?: RemoteSupportStartInput): Promise<RemoteSupportState> {
        if (this.stopping) return this.stopping
        if (this.starting) return this.starting
        const revision = ++this.revision
        this.starting = this.enable(input, revision).then(state => {
            if (revision === this.revision) this.lastState = state
            return state
        }).finally(() => { this.starting = undefined })
        return this.starting
    }

    private async enable(input: RemoteSupportStartInput | undefined, revision: number): Promise<RemoteSupportState> {
        const helper = this.helperPath()
        if (!helper) return { ...this.localState(false), error: 'helper_unavailable' }
        try {
            const pipe = await this.pipe()
            const existing = await requestSupportHelper(pipe, { op: 'status' }, 750).catch(() => null)
            if (revision !== this.revision) return this.localState(true)
            if (existing?.active) return existing
            if (!existing) {
                this.launching = this.runTask(helper, 'start').then(() => undefined)
                try {
                    await this.launching
                } finally {
                    this.launching = undefined
                }
                let listening = false
                for (let attempt = 0; attempt < 25 && revision === this.revision; attempt++) {
                    listening = await requestSupportHelper(pipe, { op: 'status' }, 400).then(() => true, () => false)
                    if (listening) break
                    await wait(160)
                }
                if (revision !== this.revision) return this.localState(true)
                if (!listening) throw new Error('Support helper did not start')
            }
            const result = await requestSupportHelper(pipe, {
                op: 'start',
                ...input,
                dataRoot: app.getPath('userData'),
                bootstrapLogPath: resolveBootstrapLogPath({ smokeDataRoot: resolveSmokeDataRootOverride() }),
                appExecutable: process.execPath,
            }, 24_000)
            return revision === this.revision ? result : this.localState(true)
        } catch {
            return { ...this.localState(true), error: 'helper_start_failed' }
        }
    }

    stop(): Promise<RemoteSupportState> {
        if (this.stopping) return this.stopping
        ++this.revision
        this.stopping = this.disable().then(state => {
            this.lastState = state
            return state
        }).finally(() => { this.stopping = undefined })
        return this.stopping
    }

    private async disable(): Promise<RemoteSupportState> {
        const helper = this.helperPath()
        if (!helper) return this.localState(false)
        try {
            await this.launching?.catch(() => undefined)
            return await requestSupportHelper(await this.pipe(), { op: 'stop' }, 1500)
        } catch {
            try {
                await this.runTask(helper, 'stop')
                const remaining = await requestSupportHelper(await this.pipe(), { op: 'status' }, 400).catch(() => null)
                if (!remaining?.active && await this.runTask(helper, 'inspect') !== 'running') return this.localState(true)
            } catch {
                // Keep the Stop control available until shutdown can be confirmed.
            }
            return { ...this.localState(true), active: true, error: 'helper_stop_failed' }
        }
    }
}

export const remoteSupportService = new RemoteSupportService()
