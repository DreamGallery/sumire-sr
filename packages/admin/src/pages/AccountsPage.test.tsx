/**
 * Accounts screen: status rendering for every role, owner-only unlock and
 * password reset (generated password shown once, typed password validated
 * client-side), and server errors surfaced in the banner.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError, getLoginStatus, resetLinkPassword, unlockAccount } from '../api.ts';
import type { AccountLoginStatus, AdminSessionUser } from '../types.ts';
import { AccountsPage } from './AccountsPage.tsx';

vi.mock('../api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api.ts')>();
  return {
    ...actual,
    getLoginStatus: vi.fn(),
    unlockAccount: vi.fn(),
    resetLinkPassword: vi.fn(),
  };
});

function user(role: AdminSessionUser['role']): AdminSessionUser {
  return { id: `user-${role}`, username: role, role };
}

function status(overrides: Partial<AccountLoginStatus> = {}): AccountLoginStatus {
  return {
    publicUserId: 'ABC123',
    accountExists: true,
    hasPassword: true,
    failureCount: 0,
    windowStartedAt: null,
    lockedUntil: null,
    locked: false,
    lastFailureAt: null,
    ...overrides,
  };
}

/** A promise plus its resolve/reject, for controlling response order in tests. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.mocked(getLoginStatus).mockReset();
  vi.mocked(unlockAccount).mockReset();
  vi.mocked(resetLinkPassword).mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function lookup(writer: ReturnType<typeof userEvent.setup>, raw = 'abc123'): Promise<void> {
  await writer.type(screen.getByLabelText('Public user ID'), raw);
  await writer.click(screen.getByRole('button', { name: 'Look up' }));
  await screen.findByText('Account');
}

describe('AccountsPage', () => {
  it('looks up the trimmed upper-case id and renders an unlocked status', async () => {
    const writer = userEvent.setup();
    vi.mocked(getLoginStatus).mockResolvedValue(status({ failureCount: 2 }));
    render(<AccountsPage user={user('viewer')} />);

    await lookup(writer, '  abc123 ');

    expect(vi.mocked(getLoginStatus)).toHaveBeenCalledWith('ABC123');
    expect(screen.getByText('exists')).toBeTruthy();
    expect(screen.getByText('set')).toBeTruthy();
    expect(screen.getByText('2')).toBeTruthy();
    expect(screen.getByText('Not locked')).toBeTruthy();
  });

  it('renders a locked status with the local unlock time', async () => {
    const writer = userEvent.setup();
    vi.mocked(getLoginStatus).mockResolvedValue(
      status({
        locked: true,
        lockedUntil: '2026-01-01T12:00:00Z',
        failureCount: 5,
        windowStartedAt: '2026-01-01T11:50:00Z',
        lastFailureAt: '2026-01-01T11:59:00Z',
      }),
    );
    render(<AccountsPage user={user('viewer')} />);

    await lookup(writer);

    expect(screen.getByText(/^Locked until /)).toBeTruthy();
    expect(screen.queryByText('Not locked')).toBeNull();
    expect(screen.queryByText('—')).toBeNull();
  });

  it('preloads the id from the route', async () => {
    vi.mocked(getLoginStatus).mockResolvedValue(status());
    render(<AccountsPage id="abc123" user={user('viewer')} />);

    expect(await screen.findByText('exists')).toBeTruthy();
    expect(vi.mocked(getLoginStatus)).toHaveBeenCalledWith('ABC123');
    expect((screen.getByLabelText('Public user ID') as HTMLInputElement).value).toBe('ABC123');
  });

  it('shows status only to a viewer', async () => {
    const writer = userEvent.setup();
    vi.mocked(getLoginStatus).mockResolvedValue(status({ locked: true, lockedUntil: '2026-01-01T12:00:00Z' }));
    render(<AccountsPage user={user('viewer')} />);

    await lookup(writer);

    expect(screen.queryByRole('button', { name: 'Unlock' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reset link password' })).toBeNull();
    expect(screen.getByText('Only owners can unlock accounts or reset link passwords.')).toBeTruthy();
  });

  it('disables Unlock for an owner when the account is not locked', async () => {
    const writer = userEvent.setup();
    vi.mocked(getLoginStatus).mockResolvedValue(status());
    render(<AccountsPage user={user('owner')} />);

    await lookup(writer);

    expect((screen.getByRole('button', { name: 'Unlock' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('unlocks after confirmation and reloads the status', async () => {
    const writer = userEvent.setup();
    vi.mocked(getLoginStatus)
      .mockResolvedValueOnce(status({ locked: true, lockedUntil: '2026-01-01T12:00:00Z' }))
      .mockResolvedValueOnce(status());
    vi.mocked(unlockAccount).mockResolvedValue({
      publicUserId: 'ABC123',
      unlocked: true,
      hadLock: true,
    });
    render(<AccountsPage user={user('owner')} />);

    await lookup(writer);
    await writer.click(screen.getByRole('button', { name: 'Unlock' }));

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Unlock link-password login for ABC123?')).toBeTruthy();
    expect(vi.mocked(unlockAccount)).not.toHaveBeenCalled();

    await writer.click(within(dialog).getByRole('button', { name: 'Unlock' }));

    await waitFor(() => {
      expect(vi.mocked(unlockAccount)).toHaveBeenCalledWith('ABC123');
    });
    await waitFor(() => {
      expect(vi.mocked(getLoginStatus)).toHaveBeenCalledTimes(2);
    });
    expect(await screen.findByText('Unlocked link-password login for ABC123.')).toBeTruthy();
    expect(screen.getByText('Not locked')).toBeTruthy();
  });

  it('shows a generated password once and hides it after Done', async () => {
    const writer = userEvent.setup();
    vi.mocked(getLoginStatus).mockResolvedValue(status());
    vi.mocked(resetLinkPassword).mockResolvedValue({
      publicUserId: 'ABC123',
      password: 'abcd1234',
      generated: true,
    });
    render(<AccountsPage user={user('owner')} />);

    await lookup(writer);
    await writer.click(screen.getByRole('button', { name: 'Reset link password' }));

    const dialog = await screen.findByRole('alertdialog');
    expect(
      within(dialog).getByText(
        'Reset the link password for ABC123? The old password stops working and any pending transfer is cancelled.',
      ),
    ).toBeTruthy();
    await writer.click(within(dialog).getByRole('button', { name: 'Reset password' }));

    await waitFor(() => {
      expect(vi.mocked(resetLinkPassword)).toHaveBeenCalledWith('ABC123', undefined);
    });
    expect(await screen.findByText('New link password — shown once, copy it now')).toBeTruthy();
    expect(screen.getByText('abcd1234')).toBeTruthy();

    await writer.click(screen.getByRole('button', { name: 'Done' }));

    expect(screen.queryByText('abcd1234')).toBeNull();
    expect(screen.queryByText('New link password — shown once, copy it now')).toBeNull();
  });

  it('drops the generated password when another id is looked up', async () => {
    const writer = userEvent.setup();
    vi.mocked(getLoginStatus).mockResolvedValue(status());
    vi.mocked(resetLinkPassword).mockResolvedValue({
      publicUserId: 'ABC123',
      password: 'abcd1234',
      generated: true,
    });
    render(<AccountsPage user={user('owner')} />);

    await lookup(writer);
    await writer.click(screen.getByRole('button', { name: 'Reset link password' }));
    const dialog = await screen.findByRole('alertdialog');
    await writer.click(within(dialog).getByRole('button', { name: 'Reset password' }));
    expect(await screen.findByText('abcd1234')).toBeTruthy();

    const input = screen.getByLabelText('Public user ID');
    await writer.clear(input);
    await writer.type(input, 'other');
    await writer.click(screen.getByRole('button', { name: 'Look up' }));

    await waitFor(() => {
      expect(screen.queryByText('abcd1234')).toBeNull();
    });
  });

  it('shows only the newest lookup when responses resolve out of order', async () => {
    const writer = userEvent.setup();
    const slow = deferred<AccountLoginStatus>();
    const fast = deferred<AccountLoginStatus>();
    vi.mocked(getLoginStatus).mockReturnValueOnce(slow.promise).mockReturnValueOnce(fast.promise);
    const { rerender } = render(<AccountsPage user={user('viewer')} />);

    await writer.type(screen.getByLabelText('Public user ID'), 'aaa111');
    await writer.click(screen.getByRole('button', { name: 'Look up' }));
    expect(vi.mocked(getLoginStatus)).toHaveBeenCalledWith('AAA111');

    // The route id changes while the first lookup is still in flight.
    rerender(<AccountsPage id="bbb222" user={user('viewer')} />);
    await waitFor(() => {
      expect(vi.mocked(getLoginStatus)).toHaveBeenCalledWith('BBB222');
    });

    fast.resolve(status({ publicUserId: 'BBB222', failureCount: 3 }));
    expect(await screen.findByText('3')).toBeTruthy();

    slow.resolve(status({ publicUserId: 'AAA111', failureCount: 9 }));
    await waitFor(() => {
      expect(screen.queryByText('9')).toBeNull();
    });
    expect(screen.getByText('3')).toBeTruthy();
    expect((screen.getByLabelText('Public user ID') as HTMLInputElement).value).toBe('BBB222');
  });

  it('resets the reset form when another id is looked up', async () => {
    const writer = userEvent.setup();
    vi.mocked(getLoginStatus).mockResolvedValue(status());
    render(<AccountsPage user={user('owner')} />);

    await lookup(writer);
    await writer.click(screen.getByRole('radio', { name: 'Set a password' }));
    const passwordInput = screen.getByLabelText('New link password') as HTMLInputElement;
    await writer.type(passwordInput, 'abcd1234');
    expect(passwordInput.value).toBe('abcd1234');

    const idField = screen.getByLabelText('Public user ID');
    await writer.clear(idField);
    await writer.type(idField, 'other1');
    await writer.click(screen.getByRole('button', { name: 'Look up' }));

    await waitFor(() => {
      expect(vi.mocked(getLoginStatus)).toHaveBeenLastCalledWith('OTHER1');
    });
    await waitFor(() => {
      expect(
        (screen.getByRole('radio', { name: 'Generate a new password' }) as HTMLInputElement).checked,
      ).toBe(true);
    });
    expect(screen.queryByLabelText('New link password')).toBeNull();
  });

  it('drops a shown generated password when the route id changes', async () => {
    const writer = userEvent.setup();
    vi.mocked(getLoginStatus).mockResolvedValue(status());
    vi.mocked(resetLinkPassword).mockResolvedValue({
      publicUserId: 'ABC123',
      password: 'abcd1234',
      generated: true,
    });
    const { rerender } = render(<AccountsPage id="abc123" user={user('owner')} />);

    expect(await screen.findByText('exists')).toBeTruthy();
    await writer.click(screen.getByRole('button', { name: 'Reset link password' }));
    const dialog = await screen.findByRole('alertdialog');
    await writer.click(within(dialog).getByRole('button', { name: 'Reset password' }));
    expect(await screen.findByText('abcd1234')).toBeTruthy();

    const other = deferred<AccountLoginStatus>();
    vi.mocked(getLoginStatus).mockReset();
    vi.mocked(getLoginStatus).mockReturnValue(other.promise);
    rerender(<AccountsPage id="other1" user={user('owner')} />);

    // Nothing from ABC123 stays on screen while OTHER1 loads.
    expect(screen.queryByText('abcd1234')).toBeNull();
    expect(screen.queryByText('Account')).toBeNull();

    other.resolve(status({ publicUserId: 'OTHER1', failureCount: 7 }));
    expect(await screen.findByText('7')).toBeTruthy();
    expect(vi.mocked(getLoginStatus)).toHaveBeenLastCalledWith('OTHER1');
  });

  it('sends a typed password, shows the updated message and clears the input', async () => {
    const writer = userEvent.setup();
    vi.mocked(getLoginStatus).mockResolvedValue(status());
    vi.mocked(resetLinkPassword).mockResolvedValue({ publicUserId: 'ABC123', generated: false });
    render(<AccountsPage user={user('owner')} />);

    await lookup(writer);
    await writer.click(screen.getByRole('radio', { name: 'Set a password' }));

    const input = screen.getByLabelText('New link password') as HTMLInputElement;
    const submit = screen.getByRole('button', { name: 'Reset link password' }) as HTMLButtonElement;
    expect(screen.getByText('8–16 letters or digits')).toBeTruthy();
    expect(submit.disabled).toBe(true);

    await writer.type(input, 'short');
    expect(submit.disabled).toBe(true);
    expect(screen.getByText('Link passwords are 8–16 letters or digits.')).toBeTruthy();

    await writer.clear(input);
    await writer.type(input, 'abcd1234');
    expect(submit.disabled).toBe(false);

    await writer.click(submit);
    const dialog = await screen.findByRole('alertdialog');
    await writer.click(within(dialog).getByRole('button', { name: 'Reset password' }));

    await waitFor(() => {
      expect(vi.mocked(resetLinkPassword)).toHaveBeenCalledWith('ABC123', 'abcd1234');
    });
    expect(await screen.findByText('Link password updated.')).toBeTruthy();
    expect(input.value).toBe('');
  });

  it('keeps reset disabled when the account does not exist', async () => {
    const writer = userEvent.setup();
    vi.mocked(getLoginStatus).mockResolvedValue(status({ accountExists: false, hasPassword: false }));
    render(<AccountsPage user={user('owner')} />);

    await lookup(writer);

    expect(screen.getByText('not found')).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Reset link password' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole('radio', { name: 'Generate a new password' }) as HTMLInputElement).disabled,
    ).toBe(true);
  });

  it('shows a malformed-id 400 in the banner', async () => {
    const writer = userEvent.setup();
    vi.mocked(getLoginStatus).mockRejectedValue(new ApiError(400, { error: 'invalid public user id' }));
    render(<AccountsPage user={user('viewer')} />);

    await writer.type(screen.getByLabelText('Public user ID'), 'bad id!');
    await writer.click(screen.getByRole('button', { name: 'Look up' }));

    expect((await screen.findByRole('alert')).textContent).toContain('invalid public user id');
    expect(screen.queryByText('Account')).toBeNull();
  });

  it('shows a reset 404 in the banner', async () => {
    const writer = userEvent.setup();
    vi.mocked(getLoginStatus).mockResolvedValue(status());
    vi.mocked(resetLinkPassword).mockRejectedValue(new ApiError(404, { error: 'account not found' }));
    render(<AccountsPage user={user('owner')} />);

    await lookup(writer);
    await writer.click(screen.getByRole('button', { name: 'Reset link password' }));
    const dialog = await screen.findByRole('alertdialog');
    await writer.click(within(dialog).getByRole('button', { name: 'Reset password' }));

    expect((await screen.findByRole('alert')).textContent).toContain('account not found');
    expect(screen.queryByText('New link password — shown once, copy it now')).toBeNull();
  });
});
