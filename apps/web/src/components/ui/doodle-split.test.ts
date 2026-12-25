import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { DOODLE, DOODLE_NAMES, isDoodleName } from './doodles'
import { CORE_DOODLE, isCoreDoodleName } from './doodle-paths-core'
import { SUBJECT_DOODLE } from './doodle-paths-subjects'

const SRC = path.resolve(__dirname, '../..')

function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((entry) => {
        const full = path.join(dir, entry)
        if (statSync(full).isDirectory()) return sources(full)
        return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [full] : []
    })
}

const importers = (pattern: RegExp) =>
    sources(SRC)
        .filter((file) => pattern.test(readFileSync(file, 'utf8')))
        .map((file) => path.relative(SRC, file))
        .sort()

describe('the split doodle tables', () => {
    it('puts every drawing in exactly one table', () => {
        const core = Object.keys(CORE_DOODLE)
        const subjects = Object.keys(SUBJECT_DOODLE)
        expect(core.filter((name) => subjects.includes(name))).toEqual([])
        expect([...core, ...subjects].sort()).toEqual([...DOODLE_NAMES].sort())
        expect(Object.keys(DOODLE).sort()).toEqual([...DOODLE_NAMES].sort())
    })

    it('keeps the subject table to the expense subjects, minus the one app chrome draws', () => {
        expect(Object.keys(SUBJECT_DOODLE).every((name) => name.startsWith('expense_'))).toBe(true)
        expect(Object.keys(SUBJECT_DOODLE)).toHaveLength(299)
        // <Icon name="settings"> is on the room header; the toolbar must not wait for a chunk.
        expect(isCoreDoodleName('expense_settings')).toBe(true)
    })

    it('reads names as names, not as object keys', () => {
        expect(isDoodleName('peanut')).toBe(true)
        expect(isDoodleName('expense_package')).toBe(true)
        expect(isDoodleName('toString')).toBe(false)
        expect(isCoreDoodleName('expense_package')).toBe(false)
        expect(isCoreDoodleName('constructor')).toBe(false)
    })
})

/**
 * The point of the split is that only the room page carries the subject table. One stray import
 * puts ~150KB gzipped back on every page that reaches it, and nothing else would notice, so the
 * importers are listed here. Adding one is allowed; it should be a decision.
 */
describe('who may load the subject table', () => {
    it('imports <SubjectDoodle> only from room-page components', () => {
        expect(importers(/from '@\/components\/ui\/SubjectDoodle'|from '\.\/SubjectDoodle'/)).toEqual([
            'components/room/Confetti.tsx',
            'components/room/ExpenseList.tsx',
            'components/room/expense-drawer/ExpenseComposer.tsx',
        ])
    })

    it('imports the subject paths only from the renderers and the server table', () => {
        expect(importers(/doodle-paths-subjects'/)).toEqual([
            'components/ui/SubjectDoodle.tsx',
            'components/ui/doodles.ts',
            'components/ui/subject-doodle-store.ts',
        ])
    })

    it('imports the whole table only from server code', () => {
        expect(importers(/import \{[^}]*\bDOODLE\b[^}]*\} from '@\/components\/ui\/doodles'/)).toEqual([
            'lib/split-content/wallpaper.ts',
            'server/og/emblem.ts',
        ])
    })

    it('leaves every drawing readable to the category preview page, which parses these files as text', () => {
        const page = readFileSync(path.resolve(SRC, '../docs/expense-category-picker.html'), 'utf8')
        const files = page.match(/const files = \[([^\]]+)\]/)![1].match(/[\w.-]+\.ts/g)!
        const source = files.map((file) => readFileSync(path.join(__dirname, file), 'utf8')).join('\n')
        const paths = Object.fromEntries(
            [...source.matchAll(/\n\s{4}([a-z0-9_]+):\s*'([^']*)'/g)].map((match) => [match[1], match[2]])
        )
        expect(paths).toEqual(DOODLE)
    })
})
