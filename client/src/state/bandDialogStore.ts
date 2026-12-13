/**
 * Open/close state for the EQ page's band settings dialog.
 *
 * Kept in its own module so the + button, each band column and the dialog can
 * share it without prop-drilling through the panel tree.
 */

import { writable } from 'svelte/store';

/** Whether the dialog is visible. */
export const bandDialogOpen = writable<boolean>(false);

/**
 * Filter name to highlight when opened from a specific band, else null.
 * The dialog resolves it to the block containing that filter.
 */
export const bandDialogFocus = writable<string | null>(null);

/** Open the dialog, optionally focusing the block holding `filterName`. */
export function openBandDialog(filterName?: string): void {
  bandDialogFocus.set(filterName ?? null);
  bandDialogOpen.set(true);
}

/** Close the dialog and clear the focus. */
export function closeBandDialog(): void {
  bandDialogOpen.set(false);
  bandDialogFocus.set(null);
}
