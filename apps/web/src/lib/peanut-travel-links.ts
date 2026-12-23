import type { ApiExpense } from '@/lib/api-types'
import { isIndexedLocale, type IndexedLocale, type Locale } from '@/i18n/locales'

/**
 * Peanut's own pages about paying in Argentina and Brazil, linked where a Split reader is
 * travelling: three trip articles, and a room that holds a foreign peso or real expense.
 *
 * These are official-host Peanut references, so STEWARDSHIP.md's good-UX standard applies:
 * factual labels, never a prompt, never in front of an action.
 *
 * Each URL is a page that exists in that language. The calculators are English only, so Spanish
 * and Portuguese link the translated guides. Portuguese has no Pix entry: Split's Portuguese
 * reader is Brazilian and already has Pix.
 */
export type TravelCountry = 'argentina' | 'brazil'

export interface TravelLink {
    href: string
    label: string
}

/** The first link for a country is the one a room shows. */
const TRAVEL_LINKS: Record<IndexedLocale, Record<TravelCountry, readonly TravelLink[]>> = {
    en: {
        argentina: [
            {
                href: 'https://peanut.me/tools/argentina-tourist-payment-calculator',
                label: 'Argentina: compare Mercado Pago QR and card costs',
            },
            {
                href: 'https://peanut.me/en/help/mercadopago-without-dni',
                label: 'Argentina: Mercado Pago without a DNI',
            },
        ],
        brazil: [
            {
                href: 'https://peanut.me/tools/brazil-pix-tourist-calculator',
                label: 'Brazil: estimate a Pix payment in dollars',
            },
            { href: 'https://peanut.me/en/pay-with/pix', label: 'Brazil: how to pay with Pix' },
        ],
    },
    'es-419': {
        argentina: [
            {
                href: 'https://peanut.me/es-419/help/mercadopago-without-dni',
                label: 'Argentina: Mercado Pago sin DNI',
            },
        ],
        brazil: [{ href: 'https://peanut.me/es-419/pay-with/pix', label: 'Brasil: cómo pagar con Pix' }],
    },
    'pt-br': {
        argentina: [
            {
                href: 'https://peanut.me/pt-br/help/mercadopago-without-dni',
                label: 'Argentina: como pagar com QR do Mercado Pago',
            },
        ],
        brazil: [],
    },
}

/** The block's words. The source line says who wrote the pages before anyone follows a link. */
export const TRAVEL_LINKS_COPY: Record<IndexedLocale, { title: string; source: string }> = {
    en: {
        title: 'Paying in Argentina or Brazil',
        source: 'These pages are on peanut.me, from the company that runs Peanut Split.',
    },
    'es-419': {
        title: 'Pagar en Argentina o Brasil',
        source: 'Estas páginas están en peanut.me, de la empresa que opera Peanut Split.',
    },
    'pt-br': {
        title: 'Como pagar na Argentina',
        source: 'Esta página está no peanut.me, da empresa que opera o Peanut Split.',
    },
}

/** Articles about paying in another country or currency. Other trip articles stay without it. */
const TRAVEL_ARTICLES: ReadonlySet<string> = new Set([
    'split-a-group-trip-across-countries',
    'split-expenses-across-currencies',
    'group-trip-expenses',
])

const COUNTRY_BY_CURRENCY: Readonly<Record<string, TravelCountry>> = { ARS: 'argentina', BRL: 'brazil' }

/** The campaign names the kind of surface. It never carries a room, a person or an amount. */
const tagged = (link: TravelLink, campaign: 'travel-articles' | 'travel-rooms'): TravelLink => ({
    ...link,
    href: `${link.href}?utm_source=peanutsplit&utm_medium=referral&utm_campaign=${campaign}`,
})

export function travelLinksForArticle(slug: string, locale: Locale): TravelLink[] {
    if (!TRAVEL_ARTICLES.has(slug) || !isIndexedLocale(locale)) return []
    const { argentina, brazil } = TRAVEL_LINKS[locale]
    return [...argentina, ...brazil].map((link) => tagged(link, 'travel-articles'))
}

/**
 * The link for a room, from its most recent peso or real expense.
 *
 * Only an expense in a currency other than the room's counts. A room kept in pesos is usually
 * people who live in Argentina, and a page for tourists is no use to them.
 */
export function travelLinkForRoom(
    roomCurrency: string,
    expenses: readonly Pick<ApiExpense, 'currency' | 'date'>[],
    locale: Locale
): TravelLink | null {
    if (!isIndexedLocale(locale)) return null
    const latest = expenses
        .filter(({ currency }) => currency !== roomCurrency && currency in COUNTRY_BY_CURRENCY)
        .reduce<Pick<ApiExpense, 'currency' | 'date'> | null>(
            (newest, expense) => (!newest || expense.date > newest.date ? expense : newest),
            null
        )
    const link = latest && TRAVEL_LINKS[locale][COUNTRY_BY_CURRENCY[latest.currency]][0]
    return link ? tagged(link, 'travel-rooms') : null
}
