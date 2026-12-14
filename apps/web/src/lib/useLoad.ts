import { useCallback, useEffect, useState } from 'react';
import { api, errorText } from './api.ts';

/** Fetch a JSON resource; reload() refetches. Aborts on unmount. */
export function useLoad<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!path) return;
    const ctrl = new AbortController();
    setError(null);
    api<T>(path, { signal: ctrl.signal }).then(setData).catch((e) => { if (e.name !== 'AbortError') setError(errorText(e)); });
    return () => ctrl.abort();
  }, [path, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, reload, setData };
}

export const fmtDate = (s: string | null | undefined) => (s ? new Date(s).toLocaleString() : '—');
