/* Tiny event bus so modules can tell each other "something changed" without importing each other.
 * Events: 'docs-changed', 'doc-changed', 'page-changed', 'undo-changed' (see docs/STAGE1-SPEC.md §3). */

const handlers = new Map();

export function on(name, fn) {
  if (!handlers.has(name)) handlers.set(name, new Set());
  handlers.get(name).add(fn);
}

export function off(name, fn) {
  const set = handlers.get(name);
  if (set) set.delete(fn);
}

export function emit(name, data) {
  const set = handlers.get(name);
  if (!set) return;
  // Copy first: a handler may add/remove handlers while we loop.
  for (const fn of [...set]) {
    try {
      fn(data);
    } catch (err) {
      console.error('Event handler for "' + name + '" failed:', err);
    }
  }
}
