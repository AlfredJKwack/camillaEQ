/**
 * Mapping layer between pipeline-config format (MVP-9 on-disk format)
 * and CamillaDSP config JSON format.
 * 
 * Pipeline-config is a simplified format focused on EQ filters.
 * CamillaDSP config is the full DSP configuration with pipeline, devices, filters, etc.
 */

import type { CamillaDSPConfig } from './camillaDSP';

/**
 * Pipeline config format (canonical on-disk format for MVP-9+)
 * 
 * Basic format (EQ-only, legacy):
 * - configName, accessKey, filterArray
 * 
 * Extended format (full pipeline):
 * - configName, accessKey, filterArray (can be empty)
 * - filters, mixers, processors, pipeline (optional)
 * - title, description (optional)
 * 
 * Note: devices are never stored (always from templateConfig or defaults)
 */
export interface PipelineConfig {
  configName: string;
  accessKey?: string;
  filterArray: Array<Record<string, any>>;
  
  // Extended format for full pipeline support
  title?: string;
  description?: string;
  filters?: Record<string, any>;
  mixers?: Record<string, any>;
  processors?: Record<string, any>;
  pipeline?: any[];
}

/**
 * Convert pipeline-config to full CamillaDSP config
 * 
 * Extended format (if pipeline/filters/mixers/processors are present):
 * - Uses those sections directly from pipelineConfig
 * - Devices always come from templateConfig (never stored on disk)
 * 
 * Legacy format (if only filterArray is present):
 * - Converts filterArray to filters/pipeline as before
 */
export function pipelineConfigToCamillaDSP(
  pipelineConfig: PipelineConfig,
  templateConfig?: CamillaDSPConfig
): CamillaDSPConfig {
  // Start with template or minimal config (devices always from template)
  const baseConfig: CamillaDSPConfig = templateConfig || {
    devices: {
      samplerate: 48000,
      chunksize: 1024,
      queuelimit: 1,
      capture: {
        type: 'Alsa',
        channels: 2,
        device: 'hw:0',
        format: 'S32LE',
      },
      playback: {
        type: 'Alsa',
        channels: 2,
        device: 'hw:1',
        format: 'S32LE',
      },
    },
    filters: {},
    mixers: {},
    pipeline: [],
  };

  // Check if this is extended format (has pipeline section)
  if (pipelineConfig.pipeline && pipelineConfig.pipeline.length > 0) {
    // Extended format: use pipeline/filters/mixers/processors directly
    const config: CamillaDSPConfig = {
      ...baseConfig,
      filters: pipelineConfig.filters || {},
      mixers: pipelineConfig.mixers || {},
      pipeline: pipelineConfig.pipeline || [],
    };

    // Add processors if present (CamillaDSP v3+)
    if (pipelineConfig.processors) {
      (config as any).processors = pipelineConfig.processors;
    }

    // Add title/description if present
    if (pipelineConfig.title) {
      (config as any).title = pipelineConfig.title;
    }
    if (pipelineConfig.description) {
      (config as any).description = pipelineConfig.description;
    }

    return config;
  }

  // Legacy format: convert filterArray to filters + pipeline
  const filters: Record<string, any> = {};
  const filterNames: string[] = [];
  let preampGain = 0;

  for (const item of pipelineConfig.filterArray) {
    const [key, value] = Object.entries(item)[0];

    if (key === 'Preamp') {
      // Extract preamp gain
      preampGain = value.gain || 0;
    } else if (key === 'Volume') {
      // Volume is handled separately via SetVolume API, skip in config
      continue;
    } else {
      // Regular filter (Filter01, Filter02, etc.)
      // Convert to CamillaDSP Biquad filter format
      const filterDef: any = {
        type: 'Biquad',
        parameters: {
          type: value.type,
          freq: value.freq,
          q: value.q,
        },
      };

      // Add gain if applicable (Peaking, HighShelf, LowShelf)
      if ('gain' in value) {
        filterDef.parameters.gain = value.gain;
      }

      filters[key] = filterDef;
      filterNames.push(key);
    }
  }

  // Build pipeline: one Filter step covering both channels.
  //
  // This used to emit a step per channel ([0] then [1]), which made a saved
  // preset come back with the EQ duplicated per channel. A single step with
  // channels [0, 1] is what camillaEQ itself writes and what
  // extractEqBandsFromConfig() expects.
  const pipelineSteps: any[] = filterNames.length
    ? [
        {
          type: 'Filter',
          channels: [0, 1],
          names: filterNames,
        },
      ]
    : [];

  // Build final config
  const config: CamillaDSPConfig = {
    ...baseConfig,
    filters,
    pipeline: pipelineSteps,
  };

  // Add preamp as mixer if non-zero
  if (preampGain !== 0) {
    config.mixers = {
      preamp: {
        channels: {
          in: 2,
          out: 2,
        },
        mapping: [
          { 
            dest: 0, 
            sources: [{ channel: 0, gain: preampGain, inverted: false, mute: false, scale: 'dB' }],
            mute: false,
          },
          { 
            dest: 1, 
            sources: [{ channel: 1, gain: preampGain, inverted: false, mute: false, scale: 'dB' }],
            mute: false,
          },
        ],
      },
    };

    // Insert preamp at start of pipeline
    config.pipeline = [
      { type: 'Mixer', name: 'preamp' },
      ...pipelineSteps,
    ];
  }

  return config;
}

