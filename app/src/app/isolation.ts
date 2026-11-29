// The service worker (public/sw.js) adds the cross-origin isolation headers, but only to pages it serves. A page that
// loaded before the worker controlled it reloads once; the flag stops a loop where isolation never arrives.
export interface IsolationEnv {
  isolated: boolean; controlled: boolean;
  get(key: string): string | null; set(key: string, value: string): void; remove(key: string): void; reload(): void;
}

const FLAG = 'photobaer.isolationReload';

// True when it reloaded the page.
export function reloadForIsolation(env: IsolationEnv): boolean {
  if (env.isolated) { env.remove(FLAG); return false; }
  if (!env.controlled || env.get(FLAG)) return false;
  env.set(FLAG, '1');
  env.reload();
  return true;
}

export function installIsolationReload() {
  const sw = navigator.serviceWorker;
  const check = () => {
    let s: Storage;
    try { s = sessionStorage; } catch { return; } // blocked storage: no guard, so no reload
    reloadForIsolation({
      isolated: crossOriginIsolated, controlled: !!sw.controller,
      get: k => s.getItem(k), set: (k, v) => s.setItem(k, v), remove: k => s.removeItem(k), reload: () => location.reload(),
    });
  };
  check();
  sw.addEventListener('controllerchange', check);
}
