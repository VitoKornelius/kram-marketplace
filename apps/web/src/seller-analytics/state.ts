import { apiRequest } from "../auth";

export type ReadState<T> = { data: T | null; loading: boolean; error: unknown };
/** One reader belongs to exactly one actor/status/role and canonical request URL. */
export function createSellerReader<T>(path: string, request = apiRequest<T>) {
  let state: ReadState<T> = { data: null, loading: true, error: null };
  let epoch = 0; let active = false;
  const listeners = new Set<() => void>();
  const emit = (next: ReadState<T>) => { state = next; listeners.forEach(listener => listener()); };
  return {
    snapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    activate() { active = true; },
    clear() { active = false; epoch++; emit({ data: null, loading: true, error: null }); },
    async refresh() {
      if (!active) return;
      const ticket = ++epoch;
      emit({ data: null, loading: true, error: null });
      try { const data = await request(path); if (active && ticket === epoch) emit({ data, loading: false, error: null }); }
      catch (error) { if (active && ticket === epoch) emit({ data: null, loading: false, error }); }
    },
  };
}
