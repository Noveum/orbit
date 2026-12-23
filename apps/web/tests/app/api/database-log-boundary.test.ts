import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { createHmac } from 'node:crypto';
import { inspect } from 'node:util';
import { bindMcpCredential } from '@orbit/core';
import { resetDatabase } from '@orbit/core/test-support';
import { db, sql } from '@orbit/db';
import { GET, POST } from '../../../src/app/api/auth/[...all]/route.ts';
import { POST as github } from '../../../src/app/api/webhooks/github/route.ts';
import { POST as slack } from '../../../src/app/api/webhooks/slack/route.ts';
import { auth } from '../../../src/lib/auth/server.ts';
import { nativeFetchGlobals } from '../../../tests-preload.ts';

const APP_ORIGIN = 'http://localhost:3000';
const MARKER = 'SyntheticOpaqueCredentialLettersOnly';
const env = {
  GITHUB_WEBHOOK_SECRET: 'synthetic-github-secret',
  SLACK_ENABLED: 'true',
  SLACK_SIGNING_SECRET: 'synthetic-slack-secret',
};
const previousEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
const browserFetchGlobals = {
  Headers: globalThis.Headers,
  Request: globalThis.Request,
  Response: globalThis.Response,
};

beforeAll(() => {
  Object.assign(process.env, env);
  Object.assign(globalThis, nativeFetchGlobals);
});

afterAll(() => {
  Object.assign(globalThis, browserFetchGlobals);
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(async () => {
  await resetDatabase();
});

async function outcomeWithoutTable(table: string, operation: () => unknown) {
  const captures = (['error', 'warn', 'info'] as const).map((level) =>
    spyOn(console, level).mockImplementation(() => undefined),
  );
  await db.execute(sql.raw(`ALTER TABLE "${table}" RENAME TO "${table}_unavailable"`));
  try {
    const outcome = await Promise.resolve()
      .then(operation)
      .catch((error: unknown) => error);
    const logs = captures.flatMap((capture) => capture.mock.calls);
    const seen = inspect([outcome, logs], { depth: null });
    expect(seen).not.toContain(MARKER);
    expect(seen).not.toContain('Failed query');
    expect(seen).not.toContain(`"${table}"`);
    return { outcome, logs };
  } finally {
    await db.execute(sql.raw(`ALTER TABLE "${table}_unavailable" RENAME TO "${table}"`));
    for (const capture of captures) capture.mockRestore();
  }
}

async function sessionCookie(): Promise<string> {
  const context = await auth.$context;
  const signature = createHmac('sha256', context.secret).update(MARKER).digest('base64');
  return `${context.authCookies.sessionToken.name}=${encodeURIComponent(`${MARKER}.${signature}`)}`;
}

function signed(secret: string, value: string): string {
  return createHmac('sha256', secret).update(value).digest('hex');
}

const safeFailure = { name: 'DatabaseError', message: 'Database query failed.', code: '42P01' };

describe.serial('a failing query behind a route', () => {
  it('keeps the session token out of the auth logger', async () => {
    const cookie = await sessionCookie();
    const { outcome, logs } = await outcomeWithoutTable('session', () =>
      GET(new Request(`${APP_ORIGIN}/api/auth/get-session`, { headers: { cookie } })),
    );
    expect(outcome).toBeInstanceOf(Response);
    expect((outcome as Response).status).toBe(500);
    expect(logs).toContainEqual([
      'Authentication diagnostic',
      { error: 'Database query failed.', errorName: 'DatabaseError', errorCode: '42P01' },
    ]);
  });

  it('answers 500 when the auth library throws the failure itself', async () => {
    const { outcome, logs } = await outcomeWithoutTable('auth_jwks', () =>
      GET(new Request(`${APP_ORIGIN}/api/auth/jwks`)),
    );
    expect(outcome).toBeInstanceOf(Response);
    expect((outcome as Response).status).toBe(500);
    expect(logs).toEqual([
      [
        'Authentication request failed',
        { error: 'Database query failed.', errorName: 'DatabaseError', errorCode: '42P01' },
      ],
    ]);
  });

  it('keeps the refresh token out of a failed token exchange', async () => {
    const { secret } = await auth.$context;
    const { outcome } = await outcomeWithoutTable('oauth_access_token', () =>
      POST(
        new Request(`${APP_ORIGIN}/api/auth/mcp/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: 'synthetic-client',
            refresh_token: bindMcpCredential(MARKER, 'synthetic-grant', secret),
          }).toString(),
        }),
      ),
    );
    expect(outcome).toMatchObject(safeFailure);
  });

  it('keeps the delivery out of a failed GitHub webhook', async () => {
    const raw = JSON.stringify({ action: 'opened' });
    const { outcome } = await outcomeWithoutTable('webhook_delivery', () =>
      github(
        new Request(`${APP_ORIGIN}/api/webhooks/github`, {
          method: 'POST',
          body: raw,
          headers: {
            'x-hub-signature-256': `sha256=${signed(env.GITHUB_WEBHOOK_SECRET, raw)}`,
            'x-github-event': 'pull_request',
            'x-github-delivery': MARKER,
          },
        }),
      ),
    );
    expect(outcome).toMatchObject(safeFailure);
  });

  it('keeps the event out of a failed Slack webhook', async () => {
    const raw = JSON.stringify({
      type: 'event_callback',
      event_id: MARKER,
      team_id: 'T-SYNTHETIC',
      event: {
        type: 'link_shared',
        channel: 'C-LINKS',
        message_ts: '1712345678.000100',
        links: [{ domain: 'orbit.local', url: 'https://orbit.local/issue/ORB-42' }],
      },
    });
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signature = `v0=${signed(env.SLACK_SIGNING_SECRET, `v0:${timestamp}:${raw}`)}`;
    const { outcome } = await outcomeWithoutTable('webhook_delivery', () =>
      slack(
        new Request(`${APP_ORIGIN}/api/webhooks/slack`, {
          method: 'POST',
          body: raw,
          headers: { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signature },
        }),
      ),
    );
    expect(outcome).toMatchObject(safeFailure);
  });
});
