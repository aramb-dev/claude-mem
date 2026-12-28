import { useCallback, useEffect, useState } from 'react';

export interface Loaded<T> {
  data: T | null;
  /** True only while there is nothing to show: a refresh keeps what is on screen. */
  isLoading: boolean;
  error: unknown;
  reload: () => void;
}

/**
 * Reads one thing and keeps it current. `key` names the thing (null: nothing to read); another key clears it, while a
 * new `version` (saved memory changed) reads it again in place. An answer to an older request is dropped.
 */
export function useLoaded<T>(key: string | null, version: number, read: (signal: AbortSignal) => Promise<T>): Loaded<T> {
  const [state, setState] = useState<{ key: string | null; data: T | null; error: unknown }>({ key: null, data: null, error: null });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (key === null) return;
    const request = new AbortController();
    read(request.signal).then(
      data => { if (!request.signal.aborted) setState({ key, data, error: null }); },
      error => { if (!request.signal.aborted) setState(previous => ({ key, data: previous.key === key ? previous.data : null, error })); },
    );
    return () => request.abort();
    // `read` is rebuilt every render; `key` says when it reads something else.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, version, attempt]);
  const own = state.key === key;
  return {
    data: own ? state.data : null,
    error: own ? state.error : null,
    isLoading: key !== null && !own,
    reload: useCallback(() => setAttempt(previous => previous + 1), []),
  };
}
