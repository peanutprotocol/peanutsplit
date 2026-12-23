import { useLocale } from 'next-intl'
import type { RoomState } from '@/lib/api-types'
import { travelLinkForRoom } from '@/lib/peanut-travel-links'
import { asLocale } from '@/i18n/locales'

/**
 * One quiet line under the expense history, for a group spending pesos or reais on a trip.
 *
 * `noreferrer` because the page it leaves has the room's credential in its URL.
 */
export function RoomTravelLink({ state }: { state: RoomState }) {
    const link = travelLinkForRoom(state.room.currency, state.expenses, asLocale(useLocale()))
    if (!link) return null

    return (
        <p className="px-4 text-center text-sm text-grey-1">
            <a href={link.href} target="_blank" rel="noopener noreferrer" className="underline hover:text-n-1">
                {link.label}
            </a>{' '}
            (peanut.me)
        </p>
    )
}
