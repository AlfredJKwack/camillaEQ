<script lang="ts">
  import type { EqBand } from '../../../dsp/filterResponse';
  import MasterBandColumn from './MasterBandColumn.svelte';
  import EqBandColumn from './EqBandColumn.svelte';
  import { get } from 'svelte/store';
  import {
    addBand,
    filterNames as filterNamesStore,
  } from '../../../state/eqStore';
  import { openBandDialog } from '../../../state/bandDialogStore';
  
  export let bands: EqBand[];
  export let filterNames: string[];
  export let bandOrderNumbers: (number | null)[];
  export let selectedBandIndex: number | null;
  export let preampGain: number;

  /**
   * Add a NEW band in its own filter block, then open the edit dialog on it so
   * it can be tuned immediately.
   *
   * Adding further filters to an already-open block is the dialog's own
   * "+ Add" — `+` here always starts a fresh block.
   */
  function handleAddBand() {
    const index = addBand();
    if (index === null || index < 0) return;
    const name = get(filterNamesStore)[index];
    if (name) openBandDialog(name);
  }
</script>

<div class="eq-right">
  <div class="band-grid">
    <!-- Master/Preamp Band Column -->
    <MasterBandColumn {preampGain} />

    <!-- Band columns -->
    {#each bands as band, i}
      <EqBandColumn
        {band}
        bandIndex={i}
        orderNumber={bandOrderNumbers[i] ?? (i + 1)}
        filterName={filterNames[i]}
        selected={selectedBandIndex === i}
      />
    {/each}

    <!-- Add band: opens the filter settings dialog -->
    <div class="add-band-column">
      <button
        class="add-band-btn"
        type="button"
        title="Add a Peaking band"
        aria-label="Add filter"
        on:click={handleAddBand}
      >
        +
      </button>
    </div>
  </div>
</div>

<style>
  /* Right side: participates in parent's 3 rows via subgrid */
  .eq-right {
    display: grid;
    grid-template-rows: subgrid;
    grid-row: 1 / span 3;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
  }

  .band-grid {
    display: grid;
    grid-auto-flow: column;
    grid-template-rows: subgrid;
    grid-row: 1 / span 3;
    gap: 0.375rem;
    height: 100%;
    width: 100%;
    min-height: 0;
    overflow-x: auto;
    overflow-y: hidden;
  }

  /* Add-band column: sits after the last band, spans all three subgrid rows */
  .add-band-column {
    grid-row: 1 / span 3;
    display: flex;
    align-items: center;
    justify-content: center;
    min-width: 2.25rem;
    padding-left: 0.25rem;
    border-left: 1px dashed var(--border, rgba(128, 128, 128, 0.35));
  }

  .add-band-btn {
    width: 2rem;
    height: 2rem;
    border-radius: 50%;
    border: 1px dashed var(--border, rgba(128, 128, 128, 0.55));
    background: transparent;
    color: var(--foreground, inherit);
    font-size: 1.25rem;
    line-height: 1;
    cursor: pointer;
    opacity: 0.65;
    transition: opacity 120ms ease, transform 120ms ease;
  }

  .add-band-btn:hover,
  .add-band-btn:focus-visible {
    opacity: 1;
    transform: scale(1.08);
    outline: none;
    border-style: solid;
  }
</style>
