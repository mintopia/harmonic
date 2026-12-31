import { vi } from 'vitest';

// A non-existent CLI name, so no test shells out to the real jCodeMunch binary
// or mutates the shared code-index store.
process.env.HARMONIC_CODE_INDEX_CLI = 'harmonic-test-no-code-index-cli';

// `npx vitest` exports the operator's user-level allow-scripts as env, which child
// `npm i --prefix` installs reject (EALLOWSCRIPTS).
delete process.env.npm_config_allow_scripts;

// Real npm installs in tests use local fixtures; these calls would tie them to the registry's health.
process.env.npm_config_audit = 'false';
process.env.npm_config_fund = 'false';
process.env.npm_config_update_notifier = 'false';

// Node 22+ ships a global `localStorage` that stays undefined without
// --localstorage-file, and it shadows the one jsdom would otherwise install.
// In browser-like (jsdom) test envs, provide a working in-memory Storage.
if (typeof window !== 'undefined' && globalThis.localStorage == null) {
  const map = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return map.size;
    },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    setItem: (k, v) => void map.set(k, String(v)),
    removeItem: (k) => void map.delete(k),
    clear: () => map.clear(),
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
  Object.defineProperty(window, 'localStorage', { value: storage, configurable: true, writable: true });
}

// Vitest gives up after 1s by default, which a loaded CI runner regularly exceeds.
const waitFor = vi.waitFor;
vi.waitFor = (callback, options) => waitFor(callback, { timeout: 15_000, ...(typeof options === 'number' ? { timeout: options } : options) });
