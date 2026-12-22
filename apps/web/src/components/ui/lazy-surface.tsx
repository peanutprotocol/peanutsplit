'use client'

import { useEffect, useState, useSyncExternalStore, type ComponentType } from 'react'

/**
 * A drawer or sheet whose code loads after the page, not with it.
 *
 * The room's drawers are mounted closed on every visit, but each one's code is only needed once
 * somebody opens it. This keeps the same mounted-closed component with its code split out:
 *
 *   - `preload()` starts the download. Callers fire it on intent (pointer down, hover, focus) and
 *     once the room has rendered and the browser is idle, so a tap almost never waits for it.
 *   - Until the code is here the surface renders nothing, which is what a closed drawer renders
 *     anyway: there is no placeholder to match.
 *   - The component always mounts closed and opens on the next render. A drawer that was asked
 *     open before its code arrived (a deep link, a very fast tap) still plays its opening
 *     animation instead of appearing fully open.
 *
 * The service worker precaches every chunk of the build, so this also works offline once the
 * worker is installed.
 */
export function lazySurface<Props extends { open: boolean }>(load: () => Promise<ComponentType<Props>>) {
    let loaded: ComponentType<Props> | undefined
    let pending: Promise<void> | undefined
    const listeners = new Set<() => void>()

    const preload = (): Promise<void> => {
        if (loaded) return Promise.resolve()
        pending ??= load().then(
            (component) => {
                loaded = component
                for (const listener of listeners) listener()
            },
            (error: unknown) => {
                // A failed chunk must not stick; the next intent or open asks again.
                pending = undefined
                throw error
            }
        )
        return pending
    }

    const subscribe = (listener: () => void) => {
        listeners.add(listener)
        return () => {
            listeners.delete(listener)
        }
    }
    const current = () => loaded
    // The server never renders these: a closed drawer is no markup, and an open one is a portal.
    const onServer = () => undefined

    function LazySurface(props: Props) {
        const Component = useSyncExternalStore(subscribe, current, onServer)
        const [mountedClosed, setMountedClosed] = useState(false)

        useEffect(() => {
            if (!Component && props.open) preload().catch(() => {})
        }, [Component, props.open])

        useEffect(() => {
            if (Component) setMountedClosed(true)
        }, [Component])

        if (!Component) return null
        return <Component {...props} open={props.open && mountedClosed} />
    }

    return Object.assign(LazySurface, { preload })
}

/** Starts each preload once the browser is idle, so the drawers are ready before the first tap. */
export function usePreloadWhenIdle(ready: boolean, ...preloads: Array<() => Promise<unknown>>) {
    useEffect(() => {
        if (!ready) return
        const run = () => {
            for (const preload of preloads) preload().catch(() => {})
        }
        if (typeof window.requestIdleCallback === 'function') {
            const id = window.requestIdleCallback(run, { timeout: 2000 })
            return () => window.cancelIdleCallback(id)
        }
        const id = window.setTimeout(run, 200)
        return () => window.clearTimeout(id)
        // The preload functions are module-level constants, so `ready` is the only input.
    }, [ready])
}

/** Props that start a surface's download when somebody reaches for the control that opens it. */
export const preloadOnIntent = (preload: () => Promise<unknown>) => {
    const start = () => {
        preload().catch(() => {})
    }
    return { onPointerDown: start, onPointerEnter: start, onFocus: start }
}
