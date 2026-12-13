/**
 * EQ band state management
 * Single source of truth for all band parameters
 * Uses global dspStore for connection/config
 */

import { writable, derived, get } from 'svelte/store';
import type { EqBand } from '../dsp/filterResponse';
import { generateCurvePath, generateBandCurvePath } from '../ui/rendering/EqSvgRenderer';
import type { CamillaDSP, CamillaDSPConfig } from '../lib/camillaDSP';
import {
  extractEqBandsFromConfig,
  applyEqBandsToConfig,
  type ExtractedEqData,
} from '../lib/camillaEqMapping';
import { debounceCancelable } from '../lib/debounce';
import { getDspInstance, updateConfig as updateDspConfig } from './dspStore';
import { putLatestState } from '../lib/api';
import { clampFreqHz, clampGainDb, clampQ } from '../lib/eqParamClamp';
import { disableFilterEverywhere, enableFilterEverywhere } from '../lib/filterEnablement';

// Upload debounce time (ms)
const UPLOAD_DEBOUNCE_MS = 200;

// Upload state (EQ-specific)
export type UploadState = 'idle' | 'pending' | 'success' | 'error';

export interface UploadStatus {
  state: UploadState;
  message?: string;
}

// Stores
export const bands = writable<EqBand[]>([]);
export const filterNames = writable<string[]>([]); // Filter names corresponding to each band
export const bandOrderNumbers = writable<number[]>([]); // Pipeline-relative position (1-based) for each band
export const selectedBandIndex = writable<number | null>(null);
export const uploadStatus = writable<UploadStatus>({ state: 'idle' });
export const preampGain = writable<number>(0); // Master-band gain (±24 dB)

// Internal state (not exported as stores)
let lastConfig: CamillaDSPConfig | null = null;
let extractedData: ExtractedEqData | null = null;

// Debounced upload function
const debouncedUpload = debounceCancelable(async () => {
  const dspInstance = getDspInstance();
  if (!dspInstance || !lastConfig || !extractedData) {
    return;
  }

  try {
    uploadStatus.set({ state: 'pending' });

    // Get current state
    const currentBands = get(bands);
    const currentPreampGain = get(preampGain);

    // Apply bands and preamp to config
    const updatedData: ExtractedEqData = {
      ...extractedData,
      bands: currentBands,
      preampGain: currentPreampGain,
    };
    const updatedConfig = applyEqBandsToConfig(lastConfig, updatedData) as any;

    // Update instance config
    dspInstance.config = updatedConfig;

    // Upload to CamillaDSP
    const success = await dspInstance.uploadConfig();

    if (success) {
      // Get confirmed config from DSP instance (post-download)
      const confirmedConfig = dspInstance.config! as CamillaDSPConfig;
      
      // Store confirmed config as new baseline
      lastConfig = confirmedConfig;
      updateDspConfig(confirmedConfig); // Sync global dspStore
      
      if (soloSessionActive) {
        // During a solo session the pipeline is temporarily patched (only the
        // active band is in names[]).  Re-extracting would collapse filterNames
        // to a single entry, shifting band positions, changing colours etc.
        // Instead we leave filterNames/bands/bandOrderNumbers unchanged and
        // only update lastConfig so parameter edits are captured correctly.
        uploadStatus.set({ state: 'success' });
      } else {
        // Re-extract EQ bands from confirmed config to ensure UI reflects
        // what DSP accepted.
        const reExtracted = extractEqBandsFromConfig(confirmedConfig);
        extractedData = reExtracted;
        bands.set(reExtracted.bands);
        filterNames.set(reExtracted.filterNames);
        bandOrderNumbers.set(reExtracted.orderNumbers);
        preampGain.set(reExtracted.preampGain);
        
        // Persist confirmed config to server as latest state (write-through)
        try {
          await putLatestState(confirmedConfig);
        } catch (error) {
          console.warn('Failed to persist latest state to server:', error);
          // Non-fatal: continue even if persistence fails
        }
        
        uploadStatus.set({ state: 'success' });
      }
      
      // Clear success state after 2 seconds
      setTimeout(() => {
        uploadStatus.update((status) =>
          status.state === 'success' ? { state: 'idle' } : status
        );
      }, 2000);
    } else {
      // Upload failed - attempt best-effort resync
      uploadStatus.set({ state: 'error', message: 'Upload failed' });
      
      try {
        // Try to resync with DSP's current config
        const resynced = await dspInstance.downloadConfig();
        if (resynced && dspInstance.config) {
          console.warn('Upload failed, resynced with DSP config');
          const resyncedConfig = dspInstance.config as CamillaDSPConfig;
          lastConfig = resyncedConfig;
          updateDspConfig(resyncedConfig);
          
          const reExtracted = extractEqBandsFromConfig(resyncedConfig);
          extractedData = reExtracted;
          bands.set(reExtracted.bands);
          filterNames.set(reExtracted.filterNames);
          bandOrderNumbers.set(reExtracted.orderNumbers);
          preampGain.set(reExtracted.preampGain);
        }
      } catch (resyncError) {
        console.warn('Could not resync after upload failure:', resyncError);
        // Keep optimistic local state so user doesn't lose work
      }
    }
  } catch (error) {
    console.error('Error uploading config:', error);
    uploadStatus.set({
      state: 'error',
      message: error instanceof Error ? error.message : 'Upload failed',
    });
  }
}, UPLOAD_DEBOUNCE_MS);

