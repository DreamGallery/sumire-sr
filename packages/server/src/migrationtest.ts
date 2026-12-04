import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';

// This suite uses app.inject(), which needs a plain HTTP/1.1 instance. Force
// the flags off before config.ts is evaluated (all app imports are dynamic).
process.env.TLS = '0';
process.env.HTTP2 = '0';
// Invite mode is what these tests exercise; the mode is read per call.
process.env.SUMIRE_REGISTRATION = 'invite';
// Test-only wire key: keeps the real secret out of the test and out of .env.
if (!process.env.WIRE_SEC_KEY) process.env.WIRE_SEC_KEY = 'migrationtest-wire-key';
delete process.env.SUMIRE_ADMIN_TOKEN;

const { requireData } = await import('./testing/requireData.ts');
await requireData({ captures: true, db: true });

const { buildServer } = await import('./server.ts');
const { encrypt, decrypt } = await import('./gateway/crypto.ts');
const { endpoints } = await import('@sumire-sr/protocol/gen/endpoints.ts');
const { decodeMessage, encodeMessage, msgRegistry, Reader, Writer } = await import('@sumire-sr/protocol/runtime/proto.ts');
await import('@sumire-sr/protocol/gen/registry.ts');
const { db, client } = await import('./db/client.ts');
const { accounts, players, accountCredentials, invites, loginLockouts, adminUsers } = await import('./db/schema.ts');
const { createInvite, revokeInvite } = await import('./db/invites.ts');
const { getCredentials, setOnetimeToken, upsertPassword } = await import('./db/credentials.ts');
const { clearLockout, getLockout, isLocked, LOCKOUT_DURATION_MS, LOCKOUT_WINDOW_MS } = await import('./db/loginLockouts.ts');
const { drizzleAdminStore } = await import('./services/admin/store.drizzle.ts');
const { hashAdminPassword } = await import('./services/admin/auth.ts');
const { NOT_IMPLEMENTED_MESSAGE, isAppRpcError } = await import('./services/errors.ts');
const { dispatchRpc } = await import('./services/router.ts');
const { hasHandler } = await import('./services/handlers.ts');
const { SANDBOX_BLOCKED_RPCS } = await import('./profiles/sandbox/blockedRpcs.ts');
const { deleteTestPlayers } = await import('./testing/deleteTestPlayers.ts');
const passwords = await import('./auth/passwords.ts');
const tokens = await import('./auth/firebaseTokens.ts');
const { mintToken } = await import('./auth/jwt.ts');
const { ADMIN_TOKEN } = await import('./config.ts');
const { message } = await import('./messages.ts');

let pass = 0;
let fail = 0;
function check(label: string, cond: boolean, detail?: unknown): void {
  if (cond) {
    pass++;
    console.log(`PASS ${label}`);
    return;
  }
  fail++;
  const extra =
    detail === undefined ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
  console.error(`FAIL ${label}${extra}`);
}

function encodeReq(shapeName: string, obj: Record<string, unknown> = {}): Buffer {
  const shape = msgRegistry.get(shapeName);
  if (!shape) throw new Error(`no schema registered for ${shapeName}`);
  const w = new Writer();
  encodeMessage(shape, obj, w);
  return Buffer.from(w.toBytes());
}

function decodeResp(shapeName: string, bytes: Buffer): any {
  const shape = msgRegistry.get(shapeName);
  if (!shape) throw new Error(`no schema registered for ${shapeName}`);
  return decodeMessage(shape, new Reader(Uint8Array.from(bytes)));
}

function fakeRequest(token?: string, ip = '127.0.0.1'): any {
  return {
    headers: token ? { 'x-auth-token': token } : {},
    ip,
    log: { info() {}, warn() {}, error() {} },
  };
}

async function expectAppError(
  label: string,
  code: number,
  message: string,
  fn: () => Promise<unknown>,
  action?: string,
): Promise<void> {
  try {
    await fn();
    check(label, false, 'no error thrown');
  } catch (e: any) {
    check(
      label,
      isAppRpcError(e) && e.code === code && e.message === message && (action === undefined || e.action === action),
      { code: e?.code, action: e?.action, message: e?.message },
    );
  }
}

const app = buildServer();
const createdAccountIds: string[] = [];
const createdInviteIds: number[] = [];
const lockoutUserIds = new Set<string>();
let createdAdminId: string | undefined;

async function rpcHttp(name: string, reqBytes: Buffer, token?: string, ip = '127.0.0.1') {
  const res = await app.inject({
    method: 'POST',
    url: '/api.' + name.replace(':', '/'),
    headers: {
      'content-type': 'application/x-protobuf',
      ...(token ? { 'x-auth-token': token } : {}),
    },
    remoteAddress: ip,
    payload: encrypt(reqBytes, Buffer.from('0000000000000000')),
  });
  return res;
}

// ---------------------------------------------------------------------------
// Password + token helpers (pure, no DB)
// ---------------------------------------------------------------------------

check('valid password: 8 alphanumeric chars', passwords.isValidLinkPassword('abcd1234'));
check('valid password: 16 alphanumeric chars', passwords.isValidLinkPassword('A1b2C3d4E5f6G7h8'));
check('invalid password: 7 chars', !passwords.isValidLinkPassword('abcd123'));
check('invalid password: 17 chars', !passwords.isValidLinkPassword('a'.repeat(17)));
check('invalid password: punctuation', !passwords.isValidLinkPassword('abcd-123'));
check('invalid password: empty', !passwords.isValidLinkPassword(''));