/**
 * Convert CamillaDSP config to pipeline-config format
 * 
 * Extracts:
 * - The full pipeline (steps, channels, filter order) as the extended format
 * - All filter definitions, not just Biquads
 * - Mixers and processors
 * - `filterArray` as well, for older readers of this format
 */
export function camillaDSPToPipelineConfig(
  config: CamillaDSPConfig,
  configName: string = 'Untitled'
): PipelineConfig {
  const filterArray: Array<Record<string, any>> = [];

  // Extract preamp from mixers
  let preampGain = 0;
  if (config.mixers && config.mixers.preamp) {
    const preampMixer = config.mixers.preamp;
    if (preampMixer.mapping && preampMixer.mapping[0]?.sources?.[0]) {
      preampGain = preampMixer.mapping[0].sources[0].gain || 0;
    }
  }

  // Extract filters (Biquad only, skip duplicates for channel 1)
  const processedFilters = new Set<string>();

  if (config.filters) {
    for (const [filterName, filterDef] of Object.entries(config.filters)) {
      if (filterDef.type === 'Biquad' && !processedFilters.has(filterName)) {
        processedFilters.add(filterName);

        const params = filterDef.parameters;
        const filterObj: any = {
          type: params.type,
          freq: params.freq,
          q: params.q,
        };

        // Add gain if present
        if ('gain' in params) {
          filterObj.gain = params.gain;
        }

        filterArray.push({
          [filterName]: filterObj,
        });
      }
    }
  }

  // Add preamp if non-zero
  if (preampGain !== 0) {
    filterArray.push({
      Preamp: {
        gain: preampGain,
      },
    });
  }

  // Add volume placeholder
  filterArray.push({
    Volume: {
      type: 'Volume',
      parameters: {},
    },
  });

  return {
    configName,
    filterArray,
    // Extended format: carries the real pipeline so loading does not have to
    // guess. Without these, `pipelineConfigToCamillaDSP` falls back to the
    // legacy branch and emits one Filter step per channel, duplicating the EQ.
    ...(config.title ? { title: config.title } : {}),
    ...(config.description ? { description: config.description } : {}),
    ...(config.filters ? { filters: JSON.parse(JSON.stringify(config.filters)) } : {}),
    ...(config.mixers ? { mixers: JSON.parse(JSON.stringify(config.mixers)) } : {}),
    ...((config as any).processors
      ? { processors: JSON.parse(JSON.stringify((config as any).processors)) }
      : {}),
    ...(config.pipeline ? { pipeline: JSON.parse(JSON.stringify(config.pipeline)) } : {}),
  };
}