/**
 * Initialize EQ store from config (uses global dspStore)
 */
export function initializeFromConfig(config: CamillaDSPConfig): boolean {
  if (!config) {
    console.error('No config provided');
    return false;
  }

  lastConfig = config;

  try {
    // Extract bands and preamp from config
    const extracted = extractEqBandsFromConfig(config);
    extractedData = extracted;

    // Update stores
    bands.set(extracted.bands);
    filterNames.set(extracted.filterNames);
    bandOrderNumbers.set(extracted.orderNumbers);
    preampGain.set(extracted.preampGain);

    console.log(`Loaded ${extracted.bands.length} EQ bands, preamp ${extracted.preampGain.toFixed(1)} dB from config`);
    return true;
  } catch (error) {
    console.error('Error initializing from config:', error);
    return false;
  }
}

/**
 * Clear EQ state
 */
export function clearEqState(): void {
  debouncedUpload.cancel();
  lastConfig = null;
  extractedData = null;
  bands.set([]);
  filterNames.set([]);
  bandOrderNumbers.set([]);
  preampGain.set(0);
  uploadStatus.set({ state: 'idle' });
  // Reset solo session (don't restore — config is gone)
  soloSessionActive = false;
  soloSnapshot = null;
  soloActiveBandIndex.set(null);
  _testDspOverride = null;
}

/**
 * Trigger immediate upload (flush debounce)
 */
export function commitUpload(): void {
  debouncedUpload.flush();
}

// Actions (mutations with proper clamping/rounding + debounced upload)

export function setBandFreq(index: number, freq: number) {
  bands.update((b) => {
    const updated = [...b];
    updated[index] = { ...updated[index], freq: clampFreqHz(freq) };
    return updated;
  });
  debouncedUpload.call();
}

export function setBandGain(index: number, gain: number) {
  bands.update((b) => {
    const updated = [...b];
    updated[index] = { ...updated[index], gain: clampGainDb(gain) };
    return updated;
  });
  debouncedUpload.call();
}

export function setBandQ(index: number, q: number) {
  bands.update((b) => {
    const updated = [...b];
    updated[index] = { ...updated[index], q: clampQ(q) };
    return updated;
  });
  debouncedUpload.call();
}

