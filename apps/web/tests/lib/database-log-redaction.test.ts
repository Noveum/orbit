import { expect, it, mock } from 'bun:test';
import { inspect } from 'node:util';
import { redactDatabaseLogs } from '../../src/lib/database-log-redaction.ts';

const TOKEN = 'SyntheticShareTokenMarker';
const failure = Object.assign(new Error(`Failed query: select "doc" params: ${TOKEN},1`), {
  query: 'select "doc"',
  params: [TOKEN, 1],
  cause: Object.assign(new Error('relation "doc" does not exist'), { code: '42P01' }),
});

it('removes the query and its values from whatever the framework logs', () => {
  const error = mock();
  const warn = mock();
  const target = { error, warn };
  redactDatabaseLogs(target);

  target.error('[vinext] Route handler error:', failure);
  target.error(String(failure.stack));
  target.warn(failure);

  expect(inspect([error.mock.calls, warn.mock.calls], { depth: null })).not.toContain(TOKEN);
  expect(error.mock.calls[0]).toEqual([
    '[vinext] Route handler error:',
    { error: 'Database query failed.', errorName: 'DatabaseError', errorCode: '42P01' },
  ]);
});

it('leaves every other log as it was written', () => {
  const error = mock();
  const target = { error, warn: mock() };
  redactDatabaseLogs(target);
  const other = new TypeError('Cannot read properties of undefined');

  target.error('Could not render', other, { path: '/my-issues' });

  expect(error).toHaveBeenCalledWith('Could not render', other, { path: '/my-issues' });
});
