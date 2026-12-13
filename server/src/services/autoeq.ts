/**
 * AutoEQ catalogue access.
 *
 * Fetches the static results index from the AutoEq repository on demand and
 * converts a single device's ParametricEQ.txt into a camillaEQ preset.
 *
 * Deliberately does NOT clone the repo or bulk-download presets: only the index
 * (~486 KB) and whichever device the user picks (~2 KB) are fetched.
 */

import type { PipelineConfig } from './configsLibrary.js';

const INDEX_URL =
  'https://raw.githubusercontent.com/jaakkopasanen/AutoEq/master/results/README.md';
const FILE_BASE =
  'https://raw.githubusercontent.com/jaakkopasanen/AutoEq/master/results';

/** How long the parsed index stays warm, in milliseconds. */
const INDEX_TTL_MS = 12 * 60 * 60 * 1000;

export interface AutoEqEntry {
  /** Display name, e.g. "Sennheiser HD 800 S". */
  label: string;
  /** Path under results/, e.g. "oratory1990/over-ear/Sennheiser%20HD%20800%20S". */
  path: string;
  /** Measurement source, e.g. "oratory1990". */
  source: string;
  /** Rig/mounting folder, e.g. "over-ear". */
  rig: string;
}

interface IndexCache {
  entries: AutoEqEntry[];
  fetchedAt: number;
}

let cache: IndexCache | null = null;
let inFlight: Promise<AutoEqEntry[]> | null = null;

/** One index line looks like: `- [Name](./source/rig/Name)`. */
function parseIndexLine(line: string): AutoEqEntry | null {
  const match = line.match(/^-\s*\[(?<label>[^\]]+)\]\(\.\/(?<path>[^)]+)\)/);
  if (!match?.groups) return null;

  const { label, path } = match.groups;
  const parts = path.split('/');
  if (parts.length < 2) return null;

  return {
    label: label.trim(),
    path,
    source: decodeURIComponent(parts[0]),
    rig: decodeURIComponent(parts[1]),
  };
}

/** Fetch and parse the results index, reusing the cache when warm. */
export async function loadIndex(force = false): Promise<AutoEqEntry[]> {
  if (!force && cache && Date.now() - cache.fetchedAt < INDEX_TTL_MS) {
    return cache.entries;
  }
  if (inFlight) return inFlight;

  inFlight = (async () => {
    const response = await fetch(INDEX_URL);
    if (!response.ok) {
      throw new Error(`AutoEQ index fetch failed: ${response.status}`);
    }
    const text = await response.text();
    const entries = text
      .split('\n')
      .map(parseIndexLine)
      .filter((e): e is AutoEqEntry => e !== null);

    cache = { entries, fetchedAt: Date.now() };
    return entries;
  })();

  try {
    return await inFlight;
  } finally {
    inFlight = null;
  }
}

/** Search the index. Empty query returns the start of the list. */
export async function search(query: string, limit = 50): Promise<{
  total: number;
  results: AutoEqEntry[];
}> {
  const entries = await loadIndex();
  const q = query.trim().toLowerCase();

  const matches = q
    ? entries.filter((e) => e.label.toLowerCase().includes(q))
    : entries;

  return { total: matches.length, results: matches.slice(0, limit) };
}

/** camillaDSP biquad type for an AutoEQ filter keyword. */
function biquadType(keyword: string): string | null {
  switch (keyword.toUpperCase()) {
    case 'PK':
    case 'PEAKING':
      return 'Peaking';
    case 'LSC':
    case 'LS':
      return 'Lowshelf';
    case 'HSC':
    case 'HS':
      return 'Highshelf';
    case 'LP':
    case 'LPF':
      return 'Lowpass';
    case 'HP':
    case 'HPF':
      return 'Highpass';
    default:
      return null;
  }
}

interface ParsedFilter {
  type: string;
  freq: number;
  gain: number;
  q: number;
}

export interface ParsedParametricEq {
  preamp: number;
  filters: ParsedFilter[];
}

/**
 * Parse AutoEQ's ParametricEQ.txt.
 *
 * Format:
 *   Preamp: -6.2 dB
 *   Filter 1: ON LSC Fc 105 Hz Gain 6.6 dB Q 0.70
 *   Filter 2: ON PK Fc 142 Hz Gain -2.3 dB Q 0.30
 *
 * Filters marked OFF are skipped. Unknown filter keywords are ignored rather
 * than aborting, so one odd line cannot fail the whole preset.
 */
