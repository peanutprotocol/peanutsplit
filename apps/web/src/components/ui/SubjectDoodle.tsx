import type { DoodleName } from './doodle-names'
import { CORE_DOODLE } from './doodle-paths-core'
import { SUBJECT_DOODLE } from './doodle-paths-subjects'
import { DoodleFrame, type DoodleProps } from './Doodle'
import { provideSubjectDoodles } from './subject-doodle-store'

// Importing this module is what puts the subject table on a page, so it also tells the lazy path
// that the table is here: a `<LazyDoodle>` on the same page then draws synchronously.
provideSubjectDoodles(SUBJECT_DOODLE)

const PATHS: Readonly<Record<DoodleName, string>> = { ...CORE_DOODLE, ...SUBJECT_DOODLE }

/**
 * `<Doodle>` for any drawing, the expense subjects included, drawn synchronously.
 *
 * This is the import that costs: it carries the 300 expense-subject paths (~150KB gzipped), so it
 * belongs to the room page, whose expense rows draw them above the fold. Everywhere else a name
 * that might be a subject goes through `<LazyDoodle>`. `doodle-split.test.ts` keeps the list of
 * importers short on purpose.
 */
export function SubjectDoodle({ name, ...props }: DoodleProps<DoodleName>) {
    return <DoodleFrame d={PATHS[name]} {...props} />
}