export function setBandType(index: number, type: EqBand['type']) {
  bands.update((b) => {
    const updated = [...b];
    const currentBand = updated[index];
    
    // Preserve freq and q, but handle gain based on type
    const supportsGain = type === 'Peaking' || type === 'LowShelf' || type === 'HighShelf';
    
    updated[index] = {
      ...currentBand,
      type,
      gain: supportsGain ? currentBand.gain : 0,
    };
    
    return updated;
  });
  debouncedUpload.call();
}

export async function toggleBandEnabled(index: number): Promise<void> {
  const dspInstance = getDspInstance();
  if (!dspInstance || !lastConfig || !extractedData) {
    console.error('Cannot toggle band: no DSP instance or config');
    return;
  }

  // Get filter name for this band
  const filterName = extractedData.filterNames[index];
  if (!filterName) {
    console.error(`No filter name found for band index ${index}`);
    return;
  }

  // Get current enabled state
  const currentBands = get(bands);
  const isCurrentlyEnabled = currentBands[index]?.enabled ?? false;

  // Solo-mute interaction: muting the active soloed band ends the solo session
  // first, so the full pipeline is restored before the persistent mute is applied.
  // (Non-active bands are already non-interactive via solo-dimmed pointer-events:none.)
  if (soloSessionActive && isCurrentlyEnabled && index === get(soloActiveBandIndex)) {
    await endSoloEditSession();
    // lastConfig and extractedData are now the restored (pre-solo) state.
  }

  try {
    // Toggle by disabling/enabling everywhere in pipeline
    let updatedConfig: CamillaDSPConfig;
    
    if (isCurrentlyEnabled) {
      // Disable: remove from pipeline steps, add to overlay
      updatedConfig = disableFilterEverywhere(lastConfig, filterName);
    } else {
      // Enable: restore to pipeline steps, remove from overlay
      updatedConfig = enableFilterEverywhere(lastConfig, filterName);
    }

    // Update instance config
    dspInstance.config = updatedConfig as any;
    lastConfig = updatedConfig;

    // Re-extract bands to reflect new enabled state
    const extracted = extractEqBandsFromConfig(updatedConfig);
    extractedData = extracted;
    bands.set(extracted.bands);
    filterNames.set(extracted.filterNames);
    bandOrderNumbers.set(extracted.orderNumbers);

    // Trigger upload
    debouncedUpload.call();
  } catch (error) {
    console.error('Error toggling band enabled state:', error);
    uploadStatus.set({
      state: 'error',
      message: error instanceof Error ? error.message : 'Failed to toggle band',
    });
  }
}

// ─── Add band ──────────────────────────────────────────────────────────────

/** Preferred centre frequencies for a new band, in priority order. */
const ADD_BAND_SPREAD_HZ = [60, 200, 800, 3000, 8000, 14000];

/** Smallest existing filter name of the form EQ<n> that is unused. */
function nextFilterName(config: CamillaDSPConfig): string {
  const existing = new Set(Object.keys(config.filters ?? {}));
  let n = 1;
  while (existing.has(`EQ${n}`)) n += 1;
  return `EQ${n}`;
}

/** First spread frequency not already occupied (within 5% or 5 Hz). */
function nextFreeFrequency(currentBands: EqBand[]): number {
  const used = currentBands.map((b) => Math.round(b.freq));
  for (const candidate of ADD_BAND_SPREAD_HZ) {
    const tolerance = Math.max(5, candidate * 0.05);
    if (!used.some((f) => Math.abs(f - candidate) <= tolerance)) return candidate;
  }
  return 1000;
}

/**
 * Create a new neutral Peaking band and add it to the pipeline.
 *
 * `applyEqBandsToConfig` only updates filters that already exist, so the filter
 * definition and its Filter pipeline step must be created here first.
 *
 * Returns the new band's index, or null when there is nothing to edit.
 */
