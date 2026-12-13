<script lang="ts">
  import { onMount } from 'svelte';
  import { getDspInstance, dspConfig, updateConfig } from '../state/dspStore';
  import { pipelineConfigToCamillaDSP, camillaDSPToPipelineConfig, type PipelineConfig } from '../lib/pipelineConfigMapping';
  import { initializeFromConfig } from '../state/eqStore';
  import { listConfigs, getConfig, putConfig, renameConfig, deleteConfig, exportConfigs, importConfigs, searchAutoEq, addAutoEqPreset, type ConfigMetadata, type AutoEqEntry } from '../lib/api';
  import { clearDisabledFilters } from '../lib/disabledFiltersOverlay';
  import { router } from '../lib/router';
  import { setLoadedPreset } from '../state/presetStore';

  let configs: ConfigMetadata[] = [];
  let loading = false;
  let error: string | null = null;
  let selectedConfigId: string | null = null;
  let showSaveDialog = false;
  let newConfigName = '';
  let saveError: string | null = null;
  let showRenameDialog = false;
  let renameTargetId: string | null = null;
  let renameName = '';
  let renameError: string | null = null;
  let importInputEl: HTMLInputElement;
  let notice: string | null = null;
  let searchQuery = '';
  let searchInputElement: HTMLInputElement;
  let highlightedIndex = 0;
  let renderCount = 200;
  let rafId: number | null = null;
  let sourceFilter: 'all' | 'user' | 'autoeq' = 'all';

  // ----- AutoEQ catalogue browser -----
  let showAutoEqPanel = false;
  let aeqQuery = '';
  let aeqResults: AutoEqEntry[] = [];
  let aeqTotal = 0;
  let aeqSearching = false;
  let aeqAdding: string | null = null;
  let aeqError: string | null = null;
  let aeqTimer: ReturnType<typeof setTimeout> | null = null;
  /** Rig filters so one does not have to scroll the whole catalogue. */
  let aeqForm: 'all' | 'over-ear' | 'in-ear' = 'all';

  const BATCH_SIZE = 200;
  const INITIAL_RENDER = 200;

  // Filter configs by source (AutoEQ toggle) then by search query
  $: filteredConfigs = configs
    .filter((config) => sourceFilter === 'all' || (config.source ?? 'user') === sourceFilter)
    .filter((config) =>
      config.configName.toLowerCase().includes(searchQuery.toLowerCase())
    );

  // Count AutoEQ presets
  $: autoEqCount = configs.filter((c) => c.source === 'autoeq').length;

  // Reset highlight and rendering when filtered list changes
  $: if (filteredConfigs.length > 0) {
    highlightedIndex = Math.min(highlightedIndex, filteredConfigs.length - 1);
    scheduleProgressiveRender(filteredConfigs);
  }

  // Ensure highlighted item is rendered (for keyboard navigation)
  $: if (highlightedIndex >= renderCount && renderCount < filteredConfigs.length) {
    // User navigated beyond rendered items, expand render count
    renderCount = Math.min(highlightedIndex + BATCH_SIZE, filteredConfigs.length);
  }

  // Progressive rendering: batch render items to avoid blocking main thread
  function scheduleProgressiveRender(items: ConfigMetadata[]) {
    // Cancel any pending render
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }

    // Reset to initial batch
    renderCount = Math.min(INITIAL_RENDER, items.length);

    // Schedule progressive loading of remaining items
    if (renderCount < items.length) {
      scheduleNextBatch(items);
    }
  }

  function scheduleNextBatch(items: ConfigMetadata[]) {
    rafId = requestAnimationFrame(() => {
      if (renderCount < items.length) {
        renderCount = Math.min(renderCount + BATCH_SIZE, items.length);
        // Continue scheduling until all items are rendered
        if (renderCount < items.length) {
          scheduleNextBatch(items);
        } else {
          rafId = null;
        }
      } else {
        rafId = null;
      }
    });
  }

  // Load configs list on mount
  onMount(() => {
    loadConfigsList();
    
    // Global keyboard handler for '/' to focus search
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === '/' && document.activeElement !== searchInputElement) {
        e.preventDefault();
        searchInputElement?.focus();
      }
    };
    
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  });


  async function loadConfigsList() {
    loading = true;
    error = null;
    try {
      configs = await listConfigs();
    } catch (err) {
      error = err instanceof Error ? err.message : 'Failed to load configs';
      console.error('Error loading configs:', err);
    } finally {
      loading = false;
    }
  }

  async function loadConfig(id: string) {
    loading = true;
    error = null;
    try {
      // Fetch pipeline-config from server using API module
      const pipelineConfig: PipelineConfig = await getConfig(id) as any;

      // Get DSP instance
      const dsp = getDspInstance();
      if (!dsp || !dsp.connected) {
        throw new Error('Not connected to CamillaDSP');
      }

      // Convert pipeline-config to CamillaDSP config (full replacement)
      const camillaConfig = pipelineConfigToCamillaDSP(pipelineConfig, dsp.config || undefined) as any;

      // Upload to CamillaDSP
      dsp.config = camillaConfig;
      const success = await dsp.uploadConfig();

      if (!success) {
        throw new Error('Failed to upload config to CamillaDSP');
      }

      // Get confirmed config from DSP (post-download)
      const confirmedConfig = dsp.config! as any;

      // Clear disabled filters overlay (preset loads overwrite entire state)
      clearDisabledFilters();
      
      // Update global dspStore with confirmed config
      updateConfig(confirmedConfig);
      
      // Initialize EqStore immediately with confirmed config
      initializeFromConfig(confirmedConfig);

      // Record which preset is live so the EQ page can name it and detect edits.
      setLoadedPreset(id, pipelineConfig.configName);

      selectedConfigId = id;
      console.log(`Loaded config: ${pipelineConfig.configName}`);

      // Jump to the Parametric EQ page so the loaded curve is immediately visible.
      // Done after initializeFromConfig so the EQ view mounts with fresh state.
      router.navigate('/eq');
    } catch (err) {
      error = err instanceof Error ? err.message : 'Failed to load config';
      console.error('Error loading config:', err);
    } finally {
      loading = false;
    }
  }

  function openSaveDialog() {
    showSaveDialog = true;
    newConfigName = '';
    saveError = null;
  }

  /** Turn a preset name into a safe download filename. */
  function presetFileName(name: string): string {
    const slug = name
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return `camillaeq-preset-${slug || 'preset'}.json`;
  }

  /** Save one blob as a file download. */
  function downloadJson(data: unknown, filename: string) {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  /**
   * Export a single preset.
   *
   * Written in the same bundle shape as the library export — one entry — so the
   * import path accepts it without a special case.
   */
  async function exportOne(id: string, name: string) {
    notice = null;
    try {
      const cfg = await getConfig(id);
      downloadJson(
        {
          format: 'camillaeq-presets',
          version: 1,
          exportedAt: new Date().toISOString(),
          configs: [{ id, ...cfg }],
        },
        presetFileName(name),
      );
      notice = `Exported "${name}".`;
    } catch (err) {
      error = err instanceof Error ? err.message : 'Failed to export preset';
    }
  }

  /**
   * Search the AutoEQ catalogue.
   *
   * Debounced, and the server only sends back <limit> entries — the index never
   * gets downloaded into the browser.
   */
  function queueAutoEqSearch() {
    if (aeqTimer) clearTimeout(aeqTimer);
    aeqTimer = setTimeout(() => void runAutoEqSearch(), 300);
  }

  async function runAutoEqSearch() {
    aeqSearching = true;
    aeqError = null;
    try {
      const { total, results } = await searchAutoEq(aeqQuery, 100);
      aeqTotal = total;
      aeqResults = results;
    } catch (err) {
      aeqError = err instanceof Error ? err.message : 'Search failed';
      aeqResults = [];
      aeqTotal = 0;
    } finally {
      aeqSearching = false;
    }
  }

  /** Results after the local rig filter, so the list stays focused. */
  $: aeqVisible = aeqResults.filter(
    (e) => aeqForm === 'all' || e.rig.toLowerCase().includes(aeqForm)
  );

  /** Add a single AutoEQ device. Only that device's file is fetched. */
  async function addAutoEq(entry: AutoEqEntry) {
    aeqAdding = entry.path + entry.label;
    aeqError = null;
    try {
      const result = await addAutoEqPreset(entry);
      notice = `Added "${result.configName}" (${result.filters} filters).`;
      await loadConfigsList();
    } catch (err) {
      aeqError = err instanceof Error ? err.message : 'Failed to add preset';
    } finally {
      aeqAdding = null;
    }
  }

  function toggleAutoEqPanel() {
    showAutoEqPanel = !showAutoEqPanel;
    if (showAutoEqPanel && aeqResults.length === 0) void runAutoEqSearch();
  }

  /** Download every user preset as a single JSON bundle. */
  async function handleExport() {
    notice = null;
    try {
      const bundle = await exportConfigs();
      if (!bundle.configs.length) {
        notice = 'No presets to export.';
        return;
      }
      downloadJson(bundle, `camillaeq-presets-${new Date().toISOString().slice(0, 10)}.json`);
      notice = `Exported ${bundle.configs.length} preset${bundle.configs.length === 1 ? '' : 's'}.`;
    } catch (err) {
      error = err instanceof Error ? err.message : 'Failed to export presets';
    }
  }

  function pickImportFile() {
    importInputEl?.click();
  }

  /** Read a bundle file and create its presets. Existing ones are never replaced. */
  async function handleImportFile(event: Event) {
    notice = null;
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = ''; // allow re-picking the same file
    if (!file) return;

    try {
      const parsed = JSON.parse(await file.text());

      // Accept a bundle, a bare array, or a single preset object.
      const configs: Array<Record<string, any>> = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.configs)
          ? parsed.configs
          : parsed?.configName
            ? [parsed]
            : [];

      if (!configs.length) {
        error = 'That file does not contain any presets.';
        return;
      }

      const result = await importConfigs(configs);
      await loadConfigsList();

      const parts = [`Imported ${result.created}`];
      if (result.skipped) parts.push(`skipped ${result.skipped}`);
      if (result.renamed.length) {
        const names = result.renamed.map((r) => `"${r.to}"`).join(', ');
        parts.push(`saved as ${names} to avoid duplicates`);
      }
      notice = parts.join('; ') + '.';
    } catch (err) {
      error = err instanceof Error
        ? `Import failed: ${err.message}`
        : 'Import failed: the file is not valid JSON';
    }
  }

  function openRenameDialog(id: string, currentName: string) {
    renameTargetId = id;
    renameName = currentName;
    renameError = null;
    showRenameDialog = true;
  }

  function closeRenameDialog() {
    showRenameDialog = false;
    renameTargetId = null;
    renameName = '';
    renameError = null;
  }

  async function performRename() {
    if (!renameTargetId) return;
    const name = renameName.trim();
    if (!name) {
      renameError = 'Please enter a config name';
      return;
    }
    renameError = null;
    try {
      await renameConfig(renameTargetId, name);
      await loadConfigsList();
      closeRenameDialog();
    } catch (err) {
      renameError = err instanceof Error ? err.message : 'Failed to rename config';
    }
  }

  async function removeConfig(id: string, name: string) {
    // Deleting a whole preset is not undoable here, so this one does ask.
    if (!confirm(`Delete preset "${name}"?`)) return;
    try {
      await deleteConfig(id);
      if (selectedConfigId === id) selectedConfigId = null;
      await loadConfigsList();
    } catch (err) {
      error = err instanceof Error ? err.message : 'Failed to delete config';
    }
  }

  function closeSaveDialog() {
    showSaveDialog = false;
    newConfigName = '';
    saveError = null;
  }

  async function saveCurrentConfig() {
    if (!newConfigName.trim()) {
      saveError = 'Please enter a config name';
      return;
    }

    saveError = null;
    loading = true;

    try {
      // Get DSP instance
      const dsp = getDspInstance();
      if (!dsp || !dsp.connected) {
        throw new Error('Not connected to CamillaDSP');
      }

      // Download current config from CamillaDSP
      await dsp.downloadConfig();
      if (!dsp.config) {
        throw new Error('Failed to get current config from CamillaDSP');
      }

      // Convert to pipeline-config format
      const pipelineConfig = camillaDSPToPipelineConfig(dsp.config, newConfigName.trim());

      // Generate ID from name
      const id = newConfigName.toLowerCase().trim().replace(/\s+/g, '-');

      // Save to server using API module
      await putConfig(id, pipelineConfig as any);

      // Reload configs list
      await loadConfigsList();

      // The live config now corresponds to this preset, so it is not modified.
      setLoadedPreset(id, newConfigName.trim());

      // Close dialog
      closeSaveDialog();

      console.log(`Saved config: ${newConfigName}`);
    } catch (err) {
      saveError = err instanceof Error ? err.message : 'Failed to save config';
      console.error('Error saving config:', err);
    } finally {
      loading = false;
    }
  }

  function formatDate(timestamp: number): string {
    return new Date(timestamp).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  }

  function formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  // Highlight matched substring in name
  function highlightMatch(name: string, query: string): string {
    if (!query) return name;
    
    const index = name.toLowerCase().indexOf(query.toLowerCase());
    if (index === -1) return name;
    
    const before = name.slice(0, index);
    const match = name.slice(index, index + query.length);
    const after = name.slice(index + query.length);
    
    return `${before}<mark>${match}</mark>${after}`;
  }
