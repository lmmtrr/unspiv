import { keybindingRegistry } from './keybindingRegistry.svelte.js';
import { contextKeyService } from '../contextkey/contextKeyService.svelte.js';
import { commandRegistry } from '../commands/commandRegistry.js';
import { toDisposable } from '../lifecycle/disposable.js';

export function normalizeKeyboardEvent(e) {
  const parts = [];
  if (e.ctrlKey) parts.push('ctrl');
  if (e.metaKey) parts.push('meta');
  if (e.altKey) parts.push('alt');
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  parts.push(key);
  return parts.join('+');
}

export function installKeybindingService(target = window) {
  const handler = (e) => {
    if (document.activeElement?.matches('input, textarea')) return;
    const pressed = normalizeKeyboardEvent(e);
    const modifierless = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const exclusive = contextKeyService.get('exclusiveCommand');
    for (const binding of keybindingRegistry.resolveAll()) {
      if (!binding.key) continue;
      if (exclusive && binding.command !== exclusive) continue;
      const key = binding.key.length === 1 ? binding.key.toLowerCase() : binding.key;
      const matches = key.includes('+') && key.length > 1
        ? key === pressed
        : (!e.ctrlKey && !e.metaKey && !e.altKey && key === modifierless);
      if (!matches) continue;
      if (!contextKeyService.match(binding.whenExpr)) continue;
      if (binding.preventDefault) e.preventDefault();
      commandRegistry.executeCommand(binding.command);
      if (document.activeElement !== document.body && document.activeElement instanceof HTMLElement && !document.activeElement.matches('[role="combobox"]')) {
        document.activeElement.blur();
        document.body.focus();
      }
      return;
    }
  };
  target.addEventListener('keydown', handler);
  return toDisposable(() => target.removeEventListener('keydown', handler));
}
