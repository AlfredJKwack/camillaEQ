<script lang="ts">
  /**
   * Numeric value you can type into.
   *
   * Looks like the plain label it replaces, but focus selects the number so it
   * can be typed over. Enter or blur commits, Escape reverts.
   *
   * The displayed text is derived from `value` whenever the field is not being
   * edited, so the input always reflects what the config actually holds — a
   * rejected or clamped edit snaps back rather than showing stale text.
   */
  import { createEventDispatcher } from 'svelte';

  export let value: number;
  /** Unit shown after the number, e.g. "Hz" or "dB". */
  export let suffix = '';
  export let decimals = 0;
  export let min = -Infinity;
  export let max = Infinity;
  export let disabled = false;

  const dispatch = createEventDispatcher<{ commit: number }>();

  /** True only while the field has focus. */
  let editing = false;
  /** Text shown in the input; owned by the input via bind:value. */
  let text = '';

  $: formatted = value.toFixed(decimals);
  $: display = suffix ? `${formatted} ${suffix}` : formatted;

  // While the user is not typing, the field mirrors the committed value.
  $: if (!editing) text = display;

  function beginEdit(event: FocusEvent) {
    if (disabled) return;
    editing = true;
    text = formatted;
    const input = event.currentTarget as HTMLInputElement;
    requestAnimationFrame(() => input.select());
  }

  function commit() {
    if (!editing) return;
    editing = false;

    const parsed = Number.parseFloat(text.replace(',', '.'));
    if (!Number.isFinite(parsed)) return; // unparseable: reverts via $: above

    const clamped = Math.min(max, Math.max(min, parsed));
    if (clamped !== value) dispatch('commit', clamped);
  }

  function handleKeydown(event: KeyboardEvent) {
    const input = event.currentTarget as HTMLInputElement;
    if (event.key === 'Enter') {
      event.preventDefault();
      input.blur();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      editing = false;
      text = display;
      input.blur();
    }
  }
</script>

<input
  class="param-value"
  type="text"
  inputmode="decimal"
  {disabled}
  bind:value={text}
  on:focus={beginEdit}
  on:blur={commit}
  on:keydown={handleKeydown}
  on:click|stopPropagation
  on:pointerdown|stopPropagation
/>

<style>
  .param-value {
    width: 68px;
    padding: 1px 3px;
    border: 1px solid transparent;
    border-radius: 4px;
    background: transparent;
    color: inherit;
    font: inherit;
    font-size: 0.72rem;
    text-align: left;
    cursor: text;
  }

  .param-value:hover:not(:disabled) {
    border-color: var(--ui-border, rgba(128, 128, 128, 0.45));
  }

  .param-value:focus {
    outline: none;
    border-color: var(--accent, #5b9dd9);
    background: var(--ui-input-bg, rgba(255, 255, 255, 0.06));
  }

  .param-value:disabled {
    opacity: 0.45;
    cursor: default;
  }
</style>
