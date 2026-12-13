<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { connectionState, dspConfig, getDspInstance } from '../state/dspStore';
  import {
    bands,
    filterNames,
    bandOrderNumbers,
    selectedBandIndex,
    preampGain,
    initializeFromConfig,
  } from '../state/eqStore';
  import { initializeVizOptions, setupVizOptionsPersistence } from './eq/vizOptions/vizOptionsStore';
  import EqLeftPanel from './eq/left/EqLeftPanel.svelte';
  import EqRightPanel from './eq/right/EqRightPanel.svelte';
  import BandSettingsDialog from './eq/right/BandSettingsDialog.svelte';
  import EqOverlays from './eq/EqOverlays.svelte';
  import { loadedPreset, presetDirty, presetLabel } from '../state/presetStore';

  // Track initialization state
  let eqInitialized = false;
  
  // Initialize viz options from localStorage and setup persistence
  let cleanupVizPersistence: (() => void) | null = null;
  
  onMount(() => {
    initializeVizOptions();
    cleanupVizPersistence = setupVizOptionsPersistence();
  });
  
  onDestroy(() => {
    if (cleanupVizPersistence) {
      cleanupVizPersistence();
    }
  });
  
  // Reactive: Initialize EQ when connection becomes available
  // This handles both immediate connection and delayed auto-reconnect
  $: {
    const dsp = getDspInstance();
    const config = $dspConfig;
    
    if (!eqInitialized && dsp && dsp.connected && config && $connectionState === 'connected') {
      // Initialize EQ store from config
      eqInitialized = initializeFromConfig(config);
      
      if (eqInitialized) {
        console.log('EQ store initialized from global DSP config');
      } else {
        console.warn('Failed to initialize EQ store from config');
      }
    }
  }
</script>

<div class="eq-page">
  <!-- Loaded preset identity -->
  <div class="eq-preset-bar" class:modified={$presetDirty}>
    {#if $loadedPreset}
      <span class="preset-name" title={$loadedPreset.name}>{$presetLabel}</span>
      {#if $presetDirty}
        <span class="preset-badge" title="The loaded preset has been changed">modified</span>
      {/if}
    {:else}
      <span class="preset-name empty">No preset loaded</span>
    {/if}
  </div>

  <div class="eq-layout">
  <!-- Left: EQ Plot Area -->
  <EqLeftPanel />

  <!-- Right: Band Columns (Scrollable) -->
  <EqRightPanel
    bands={$bands}
    filterNames={$filterNames}
    bandOrderNumbers={$bandOrderNumbers}
    selectedBandIndex={$selectedBandIndex}
    preampGain={$preampGain}
  />
  
  <!-- Overlays: Tooltips, Popovers, Pickers -->
  <EqOverlays />

  <!-- Filter settings dialog: add and edit bands -->
  <BandSettingsDialog />
  </div>
</div>

<style>
  .eq-page {
    display: flex;
    flex-direction: column;
    height: 100vh;
    min-height: 0;
    box-sizing: border-box;
  }

  /* Loaded preset strip — sits above the plot, aligned with its left edge */
  .eq-preset-bar {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 1rem 2px;
    font-size: 13px;
    flex-shrink: 0;
    min-width: 0;
  }

  .preset-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    opacity: 0.85;
  }

  .preset-name.empty {
    opacity: 0.4;
  }

  .preset-badge {
    flex: 0 0 auto;
    padding: 1px 7px;
    border-radius: 999px;
    font-size: 11px;
    letter-spacing: 0.02em;
    background: rgba(235, 203, 139, 0.16);
    color: #ebcb8b;
    border: 1px solid rgba(235, 203, 139, 0.35);
  }

  .eq-preset-bar.modified .preset-name {
    opacity: 1;
  }

  /* MVP-11: CSS Subgrid Layout */
  .eq-layout {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, clamp(240px, 32vw, 520px));
    grid-template-rows: auto 1fr auto;
    flex: 1 1 auto;
    padding: 1rem;
    gap: 1rem;
    box-sizing: border-box;
    min-height: 0;
  }
</style>
