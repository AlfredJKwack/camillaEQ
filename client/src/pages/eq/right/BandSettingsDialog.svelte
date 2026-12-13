<script lang="ts">
  /**
   * Filter settings dialog for the EQ page.
   *
   * Renders the Pipeline Editor's `FilterBlock` panel — block bypass, channels,
   * the "Add filter" dropdown, and each filter's FREQ / Q / GAIN / remove —
   * so the same UI is used to add a band and to edit an existing one.
   */
  import { get } from 'svelte/store';
  import { afterUpdate } from 'svelte';
  import FilterBlock from '../../../components/pipeline/FilterBlock.svelte';
  import { dspConfig, connectionState } from '../../../state/dspStore';
  import {
    bands,
    filterNames,
    bandIndexForName,
    addBandToStep,
    addBandCreatingStep,
    removeBandByName,
    setBandParamByName,
    toggleBandEnabled,
  } from '../../../state/eqStore';
  import {
    bandDialogOpen,
    bandDialogFocus,
    closeBandDialog,
  } from '../../../state/bandDialogStore';
  import { buildPipelineViewModel, type FilterBlockVm } from '../../../lib/pipelineViewModel';

  /** Only Filter blocks are editable here. */
  $: filterBlocks = ($dspConfig
    ? buildPipelineViewModel($dspConfig).filter((b): b is FilterBlockVm => b.kind === 'filter')
    : []);

  $: focusedFilterName = $bandDialogFocus;

  /** Create the first Filter step with a default Peaking band. */
  function handleCreateFirstFilter() {
    addBandCreatingStep('Peaking');
  }

  /**
   * Only the selected band's block is shown. Opened from a band's gear that is
   * the block containing it; opened from `+` (no selection) it is the last
   * block, which is where a new filter will land.
   */
  $: focusedOwner = focusedFilterName
    ? filterBlocks.find((b) => b.filters.some((f) => f.name === focusedFilterName)) ?? null
    : null;

  /**
   * Opened on a specific band that the config does not contain yet: the add has
   * been queued but the upload has not come back. Showing the "no block" panel
   * here caused a visible flash of the add control, so hold instead.
   */
  $: awaitingBlock = focusedFilterName !== null && focusedOwner === null;

  $: shownBlocks = (() => {
    if (focusedOwner) return [focusedOwner];
    if (awaitingBlock) return [];
    return filterBlocks.length ? [filterBlocks[filterBlocks.length - 1]] : [];
  })();

  $: focusedBlockId = focusedFilterName
    ? shownBlocks.find((b) => b.filters.some((f) => f.name === focusedFilterName))?.blockId ?? null
    : null;

  /**
   * Filters are expanded unless the user collapsed them. Tracked as a
   * `collapsed` set rather than an `expanded` one so it stays correct when the
   * block list arrives asynchronously after the dialog opens.
   */
  let collapsed = new Set<string>();
  $: expandedFilters = new Set(
    shownBlocks.flatMap((b) => b.filters.map((f) => f.name)).filter((n) => !collapsed.has(n))
  );

  function handleToggleFilterExpanded(e: CustomEvent<{ filterName: string }>) {
    const next = new Set(collapsed);
    if (next.has(e.detail.filterName)) next.delete(e.detail.filterName);
    else next.add(e.detail.filterName);
    collapsed = next;
  }

  function handleAddFilter(e: CustomEvent<{ blockId: string; biquadType: string }>) {
    const block = filterBlocks.find((b) => b.blockId === e.detail.blockId);
    if (!block) return;
    addBandToStep(block.stepIndex, e.detail.biquadType);
  }

  function handleRemoveFilter(e: CustomEvent<{ filterName: string }>) {
    removeBandByName(e.detail.filterName);
  }

  function handleUpdateFilterParam(
    e: CustomEvent<{ filterName: string; param: 'freq' | 'q' | 'gain'; value: number }>
  ) {
    setBandParamByName(e.detail.filterName, e.detail.param, e.detail.value);
  }

  function handleToggleFilter(e: CustomEvent<{ filterName: string }>) {
    const index = bandIndexForName(e.detail.filterName);
    if (index >= 0) toggleBandEnabled(index);
  }

  function handleBackdrop(event: MouseEvent) {
    if (event.target === event.currentTarget) closeBandDialog();
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') closeBandDialog();
  }

  let bodyEl: HTMLDivElement | null = null;

  /** Bring the focused block into view once the dialog has rendered it. */
  /**
   * Scroll to the band being edited, not the block header — otherwise the
   * dialog opens showing ADD FILTER while the FREQ/Q/GAIN row sits below the
   * fold.
   *
   * Runs in `afterUpdate`, because on open the config has not arrived yet and
   * the row does not exist during the reactive statement. The guard keeps it to
   * one scroll per focus, so it does not fight the user's own scrolling.
   */
  let scrolledFor: string | null = null;

  afterUpdate(() => {
    if (!$bandDialogOpen) {
      scrolledFor = null;
      return;
    }
    const key = focusedFilterName ?? focusedBlockId ?? null;
    if (!bodyEl || !key || scrolledFor === key) return;

    const row = focusedFilterName
      ? bodyEl.querySelector(`[data-filter-name="${focusedFilterName}"]`)
      : null;
    const target = row ?? (focusedBlockId
      ? bodyEl.querySelector(`[data-block-id="${focusedBlockId}"]`)
      : null);

    if (target) {
      (target as HTMLElement).scrollIntoView({ block: 'center' });
      scrolledFor = key;
    }
  });
