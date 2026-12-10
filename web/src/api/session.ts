// The signed-in operator (plan 006, RQ-1, RQ-3). The session lives in an HttpOnly cookie the page
// never reads; the API answers 401 without it.

import { useCallback, useEffect, useState } from 'react';

export interface Me {
  login: string;
  githubId: number;
  expiresAt: string;
}

export type SessionState = { status: 'loading' } | { status: 'signed-out' } | { status: 'signed-in'; me: Me } | { status: 'error' };

export function useSession(): { state: SessionState; signOut: () => Promise<void> } {
  const [state, setState] = useState<SessionState>({ status: 'loading' });
  useEffect(() => {
    let alive = true;
    fetch('/api/me', { credentials: 'same-origin', headers: { accept: 'application/json' } })
      .then(async (r) => {
        if (!alive) return;
        if (r.status === 401) setState({ status: 'signed-out' });
        else if (r.ok) setState({ status: 'signed-in', me: (await r.json()) as Me });
        else setState({ status: 'error' });
      })
      .catch(() => alive && setState({ status: 'error' }));
    return () => {
      alive = false;
    };
  }, []);
  const signOut = useCallback(async () => {
    // Same-origin POST: the browser sends Origin, which the server requires (CSRF).
    await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
    setState({ status: 'signed-out' });
  }, []);
  return { state, signOut };
}
