const { spawnSync } = require('node:child_process')
const { join } = require('node:path')
const patchNsisSafePath = require('./patch-nsis-safe-path.cjs')

module.exports = function beforePack(context) {
    if (context.electronPlatformName !== 'win32') return
    patchNsisSafePath(context)

    const project = join(__dirname, '..', 'remote-support', 'windows')
    const result = spawnSync('dotnet', [
        'publish', join(project, 'MmoRemoteSupport.csproj'),
        '--configuration', 'Release', '--runtime', 'win-x64', '--self-contained', 'true',
        '-p:PublishSingleFile=true', '-p:IncludeNativeLibrariesForSelfExtract=true',
        '-p:DebugType=None', '-p:DebugSymbols=false',
        '--output', join(project, 'bin', 'package'),
    ], { stdio: 'inherit', windowsHide: true })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`Windows remote support helper publish failed (${result.status ?? result.signal})`)
}
