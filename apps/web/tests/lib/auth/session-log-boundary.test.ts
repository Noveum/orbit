import { afterAll, expect, it, mock, spyOn } from 'bun:test';
import { inspect } from 'node:util';
import { auth } from '../../../src/lib/auth/server.ts';

const nextHeaders = await import('next/headers');
mock.module('next/headers', () => ({
  ...nextHeaders,
  headers: () => Promise.resolve(new Headers()),
}));
const { getSession } = await import('../../../src/lib/auth/session.ts');

afterAll(() => {
  mock.module('next/headers', () => nextHeaders);
});

it('keeps the query out of a session lookup that a page could not finish', async () => {
  const token = 'SyntheticOpaqueSessionLettersOnly';
  const failure = Object.assign(new Error(`Failed query: select 1 params: ${token}`), {
    code: '42P01',
  });
  const lookup = spyOn(auth.api, 'getSession').mockRejectedValue(failure);
  try {
    const outcome = await getSession().catch((error: unknown) => error);
    expect(outcome).toMatchObject({ name: 'DatabaseError', code: '42P01' });
    expect(inspect(outcome, { depth: null })).not.toContain(token);
  } finally {
    lookup.mockRestore();
  }
});
