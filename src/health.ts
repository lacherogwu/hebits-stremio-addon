// Tracks whether the last call that talked to Hebits succeeded, and alerts on change. A
// search that completes without throwing is evidence the login cookie still works -
// hebits-client only returns results when the cookie it is given is still valid.
import { LoginExpiredError, UnavailableError } from 'hebits-client';
import type { Notifier } from './notify';

export type HebitsFailure = 'expired' | 'down' | 'failing';

export interface Health {
  hebitsLogin: 'unknown' | 'ok' | HebitsFailure;
  checkedAt: string | null;
  error: string | null;
}

export interface HealthTracker {
  health: Health;
  noteLogin: (ok: boolean, err?: unknown) => void;
}

/** What a failed call says about the cookie. hebits-client throws LoginExpiredError for a
 *  dead cookie and for nothing else, and UnavailableError when the tracker did not answer at
 *  all - an outage or a maintenance page, where the cookie was never tested. Everything else
 *  (a changed API, a bug here) is 'failing', which claims nothing about the cookie. */
export function failureKind(err: unknown): HebitsFailure {
  if (err instanceof LoginExpiredError) return 'expired';
  if (err instanceof UnavailableError) return 'down';
  return 'failing';
}

/** The one line telling the owner what to do about a failure. Only 'expired' sends them to
 *  /cookie: during an outage, a paste would replace a cookie that is working fine. */
export const FAILURE_HINT: Record<HebitsFailure, string> = {
  expired: "The Hebits login expired - paste a fresh cookie at the addon's /cookie page.",
  // "or unreachable": a network failure may be this machine's connection, not Hebits.
  down: "Hebits is down or unreachable (maintenance, or a network problem). The cookie is not the problem - don't replace it; searches resume on their own.",
  failing: "Hebits answered, but not as expected. A new cookie won't fix this - check the addon log.",
};

// `login` is the persisted throttle key the alert has always used; renaming it would reset
// the throttle. The other two are separate so that an outage followed by an expired cookie
// still alerts about the cookie, instead of being swallowed by the outage's quiet period.
const ALERT: Record<HebitsFailure, { kind: string; title: string }> = {
  expired: { kind: 'login', title: 'Hebits login expired' },
  down: { kind: 'hebits-down', title: 'Hebits is down or unreachable' },
  failing: { kind: 'hebits-failing', title: 'Hebits searches are failing' },
};

export function createHealthTracker(notifier: Pick<Notifier, 'send' | 'reset'>, log: (message: string) => void): HealthTracker {
  const health: Health = { hebitsLogin: 'unknown', checkedAt: null, error: null };

  function noteLogin(ok: boolean, err?: unknown): void {
    const was = health.hebitsLogin;
    const kind = ok ? null : failureKind(err);
    const message = ok ? null : err instanceof Error ? err.message : err === undefined ? null : String(err);
    Object.assign(health, { hebitsLogin: kind ?? 'ok', checkedAt: new Date().toISOString(), error: message });
    if (was === health.hebitsLogin) return;
    if (kind) {
      log(`hebits ${kind}: ${message}`);
      notifier.send(ALERT[kind].kind, ALERT[kind].title, `${FAILURE_HINT[kind]} (${message})`);
    } else if (was !== 'unknown') {
      // Only a recovery from an actual failure is news; a cold start's first success
      // (was === 'unknown') should update health silently, not announce a "recovery"
      // from nothing.
      for (const { kind: k } of Object.values(ALERT)) notifier.reset(k);
      notifier.send('login-ok', 'Hebits searches are working again', 'Searching resumed.', { force: true });
    }
  }

  return { health, noteLogin };
}