export function parseParametricEq(text: string): ParsedParametricEq {
  let preamp = 0;
  const filters: ParsedFilter[] = [];

  const preampMatch = text.match(/^\s*Preamp:\s*([-+]?\d+(?:\.\d+)?)\s*dB/im);
  if (preampMatch) preamp = Number.parseFloat(preampMatch[1]);

  const lineRe = /^\s*Filter\s+\d+:\s*(ON|OFF)\s+([A-Z]+)\s+(.*)$/gim;
  let m: RegExpExecArray | null;
  while ((m = lineRe.exec(text)) !== null) {
    const [, state, keyword, rest] = m;
    if (state.toUpperCase() !== 'ON') continue;

    const type = biquadType(keyword);
    if (!type) continue;

    const fc = rest.match(/Fc\s+([\d.]+)\s*Hz/i);
    const gain = rest.match(/Gain\s+([-+]?[\d.]+)\s*dB/i);
    const q = rest.match(/Q\s+([\d.]+)/i);
    if (!fc) continue;

    filters.push({
      type,
      freq: Number.parseFloat(fc[1]),
      gain: gain ? Number.parseFloat(gain[1]) : 0,
      q: q ? Number.parseFloat(q[1]) : 0.707,
    });
  }

  return { preamp, filters };
}

/** Fetch one device's ParametricEQ.txt. */
async function fetchParametricEq(entry: AutoEqEntry): Promise<string> {
  // "<path>/<DeviceName> ParametricEQ.txt" — the file repeats the device name
  // inside the device's own folder.
  const fileUrl = `${FILE_BASE}/${entry.path}/${encodeURIComponent(entry.label)}%20ParametricEQ.txt`;
  const response = await fetch(fileUrl);
  if (!response.ok) {
    throw new Error(`No parametric EQ for "${entry.label}" (HTTP ${response.status})`);
  }
  return await response.text();
}

/**
 * Build a camillaEQ preset for one AutoEQ device.
 *
 * Emits both the legacy `filterArray` and the extended `filters`/`pipeline`
 * form, so it loads without going through the per-channel legacy path.
 */
export async function buildPreset(entry: AutoEqEntry): Promise<PipelineConfig> {
  const text = await fetchParametricEq(entry);
  const { preamp, filters } = parseParametricEq(text);

  if (filters.length === 0) {
    throw new Error(`"${entry.label}" has no usable filters in its AutoEQ file`);
  }

  const filterDefs: Record<string, any> = {};
  const names: string[] = [];
  const filterArray: Array<Record<string, any>> = [];

  filters.forEach((f, i) => {
    const name = `EQ${i + 1}`;
    names.push(name);
    const params: Record<string, any> = { type: f.type, freq: f.freq, q: f.q };
    if (['Peaking', 'Lowshelf', 'Highshelf'].includes(f.type)) params.gain = f.gain;

    filterDefs[name] = { type: 'Biquad', description: null, parameters: params };
    filterArray.push({ [name]: { type: f.type, freq: f.freq, q: f.q, gain: f.gain } });
  });

  const mixers: Record<string, any> = {};
  const pipeline: Array<Record<string, any>> = [];

  if (preamp !== 0) {
    mixers.preamp = {
      description: null,
      channels: { in: 2, out: 2 },
      mapping: [0, 1].map((ch) => ({
        dest: ch,
        sources: [{ channel: ch, gain: preamp, inverted: false, mute: false, scale: 'dB' }],
        mute: false,
      })),
    };
    pipeline.push({ type: 'Mixer', name: 'preamp', description: null, bypassed: null });
    filterArray.push({ Preamp: { gain: preamp } });
  }

  pipeline.push({
    type: 'Filter',
    channels: [0, 1],
    names,
    description: null,
    bypassed: false,
  });

  return {
    configName: `${entry.label} (AutoEQ)`,
    description: `AutoEQ · ${entry.source} · ${entry.rig}`,
    source: 'autoeq' as const,
    filterArray,
    filters: filterDefs,
    mixers,
    pipeline,
  } as PipelineConfig;
}

/** Filesystem-safe preset id for an AutoEQ entry. */
export function presetId(entry: AutoEqEntry): string {
  return `autoeq--${entry.label}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