export function addBand(freq?: number): number | null {
  const dspInstance = getDspInstance();
  if (!dspInstance || !lastConfig || !extractedData) {
    console.error('Cannot add band: no DSP instance or config');
    return null;
  }

  try {
    const updatedConfig = JSON.parse(JSON.stringify(lastConfig)) as CamillaDSPConfig;
    const filterName = nextFilterName(updatedConfig);
    const centre = clampFreqHz(freq ?? nextFreeFrequency(get(bands)));

    updatedConfig.filters = updatedConfig.filters ?? {};
    (updatedConfig.filters as Record<string, unknown>)[filterName] = {
      type: 'Biquad',
      parameters: { type: 'Peaking', freq: centre, q: 1.0, gain: 0 },
    };

    updatedConfig.pipeline = [
      ...(updatedConfig.pipeline ?? []),
      { type: 'Filter', channels: [0, 1], names: [filterName] } as never,
    ];

    dspInstance.config = updatedConfig as never;
    lastConfig = updatedConfig;

    const extracted = extractEqBandsFromConfig(updatedConfig);
    extractedData = extracted;
    bands.set(extracted.bands);
    filterNames.set(extracted.filterNames);
    bandOrderNumbers.set(extracted.orderNumbers);

    debouncedUpload.call();

    const index = extracted.filterNames.indexOf(filterName);
    return index >= 0 ? index : extracted.bands.length - 1;
  } catch (error) {
    console.error('Error adding band:', error);
    uploadStatus.set({
      state: 'error',
      message: error instanceof Error ? error.message : 'Failed to add band',
    });
    return null;
  }
}

// ─── Remove band ───────────────────────────────────────────────────────────

/**
 * Delete the band at `index`: drop its filter definition and remove it from
 * every Filter pipeline step, deleting steps left with no names.
 *
 * Returns true when the band was removed and an upload queued.
 */
export function removeBand(index: number): boolean {
  const dspInstance = getDspInstance();
  if (!dspInstance || !lastConfig || !extractedData) {
    console.error('Cannot remove band: no DSP instance or config');
    return false;
  }

  const filterName = extractedData.filterNames[index];
  if (!filterName) {
    console.error(`No filter name found for band index ${index}`);
    return false;
  }

  try {
    const updatedConfig = JSON.parse(JSON.stringify(lastConfig)) as CamillaDSPConfig;

    // Drop the filter definition
    if (updatedConfig.filters) {
      delete (updatedConfig.filters as Record<string, unknown>)[filterName];
    }

    // Remove it from every Filter step; steps with no names left are dropped
    const steps = (updatedConfig.pipeline ?? []) as unknown as Array<Record<string, unknown>>;
    const kept: Array<Record<string, unknown>> = [];
    for (const step of steps) {
      const names = step.names as string[] | undefined;
      if (step.type === 'Filter' && Array.isArray(names) && names.includes(filterName)) {
        const remaining = names.filter((n) => n !== filterName);
        if (remaining.length === 0) continue; // whole step goes away
        kept.push({ ...step, names: remaining });
      } else {
        kept.push(step);
      }
    }
    updatedConfig.pipeline = kept as never;

    dspInstance.config = updatedConfig as never;
    lastConfig = updatedConfig;

    const extracted = extractEqBandsFromConfig(updatedConfig);
    extractedData = extracted;
    bands.set(extracted.bands);
    filterNames.set(extracted.filterNames);
    bandOrderNumbers.set(extracted.orderNumbers);

    if (get(selectedBandIndex) === index) {
      selectedBandIndex.set(null);
    }

    debouncedUpload.call();
    return true;
  } catch (error) {
    console.error('Error removing band:', error);
    uploadStatus.set({
      state: 'error',
      message: error instanceof Error ? error.message : 'Failed to remove band',
    });
    return false;
  }
}

// ─── Band lookup / block-scoped editing (used by the settings dialog) ──────

/** Index of the band backed by `filterName`, or -1. */
export function bandIndexForName(filterName: string): number {
  return get(filterNames).indexOf(filterName);
}

