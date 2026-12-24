import type { DoodleName } from './doodle-names'

/**
 * Where a page finds the expense-subject paths once it has them.
 *
 * The table reaches it one of two ways. The room page imports `SubjectDoodle.tsx`, which hands the
 * table over while its module loads, so the room's own drawings never wait. Any other page that
 * meets a subject name (a room pinned to a subject drawing, listed on the home screen) loads the
 * table on demand through `loadSubjectDoodles()`. The service worker precaches that chunk with the
 * rest of the build, so it also loads offline.
 */
type Table = Readonly<Partial<Record<DoodleName, string>>>

let table: Table | undefined
let pending: Promise<void> | undefined
let failed = false
const listeners = new Set<() => void>()

const announce = () => {
    for (const listener of listeners) listener()
}

export function provideSubjectDoodles(next: Table) {
    if (table) return
    table = next
    announce()
}

/** Long enough for a dropped connection or a restarting server to come back, short enough to wait for. */
export const RETRY_AFTER_MS = 1500

const importTable = () =>
    import('./doodle-paths-subjects').then(({ SUBJECT_DOODLE }) => provideSubjectDoodles(SUBJECT_DOODLE))

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Loads the table, trying a second time after a short wait. When both tries fail the drawings on
 * screen are told, so they can show a stand-in, and the next subject drawing asks again: a failed
 * chunk (offline before the worker installed) must not stick.
 */
export function loadSubjectDoodles(): Promise<void> {
    if (table) return Promise.resolve()
    pending ??= importTable()
        .catch(() => wait(RETRY_AFTER_MS).then(importTable))
        .catch((error: unknown) => {
            pending = undefined
            failed = true
            announce()
            throw error
        })
    return pending
}

export function subscribeSubjectDoodles(listener: () => void) {
    listeners.add(listener)
    return () => {
        listeners.delete(listener)
    }
}

export const subjectDoodlePath = (name: DoodleName): string | undefined => table?.[name]

/** True once a load has failed for good and until the table arrives after all. */
export const subjectDoodlesFailed = (): boolean => failed && !table
