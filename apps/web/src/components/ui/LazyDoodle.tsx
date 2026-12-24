'use client'

import { useEffect, useSyncExternalStore } from 'react'
import type { DoodleName, SubjectDoodleName } from './doodle-names'
import { CORE_DOODLE } from './doodle-paths-core'
import { FALLBACK_DOODLE } from '@/lib/room-doodle'
import { Doodle, DoodleFrame, type DoodleProps } from './Doodle'
import {
    loadSubjectDoodles,
    subjectDoodlePath,
    subjectDoodlesFailed,
    subscribeSubjectDoodles,
} from './subject-doodle-store'

const isCore = (name: DoodleName): name is Exclude<DoodleName, SubjectDoodleName> =>
    Object.prototype.hasOwnProperty.call(CORE_DOODLE, name)

/**
 * `<Doodle>` for a name that comes from data and so might be an expense subject — a stored room
 * emblem is any drawing name at all. A core drawing renders exactly as `<Doodle>` does. A subject
 * drawing renders at once when the page already carries the subject table (the room page) and
 * otherwise draws into its already-sized box when the table arrives. If the table cannot be
 * loaded it shows the peanut every unreadable emblem gets; the stored name is not touched.
 */
export function LazyDoodle({ name, ...props }: DoodleProps<DoodleName>) {
    if (isCore(name)) return <Doodle name={name} {...props} />
    return <LazySubject name={name} {...props} />
}

const noPath = () => undefined

function LazySubject({ name, ...props }: DoodleProps<DoodleName>) {
    // The server snapshot is always empty: the server process may hold the table from an earlier
    // room render, and the markup must not depend on which page that process served last.
    const d = useSyncExternalStore(
        subscribeSubjectDoodles,
        () => subjectDoodlePath(name) ?? (subjectDoodlesFailed() ? CORE_DOODLE[FALLBACK_DOODLE] : undefined),
        noPath
    )
    // Once per drawing, not once per missing path: a stand-in on screen must not keep asking.
    useEffect(() => {
        loadSubjectDoodles().catch(() => {})
    }, [name])
    return <DoodleFrame d={d} {...props} />
}
