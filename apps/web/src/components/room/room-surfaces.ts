import type { ComponentProps } from 'react'
import { lazySurface } from '@/components/ui/lazy-surface'
import type { BalanceDrawer as BalanceDrawerComponent } from './BalanceDrawer'
import type { CharacterSheet as CharacterSheetComponent } from './CharacterSheet'
import type { ExpenseDrawer as ExpenseDrawerComponent } from './ExpenseDrawer'
import type { SettingsSheet as SettingsSheetComponent } from './SettingsSheet'
import type { SettleDrawer as SettleDrawerComponent } from './SettleDrawer'
import type { ShareDrawer as ShareDrawerComponent } from './ShareDrawer'

/**
 * The room's drawers and sheets, split out of the room page's first download.
 *
 * Each is mounted closed exactly where it was before; `lazySurface` explains the loading. The
 * expense drawer carries the receipt scanner, the share drawer the QR code, the settings sheet the
 * theme picker, drawing editor, history and export — none of which the first paint of a room uses.
 */
export const ExpenseDrawer = lazySurface<ComponentProps<typeof ExpenseDrawerComponent>>(() =>
    import('./ExpenseDrawer').then((module) => module.ExpenseDrawer)
)

export const SettleDrawer = lazySurface<ComponentProps<typeof SettleDrawerComponent>>(() =>
    import('./SettleDrawer').then((module) => module.SettleDrawer)
)

export const ShareDrawer = lazySurface<ComponentProps<typeof ShareDrawerComponent>>(() =>
    import('./ShareDrawer').then((module) => module.ShareDrawer)
)

export const BalanceDrawer = lazySurface<ComponentProps<typeof BalanceDrawerComponent>>(() =>
    import('./BalanceDrawer').then((module) => module.BalanceDrawer)
)

export const SettingsSheet = lazySurface<ComponentProps<typeof SettingsSheetComponent>>(() =>
    import('./SettingsSheet').then((module) => module.SettingsSheet)
)

export const CharacterSheet = lazySurface<ComponentProps<typeof CharacterSheetComponent>>(() =>
    import('./CharacterSheet').then((module) => module.CharacterSheet)
)

export const preloadRoomSurfaces = [
    ExpenseDrawer.preload,
    SettleDrawer.preload,
    ShareDrawer.preload,
    BalanceDrawer.preload,
    SettingsSheet.preload,
    CharacterSheet.preload,
]
