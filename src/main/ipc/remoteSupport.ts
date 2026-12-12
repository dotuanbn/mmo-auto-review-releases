import { app, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { remoteSupportStartSchema } from '../../shared/remote-support-contracts'
import { remoteSupportService } from '../services/RemoteSupportService'

function assertLocalAppFrame(event: IpcMainInvokeEvent): void {
    const frame = event.senderFrame
    if (!frame || frame.parent !== null) throw new Error('Support requires the local application window')
    const url = new URL(frame.url)
    if (!app.isPackaged && process.env.VITE_DEV_SERVER_URL && url.origin === new URL(process.env.VITE_DEV_SERVER_URL).origin) return
    if (url.protocol === 'file:') {
        const expected = join(app.getAppPath(), 'dist', 'index.html')
        const actual = fileURLToPath(url)
        if (process.platform === 'win32' ? actual.toLowerCase() === expected.toLowerCase() : actual === expected) return
    }
    throw new Error('Support requires the local application window')
}

export function registerRemoteSupportHandlers(): void {
    ipcMain.handle('remoteSupport:getState', (event) => {
        assertLocalAppFrame(event)
        return remoteSupportService.getState()
    })
    ipcMain.handle('remoteSupport:start', async (event, input: unknown) => {
        assertLocalAppFrame(event)
        const parsed = remoteSupportStartSchema.safeParse(input)
        if (!parsed.success) return { ...await remoteSupportService.getState(), error: 'invalid_pairing' }
        return remoteSupportService.start(parsed.data)
    })
    ipcMain.handle('remoteSupport:stop', (event) => {
        assertLocalAppFrame(event)
        return remoteSupportService.stop()
    })
}