const hash = passwords.hashPassword('abcd1234');
check('hash uses the scrypt$N$r$p$salt$key format', /^scrypt\$16384\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/.test(hash));
check('hash verifies its own password', passwords.verifyPassword('abcd1234', hash));
check('hash rejects a different password', !passwords.verifyPassword('abcd1235', hash));
check('hash rejects malformed stored values', !passwords.verifyPassword('abcd1234', 'plaintext'));
check('two hashes of the same password use different salts', passwords.hashPassword('abcd1234') !== hash);

const token = passwords.randomToken();
check('random token is base64url of 16 bytes', Buffer.from(token, 'base64url').length === 16 && /^[A-Za-z0-9_-]+$/.test(token));
check('sha256Hex is deterministic and 64 hex chars', passwords.sha256Hex(token) === passwords.sha256Hex(token) && /^[0-9a-f]{64}$/.test(passwords.sha256Hex(token)));
const generatedPassword = passwords.generateLinkPassword(12);
check('generated password is valid and 12 chars', generatedPassword.length === 12 && passwords.isValidLinkPassword(generatedPassword));

// ---------------------------------------------------------------------------
// Messages (pure)
// ---------------------------------------------------------------------------

check('message(notImplemented) matches NOT_IMPLEMENTED_MESSAGE', message('notImplemented') === NOT_IMPLEMENTED_MESSAGE);
// `message()` reads SUMIRE_LANG per call, so an unknown language can be probed
// in-process: it must fall back to English.
const previousLang = process.env.SUMIRE_LANG;
process.env.SUMIRE_LANG = 'zz';
check('unknown SUMIRE_LANG falls back to English', message('notImplemented') === 'This feature is not implemented yet.');
if (previousLang === undefined) delete process.env.SUMIRE_LANG;
else process.env.SUMIRE_LANG = previousLang;

// Both an unknown user id and a wrong password answer with this exact text.
check(
  'message(idOrPasswordIncorrect) is the unified login failure text',
  message('idOrPasswordIncorrect') === 'Incorrect information. Check your ID and link password and try again.',
);

// ---------------------------------------------------------------------------
// DB-backed tests
// ---------------------------------------------------------------------------

let dbReady = true;
try {
  await db.select().from(accountCredentials).limit(1);
  await db.select().from(loginLockouts).limit(1);
} catch (e: any) {
  dbReady = false;
  console.log(`skipped DB tests: login flow migrations are not applied (${e?.message})`);
}