/** Set one parameter of the band backed by `filterName`. */
export function setBandParamByName(
  filterName: string,
  param: 'freq' | 'q' | 'gain',
  value: number
): void {
  const index = bandIndexForName(filterName);
  if (index < 0) return;
  if (param === 'freq') setBandFreq(index, value);
  else if (param === 'q') setBandQ(index, value);
  else setBandGain(index, value);
}

/** Remove the band backed by `filterName`. */
export function removeBandByName(filterName: string): boolean {
  const index = bandIndexForName(filterName);
  if (index < 0) return false;
  return removeBand(index);
}

/**
 * Append a new band of `biquadType` to the existing Filter step at `stepIndex`.
 *
 * `addBand` always creates a new pipeline step; the settings dialog adds to the
 * block the user is looking at, so the name is appended to that step instead.
 */
export function addBandToStep(stepIndex: number, biquadType = 'Peaking'): boolean {
  const dspInstance = getDspInstance();
  if (!dspInstance || !lastConfig || !extractedData) {
    console.error('Cannot add band: no DSP instance or config');
    return false;
  }

  try {
    const updatedConfig = JSON.parse(JSON.stringify(lastConfig)) as CamillaDSPConfig;
    const pipeline = (updatedConfig.pipeline ?? []) as unknown as Array<Record<string, unknown>>;
    const step = pipeline[stepIndex];
    if (!step || step.type !== 'Filter') {
      console.error(`Pipeline step ${stepIndex} is not a Filter step`);
      return false;
    }

    const filterName = nextFilterName(updatedConfig);
    const gainCapable = ['Peaking', 'Lowshelf', 'Highshelf', 'LowShelf', 'HighShelf']
      .includes(biquadType);

    updatedConfig.filters = updatedConfig.filters ?? {};
    (updatedConfig.filters as Record<string, unknown>)[filterName] = {
      type: 'Biquad',
      parameters: {
        type: biquadType,
        freq: nextFreeFrequency(get(bands)),
        q: 1.0,
        ...(gainCapable ? { gain: 0 } : {}),
      },
    };

    const names = (step.names as string[] | undefined) ?? [];
    step.names = [...names, filterName];
    updatedConfig.pipeline = pipeline as never;

    dspInstance.config = updatedConfig as never;
    lastConfig = updatedConfig;

    const extracted = extractEqBandsFromConfig(updatedConfig);
    extractedData = extracted;
    bands.set(extracted.bands);
    filterNames.set(extracted.filterNames);
    bandOrderNumbers.set(extracted.orderNumbers);
    debouncedUpload.call();
    return true;
  } catch (error) {
    console.error('Error adding band to step:', error);
    uploadStatus.set({
      state: 'error',
      message: error instanceof Error ? error.message : 'Failed to add band',
    });
    return false;
  }
}

// ─── Add band with no Filter block yet ─────────────────────────────────────

/**
 * Add a band when the pipeline has no Filter step at all.
 *
 * `addBandToStep` needs an existing step to append to, so a config that has only
 * (or no) mixers shows "No filter blocks in the pipeline" and cannot be edited
 * from the dialog at all. This creates the step, then delegates.
 *
 * Returns the index of the new step, or null on failure.
 */
export function addBandCreatingStep(biquadType = 'Peaking'): number | null {
  const dspInstance = getDspInstance();
  if (!dspInstance || !lastConfig) {
    console.error('Cannot add band: no DSP instance or config');
    return null;
  }

  try {
    const updatedConfig = JSON.parse(JSON.stringify(lastConfig)) as CamillaDSPConfig;
    const pipeline = (updatedConfig.pipeline ?? []) as unknown as Array<Record<string, unknown>>;

    pipeline.push({
      type: 'Filter',
      channels: [0, 1],
      names: [],
      description: null,
      bypassed: false,
    } as never);

    updatedConfig.pipeline = pipeline as never;

    // Commit the step first so addBandToStep sees it.
    dspInstance.config = updatedConfig as never;
    lastConfig = updatedConfig;

    const stepIndex = pipeline.length - 1;
    if (!addBandToStep(stepIndex, biquadType)) return null;
    return stepIndex;
  } catch (error) {
    console.error('Error creating filter step:', error);
    uploadStatus.set({
      state: 'error',
      message: error instanceof Error ? error.message : 'Failed to create filter step',
    });
    return null;
  }
}

