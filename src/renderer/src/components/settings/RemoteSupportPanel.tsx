import { useEffect, useRef, useState } from 'react'
import { Headset, Square } from 'lucide-react'
import { useTranslation } from '../../i18n'
import { AlertBanner, Badge, PrimaryButton, SectionPanel, TextInput } from '../ui/surface'

type RemoteSupportState = Awaited<ReturnType<Window['electronAPI']['remoteSupport']['getState']>>
type SupportAction = 'start' | 'stop'
type ActionFailure = { action: SupportAction; messageKey: string }

const STATUS_INTERVAL_MS = 3_000

const errorKeys = new Map([
    ['helper_start_failed', 'startFailed'],
    ['helper_stop_failed', 'stopFailed'],
    ['invalid_pairing', 'invalidPairing'],
    ['helper_unavailable', 'unavailable'],
    ['connection_failed', 'connectionFailed'],
    ['pairing_required', 'pairingRequired'],
])

export function RemoteSupportPanel() {
    const { t, language } = useTranslation()
    const [state, setState] = useState<RemoteSupportState | null>(null)
    const [relayUrl, setRelayUrl] = useState('')
    const [pairingCode, setPairingCode] = useState('')
    const [pendingAction, setPendingAction] = useState<SupportAction | null>(null)
    const [actionError, setActionError] = useState<ActionFailure | null>(null)
    const [statusFailed, setStatusFailed] = useState(false)
    const actionLock = useRef(false)
    const revision = useRef(0)

    useEffect(() => {
        let disposed = false
        let timer: ReturnType<typeof setTimeout> | undefined

        async function refresh(initial = false) {
            if (disposed) return
            if (!actionLock.current && (initial || !document.hidden)) {
                const current = revision.current
                try {
                    const next = await window.electronAPI.remoteSupport.getState()
                    if (!disposed && current === revision.current) {
                        setState(next)
                        setStatusFailed(false)
                        setActionError(failure => {
                            if (!failure || !next.available || next.error) return failure
                            const recovered = failure.action === 'start' ? next.active && next.connected : !next.active
                            return recovered ? null : failure
                        })
                    }
                } catch {
                    if (!disposed && current === revision.current) setStatusFailed(true)
                }
            }
            if (!disposed) timer = setTimeout(() => void refresh(), STATUS_INTERVAL_MS)
        }

        void refresh(true)
        return () => {
            disposed = true
            revision.current += 1
            if (timer) clearTimeout(timer)
        }
    }, [])

    const active = state?.active === true
    const needsPairing = state?.paired !== true || state.error === 'pairing_required'
        || actionError?.messageKey === 'pairingRequired'
    const showPairing = state?.available && needsPairing && !active
    const readyToStart = state?.available === true && !statusFailed
        && (!needsPairing || Boolean(relayUrl.trim() && pairingCode.trim()))

    async function changeSession(action: SupportAction) {
        if (actionLock.current) return
        if (action === 'start' ? !readyToStart || active : !active) return

        actionLock.current = true
        const current = ++revision.current
        setPendingAction(action)
        setActionError(null)

        try {
            const api = window.electronAPI.remoteSupport
            const input = needsPairing ? { relayUrl: relayUrl.trim(), pairingCode: pairingCode.trim() } : undefined
            const next = action === 'start' ? await api.start(input) : await api.stop()
            if (current === revision.current) {
                setState(next)
                setStatusFailed(false)
                setActionError(next.error ? { action, messageKey: errorKeys.get(next.error) ?? 'genericError' } : null)
                if (next.paired) setPairingCode('')
            }
        } catch {
            if (current === revision.current) {
                setActionError({ action, messageKey: action === 'start' ? 'startFailed' : 'stopFailed' })
            }
        } finally {
            actionLock.current = false
            if (current === revision.current) setPendingAction(null)
        }
    }

    let status = 'loading'
    if (active) status = state.connected ? 'connected' : 'reconnecting'
    else if (state) status = state.available ? 'off' : 'unavailable'
    else if (statusFailed) status = 'statusFailed'

    const expires = active && state.expiresAt !== null ? new Date(state.expiresAt) : null
    const error = actionError?.messageKey ?? (state?.error ? errorKeys.get(state.error) ?? 'genericError' : null)

    return (
        <SectionPanel icon={Headset} title={t('settings.remoteSupport.title')} tone="blue">
            <div className="space-y-3" data-testid="remote-support">
                <p className="text-sm text-[#6f697c] dark:text-[#c8c0d8]">{t('settings.remoteSupport.consent')}</p>
                <p className="text-sm text-[#6f697c] dark:text-[#c8c0d8]">{t('settings.remoteSupport.lifecycle')}</p>

                <div className="flex flex-wrap items-center gap-x-3 gap-y-1" aria-live="polite" data-testid="remote-support-state">
                    <Badge tone={active ? (state.connected ? 'emerald' : 'amber') : 'slate'} dot>
                        {t(`settings.remoteSupport.${status}`)}
                    </Badge>
                    {expires && !Number.isNaN(expires.getTime()) && (
                        <p className="text-sm text-[#6f697c] dark:text-[#c8c0d8]">
                            {t('settings.remoteSupport.expiresAt')}{' '}
                            <time dateTime={expires.toISOString()} data-testid="remote-support-expiry">
                                {expires.toLocaleString(language, { dateStyle: 'short', timeStyle: 'short' })}
                            </time>
                        </p>
                    )}
                    {statusFailed && state && (
                        <p className="text-sm text-amber-700 dark:text-amber-300">{t('settings.remoteSupport.statusFailed')}</p>
                    )}
                </div>

                {showPairing && (
                    <div className="space-y-2">
                        <p className="text-sm text-[#6f697c] dark:text-[#c8c0d8]">{t('settings.remoteSupport.pairingHint')}</p>
                        <div className="grid gap-3 sm:grid-cols-2">
                            <label className="space-y-1 text-sm text-[#3c3648] dark:text-[#e6e0f2]">
                                <span>{t('settings.remoteSupport.relayUrl')}</span>
                                <TextInput
                                    value={relayUrl}
                                    onChange={setRelayUrl}
                                    type="url"
                                    placeholder="https://..."
                                    autoComplete="off"
                                    spellCheck={false}
                                    maxLength={2_048}
                                    disabled={pendingAction !== null}
                                    data-testid="remote-support-relay"
                                />
                            </label>
                            <label className="space-y-1 text-sm text-[#3c3648] dark:text-[#e6e0f2]">
                                <span>{t('settings.remoteSupport.pairingCode')}</span>
                                <TextInput
                                    value={pairingCode}
                                    onChange={setPairingCode}
                                    type="password"
                                    autoComplete="off"
                                    maxLength={256}
                                    disabled={pendingAction !== null}
                                    data-testid="remote-support-code"
                                />
                            </label>
                        </div>
                    </div>
                )}

                {error && (
                    <div role="alert">
                        <AlertBanner type="error">{t(`settings.remoteSupport.${error}`)}</AlertBanner>
                    </div>
                )}

                {active ? (
                    <PrimaryButton icon={Square} tone="rose" disabled={pendingAction !== null}
                        onClick={() => void changeSession('stop')} data-testid="remote-support-stop">
                        {t(pendingAction === 'stop' ? 'settings.remoteSupport.stopping' : 'settings.remoteSupport.stop')}
                    </PrimaryButton>
                ) : (
                    <PrimaryButton icon={Headset} tone="blue" disabled={!readyToStart || pendingAction !== null}
                        onClick={() => void changeSession('start')} data-testid="remote-support-start">
                        {t(pendingAction === 'start' ? 'settings.remoteSupport.starting' : 'settings.remoteSupport.start')}
                    </PrimaryButton>
                )}
            </div>
        </SectionPanel>
    )
}