if (dbReady) {
  const acctIdA = randomUUID();
  const uidA = tokens.generateFirebaseUid();
  const seedIdA = 'MIG00001';
  lockoutUserIds.add(seedIdA);
  await clearLockout(seedIdA);
  const playerIdA = randomUUID();
  createdAccountIds.push(acctIdA);
  await db.insert(accounts).values({
    id: acctIdA,
    firebaseUid: uidA,
    seedId: seedIdA,
    displayName: 'Migrator',
    lastLoginAt: new Date(),
  });
  await db.insert(players).values({
    id: playerIdA,
    accountId: acctIdA,
    name: 'Migrator',
    level: 7,
    exp: 42,
    gold: 0,
    freeJewel: 0,
    data: { publicUserId: seedIdA },
  });

  const tokenA = mintToken({ sub: acctIdA, seedId: seedIdA });
  const guestToken = mintToken({ sub: 'guest', guest: true, uid: tokens.generateFirebaseUid() });
  const setPassword = (password: string, auth?: string) =>
    dispatchRpc(
      'Migration:SetPassword',
      encodeReq(endpoints.Migration.SetPassword.request, { Password: password }),
      fakeRequest(auth),
    );
  const migrate = (userId: string, password: string, auth?: string, ip = '127.0.0.1') =>
    dispatchRpc(
      'Migration:MigratePassword',
      encodeReq(endpoints.Migration.MigratePassword.request, { UserId: userId, Password: password }),
      fakeRequest(auth, ip),
    );

  // Migration:List -----------------------------------------------------------
  const listBound = decodeResp(
    endpoints.Migration.List.response,
    await dispatchRpc('Migration:List', Buffer.alloc(0), fakeRequest(tokenA)),
  );
  // Proto bools decode as numbers and false is omitted on the wire.
  check('Migration:List reports no Password before one is set', !listBound.Password);
  check(
    'Migration:List reports no social providers',
    !listBound.Apple && !listBound.Google && !listBound.Facebook && !listBound.Twitter,
  );
  const listGuest = decodeResp(
    endpoints.Migration.List.response,
    await dispatchRpc('Migration:List', Buffer.alloc(0), fakeRequest(guestToken)),
  );
  check('Migration:List for a guest reports nothing linked', !listGuest.Password);

  // Migration:SetPassword ----------------------------------------------------
  await expectAppError(
    'Migration:SetPassword rejects an invalid password with 3004',
    3004,
    message('invalidPassword'),
    () => setPassword('short', tokenA),
  );
  check('invalid SetPassword did not create credentials', (await getCredentials(acctIdA)) === undefined);
  await expectAppError(
    'Migration:SetPassword requires a non-guest session',
    2004,
    message('inviteOnlyBlocked'),
    () => setPassword('password1', guestToken),
  );

  const setResp = await setPassword('password1', tokenA);
  check('Migration:SetPassword accepts a valid password', setResp.length >= 0);
  const credentialA = await getCredentials(acctIdA);
  const listSet = decodeResp(
    endpoints.Migration.List.response,
    await dispatchRpc('Migration:List', Buffer.alloc(0), fakeRequest(tokenA)),
  );
  check('Migration:List reports Password for a credential-holding account', Boolean(listSet.Password));
  check(
    'SetPassword stored a verifiable hash and no one-time token',
    !!credentialA && passwords.verifyPassword('password1', credentialA.passwordHash) && credentialA.onetimeTokenHash === null,
  );

  // Migration:MigratePassword ------------------------------------------------
  await expectAppError(
    'MigratePassword on the current account is rejected',
    3003,
    message('ownAccount'),
    () => migrate(seedIdA, 'password1', tokenA),
    'continue_dialog',
  );

  const migrated = decodeResp(
    endpoints.Migration.MigratePassword.response,
    await migrate(seedIdA.toLowerCase(), 'password1'),
  );
  check('MigratePassword succeeds for a guest with the right password', Boolean(migrated.Success));
  check('MigratePassword returns the account public id', migrated.LinkedUserId === seedIdA);
  check(
    'MigratePassword returns the linked user summary',
    migrated.LinkedUser?.Name === 'Migrator' && migrated.LinkedUser?.ManagerLevel === 7 && migrated.LinkedUser?.ManagerExp === 42,
  );
  check(
    'MigratePassword returns a one-time token',
    typeof migrated.OnetimeToken === 'string' && migrated.OnetimeToken.length > 0,
  );

  const executed = decodeResp(
    endpoints.Migration.Execute.response,
    await dispatchRpc(
      'Migration:Execute',
      encodeReq(endpoints.Migration.Execute.request, { OnetimeToken: migrated.OnetimeToken }),
      fakeRequest(),
    ),
  );
  check(
    'Execute mints a custom token for the account firebase uid',
    tokens.verifyCustomToken(executed.Token)?.uid === uidA,
  );
  await expectAppError(
    'Execute cannot reuse a consumed token',
    3009,
    message('expiredToken'),
    () =>
      dispatchRpc(
        'Migration:Execute',
        encodeReq(endpoints.Migration.Execute.request, { OnetimeToken: migrated.OnetimeToken }),
        fakeRequest(),
      ),
  );

  // Invite-created account (NULL firebase uid) gets bound on Execute ---------
  const acctIdB = randomUUID();
  const seedIdB = 'MIG00002';
  lockoutUserIds.add(seedIdB);
  await clearLockout(seedIdB);
  createdAccountIds.push(acctIdB);
  await db.insert(accounts).values({
    id: acctIdB,
    firebaseUid: null,
    seedId: seedIdB,
    displayName: 'Invitee',
    lastLoginAt: new Date(),
  });
  await db.insert(players).values({
    id: randomUUID(),
    accountId: acctIdB,
    name: 'Invitee',
    level: 1,
    exp: 0,
    gold: 0,
    freeJewel: 0,
    data: { publicUserId: seedIdB },
  });
  await upsertPassword(acctIdB, passwords.hashPassword('password2'));

  const migratedB = decodeResp(
    endpoints.Migration.MigratePassword.response,
    await migrate(seedIdB, 'password2'),
  );
  const executedB = decodeResp(
    endpoints.Migration.Execute.response,
    await dispatchRpc(
      'Migration:Execute',
      encodeReq(endpoints.Migration.Execute.request, { OnetimeToken: migratedB.OnetimeToken }),
      fakeRequest(),
    ),
  );
  const [acctB] = await db.select().from(accounts).where(eq(accounts.id, acctIdB)).limit(1);
  check(
    'Execute binds a fresh firebase uid for a NULL-uid account',
    !!acctB?.firebaseUid && /^[0-9A-Za-z]{28}$/.test(acctB.firebaseUid),
  );
  check(
    'Execute custom token matches the newly bound uid',
    tokens.verifyCustomToken(executedB.Token)?.uid === acctB?.firebaseUid,
  );

  // Unified id/password failure ---------------------------------------------
  // An unknown public id and a known id with a wrong password must be
  // indistinguishable to the client: same code, action and dialog text. Each
  // check uses its own client ip so the failure counters stay isolated from
  // the rate-limit section below.
  const ID_OR_PASSWORD_INCORRECT = message('idOrPasswordIncorrect');
  lockoutUserIds.add('MIG99999');
  lockoutUserIds.add('MIG99998');
  await clearLockout('MIG99999');
  await clearLockout('MIG99998');
  await expectAppError(
    'MigratePassword with an unknown user id reports 3003/continue_dialog',
    3003,
    ID_OR_PASSWORD_INCORRECT,
    () => migrate('MIG99999', 'password1', undefined, '203.0.113.11'),
    'continue_dialog',
  );
  await expectAppError(
    'MigratePassword with a known user id and a wrong password reports 3003/continue_dialog',
    3003,
    ID_OR_PASSWORD_INCORRECT,
    () => migrate(seedIdA, 'wrongpass', undefined, '203.0.113.12'),
    'continue_dialog',
  );

  // Same check one layer up: the HTTP response the client actually receives
  // must be identical apart from x-server-time.
  const unknownHttp = await rpcHttp(
    'Migration:MigratePassword',
    encodeReq(endpoints.Migration.MigratePassword.request, { UserId: 'MIG99998', Password: 'password1' }),
    undefined,
    '203.0.113.21',
  );
  const wrongPasswordHttp = await rpcHttp(
    'Migration:MigratePassword',
    encodeReq(endpoints.Migration.MigratePassword.request, { UserId: seedIdA, Password: 'wrongpass' }),
    undefined,
    '203.0.113.22',
  );
  const clientView = (res: any) => ({
    status: res.statusCode,
    code: res.headers['x-error-code'],
    action: res.headers['x-error-action'],
    grpcStatus: res.headers['grpc-status'],
    grpcMessage: res.headers['grpc-message'],
    messageBin: res.headers['x-error-message-bin'],
    body: res.body,
  });
  check(
    'unknown id and wrong password produce identical client responses',
    JSON.stringify(clientView(unknownHttp)) === JSON.stringify(clientView(wrongPasswordHttp)),
    { unknown: clientView(unknownHttp), wrongPassword: clientView(wrongPasswordHttp) },
  );
  check(
    'the unified failure carries the updated login failure text as x-error-message-bin',
    Buffer.from(String(wrongPasswordHttp.headers['x-error-message-bin']), 'base64').toString('utf8') ===
      'Incorrect information. Check your ID and link password and try again.',
  );
  check(
    'the unified failure keeps the dialog text out of the response body',
    !unknownHttp.body.includes('Incorrect information. Check your ID and link password and try again.'),
  );

  // Persistent lockout and per-IP rate limiting -------------------------------
  const acctIdC = randomUUID();
  const seedIdC = 'MIG00003';
  lockoutUserIds.add(seedIdC);
  await clearLockout(seedIdC);
  createdAccountIds.push(acctIdC);
  await db.insert(accounts).values({
    id: acctIdC,
    firebaseUid: null,
    seedId: seedIdC,
    displayName: 'Limited',
    lastLoginAt: new Date(),
  });
  await upsertPassword(acctIdC, passwords.hashPassword('password3'));

  const adminStore = drizzleAdminStore();
  const adminId = randomUUID();
  const adminUsername = `mig-${adminId.replaceAll('-', '').slice(0, 20)}`;
  createdAdminId = adminId;
  await adminStore.create({
    id: adminId,
    username: adminUsername,
    passwordHash: hashAdminPassword('migration-admin-password'),
    role: 'owner',
    disabled: false,
  });
  const adminLogin = await app.inject({
    method: 'POST',
    url: '/sumire/admin/login',
    payload: { username: adminUsername, password: 'migration-admin-password' },
  });
  check('admin owner session logs in', adminLogin.statusCode === 200, adminLogin.body);
  const setCookies = adminLogin.headers['set-cookie'];
  const cookieLine = (Array.isArray(setCookies) ? setCookies : [setCookies])
    .find((value) => typeof value === 'string' && value.startsWith('sumire_admin='));
  assert.ok(cookieLine, 'expected an admin session cookie');
  const adminHeaders = {
    cookie: cookieLine.split(';')[0],
    'x-sumire-csrf': String(adminLogin.json().csrfToken),
  };
  const loginStatusUrl = `/sumire/admin/accounts/${seedIdC}/login-status`;
  const unlockUrl = `/sumire/admin/accounts/${seedIdC}/unlock`;
  const accountLocked = message('accountLocked');
  const rateLimited = message('rateLimited');

  const unauthStatus = await app.inject({ method: 'GET', url: loginStatusUrl });
  check('admin login-status rejects an unauthenticated request', unauthStatus.statusCode === 401);
  const unauthUnlock = await app.inject({ method: 'POST', url: unlockUrl });
  check('admin unlock rejects an unauthenticated request', unauthUnlock.statusCode === 401);

  // First wrong attempt goes over HTTP to prove the 3003 app-error headers.
  const wrongHttp = await rpcHttp(
    'Migration:MigratePassword',
    encodeReq(endpoints.Migration.MigratePassword.request, { UserId: seedIdC, Password: 'wrongpass' }),
    undefined,
    '203.0.113.40',
  );
  check('wrong password answers with app error code 3003 in the header', wrongHttp.headers['x-error-code'] === '3003');
  check('wrong password answers with the continue_dialog action', wrongHttp.headers['x-error-action'] === 'continue_dialog');
  check(
    'wrong password HTTP response keeps the dialog text off the wire',
    !wrongHttp.body.includes(message('idOrPasswordIncorrect')),
  );

  for (let i = 0; i < 3; i += 1) {
    await expectAppError(
      `wrong password failure ${i + 2} reports the generic login failure`,
      3003,
      message('idOrPasswordIncorrect'),
      () => migrate(seedIdC, 'wrongpass', undefined, '203.0.113.40'),
      'continue_dialog',
    );
  }
  await expectAppError(
    'fifth wrong password trips the persistent account lock',
    3003,
    accountLocked,
    () => migrate(seedIdC, 'wrongpass', undefined, '203.0.113.40'),
    'continue_dialog',
  );
  const lockedRow = await getLockout(seedIdC);
  check(
    'fifth failure stores five failures and a future lock expiry',
    lockedRow?.failureCount === 5 && isLocked(lockedRow, new Date()),
  );
  await expectAppError(
    'fifth wrong password also trips the per-ip rate limit',
    3003,
    rateLimited,
    () => migrate(seedIdC, 'password3', undefined, '203.0.113.40'),
    'continue_dialog',
  );
  await expectAppError(
    'correct password from a fresh ip is still rejected while locked',
    3003,
    accountLocked,
    () => migrate(seedIdC, 'password3', undefined, '203.0.113.41'),
    'continue_dialog',
  );

  // Expired lock: status keeps the stored values, but login is allowed again.
  await db
    .update(loginLockouts)
    .set({
      lockedUntil: new Date(Date.now() - 60_000),
      windowStartedAt: new Date(Date.now() - LOCKOUT_WINDOW_MS - 60_000),
    })
    .where(eq(loginLockouts.userId, seedIdC));
  const expiredStatus = await app.inject({
    method: 'GET',
    url: loginStatusUrl,
    headers: { cookie: adminHeaders.cookie },
  });
  check(
    'admin login-status reports an expired lock as unlocked with stored values',
    expiredStatus.statusCode === 200 &&
      expiredStatus.json().locked === false &&
      expiredStatus.json().failureCount === 5 &&
      typeof expiredStatus.json().lockedUntil === 'string',
    expiredStatus.body,
  );
  const afterExpiry = decodeResp(
    endpoints.Migration.MigratePassword.response,
    await migrate(seedIdC, 'password3', undefined, '203.0.113.42'),
  );
  check('correct password succeeds after lock expiry', Boolean(afterExpiry.Success));
  check('successful login clears the lockout row', (await getLockout(seedIdC)) === undefined);

  // A fixed window is not extended by each failure: an old window starts over.
  for (let i = 0; i < 4; i += 1) {
    await expectAppError(
      `window setup failure ${i + 1} reports the generic login failure`,
      3003,
      message('idOrPasswordIncorrect'),
      () => migrate(seedIdC, 'wrongpass', undefined, '203.0.113.50'),
      'continue_dialog',
    );
  }
  const fourFailures = await getLockout(seedIdC);
  check('four failures stay below the lock threshold', fourFailures?.failureCount === 4 && !isLocked(fourFailures, new Date()));
  await db
    .update(loginLockouts)
    .set({ windowStartedAt: new Date(Date.now() - LOCKOUT_WINDOW_MS - 60_000) })
    .where(eq(loginLockouts.userId, seedIdC));
  const beforeWindowReset = Date.now();
  await expectAppError(
    'failure after the fixed window expires starts a new window',
    3003,
    message('idOrPasswordIncorrect'),
    () => migrate(seedIdC, 'wrongpass', undefined, '203.0.113.51'),
    'continue_dialog',
  );
  const resetWindow = await getLockout(seedIdC);
  check(
    'new window resets failure count to one and leaves the account unlocked',
    resetWindow?.failureCount === 1 &&
      resetWindow.lockedUntil === null &&
      (resetWindow.windowStartedAt?.getTime() ?? 0) >= beforeWindowReset - 1,
  );

  for (let i = 0; i < 3; i += 1) {
    await expectAppError(
      `admin unlock setup failure ${i + 1} stays below the threshold`,
      3003,
      message('idOrPasswordIncorrect'),
      () => migrate(seedIdC, 'wrongpass', undefined, '203.0.113.51'),
      'continue_dialog',
    );
  }
  await expectAppError(
    'admin unlock setup reaches the fifth failure and locks',
    3003,
    accountLocked,
    () => migrate(seedIdC, 'wrongpass', undefined, '203.0.113.51'),
    'continue_dialog',
  );
  const lockedStatus = await app.inject({
    method: 'GET',
    url: loginStatusUrl.toLowerCase(),
    headers: { cookie: adminHeaders.cookie },
  });
  check(
    'admin login-status normalizes the id and reports five failures while locked',
    lockedStatus.statusCode === 200 &&
      lockedStatus.json().publicUserId === seedIdC &&
      lockedStatus.json().accountExists === true &&
      lockedStatus.json().hasPassword === true &&
      lockedStatus.json().failureCount === 5 &&
      lockedStatus.json().locked === true,
    lockedStatus.body,
  );
  const unlocked = await app.inject({
    method: 'POST',
    url: unlockUrl,
    headers: adminHeaders,
  });
  check(
    'admin unlock removes the lockout row',
    unlocked.statusCode === 200 &&
      unlocked.json().publicUserId === seedIdC &&
      unlocked.json().unlocked === true &&
      unlocked.json().hadLock === true,
    unlocked.body,
  );
  const unlockedStatus = await app.inject({
    method: 'GET',
    url: loginStatusUrl,
    headers: { cookie: adminHeaders.cookie },
  });
  check(
    'admin login-status is empty after unlock',
    unlockedStatus.statusCode === 200 &&
      unlockedStatus.json().failureCount === 0 &&
      unlockedStatus.json().windowStartedAt === null &&
      unlockedStatus.json().lockedUntil === null &&
      unlockedStatus.json().locked === false &&
      unlockedStatus.json().lastFailureAt === null,
    unlockedStatus.body,
  );
  const afterUnlock = decodeResp(
    endpoints.Migration.MigratePassword.response,
    await migrate(seedIdC, 'password3', undefined, '203.0.113.51'),
  );
  check('correct password succeeds from the same ip after admin unlock', Boolean(afterUnlock.Success));

  // Unlocking one id must not erase another id's failures from the same IP.
  const sharedFailureIp = '203.0.113.51';
  const otherUserId = 'MIG99996';
  lockoutUserIds.add(otherUserId);
  await clearLockout(otherUserId);
  await expectAppError(
    'shared-ip setup records one failure for the unlocked user',
    3003,
    message('idOrPasswordIncorrect'),
    () => migrate(seedIdC.toLowerCase(), 'wrongpass', undefined, sharedFailureIp),
    'continue_dialog',
  );
  for (let i = 0; i < 4; i += 1) {
    await expectAppError(
      `shared-ip other-user failure ${i + 1} reports the generic login failure`,
      3003,
      message('idOrPasswordIncorrect'),
      () => migrate(otherUserId, 'password1', undefined, sharedFailureIp),
      'continue_dialog',
    );
  }
  const selectiveUnlock = await app.inject({
    method: 'POST',
    url: unlockUrl,
    headers: adminHeaders,
  });
  check(
    'admin unlock succeeds while another id has failures from the same ip',
    selectiveUnlock.statusCode === 200 && selectiveUnlock.json().unlocked === true,
    selectiveUnlock.body,
  );
  await expectAppError(
    'fifth shared-ip failure for the other user still reaches its account lock',
    3003,
    accountLocked,
    () => migrate(otherUserId, 'password1', undefined, sharedFailureIp),
    'continue_dialog',
  );
  await expectAppError(
    'unlocking one user leaves the other user failures counted by the ip limiter',
    3003,
    rateLimited,
    () => migrate(seedIdC, 'password3', undefined, sharedFailureIp),
    'continue_dialog',
  );

  const invalidStatus = await app.inject({
    method: 'GET',
    url: '/sumire/admin/accounts/not-valid/login-status',
    headers: { cookie: adminHeaders.cookie },
  });
  check('admin login-status rejects an invalid user id', invalidStatus.statusCode === 400 && invalidStatus.json().error === 'invalid user id');
  const invalidUnlock = await app.inject({
    method: 'POST',
    url: '/sumire/admin/accounts/not-valid/unlock',
    headers: adminHeaders,
  });
  check('admin unlock rejects an invalid user id', invalidUnlock.statusCode === 400 && invalidUnlock.json().error === 'invalid user id');

  // Unknown ids get the same persistent lock, with no account-existence leak.
  const unknownLockId = 'MIG99997';
  lockoutUserIds.add(unknownLockId);
  await clearLockout(unknownLockId);
  for (let i = 0; i < 4; i += 1) {
    await expectAppError(
      `unknown user lockout failure ${i + 1} reports the generic login failure`,
      3003,
      message('idOrPasswordIncorrect'),
      () => migrate(unknownLockId, 'password1', undefined, '203.0.113.60'),
      'continue_dialog',
    );
  }
  await expectAppError(
    'unknown user id locks after five failures',
    3003,
    accountLocked,
    () => migrate(unknownLockId, 'password1', undefined, '203.0.113.60'),
    'continue_dialog',
  );
  await expectAppError(
    'unknown user id stays locked for a later attempt from a fresh ip',
    3003,
    accountLocked,
    () => migrate(unknownLockId, 'password1', undefined, '203.0.113.61'),
    'continue_dialog',
  );
  check('unknown user id persists a five-failure lockout row', (await getLockout(unknownLockId))?.failureCount === 5);

  // Admin password reset clears lockouts and pending one-time tokens. --------
  const acctIdD = randomUUID();
  const seedIdD = 'MIG00004';
  lockoutUserIds.add(seedIdD);
  await clearLockout(seedIdD);
  createdAccountIds.push(acctIdD);
  await db.insert(accounts).values({
    id: acctIdD,
    firebaseUid: null,
    seedId: seedIdD,
    displayName: 'Resettable',
    lastLoginAt: new Date(),
  });
  await db.insert(players).values({
    id: randomUUID(),
    accountId: acctIdD,
    name: 'Resettable',
    level: 1,
    exp: 0,
    gold: 0,
    freeJewel: 0,
    data: { publicUserId: seedIdD },
  });
  await upsertPassword(acctIdD, passwords.hashPassword('password4'));
  await setOnetimeToken(
    acctIdD,
    passwords.sha256Hex('pending-reset-token'),
    new Date(Date.now() + 10 * 60 * 1000),
  );
  for (let i = 0; i < 4; i += 1) {
    await expectAppError(
      `admin reset setup failure ${i + 1} stays below the threshold`,
      3003,
      message('idOrPasswordIncorrect'),
      () => migrate(seedIdD, 'wrongpass', undefined, '203.0.113.70'),
      'continue_dialog',
    );
  }
  await expectAppError(
    'admin reset setup locks the account',
    3003,
    accountLocked,
    () => migrate(seedIdD, 'wrongpass', undefined, '203.0.113.70'),
    'continue_dialog',
  );
  await expectAppError(
    'admin reset setup also trips the per-ip rate limit',
    3003,
    rateLimited,
    () => migrate(seedIdD, 'password4', undefined, '203.0.113.70'),
    'continue_dialog',
  );
  const resetUrl = `/sumire/admin/accounts/${seedIdD}/reset-password`;
  const invalidTypedReset = await app.inject({
    method: 'POST',
    url: resetUrl,
    headers: adminHeaders,
    payload: { password: 'short' },
  });
  check(
    'admin reset rejects an invalid typed password with 400',
    invalidTypedReset.statusCode === 400 &&
      invalidTypedReset.json().error === 'Link password must be 8-16 letters and digits.',
    invalidTypedReset.body,
  );
  check('invalid admin reset leaves the account lock intact', isLocked(await getLockout(seedIdD), new Date()));

  const generatedReset = await app.inject({
    method: 'POST',
    url: resetUrl,
    headers: adminHeaders,
  });
  const generatedResetBody = generatedReset.json();
  check(
    'admin generated reset returns a valid password and unlocks the account',
    generatedReset.statusCode === 200 &&
      generatedResetBody.publicUserId === seedIdD &&
      generatedResetBody.generated === true &&
      passwords.isValidLinkPassword(generatedResetBody.password) &&
      (await getLockout(seedIdD)) === undefined,
    generatedReset.body,
  );
  const afterGeneratedReset = await getCredentials(acctIdD);
  check(
    'admin reset clears the pending one-time token and stores the generated password',
    !!afterGeneratedReset &&
      passwords.verifyPassword(generatedResetBody.password, afterGeneratedReset.passwordHash) &&
      afterGeneratedReset.onetimeTokenHash === null &&
      afterGeneratedReset.onetimeExpiresAt === null &&
      afterGeneratedReset.onetimeTargetUid === null,
  );
  const generatedLogin = decodeResp(
    endpoints.Migration.MigratePassword.response,
    await migrate(seedIdD, generatedResetBody.password, undefined, '203.0.113.70'),
  );
  check('generated admin-reset password logs in from the same ip', Boolean(generatedLogin.Success));
  await expectAppError(
    'old password fails after an admin generated reset',
    3003,
    message('idOrPasswordIncorrect'),
    () => migrate(seedIdD, 'password4', undefined, '203.0.113.72'),
    'continue_dialog',
  );

  const typedPassword = 'TypedPass123';
  const typedReset = await app.inject({
    method: 'POST',
    url: resetUrl,
    headers: adminHeaders,
    payload: { password: typedPassword },
  });
  check(
    'admin typed reset reports generated false and never echoes the password',
    typedReset.statusCode === 200 &&
      typedReset.json().publicUserId === seedIdD &&
      typedReset.json().generated === false &&
      !('password' in typedReset.json()) &&
      !typedReset.body.includes(typedPassword),
    typedReset.body,
  );
  const afterTypedReset = await getCredentials(acctIdD);
  check(
    'admin typed reset stores the typed password and drops the generated one',
    !!afterTypedReset &&
      passwords.verifyPassword(typedPassword, afterTypedReset.passwordHash) &&
      !passwords.verifyPassword(generatedResetBody.password, afterTypedReset.passwordHash),
  );
  const typedLogin = decodeResp(
    endpoints.Migration.MigratePassword.response,
    await migrate(seedIdD, typedPassword, undefined, '203.0.113.74'),
  );
  check('admin-typed password logs in', Boolean(typedLogin.Success));

  await db.update(accounts).set({ deletedAt: new Date() }).where(eq(accounts.id, acctIdD));
  const deletedReset = await app.inject({
    method: 'POST',
    url: resetUrl,
    headers: adminHeaders,
  });
  check('admin reset ignores a soft-deleted account', deletedReset.statusCode === 404);
  await db.update(accounts).set({ deletedAt: null }).where(eq(accounts.id, acctIdD));

  // Invite pages -------------------------------------------------------------
  const createdInvite = await createInvite({ maxUses: 1 });
  createdInviteIds.push(createdInvite.invite.id);
  const inviteUrl = `/invite/${createdInvite.token}`;

  const pageResp = await app.inject({ method: 'GET', url: inviteUrl });
  check('valid invite page answers 200', pageResp.statusCode === 200);
  check('invite page asks for a link password', pageResp.body.includes('Enter Link Password'));
  check(
    'invite page is self-contained',
    !/https?:\/\//.test(pageResp.body) &&
      !pageResp.body.includes('<script src') &&
      !pageResp.body.includes('<link '),
  );

  const badPost = await app.inject({
    method: 'POST',
    url: inviteUrl,
    headers: { 'content-type': 'application/json' },
    payload: Buffer.from(JSON.stringify({ password: 'short' })),
  });
  check('invite POST rejects an invalid password with 400', badPost.statusCode === 400);
  check('invite POST error is JSON', badPost.json().error === message('invalidPassword'));

  const invitePassword = 'invite01';
  const goodPost = await app.inject({
    method: 'POST',
    url: inviteUrl,
    headers: { 'content-type': 'application/json' },
    payload: Buffer.from(JSON.stringify({ password: invitePassword })),
  });
  check('invite POST creates the account', goodPost.statusCode === 200);
  const newPublicUserId = goodPost.json().publicUserId;
  check('invite POST returns the public user id', typeof newPublicUserId === 'string' && newPublicUserId.length > 0);
  check('invite POST never echoes the password', !goodPost.body.includes(invitePassword));

  const [invitedAcct] = await db
    .select()
    .from(accounts)
    .where(eq(accounts.seedId, newPublicUserId))
    .limit(1);
  if (invitedAcct) createdAccountIds.push(invitedAcct.id);
  check('invited account exists without a firebase uid', !!invitedAcct && invitedAcct.firebaseUid === null);
  if (invitedAcct) {
    const [invitedPlayer] = await db
      .select()
      .from(players)
      .where(eq(players.accountId, invitedAcct.id))
      .limit(1);
    const invitedCredential = await getCredentials(invitedAcct.id);
    check('invited account has a player row', !!invitedPlayer);
    check(
      'invited account stores a verifiable password hash',
      !!invitedCredential && passwords.verifyPassword(invitePassword, invitedCredential.passwordHash),
    );
  }

  const reused = await app.inject({
    method: 'POST',
    url: inviteUrl,
    headers: { 'content-type': 'application/json' },
    payload: Buffer.from(JSON.stringify({ password: 'invite02' })),
  });
  check('second use of a single-use invite answers 410', reused.statusCode === 410);

  const revoked = await createInvite({ maxUses: 3 });
  createdInviteIds.push(revoked.invite.id);
  await revokeInvite(revoked.invite.id);
  const revokedPage = await app.inject({ method: 'GET', url: `/invite/${revoked.token}` });
  check('revoked invite page answers 410', revokedPage.statusCode === 410);
  check('revoked invite page explains the link is invalid', revokedPage.body.includes('This invite link is no longer valid.'));

  // Admin API without a configured token behaves like a missing route -------
  if (ADMIN_TOKEN === '') {
    const adminResp = await app.inject({ method: 'GET', url: '/sumire/admin/invites' });
    check('admin routes answer 404 when SUMIRE_ADMIN_TOKEN is unset', adminResp.statusCode === 404);
  } else {
    console.log('skip admin 404 check: SUMIRE_ADMIN_TOKEN is configured');
  }

  // Registration mode: invite -------------------------------------------------
  const unboundUid = tokens.generateFirebaseUid();
  try {
    await dispatchRpc(
      'Auth:Login',
      encodeReq(endpoints.Auth.Login.request, { FirebaseIDToken: tokens.mintIdToken(unboundUid) }),
      fakeRequest(),
    );
    check('invite mode: unbound uid login is rejected', false, 'no error thrown');
  } catch (e: any) {
    check(
      'invite mode: unbound uid login is rejected with 3022/title/gRPC 7',
      isAppRpcError(e) &&
        e.code === 3022 &&
        e.action === 'title' &&
        e.grpcStatus === 7 &&
        e.message === message('inviteOnlyLogin'),
      { code: e?.code, action: e?.action, grpcStatus: e?.grpcStatus, message: e?.message },
    );
  }
  const [unboundAcct] = await db
    .select()
    .from(accounts)
    .where(eq(accounts.firebaseUid, unboundUid))
    .limit(1);
  check('invite mode: unbound uid does not auto-create an account', unboundAcct === undefined);

  // The router gate still applies to a hand-minted guest token.
  const guestUserGet = await rpcHttp('User:Get', Buffer.alloc(0), guestToken);
  const guestUser = decodeResp(endpoints.User.Get.response, decrypt(Buffer.from(guestUserGet.rawPayload)));
  check('invite mode: guest User:Get answers', guestUserGet.statusCode === 200);
  check('invite mode: guest User:Get is blank', !guestUser.UserPublic && !guestUser.User?.Name);

  let blockedName = '';
  for (const service of Object.keys(endpoints)) {
    if (['Auth', 'System', 'Master', 'User', 'Migration'].includes(service)) continue;
    for (const method of Object.keys((endpoints as any)[service])) {
      const name = `${service}:${method}`;
      if (hasHandler(name) && !SANDBOX_BLOCKED_RPCS.has(name)) {
        blockedName = name;
        break;
      }
    }
    if (blockedName) break;
  }
  check('found a non-guest RPC for the blocking check', blockedName.length > 0);
  if (blockedName) {
    await expectAppError(
      'invite mode: guest calling a non-allowed RPC gets 2004/title',
      2004,
      message('inviteOnlyBlocked'),
      () => dispatchRpc(blockedName, Buffer.alloc(0), fakeRequest(guestToken)),
    );
  }

  const guestList = decodeResp(
    endpoints.Migration.List.response,
    await dispatchRpc('Migration:List', Buffer.alloc(0), fakeRequest(guestToken)),
  );
  check('invite mode: guest Migration:List works', !guestList.Password);

  // Auth:Create must not create an account in invite mode --------------------
  const requestedUid = tokens.generateFirebaseUid();
  try {
    await dispatchRpc(
      'Auth:Create',
      encodeReq(endpoints.Auth.Create.request, { FirebaseUID: requestedUid }),
      fakeRequest(),
    );
    check('invite mode: Auth:Create is rejected', false, 'no error thrown');
  } catch (e: any) {
    check(
      'invite mode: Auth:Create is rejected with 3022/title/gRPC 7 (no custom token)',
      isAppRpcError(e) &&
        e.code === 3022 &&
        e.action === 'title' &&
        e.grpcStatus === 7 &&
        e.message === message('inviteOnlyLogin'),
      { code: e?.code, action: e?.action, grpcStatus: e?.grpcStatus, message: e?.message },
    );
  }
  const [createdAcct] = await db
    .select()
    .from(accounts)
    .where(eq(accounts.firebaseUid, requestedUid))
    .limit(1);
  check('invite mode: Auth:Create does not create an account', createdAcct === undefined);

  // Cleanup ------------------------------------------------------------------
  try {
    await db.delete(loginLockouts).where(inArray(loginLockouts.userId, [...lockoutUserIds]));
  } catch (e: any) {
    console.error(`cleanup failed for login lockouts: ${e?.message}`);
  }
  if (createdAdminId) {
    try {
      await db.delete(adminUsers).where(eq(adminUsers.id, createdAdminId));
    } catch (e: any) {
      console.error(`cleanup failed for admin ${createdAdminId}: ${e?.message}`);
    }
  }
  try {
    const createdPlayers = await db
      .select({ id: players.id })
      .from(players)
      .where(inArray(players.accountId, createdAccountIds));
    await deleteTestPlayers(createdPlayers.map((row) => row.id), createdAccountIds);
  } catch (e: any) {
    console.error(`cleanup failed for accounts ${createdAccountIds.join(',')}: ${e?.message}`);
  }
  for (const id of createdInviteIds) {
    try {
      await db.delete(invites).where(eq(invites.id, id));
    } catch (e: any) {
      console.error(`cleanup failed for invite ${id}: ${e?.message}`);
    }
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
await client.end();
