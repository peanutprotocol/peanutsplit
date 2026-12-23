import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { TravelLinks } from './TravelLinks'

describe('TravelLinks', () => {
    it('renders crawlable first-party links in the server HTML', () => {
        const html = renderToStaticMarkup(<TravelLinks slug="group-trip-expenses" locale="en" />)

        expect(html.match(/href="https:\/\/peanut\.me\//g)).toHaveLength(4)
        expect(html).not.toContain('nofollow')
        expect(html).toContain('from the company that runs Peanut Split')
    })

    it('renders nothing on an article outside the set', () => {
        expect(renderToStaticMarkup(<TravelLinks slug="who-pays-for-the-wine" locale="en" />)).toBe('')
    })
})