</script>

<svelte:window on:keydown={handleKeydown} />

{#if $bandDialogOpen && $connectionState === 'connected'}
  <div
    class="band-dialog-backdrop"
    role="presentation"
    on:click={handleBackdrop}
    on:keydown={handleKeydown}
  >
    <div
      class="band-dialog"
      role="dialog"
      aria-modal="true"
      aria-label="Filter settings"
      data-focus-filter={focusedFilterName ?? ''}
      data-focus-block={focusedBlockId ?? ''}
      data-block-count={shownBlocks.length}
    >
      <header class="band-dialog-header">
        <h2>{focusedFilterName ? `Filter settings — ${focusedFilterName}` : 'Add filter'}</h2>
        <button type="button" class="close-btn" aria-label="Close" on:click={closeBandDialog}>×</button>
      </header>

      <div class="band-dialog-body" bind:this={bodyEl}>
        {#if awaitingBlock}
          <!-- brief gap between requesting the band and its config arriving -->
        {:else if shownBlocks.length === 0}
          <div class="first-filter">
            <p class="empty">This config has no filter block yet.</p>
            <button class="add-btn" type="button" on:click={handleCreateFirstFilter}>
              + Add filter
            </button>
          </div>
        {:else}
          {#each shownBlocks as block (block.blockId)}
            <div class="block-wrap" class:focused={focusedBlockId === block.blockId} data-block-id={block.blockId}>
              <FilterBlock
                {block}
                expanded={true}
                {expandedFilters}
                availableChannels={[0, 1]}
                on:toggleFilterExpanded={handleToggleFilterExpanded}
                on:addFilter={handleAddFilter}
                on:removeFilter={handleRemoveFilter}
                on:updateFilterParam={handleUpdateFilterParam}
                on:enableFilter={handleToggleFilter}
                on:disableFilter={handleToggleFilter}
              />
            </div>
          {/each}
        {/if}
      </div>

      <footer class="band-dialog-footer">
        <span class="hint">Editing applies immediately and is saved automatically.</span>
        <button type="button" class="done-btn" on:click={closeBandDialog}>Done</button>
      </footer>
    </div>
  </div>
{/if}

<style>
  .band-dialog-backdrop {
    position: fixed;
    inset: 0;
    z-index: 1000;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(0, 0, 0, 0.55);
    padding: 1.5rem;
  }

  .band-dialog {
    display: flex;
    flex-direction: column;
    width: min(760px, 100%);
    max-height: 85vh;
    background: var(--card, #1e1e1e);
    color: var(--foreground, inherit);
    border: 1px solid var(--border, rgba(128, 128, 128, 0.4));
    border-radius: 10px;
    box-shadow: 0 12px 40px rgba(0, 0, 0, 0.5);
    overflow: hidden;
  }

  .band-dialog-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.85rem 1rem;
    border-bottom: 1px solid var(--border, rgba(128, 128, 128, 0.3));
  }

  .band-dialog-header h2 {
    margin: 0;
    font-size: 1rem;
    font-weight: 600;
  }

  .close-btn {
    background: transparent;
    border: none;
    color: var(--foreground, inherit);
    font-size: 1.35rem;
    line-height: 1;
    cursor: pointer;
    opacity: 0.6;
  }

  .close-btn:hover {
    opacity: 1;
  }

  .band-dialog-body {
    overflow-y: auto;
    padding: 0.75rem 1rem 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .block-wrap {
    border-radius: 8px;
  }

  .block-wrap.focused {
    outline: 2px solid var(--accent, #5b9dd9);
    outline-offset: 2px;
  }

  .empty {
    margin: 0;
    opacity: 0.7;
  }

  .first-filter {
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
  }

  .add-btn {
    align-self: flex-start;
    padding: 5px 12px;
    border-radius: 6px;
    border: 1px solid var(--border, rgba(128, 128, 128, 0.5));
    background: transparent;
    color: var(--foreground, inherit);
    font-size: 0.8rem;
    cursor: pointer;
  }

  .add-btn:hover {
    border-color: var(--accent, #5b9dd9);
    color: var(--accent, #5b9dd9);
  }

  .band-dialog-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: 0.75rem 1rem;
    border-top: 1px solid var(--border, rgba(128, 128, 128, 0.3));
  }

  .hint {
    font-size: 0.78rem;
    opacity: 0.6;
  }

  .done-btn {
    padding: 0.4rem 1rem;
    border-radius: 6px;
    border: 1px solid var(--border, rgba(128, 128, 128, 0.5));
    background: transparent;
    color: var(--fg, inherit);
    cursor: pointer;
  }

  .done-btn:hover {
    border-color: var(--accent, #5b9dd9);
  }
</style>
