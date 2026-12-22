import { Icon } from '@/components/ui/Icon'
import { TRAVEL_LINKS_COPY, travelLinksForArticle } from '@/lib/peanut-travel-links'
import { isIndexedLocale, type Locale } from '@/i18n/locales'

/**
 * Peanut's Argentina and Brazil pages, under the few articles about paying abroad.
 *
 * Server-rendered, and without `nofollow`: these are first-party pages we vouch for, and the
 * links are meant to be crawled.
 */
export function TravelLinks({ slug, locale }: { slug: string; locale: Locale }) {
    const links = travelLinksForArticle(slug, locale)
    if (links.length === 0 || !isIndexedLocale(locale)) return null
    const copy = TRAVEL_LINKS_COPY[locale]

    return (
        <nav className="mx-auto my-10 w-full max-w-xl px-5" aria-label={copy.title}>
            <h2 className="split-block-title text-h5">{copy.title}</h2>
            <p className="mt-2 text-sm leading-5 text-grey-1">{copy.source}</p>
            <ul className="mt-4 flex flex-col gap-px overflow-hidden rounded-sm border border-n-1 bg-n-1">
                {links.map((link) => (
                    <li key={link.href}>
                        <a
                            href={link.href}
                            target="_blank"
                            rel="noopener"
                            data-focus-contained
                            className="flex min-h-11 items-center gap-2 bg-white px-4 py-3 hover:bg-grey-3"
                        >
                            <span className="flex-1 text-sm font-medium text-n-1">{link.label}</span>
                            <Icon name="arrow-right" size={16} className="shrink-0 text-grey-1" />
                        </a>
                    </li>
                ))}
            </ul>
        </nav>
    )
}
