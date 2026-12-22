import { databaseLogFields } from '@orbit/shared/utils';
import type { BetterAuthOptions } from 'better-auth';
import { unstable_rethrow } from 'next/navigation';

const knownAuthStates = new Set([
  'BAD_REQUEST',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'TOO_MANY_REQUESTS',
  'INTERNAL_SERVER_ERROR',
]);

const knownReasons = [
  'Failed to create session',
  'Failed to create user',
  'Failed to get user info',
  'Failed to parse state',
  'Invalid callbackURL',
  'Invalid errorCallbackURL',
  'Invalid id token',
  'Invalid origin',
  'Invalid password',
  'Invalid redirectURL',
  'OAuth provider not found',
  'Password not found',
  'Provider not found',
  'State mismatch',
  'State not found',
  'User not found',
] as const;

const authLogger = {
  log(level, message: unknown, ...details: unknown[]) {
    const database = [message, ...details]
      .map(databaseLogFields)
      .find((fields) => fields !== undefined);
    const event =
      typeof message === 'string' && knownAuthStates.has(message) ? message : 'auth.diagnostic';
    const reason =
      typeof message === 'string'
        ? knownReasons.find((known) => message.startsWith(known))
        : undefined;
    const fields = database ?? { event, ...(reason === undefined ? {} : { reason }) };
    if (level === 'error') console.error('Authentication diagnostic', fields);
    else if (level === 'warn') console.warn('Authentication diagnostic', fields);
    else console.info('Authentication diagnostic', fields);
  },
} satisfies NonNullable<BetterAuthOptions['logger']>;

export const authLoggingOptions = {
  logger: authLogger,
  onAPIError: { throw: true },
} satisfies Pick<BetterAuthOptions, 'logger' | 'onAPIError'>;

export function authHttpHandler(handler: (request: Request) => Promise<Response>) {
  return async (request: Request): Promise<Response> => {
    try {
      return await handler(request);
    } catch (error) {
      unstable_rethrow(error);
      console.error(
        'Authentication request failed',
        databaseLogFields(error) ?? { error: 'Unexpected authentication error.' },
      );
      return new Response(null, { status: 500, statusText: 'Internal Server Error' });
    }
  };
}
