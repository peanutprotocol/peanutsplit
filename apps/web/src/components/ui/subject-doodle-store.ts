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
const listeners = new Set<() => void>()

export function provideSubjectDoodles(next: Table) {
    if (table) return
    table = next
    for (const listener of listeners) listener()
}

export function loadSubjectDoodles(): Promise<void> {
    if (table) return Promise.resolve()
    pending ??= import('./doodle-paths-subjects').then(
        ({ SUBJECT_DOODLE }) => provideSubjectDoodles(SUBJECT_DOODLE),
        (error: unknown) => {
            // A failed chunk (offline before the worker installed) must not stick: the next
            // subject drawing on screen asks again.
            pending = undefined
            throw error
        }
    )
    return pending
}

export function subscribeSubjectDoodles(listener: () => void) {
    listeners.add(listener)
    return () => {
        listeners.delete(listener)
    }
}

export const subjectDoodlePath = (name: DoodleName): string | undefined => table?.[name]
