/**
 * Loaded-preset identity.
 *
 * Tracks which preset is currently loaded into the EQ and whether the user has
 * since changed it, so the Parametric EQ page can show the name and mark it
 * modified.
 *
 * Dirtiness is derived by fingerprinting the bands against a snapshot taken at
 * load time rather than hooking every mutator — one place to maintain, and it
 * cannot drift out of sync with the store.
 */

import { derived, get, writable } from 'svelte/store';
import { bands, filterNames } from './eqStore';
import type { EqBand } from '../dsp/filterResponse';

export interface LoadedPreset {
  id: string;
  name: string;
}

/** localStorage key — survives a page refresh so the name does not vanish. */
const STORAGE_KEY = 'camillaEQ.loadedPreset';

interface Persisted {
  preset: LoadedPreset;
  baseline: string;
}

function readPersisted(): Persisted | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Persisted;
    if (!parsed?.preset?.name || typeof parsed.baseline !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

function writePersisted(value: Persisted | null): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (value === null) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
  } catch {
    // Persistence is a convenience; never let it break the page.
  }
}

const restored = readPersisted();

/** The preset currently loaded, or null when nothing was loaded. */
export const loadedPreset = writable<LoadedPreset | null>(restored?.preset ?? null);

/** Band fingerprint captured when the preset was loaded. */
const baseline = writable<string | null>(restored?.baseline ?? null);

/**
 * Stable fingerprint of the editable EQ state.
 *
 * Includes filter names so deleting and re-adding a band counts as a change,
 * and rounds floats so float noise cannot produce a false "modified".
 */
function fingerprint(bandList: EqBand[], names: string[]): string {
  return JSON.stringify({
    names,
    bands: bandList.map((b) => ({
      type: b.type,
      enabled: b.enabled,
      freq: Math.round(b.freq * 100) / 100,
      gain: Math.round(b.gain * 100) / 100,
      q: Math.round(b.q * 1000) / 1000,
    })),
  });
}

/** Record the preset that was just loaded and snapshot the current bands. */
export function setLoadedPreset(id: string, name: string): void {
  const preset = { id, name };
  const snapshot = fingerprint(get(bands), get(filterNames));
  loadedPreset.set(preset);
  baseline.set(snapshot);
  writePersisted({ preset, baseline: snapshot });
}

/** Forget the loaded preset (e.g. after the user loads a non-preset config). */
export function clearLoadedPreset(): void {
  loadedPreset.set(null);
  baseline.set(null);
  writePersisted(null);
}

/** True when the current bands differ from what was loaded. */
export const presetDirty = derived(
  [bands, filterNames, baseline],
  ([$bands, $names, $baseline]) => {
    // No baseline, or bands not initialised yet (config still loading) —
    // comparing an empty store against a snapshot would report a false change.
    if ($baseline === null || $bands.length === 0) return false;
    return fingerprint($bands, $names) !== $baseline;
  }
);

/**
 * Display text for the preset bar.
 *
 * Returns null when no preset is loaded, so the bar can show its own
 * placeholder instead of inventing a name. Modification is conveyed by the
 * separate badge, not by rewriting the name.
 */
export const presetLabel = derived(loadedPreset, ($preset) => $preset?.name ?? null);
