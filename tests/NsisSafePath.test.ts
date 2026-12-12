import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { runInNewContext } from 'node:vm'

const { patchTemplate, LEGACY, SAFE } = createRequire(resolve('package.json'))('./scripts/patch-nsis-safe-path.cjs') as {
    patchTemplate: (source: string) => string
    LEGACY: string
    SAFE: string
}
const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
    build: { beforePack: string }
}

describe('NSIS per-user shell path backport', () => {
    it('registers the backport for normal Windows packaging', () => {
        const hook = resolve(pkg.build.beforePack)
        const patchBackport = vi.fn()
        const publishHelper = vi.fn(() => ({ status: 0 }))
        const sandbox = {
            module: { exports: (_context: { electronPlatformName: string }): void => undefined },
            __dirname: dirname(hook),
            require: (name: string) => ({
                './patch-nsis-safe-path.cjs': patchBackport,
                'node:child_process': { spawnSync: publishHelper },
                'node:path': { join },
            })[name],
        }
        runInNewContext(readFileSync(hook, 'utf8'), sandbox)
        sandbox.module.exports({ electronPlatformName: 'darwin' })
        expect(patchBackport).not.toHaveBeenCalled()
        expect(publishHelper).not.toHaveBeenCalled()
        const windows = { electronPlatformName: 'win32' }
        sandbox.module.exports(windows)
        expect(patchBackport).toHaveBeenCalledWith(windows)
        expect(publishHelper).toHaveBeenCalledWith('dotnet', expect.arrayContaining(['publish', 'win-x64']), expect.any(Object))
    })

    it('uses a bounded null-terminated copy and balanced register preservation', () => {
        const patched = patchTemplate(LEGACY)
        expect(patched).toBe(SAFE)
        expect(patched).toContain('KERNEL32::lstrcpynW(w .r0, p r2, i ${NSIS_MAX_STRLEN})p')
        expect(patched).not.toContain('System::Store')
        expect(patched).not.toContain('&w${NSIS_MAX_STRLEN}')
        expect(patched).toContain('Push $1\n      Push $2')
        expect(patched).toContain('Pop $2\n      Pop $1')
        expect(patched).toContain('${If} $2 != 0')
        expect(patched).toContain('OLE32::CoTaskMemFree(p r2)')
    })

    it('preserves surrounding registry and directory logic, and is idempotent', () => {
        const prefix = 'ReadRegStr $perUserInstallationFolder HKCU\n'
        const suffix = '\n${StdUtils.GetParameter} $R0 "D" ""'
        const patched = patchTemplate(`${prefix}${LEGACY}${suffix}`)
        expect(patched).toBe(`${prefix}${SAFE}${suffix}`)
        expect(patchTemplate(patched)).toBe(patched)
        expect(patchTemplate(LEGACY.replace(/\n/g, '\r\n'))).toBe(SAFE.replace(/\n/g, '\r\n'))
    })

    it('fails closed for unknown or ambiguous dependency templates', () => {
        expect(() => patchTemplate('unrecognized upstream source')).toThrow(/Unrecognized/)
        expect(() => patchTemplate(`${LEGACY}\n${LEGACY}`)).toThrow(/Unrecognized/)
    })
})
