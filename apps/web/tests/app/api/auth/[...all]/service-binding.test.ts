import { afterEach, beforeEach, expect, it } from 'bun:test';
import { GET, POST } from '@/app/api/auth/[...all]/route.ts';
import {
  readCfLikeWorkerd,
  requestWithoutCf,
} from '../../../../lib/auth/workerd-request.fixture.ts';

let restore: () => void = () => undefined;

beforeEach(() => {
  restore = readCfLikeWorkerd();
});

afterEach(() => {
  restore();
});

it('answers get-session for a request that arrived through a service binding', async () => {
  const response = await GET(
    requestWithoutCf(new Request('http://localhost:3000/api/auth/get-session')),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toBeNull();
});

for (const provider of ['mcp', 'oauth2']) {
  it(`forwards an unauthenticated ${provider} authorization request through a service binding`, async () => {
    const response = await GET(
      requestWithoutCf(new Request(`http://localhost:3000/api/auth/${provider}/authorize`)),
    );
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.pathname).toBe('/api/auth/error');
    expect(location.searchParams.get('error')).toBe('invalid_request');
  });

  it(`forwards the ${provider} revocation body through a service binding`, async () => {
    const response = await POST(
      requestWithoutCf(
        new Request(`http://localhost:3000/api/auth/${provider}/revoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: 'unknown', client_id: 'test' }),
        }),
      ),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_client' });
  });
}

it('forwards registration data through a service binding for redirect validation', async () => {
  const response = await POST(
    requestWithoutCf(
      new Request('http://localhost:3000/api/auth/mcp/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Test',
          redirect_uris: ['http://client.example.test/callback'],
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
        }),
      }),
    ),
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: 'invalid_redirect_uri' });
});
