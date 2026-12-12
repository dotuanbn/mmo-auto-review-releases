import { z } from 'zod'

const httpsOrigin = z.string().trim().min(1).max(512).transform((value, context) => {
    try {
        const url = new URL(value)
        if (url.protocol === 'https:' && url.pathname === '/' && !url.username && !url.password && !url.search && !url.hash) {
            return url.origin
        }
    } catch {
        // Invalid URL syntax is reported through the same validation issue.
    }
    context.addIssue({ code: 'custom', message: 'An HTTPS origin is required' })
    return z.NEVER
})

export const remoteSupportStartSchema = z.object({
    relayUrl: httpsOrigin.optional(),
    pairingCode: z.string().trim().regex(/^[A-Za-z0-9_-]{16,128}$/).optional(),
}).strict().refine(({ relayUrl, pairingCode }) => Boolean(relayUrl) === Boolean(pairingCode)).optional()

export const remoteSupportStateSchema = z.object({
    available: z.boolean(),
    active: z.boolean(),
    paired: z.boolean(),
    connected: z.boolean(),
    expiresAt: z.number().int().positive().max(8_640_000_000_000_000).nullable(),
    relayUrl: httpsOrigin.nullable(),
    error: z.string().max(128).nullable(),
})

export type RemoteSupportState = z.infer<typeof remoteSupportStateSchema>
export type RemoteSupportStartInput = Exclude<z.input<typeof remoteSupportStartSchema>, undefined>