</script>

<div class="presets-page">
  <!-- Sticky toolbar -->
  <div class="toolbar">
    <div class="toolbar-left">
      <h1>Presets</h1>
    </div>
    <button
      class="btn-secondary"
      on:click={toggleAutoEqPanel}
      disabled={loading}
      title="Browse the AutoEQ catalogue and add a preset"
    >
      AutoEQ…{#if autoEqCount > 0}&nbsp;<span class="aeq-count">{autoEqCount} added</span>{/if}
    </button>
    <button class="btn-secondary" on:click={handleExport} disabled={loading} title="Download all presets as JSON">
      Export
    </button>
    <button class="btn-secondary" on:click={pickImportFile} disabled={loading} title="Import presets from a JSON file">
      Import
    </button>
    <input
      class="file-input"
      type="file"
      accept="application/json,.json"
      bind:this={importInputEl}
      on:change={handleImportFile}
    />
    <button class="btn-primary" on:click={openSaveDialog} disabled={loading}>
      Save Current
    </button>
  </div>

    <div class="search-row">
      <div class="search-box">
        <input
          type="text"
          bind:value={searchQuery}
          bind:this={searchInputElement}
          placeholder="Search presets... (press / to focus)"
          on:keydown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              highlightedIndex = Math.min(highlightedIndex + 1, filteredConfigs.length - 1);
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              highlightedIndex = Math.max(highlightedIndex - 1, 0);
            } else if (e.key === 'Enter' && filteredConfigs[highlightedIndex]) {
              e.preventDefault();
              loadConfig(filteredConfigs[highlightedIndex].id);
            }
          }}
        />
        {#if searchQuery}
          <span class="search-count">{filteredConfigs.length} of {configs.length}</span>
        {/if}
      </div>
      <div class="source-filter" role="group" aria-label="Filter by preset source">
        <button
          class="source-chip"
          class:active={sourceFilter === 'all'}
          on:click={() => (sourceFilter = 'all')}
        >All</button>
        <button
          class="source-chip"
          class:active={sourceFilter === 'user'}
          on:click={() => (sourceFilter = 'user')}
        >Mine</button>
        {#if autoEqCount > 0}
          <button
            class="source-chip"
            class:active={sourceFilter === 'autoeq'}
            on:click={() => (sourceFilter = 'autoeq')}
          >AutoEQ {autoEqCount}</button>
        {/if}
      </div>
    </div>

  {#if showAutoEqPanel}
    <div class="aeq-panel">
      <div class="aeq-head">
        <input
          class="aeq-search"
          type="search"
          placeholder="Search the AutoEQ catalogue — e.g. HD 800, DT 770, AirPods Pro"
          bind:value={aeqQuery}
          on:input={queueAutoEqSearch}
          autofocus
        />
        <select class="aeq-form" bind:value={aeqForm} title="Filter by fit">
          <option value="all">All types</option>
          <option value="over-ear">Over-ear</option>
          <option value="in-ear">In-ear</option>
        </select>
        <button class="btn-secondary" on:click={() => (showAutoEqPanel = false)}>Close</button>
      </div>

      <div class="aeq-meta">
        {#if aeqSearching}
          Searching…
        {:else if aeqError}
          <span class="aeq-err">{aeqError}</span>
        {:else}
          {aeqTotal} match{aeqTotal === 1 ? '' : 'es'}
          {#if aeqVisible.length < aeqResults.length}
            · showing {aeqVisible.length} after filter
          {/if}
          {#if aeqTotal > aeqResults.length}
            · showing first {aeqResults.length}
          {/if}
        {/if}
      </div>

      {#if aeqVisible.length > 0}
        <ul class="aeq-list">
          {#each aeqVisible as entry (entry.path + entry.label)}
            <li class="aeq-row">
              <div class="aeq-info">
                <span class="aeq-label">{entry.label}</span>
                <span class="aeq-src">{entry.source}{entry.rig ? ` · ${entry.rig}` : ''}</span>
              </div>
              <button
                class="btn-secondary aeq-add"
                on:click={() => addAutoEq(entry)}
                disabled={aeqAdding !== null}
              >
                {aeqAdding === entry.path + entry.label ? 'Adding…' : 'Add'}
              </button>
            </li>
          {/each}
        </ul>
      {:else if !aeqSearching && !aeqError}
        <div class="aeq-meta">No devices match that search.</div>
      {/if}
    </div>
  {/if}

  {#if notice}
    <div class="notice-banner">
      <span>{notice}</span>
      <button class="btn-text" on:click={() => (notice = null)}>Dismiss</button>
    </div>
  {/if}

  {#if error}
    <div class="error-banner">
      <span class="error-icon">⚠</span>
      <span>{error}</span>
      <button class="btn-text" on:click={() => (error = null)}>Dismiss</button>
    </div>
  {/if}

  {#if loading && configs.length === 0}
    <div class="loading">Loading presets...</div>
  {:else if configs.length === 0}
    <div class="empty-state">
      <p>No saved presets found.</p>
      <p class="empty-hint">Save your current EQ settings to get started.</p>
    </div>
  {:else if filteredConfigs.length === 0}
    <div class="empty-state">
      <p>No presets match "{searchQuery}"</p>
    </div>
  {:else}
    <div class="configs-list">
      {#each filteredConfigs.slice(0, renderCount) as config, i}
        {@const isHighlighted = i === highlightedIndex}
        {@const isSelected = selectedConfigId === config.id}
        <div
          class="config-row"
          role="button"
          tabindex="0"
          class:highlighted={isHighlighted}
          class:selected={isSelected}
          on:click={() => loadConfig(config.id)}
          on:focus={() => (highlightedIndex = i)}
          on:keydown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              loadConfig(config.id);
            }
          }}
        >
          <div class="config-info">
            <span class="config-name">{@html highlightMatch(config.configName, searchQuery)}</span>
            {#if config.source === 'autoeq'}
              <span class="config-badge autoeq">AutoEQ</span>
            {/if}
            {#if config.category}
              <span class="config-meta">{config.category}</span>
            {/if}
          </div>
          <div class="config-actions">
            {#if !config.readOnly}
              <button
                class="btn-icon"
                title="Rename preset"
                aria-label="Rename {config.configName}"
                on:click|stopPropagation={() => openRenameDialog(config.id, config.configName)}
                disabled={loading}
              >
                ✎
              </button>
              <button
                class="btn-icon"
                title="Export this preset"
                aria-label="Export {config.configName}"
                on:click|stopPropagation={() => exportOne(config.id, config.configName)}
                disabled={loading}
              >
                ↓
              </button>
              <button
                class="btn-icon danger"
                title="Delete preset"
                aria-label="Delete {config.configName}"
                on:click|stopPropagation={() => removeConfig(config.id, config.configName)}
                disabled={loading}
              >
                ×
              </button>
            {/if}
            <button
              class="btn-load"
              on:click|stopPropagation={() => loadConfig(config.id)}
              disabled={loading}
            >
              Load
            </button>
          </div>
        </div>
      {/each}
    </div>
  {/if}
</div>

<svelte:window
  on:keydown={(e) => {
    if (e.key !== 'Escape') return;
    if (showSaveDialog) closeSaveDialog();
    if (showRenameDialog) closeRenameDialog();
  }}
/>

{#if showSaveDialog}
  <!--
    Click-to-dismiss only when the backdrop itself is hit. Without the target
    check, every click inside the dialog bubbled here and closed it. The
    backdrop is not a button: a keydown handler on it also caught Space and
    Enter typed into the name field.
  -->
  <div
    class="dialog-backdrop"
    role="presentation"
    on:click={(e) => {
      if (e.target === e.currentTarget) closeSaveDialog();
    }}
  >
    <div 
      class="dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="dialog-title"
    >
      <h2 id="dialog-title">Save Current Configuration</h2>
      <p class="dialog-help">
        This will save your current CamillaDSP configuration (pipeline + filters) to the library.
      </p>

      {#if saveError}
        <div class="dialog-error">
          {saveError}
        </div>
      {/if}

      <div class="form-group">
        <label for="config-name">Configuration Name</label>
        <input
          id="config-name"
          type="text"
          bind:value={newConfigName}
          placeholder="e.g., My Custom EQ"
          disabled={loading}
          on:keydown={(e) => e.key === 'Enter' && saveCurrentConfig()}
        />
      </div>

      <div class="dialog-buttons">
        <button class="btn-secondary" on:click={closeSaveDialog} disabled={loading}>
          Cancel
        </button>
        <button class="btn-primary" on:click={saveCurrentConfig} disabled={loading}>
          {loading ? 'Saving...' : 'Save'}
        </button>
      </div>
    </div>
  </div>
{/if}

{#if showRenameDialog}
  <div
    class="dialog-backdrop"
    role="presentation"
    on:click={(e) => { if (e.target === e.currentTarget) closeRenameDialog(); }}
  >
    <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="rename-title">
      <h2 id="rename-title">Rename Preset</h2>
      <p class="dialog-help">Only the display name changes; the preset stays in place.</p>

      {#if renameError}
        <div class="dialog-error">{renameError}</div>
      {/if}

      <div class="form-group">
        <label for="rename-name">Configuration Name</label>
        <input
          id="rename-name"
          type="text"
          bind:value={renameName}
          disabled={loading}
          on:keydown={(e) => e.key === 'Enter' && performRename()}
        />
      </div>

      <div class="dialog-buttons">
        <button class="btn-secondary" on:click={closeRenameDialog} disabled={loading}>Cancel</button>
        <button class="btn-primary" on:click={performRename} disabled={loading}>Rename</button>
      </div>
    </div>
  </div>
{/if}

<style>
  .presets-page {
    max-width: 900px;
    margin: 2rem auto;
    padding: 2rem;
    display: flex;
    flex-direction: column;
    height: calc(100vh - 4rem);
  }

  /* Sticky toolbar */
  .toolbar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 1.5rem;
    gap: 1rem;
    flex-shrink: 0;
  }

  .toolbar-left {
    display: flex;
    align-items: center;
    gap: 1.5rem;
    flex: 1 1 auto;
    min-width: 0;
  }

  /* Search + source chips on their own row under the toolbar buttons */
  .search-row {
    display: flex;
    align-items: center;
    gap: 12px;
    margin: -0.5rem 0 1.25rem;
    flex-shrink: 0;
  }

  h1 {
    font-size: 1.5rem;
    color: var(--ui-text, rgba(255, 255, 255, 0.88));
    margin: 0;
    white-space: nowrap;
  }

  .search-box {
    position: relative;
    flex: 1 1 auto;
    min-width: 200px;
  }

  .search-box input {
    width: 100%;
    padding: 0.625rem 1rem;
    padding-right: 4.5rem;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid var(--ui-border, rgba(255, 255, 255, 0.15));
    border-radius: 6px;
    color: var(--ui-text, rgba(255, 255, 255, 0.88));
    font-size: 0.9375rem;
  }

  .search-box input:focus {
    outline: none;
    border-color: rgba(120, 160, 255, 0.5);
    background: rgba(255, 255, 255, 0.08);
  }

  .search-box input::placeholder {
    color: var(--ui-text-dim, rgba(255, 255, 255, 0.38));
  }

  .search-count {
    position: absolute;
    right: 1rem;
    top: 50%;
    transform: translateY(-50%);
    font-size: 0.8125rem;
    color: var(--ui-text-muted, rgba(255, 255, 255, 0.52));
    pointer-events: none;
  }

  .btn-primary {
    padding: 0.75rem 1.5rem;
    background: rgba(255, 255, 255, 0.12);
    border: 1px solid rgba(255, 255, 255, 0.22);
    border-radius: 6px;
    color: var(--ui-text, rgba(255, 255, 255, 0.88));
    font-size: 0.9375rem;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-primary:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.18);
    border-color: rgba(255, 255, 255, 0.3);
  }

  .btn-primary:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .error-banner {
    display: flex;
    align-items: center;
    gap: 1rem;
    padding: 1rem;
    margin-bottom: 2rem;
    background: rgba(255, 120, 120, 0.1);
    border: 1px solid rgba(255, 120, 120, 0.3);
    border-radius: 6px;
    color: rgb(255, 120, 120);
  }

  .error-icon {
    font-size: 1.25rem;
  }

  .btn-text {
    margin-left: auto;
    padding: 0.25rem 0.75rem;
    background: transparent;
    border: 1px solid rgba(255, 120, 120, 0.3);
    border-radius: 4px;
    color: rgb(255, 120, 120);
    font-size: 0.875rem;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-text:hover {
    background: rgba(255, 120, 120, 0.1);
  }

  .loading {
    text-align: center;
    padding: 3rem;
    color: var(--ui-text-muted, rgba(255, 255, 255, 0.62));
  }

  .empty-state {
    text-align: center;
    padding: 3rem;
  }

  .empty-state p {
    color: var(--ui-text-muted, rgba(255, 255, 255, 0.62));
    margin: 0.5rem 0;
  }

  .empty-hint {
    font-size: 0.875rem;
    color: var(--ui-text-dim, rgba(255, 255, 255, 0.38));
  }

  /* Compact list */
  .configs-list {
    flex: 1;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }

  .config-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.75rem 1rem;
    background: var(--ui-panel, #10141a);
    border: 1px solid transparent;
    border-radius: 6px;
    cursor: pointer;
    transition: all 0.1s ease;
  }

  .config-row:hover {
    background: rgba(255, 255, 255, 0.05);
    border-color: rgba(255, 255, 255, 0.12);
  }

  .config-row.highlighted {
    background: rgba(255, 255, 255, 0.08);
    border-color: rgba(255, 255, 255, 0.15);
  }

  .config-row.selected {
    border-color: rgba(120, 160, 255, 0.4);
    background: rgba(120, 160, 255, 0.08);
  }

  .config-info {
    flex: 1;
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
  }

  .config-name {
    font-size: 0.9375rem;
    font-weight: 500;
    color: var(--ui-text, rgba(255, 255, 255, 0.88));
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .config-name :global(mark) {
    background: rgba(255, 220, 100, 0.3);
    color: rgb(255, 220, 100);
    padding: 0.125rem 0.25rem;
    border-radius: 3px;
  }

  .config-badge {
    padding: 0.125rem 0.5rem;
    border-radius: 3px;
    font-size: 0.6875rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    flex-shrink: 0;
  }

  .config-badge.autoeq {
    background: rgba(100, 200, 255, 0.15);
    color: rgb(100, 200, 255);
    border: 1px solid rgba(100, 200, 255, 0.3);
  }

  .config-meta {
    font-size: 0.8125rem;
    color: var(--ui-text-muted, rgba(255, 255, 255, 0.52));
    flex-shrink: 0;
  }

  .btn-load {
    padding: 0.5rem 1rem;
    background: rgba(255, 255, 255, 0.08);
    border: 1px solid rgba(255, 255, 255, 0.15);
    border-radius: 4px;
    color: var(--ui-text, rgba(255, 255, 255, 0.88));
    font-size: 0.875rem;
    cursor: pointer;
    transition: all 0.1s ease;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .btn-load:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.14);
    border-color: rgba(255, 255, 255, 0.25);
  }

  .btn-load:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  /* Dialog */
  .file-input {
    display: none;
  }

  .notice-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: 0.55rem 0.75rem;
    margin: 0 0 0.75rem;
    border: 1px solid var(--ui-border, rgba(128, 128, 128, 0.4));
    border-radius: 6px;
    font-size: 0.85rem;
    opacity: 0.9;
  }

  .config-actions {
    display: flex;
    align-items: center;
    gap: 0.35rem;
  }

  .btn-icon {
    width: 1.9rem;
    height: 1.9rem;
    padding: 0;
    border: 1px solid var(--ui-border, rgba(128, 128, 128, 0.4));
    border-radius: 6px;
    background: transparent;
    color: var(--foreground, inherit);
    font-size: 0.95rem;
    line-height: 1;
    cursor: pointer;
    opacity: 0.65;
    transition: opacity 120ms ease, color 120ms ease, border-color 120ms ease;
  }

  .btn-icon:hover:not(:disabled) {
    opacity: 1;
    border-color: var(--accent, #5b9dd9);
    color: var(--accent, #5b9dd9);
  }

  .btn-icon.danger:hover:not(:disabled) {
    border-color: #e06666;
    color: #e06666;
  }

  .dialog-backdrop {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    bottom: 0;
    background: rgba(0, 0, 0, 0.7);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 1000;
  }

  .dialog {
    width: 90%;
    max-width: 500px;
    background: var(--ui-panel, #10141a);
    border: 1px solid var(--ui-border, rgba(255, 255, 255, 0.15));
    border-radius: 12px;
    padding: 2rem;
  }

  .dialog h2 {
    font-size: 1.5rem;
    color: var(--ui-text, rgba(255, 255, 255, 0.88));
    margin: 0 0 0.5rem 0;
  }

  .dialog-help {
    color: var(--ui-text-muted, rgba(255, 255, 255, 0.62));
    font-size: 0.9375rem;
    margin: 0 0 1.5rem 0;
  }

  .dialog-error {
    padding: 0.75rem 1rem;
    margin-bottom: 1rem;
    background: rgba(255, 120, 120, 0.1);
    border: 1px solid rgba(255, 120, 120, 0.3);
    border-radius: 6px;
    color: rgb(255, 120, 120);
    font-size: 0.875rem;
  }

  .form-group {
    margin-bottom: 1.5rem;
  }

  label {
    display: block;
    margin-bottom: 0.5rem;
    color: var(--ui-text, rgba(255, 255, 255, 0.88));
    font-size: 0.875rem;
    font-weight: 500;
  }

  input {
    width: 100%;
    padding: 0.75rem;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid var(--ui-border, rgba(255, 255, 255, 0.15));
    border-radius: 6px;
    color: var(--ui-text, rgba(255, 255, 255, 0.88));
    font-size: 1rem;
  }

  input:focus {
    outline: none;
    border-color: rgba(120, 160, 255, 0.5);
    background: rgba(255, 255, 255, 0.08);
  }

  input:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .dialog-buttons {
    display: flex;
    gap: 1rem;
    justify-content: flex-end;
  }

  .btn-secondary {
    padding: 0.75rem 1.5rem;
    background: transparent;
    border: 1px solid var(--ui-border, rgba(255, 255, 255, 0.15));
    border-radius: 6px;
    color: var(--ui-text-muted, rgba(255, 255, 255, 0.62));
    font-size: 0.9375rem;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .btn-secondary:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.05);
    border-color: rgba(255, 255, 255, 0.25);
  }

  .btn-secondary:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  /* ----- AutoEQ catalogue panel ----- */
  .aeq-panel {
    margin: 0 0 12px;
    padding: 12px;
    border: 1px solid var(--border, #333);
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.02);
  }

  .aeq-head {
    display: flex;
    gap: 8px;
    align-items: center;
  }

  .aeq-search {
    flex: 1;
    padding: 7px 10px;
    border-radius: 6px;
    border: 1px solid var(--border, #333);
    background: transparent;
    color: inherit;
    font: inherit;
  }

  .aeq-form {
    padding: 7px 8px;
    border-radius: 6px;
    border: 1px solid var(--border, #333);
    background: transparent;
    color: inherit;
    font: inherit;
  }

  .aeq-meta {
    margin-top: 8px;
    font-size: 12px;
    opacity: 0.7;
  }

  .aeq-err {
    color: #e06c75;
  }

  .aeq-list {
    list-style: none;
    margin: 8px 0 0;
    padding: 0;
    max-height: 320px;
    overflow-y: auto;
  }

  .aeq-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 6px 4px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.06);
  }

  .aeq-row:last-child {
    border-bottom: none;
  }

  .aeq-info {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }

  .aeq-label {
    font-size: 13px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .aeq-src {
    font-size: 11px;
    opacity: 0.55;
  }

  .aeq-add {
    flex: 0 0 auto;
  }

  .aeq-count {
    font-size: 11px;
    opacity: 0.6;
    margin-left: 2px;
  }



  /* Segmented preset-source filter */
  .source-filter {
    display: inline-flex;
    gap: 2px;
    padding: 2px;
    border: 1px solid var(--border, #333);
    border-radius: 7px;
  }

  .source-chip {
    padding: 4px 10px;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: inherit;
    font: inherit;
    font-size: 12px;
    opacity: 0.65;
    cursor: pointer;
  }

  .source-chip:hover {
    opacity: 1;
  }

  .source-chip.active {
    background: rgba(255, 255, 255, 0.1);
    opacity: 1;
    font-weight: 600;
  }
</style>
