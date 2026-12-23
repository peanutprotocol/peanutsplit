import { describe, expect, it } from 'vitest'
import { INDEXED_LOCALES } from '@/i18n/locales'
import { localesForSlug } from './content'
import { TRAVEL_LINKS_COPY, travelLinkForRoom, travelLinksForArticle } from './peanut-travel-links'

const TRIP_ARTICLE = 'split-a-group-trip-across-countries'
const spent = (currency: string, date = '2026-12-01T00:00:00.000Z') => ({ currency, date })

describe('travel links in articles', () => {
    it('names published articles and has links for every language they are live in', () => {
        const articles = [
            ['blog', 'split-a-group-trip-across-countries'],
            ['blog', 'split-expenses-across-currencies'],
            ['capture', 'group-trip-expenses'],
        ] as const
        for (const [collection, slug] of articles) {
            const live = localesForSlug(collection, slug)
            expect(live, slug).toContain('en')
            for (const locale of live) {
                expect(travelLinksForArticle(slug, locale), `${locale} ${slug}`).not.toHaveLength(0)
            }
        }
    })

    it('stays off every other article and off languages with no Peanut page', () => {
        expect(travelLinksForArticle('who-pays-for-the-wine', 'en')).toEqual([])
        expect(travelLinksForArticle(TRIP_ARTICLE, 'de')).toEqual([])
    })

    it('tags each link and keeps translated readers on pages in their language', () => {
        for (const locale of INDEXED_LOCALES) {
            for (const { href } of travelLinksForArticle(TRIP_ARTICLE, locale)) {
                const url = new URL(href)
                expect(url.origin).toBe('https://peanut.me')
                expect(Object.fromEntries(url.searchParams)).toEqual({
                    utm_source: 'peanutsplit',
                    utm_medium: 'referral',
                    utm_campaign: 'travel-articles',
                })
                if (locale !== 'en') expect(url.pathname.startsWith(`/${locale}/`)).toBe(true)
            }
        }
    })

    it('keeps Portuguese copy free of the banned CPF framing', () => {
        const words = [
            ...Object.values(TRAVEL_LINKS_COPY['pt-br']),
            ...travelLinksForArticle(TRIP_ARTICLE, 'pt-br').map(({ label }) => label),
        ].join(' ')
        expect(words).not.toMatch(/CPF/iu)
    })
})

describe('travel link in a room', () => {
    it('appears for a peso or real expense in a room kept in another currency', () => {
        expect(travelLinkForRoom('EUR', [spent('ARS')], 'en')?.href).toBe(
            'https://peanut.me/tools/argentina-tourist-payment-calculator?utm_source=peanutsplit&utm_medium=referral&utm_campaign=travel-rooms'
        )
        expect(travelLinkForRoom('ARS', [spent('BRL')], 'es-419')?.href).toContain('/es-419/pay-with/pix')
    })

    it('stays out of a room that lives in pesos or reais, or never spends them', () => {
        expect(travelLinkForRoom('ARS', [spent('ARS')], 'en')).toBeNull()
        expect(travelLinkForRoom('BRL', [spent('BRL'), spent('USD')], 'pt-br')).toBeNull()
        expect(travelLinkForRoom('EUR', [spent('EUR'), spent('THB')], 'en')).toBeNull()
        expect(travelLinkForRoom('EUR', [], 'en')).toBeNull()
    })

    it('follows the most recent of the two countries', () => {
        const expenses = [spent('BRL', '2026-12-09T00:00:00.000Z'), spent('ARS', '2026-12-02T00:00:00.000Z')]
        expect(travelLinkForRoom('EUR', expenses, 'en')?.label).toMatch(/^Brazil/u)
    })

    it('shows nothing where no page exists in the reader’s language', () => {
        expect(travelLinkForRoom('EUR', [spent('ARS')], 'de')).toBeNull()
        expect(travelLinkForRoom('EUR', [spent('BRL')], 'pt-br')).toBeNull()
    })
})
