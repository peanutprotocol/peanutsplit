import { type SVGProps } from 'react'
import { cn } from '@/lib/cn'
import type { CoreDoodleName } from './doodle-names'
import { CORE_DOODLE } from './doodle-paths-core'

export interface DoodleFrameProps extends Omit<SVGProps<SVGSVGElement>, 'name'> {
    size?: number
    /** In 32-box units, not pixels. Lower it for anything drawn large. */
    weight?: number
    /** A wider path painted underneath the normal ink, for sticker-style art. */
    outline?: {
        color: string
        /** In the same 32-box units as `weight`. Must be wider to remain visible. */
        weight: number
    }
    /** Reads to a screen reader. Omit for decoration and the drawing goes silent. */
    label?: string
}

export interface DoodleProps<Name extends string = CoreDoodleName> extends DoodleFrameProps {
    name: Name
}

/**
 * One drawing from `doodle-paths-core.ts`, inline.
 *
 * Inline and not an `<img>` for one reason: `stroke="currentColor"`. A doodle takes the ink of
 * whatever it sits in, so the same asset works on cream, on the yellow band, and inverted inside
 * a selected tile — where a file would need three copies and a rule about which to load.
 *
 * `weight` is in the 32-unit box's own units, so it scales with the drawing. The default is
 * tuned for the 20–40px band, which is every use in the app except a deliberate hero drawing;
 * those should pass something nearer 1.4, or the line reads as a marker rather than a pen.
 *
 * Not a client component and it must not become one — these render inside server components
 * (the read-more fold, the use-case cards) and are static markup with no behaviour.
 */
export function Doodle({ name, ...props }: DoodleProps) {
    return <DoodleFrame d={CORE_DOODLE[name]} {...props} />
}

/**
 * The `<svg>` every doodle renderer shares, so `<SubjectDoodle>` and `<LazyDoodle>` draw the same
 * box and ink as `<Doodle>`. `d` is the drawing; without one the box still takes its size, which
 * is what keeps a lazily loaded drawing from moving anything when it arrives.
 *
 * Only `<Doodle>`'s name type is limited to the core table, because the core table is the only one
 * every page already has. The expense subjects are drawn through `SubjectDoodle.tsx`.
 */
export function DoodleFrame({
    d,
    size = 28,
    weight = 2,
    outline,
    label,
    className,
    style,
    ...props
}: DoodleFrameProps & { d: string | undefined }) {
    return (
        <svg
            viewBox="0 0 32 32"
            width={size}
            height={size}
            fill="none"
            stroke="currentColor"
            strokeWidth={weight}
            strokeLinecap="round"
            strokeLinejoin="round"
            role={label ? 'img' : undefined}
            aria-label={label}
            aria-hidden={label ? undefined : true}
            // Hand-drawn strokes wander a little past the box they were drawn in; clipping them
            // shaves a flick off the odd drawing and reads as a rendering fault.
            className={cn('shrink-0 overflow-visible', className)}
            // Button variants carry a legacy `fill-*` utility for the Lucide
            // icons they used to render. Doodles are stroke-only, so keep the
            // path hollow even inside those buttons.
            style={{ ...style, fill: 'none' }}
            {...props}
        >
            {d && outline ? <path d={d} stroke={outline.color} strokeWidth={outline.weight} /> : null}
            {d ? <path d={d} /> : null}
        </svg>
    )
}

export default Doodle
