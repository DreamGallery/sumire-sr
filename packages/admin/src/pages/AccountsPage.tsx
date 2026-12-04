/**
 * Player accounts (`#/accounts`): look up the link-password login status of a
 * player account by public user id. Owners can also clear a lockout and reset
 * the link password; viewers see the status only.
 *
 * A generated password is shown once, in memory only: never logged, never put
 * in the URL or storage, and dropped when another id is looked up or the admin
 * clicks "Done".
 */
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  LINK_PASSWORD_HINT,
  isValidLinkPassword,
  normalizePublicUserId,
} from '../accounts.ts';
import { getLoginStatus, resetLinkPassword, unlockAccount } from '../api.ts';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { ErrorBanner } from '../components/ErrorBanner.tsx';
import { describeError } from '../errors.ts';
import { roleAtLeast } from '../role.ts';
import type { AccountLoginStatus, AdminSessionUser } from '../types.ts';

/** Server timestamps are ISO strings; show them in the admin's local zone. */
function formatTime(iso: string | null): string {
  if (iso === null) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

function lockLabel(status: AccountLoginStatus): string {
  if (!status.locked) return 'Not locked';
  if (status.lockedUntil === null) return 'Locked';
  return `Locked until ${formatTime(status.lockedUntil)}`;
}

type ResetMode = 'generate' | 'typed';

/** Which action the open ConfirmDialog will run. */
type PendingAction = 'unlock' | 'reset';

export function AccountsPage({ id, user }: { id?: string; user: AdminSessionUser }) {
  const isOwner = roleAtLeast(user.role, 'owner');
  const [idInput, setIdInput] = useState(id === undefined ? '' : normalizePublicUserId(id));
  const [status, setStatus] = useState<AccountLoginStatus | null>(null);
  const [loading, setLoading] = useState(id !== undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [resetMode, setResetMode] = useState<ResetMode>('generate');
  const [password, setPassword] = useState('');
  const [generatedPassword, setGeneratedPassword] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  /** Bumped for every status request; only the newest may touch the view. */
  const requestSeq = useRef(0);
  /** The account the current view state belongs to; null before any lookup. */
  const loadedId = useRef<string | null>(null);

  /**
   * Load one account's status. `reset` drops everything that belongs to the
   * previously shown account before the request goes out, so no control can
   * act on the old account while the new one loads. A refresh after a mutation
   * of the same id passes `reset: false` to keep the generated password and the
   * success message. Out-of-order responses are discarded: only the newest
   * request may set status, error or loading.
   */
  async function load(publicUserId: string, options: { reset: boolean }): Promise<void> {
    const seq = requestSeq.current + 1;
    requestSeq.current = seq;
    if (options.reset) {
      loadedId.current = publicUserId;
      setStatus(null);
      setPending(null);
      setResetMode('generate');
      setPassword('');
      setGeneratedPassword(null);
      setCopied(false);
      setError(null);
      setMessage(null);
    }
    setLoading(true);
    try {
      const next = await getLoginStatus(publicUserId);
      if (seq !== requestSeq.current) return;
      loadedId.current = publicUserId;
      setStatus(next);
    } catch (err) {
      if (seq !== requestSeq.current) return;
      setError(describeError(err));
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }

  useEffect(() => {
    if (id === undefined) return;
    const publicUserId = normalizePublicUserId(id);
    setIdInput(publicUserId);
    void load(publicUserId, { reset: loadedId.current !== publicUserId });
    return () => {
      // Invalidate this request: a response landing after the route id changed
      // (or after unmount) must not touch the view.
      requestSeq.current += 1;
    };
  }, [id]);

  /** Re-read the same account after a mutation (the server may clear a lock). */
  async function refresh(publicUserId: string): Promise<void> {
    await load(publicUserId, { reset: false });
  }

  async function handleLookup(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const publicUserId = normalizePublicUserId(idInput);
    if (publicUserId === '') {
      setError('Enter a public user ID.');
      return;
    }
    setIdInput(publicUserId);
    // A retry of the same id after a failed lookup still needs its stale error
    // cleared, so an empty view counts as "nothing to preserve".
    await load(publicUserId, {
      reset: loadedId.current !== publicUserId || status === null,
    });
  }

  async function confirmUnlock(): Promise<void> {
    if (status === null) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await unlockAccount(status.publicUserId);
      setMessage(`Unlocked link-password login for ${result.publicUserId}.`);
      await refresh(result.publicUserId);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setPending(null);
      setBusy(false);
    }
  }

  async function confirmReset(): Promise<void> {
    if (status === null) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await resetLinkPassword(
        status.publicUserId,
        resetMode === 'typed' ? password : undefined,
      );
      if (result.generated) {
        setGeneratedPassword(result.password);
        setCopied(false);
      } else {
        setMessage('Link password updated.');
        setPassword('');
      }
      await refresh(result.publicUserId);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setPending(null);
      setBusy(false);
    }
  }

  async function copyPassword(): Promise<void> {
    if (generatedPassword === null) return;
    // Clipboard access is optional (insecure contexts, permissions, jsdom).
    if (typeof navigator === 'undefined' || navigator.clipboard === undefined) return;
    try {
      await navigator.clipboard.writeText(generatedPassword);
      setCopied(true);
    } catch {
      // Denied clipboard: the password stays on screen to copy by hand.
    }
  }

  const accountExists = status?.accountExists === true;
  const typedInvalid = resetMode === 'typed' && !isValidLinkPassword(password);
  const resetDisabled = !accountExists || busy || typedInvalid;

  return (
    <section>
      <h2>Accounts</h2>
      <p className="muted">Look up a player account by its public user ID.</p>

      {error === null ? null : <ErrorBanner message={error} onDismiss={() => setError(null)} />}
      {message === null ? null : <p className="notice">{message}</p>}

      <form className="inline-form" onSubmit={(event) => void handleLookup(event)}>
        <label>
          Public user ID
          <input
            type="text"
            value={idInput}
            autoCapitalize="none"
            spellCheck={false}
            onChange={(event) => setIdInput(event.target.value)}
          />
        </label>
        <button type="submit" disabled={loading}>
          {loading ? 'Looking up…' : 'Look up'}
        </button>
      </form>

      {status === null ? null : (
        <>
          <table>
            <tbody>
              <tr>
                <th>Account</th>
                <td>{status.accountExists ? 'exists' : 'not found'}</td>
              </tr>
              <tr>
                <th>Link password</th>
                <td>{status.hasPassword ? 'set' : 'not set'}</td>
              </tr>
              <tr>
                <th>Failed attempts</th>
                <td>{status.failureCount}</td>
              </tr>
              <tr>
                <th>Window started</th>
                <td>{formatTime(status.windowStartedAt)}</td>
              </tr>
              <tr>
                <th>Status</th>
                <td>{lockLabel(status)}</td>
              </tr>
              <tr>
                <th>Last failure</th>
                <td>{formatTime(status.lastFailureAt)}</td>
              </tr>
            </tbody>
          </table>

          {isOwner ? (
            <>
              <h3>Lockout</h3>
              <div className="row-actions">
                <button
                  type="button"
                  disabled={!status.locked || busy}
                  onClick={() => setPending('unlock')}
                >
                  Unlock
                </button>
              </div>

              <h3>Reset link password</h3>
              <fieldset className="row-actions">
                <label>
                  <input
                    type="radio"
                    name="reset-mode"
                    checked={resetMode === 'generate'}
                    disabled={!accountExists || busy}
                    onChange={() => setResetMode('generate')}
                  />
                  Generate a new password
                </label>
                <label>
                  <input
                    type="radio"
                    name="reset-mode"
                    checked={resetMode === 'typed'}
                    disabled={!accountExists || busy}
                    onChange={() => setResetMode('typed')}
                  />
                  Set a password
                </label>
              </fieldset>

              {resetMode === 'typed' ? (
                <div className="field">
                  <label>
                    New link password
                    <input
                      type="password"
                      value={password}
                      autoComplete="new-password"
                      onChange={(event) => setPassword(event.target.value)}
                    />
                  </label>
                  <span className="field-warning">{LINK_PASSWORD_HINT}</span>
                  {password !== '' && typedInvalid ? (
                    <span className="field-error">Link passwords are {LINK_PASSWORD_HINT}.</span>
                  ) : null}
                </div>
              ) : null}

              <div className="row-actions">
                <button
                  type="button"
                  disabled={resetDisabled}
                  onClick={() => setPending('reset')}
                >
                  Reset link password
                </button>
              </div>
            </>
          ) : (
            <p className="muted">Only owners can unlock accounts or reset link passwords.</p>
          )}
        </>
      )}

      {generatedPassword === null ? null : (
        <div className="password-box">
          <strong>New link password — shown once, copy it now</strong>
          <div className="row-actions">
            <code>{generatedPassword}</code>
            <button type="button" onClick={() => void copyPassword()}>
              Copy
            </button>
            {copied ? <span className="muted">Copied.</span> : null}
          </div>
          <div className="row-actions">
            <button
              type="button"
              onClick={() => {
                setGeneratedPassword(null);
                setCopied(false);
              }}
            >
              Done
            </button>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={pending !== null && status !== null}
        title={pending === 'unlock' ? 'Unlock account' : 'Reset link password'}
        message={
          status === null
            ? ''
            : pending === 'unlock'
              ? `Unlock link-password login for ${status.publicUserId}?`
              : `Reset the link password for ${status.publicUserId}? The old password stops working and any pending transfer is cancelled.`
        }
        confirmLabel={pending === 'unlock' ? 'Unlock' : 'Reset password'}
        onConfirm={() => void (pending === 'unlock' ? confirmUnlock() : confirmReset())}
        onCancel={() => setPending(null)}
        busy={busy}
      />
    </section>
  );
}