/**
 * Add a Peaking band wherever it fits: append to the last Filter step, or
 * create one if the pipeline has none yet.
 *
 * Returns the index of the band, or null on failure.
 */
export function addPeakingBandAnywhere(): number | null {
  const dspInstance = getDspInstance();
  if (!dspInstance || !lastConfig) {
    console.error('Cannot add band: no DSP instance or config');
    return null;
  }

  const pipeline = (lastConfig.pipeline ?? []) as unknown as Array<Record<string, unknown>>;
  let lastFilterStep = -1;
  for (let i = pipeline.length - 1; i >= 0; i -= 1) {
    if (pipeline[i]?.type === 'Filter') {
      lastFilterStep = i;
      break;
    }
  }

  if (lastFilterStep === -1) {
    addBandCreatingStep('Peaking');
  } else {
    addBandToStep(lastFilterStep, 'Peaking');
  }

  // The new band is last in pipeline order.
  const names = get(filterNames);
  return names.length ? names.length - 1 : null;
}

// ─── MVP-31: Solo session state ────────────────────────────────────────────

let soloSessionActive = false;
/** Snapshot of pipeline names[] per Filter step, captured at session start. */
let soloSnapshot: { stepIndex: number; names: string[] }[] | null = null;

/**
 * The band index that is currently being soloed, or null when no session is
 * active.  UI components subscribe to this to dim non-active bands/tokens/curves.
 */
export const soloActiveBandIndex = writable<number | null>(null);

// Test-only DSP override (null in production)
let _testDspOverride: any = null;

/** Returns the DSP instance, honouring any test override. */
function _resolveDspInstance() {
  return (_testDspOverride ?? getDspInstance()) as { config: any; uploadConfig: () => Promise<boolean> } | null;
}

/**
 * Test helper: inject a mock DSP instance and reset EQ state so tests
 * start with a clean slate (no stale lastConfig from a previous test).
 * Must only be called from test code.
 */
export function _injectDspForTesting(dsp: any): void {
  debouncedUpload.cancel();
  lastConfig = null;
  extractedData = null;
  bands.set([]);
  filterNames.set([]);
  bandOrderNumbers.set([]);
  preampGain.set(0);
  uploadStatus.set({ state: 'idle' });
  soloSessionActive = false;
  soloSnapshot = null;
  soloActiveBandIndex.set(null);
  _testDspOverride = dsp;
}

/** Returns whether a solo-edit session is currently active. */
export function isSoloSessionActive(): boolean {
  return soloSessionActive;
}

/**
 * Start a solo-edit session: mute every band except `bandIndex`, upload the
 * temporary config directly (no debounce, no putLatestState), and set the
 * session-active flag.  A no-op when:
 *  - no config has been loaded (`lastConfig` / `extractedData` are null), or
 *  - no DSP instance is available, or
 *  - the upload to CamillaDSP fails.
 *
 * If a session is already active the existing one is ended first (band switch).
 */
export async function startSoloEditSession(bandIndex: number): Promise<void> {
  if (!lastConfig || !extractedData) return;
  const dspInstance = _resolveDspInstance();
  if (!dspInstance) return;

  // Band-switch: end the current session silently before starting a new one
  if (soloSessionActive) {
    await endSoloEditSession();
  }

  const activeName = extractedData.filterNames[bandIndex];
  if (!activeName) return; // invalid band index

  // Deep-clone the config so we can patch pipeline names[] directly.
  // This avoids writing to the disabled-filters localStorage overlay, which would
  // cause extractEqBandsFromConfig to include the muted bands in the band list.
  const updatedConfig = JSON.parse(JSON.stringify(lastConfig)) as CamillaDSPConfig;
  const pipeline = (updatedConfig.pipeline as any[] | undefined) ?? [];

  // Snapshot of each Filter step's original names[] so we can restore later
  const snapshot: { stepIndex: number; names: string[] }[] = [];
  let changed = false;

  for (let i = 0; i < pipeline.length; i++) {
    const step = pipeline[i];
    if (step.type !== 'Filter' || !Array.isArray(step.names)) continue;

    snapshot.push({ stepIndex: i, names: [...step.names] });

    // Keep only the active filter in this step's names[]
    const newNames: string[] = step.names.includes(activeName) ? [activeName] : [];
    if (newNames.length !== step.names.length) {
      step.names = newNames;
      changed = true;
    }
  }

  if (changed) {
    dspInstance.config = updatedConfig;
    const success = await dspInstance.uploadConfig();
    if (!success) return; // upload failed — do not activate session

    // Update lastConfig only — do NOT re-extract.
    // All bands remain in filterNames/bands/bandOrderNumbers so the UI stays
    // stable (positions, order numbers, colours unchanged).  The debouncedUpload
    // guard (soloSessionActive) will also skip re-extraction on subsequent edits.
    lastConfig = updatedConfig;
  }

  soloSnapshot = snapshot;
  soloSessionActive = true;
  soloActiveBandIndex.set(bandIndex); // signals UI to dim non-active bands
}

/**
 * End the current solo-edit session: restore all bands to their pre-session
 * enabled state, upload the restored config directly, and persist to the
 * server via putLatestState (recovery cache).  A no-op when no session is
 * active.
 */
export async function endSoloEditSession(): Promise<void> {
  if (!soloSessionActive) return;
  soloSessionActive = false;
  soloActiveBandIndex.set(null); // clear UI dimming immediately

  if (!soloSnapshot || !lastConfig) {
    soloSnapshot = null;
    return;
  }

  const dspInstance = _resolveDspInstance();
  if (!dspInstance) {
    soloSnapshot = null;
    return;
  }

  // Restore pipeline names[] from snapshot
  const updatedConfig = JSON.parse(JSON.stringify(lastConfig)) as CamillaDSPConfig;
  const pipeline = (updatedConfig.pipeline as any[] | undefined) ?? [];

  for (const snap of soloSnapshot) {
    if (pipeline[snap.stepIndex]) {
      pipeline[snap.stepIndex].names = snap.names;
    }
  }

  soloSnapshot = null;

  dspInstance.config = updatedConfig;
  await dspInstance.uploadConfig();
  lastConfig = updatedConfig;
  const extracted = extractEqBandsFromConfig(updatedConfig);
  extractedData = extracted;
  bands.set(extracted.bands);
  filterNames.set(extracted.filterNames);
  bandOrderNumbers.set(extracted.orderNumbers);

  // Persist the restored (real) config to the server as a recovery point
  try {
    await putLatestState(lastConfig);
  } catch {
    // Non-fatal
  }
}

/**
 * UI convenience wrappers — check the soloWhileEditing toggle before
 * calling the underlying session functions.
 */
export function startSoloSession(bandIndex: number, soloEnabled: boolean): void {
  if (!soloEnabled) return;
  void startSoloEditSession(bandIndex);
}

export function endSoloSession(): void {
  void endSoloEditSession();
}

export function selectBand(index: number | null) {
  selectedBandIndex.set(index);
}

export function setPreampGain(gain: number) {
  preampGain.set(clampGainDb(gain));
  debouncedUpload.call();
}

// Derived stores for curves (reactive to bands changes)
export const sumCurvePath = derived(bands, ($bands) => {
  return generateCurvePath($bands, {
    width: 1000,
    height: 400,
    numPoints: 256,
  });
});

export const perBandCurvePaths = derived(bands, ($bands) => {
  return $bands.map((band) =>
    generateBandCurvePath(band, {
      width: 1000,
      height: 400,
      numPoints: 128,
    })
  );
});
