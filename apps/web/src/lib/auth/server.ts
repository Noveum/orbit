import { createHmac } from 'node:crypto';
import { mcp } from '@better-auth/mcp';
import { passkey } from '@better-auth/passkey';
import {
  assertEmailDomainAllowed,
  authRateLimitStorage,
  ingestExternalAvatar,
  isExternalImageUrl,
  lockMcpOwner,
  publishSessionRevoked,
  validateMcpGrant,
} from '@orbit/core';
import { db, eq, inArray, schema } from '@orbit/db';
import {
  assertEmailConfigured,
  resetPasswordEmail,
  sendEmail,
  signInCodeEmail,
} from '@orbit/services/email';
import { DomainError } from '@orbit/shared/errors';
import { signInCodeRequestSchema } from '@orbit/shared/validators';
import { type BetterAuthPlugin, betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api';
import { nextCookies } from 'better-auth/next-js';
import { emailOTP, jwt } from 'better-auth/plugins';
import { z } from 'zod';
import { isDevLoginRequest } from '@/lib/api/dev-login.ts';
import { deploymentAuthOptions } from '@/lib/auth/deployment.ts';
import { linkMigratedMcpResource } from '@/lib/auth/mcp-consent.ts';
import { mcpConsentGrantId, providerTokenHash } from '@/lib/auth/mcp-provider.ts';
import { isSafeMcpRedirectUri } from '@/lib/auth/mcp-redirect-uri.ts';
import { organizationSessionPlugin } from '@/lib/auth/organization.ts';
import { mcpServerUrl, serverEnv } from '@/lib/env.ts';
import { uniqueHandleFor } from './handle.ts';
import { authLoggingOptions } from './logging.ts';
import { hashPassword, verifyPassword } from './password.ts';
import { withOAuthResourceConnectionRetry } from './resource-adapter.ts';
import { SESSION_COOKIE_CACHE_POLICY } from './session-policy.ts';

export const MCP_SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'orbit.read',
  'orbit.write',
] as const;

export const MCP_RESOURCE_SCOPES = MCP_SCOPES.filter((scope) => scope.startsWith('orbit.'));

export const MCP_CONSENT_PATH = '/oauth/authorize';
export const MCP_LOGIN_PATH = '/login';
export const MCP_AUTHORIZE_START_PATH = '/api/oauth/start';
export const MCP_TOKEN_RATE_LIMIT_PROBE_HEADER = 'x-orbit-mcp-token-rate-limit-probe';

function mcpTokenRateLimitProbe() {
  return {
    id: 'orbit-mcp-token-rate-limit-probe' as const,
    onRequest(request: Request) {
      if (
        !['/api/auth/mcp/token', '/api/auth/oauth2/token'].includes(new URL(request.url).pathname)
      ) {
        return Promise.resolve(undefined);
      }
      if (request.headers.get(MCP_TOKEN_RATE_LIMIT_PROBE_HEADER) !== '1') {
        return Promise.resolve(undefined);
      }
      return Promise.resolve({ response: new Response(null, { status: 204 }) });
    },
  } satisfies BetterAuthPlugin;
}

const passkeyAssertionSchema = z.object({ response: z.object({ id: z.string().min(1) }) });

function verificationSucceeded(ctx: { context?: { returned?: unknown } }): boolean {
  const returned = ctx.context?.returned;
  if (returned === null || returned === undefined) return false;
  if (returned instanceof Error) return false;
  if (typeof returned === 'object' && 'error' in returned) {
    return (returned as { error: unknown }).error == null;
  }
  return true;
}

async function touchPasskeyLastUsed(body: unknown): Promise<void> {
  const parsed = passkeyAssertionSchema.safeParse(body);
  if (!parsed.success) return;
  await db
    .update(schema.passkey)
    .set({ lastUsedAt: new Date() })
    .where(eq(schema.passkey.credentialID, parsed.data.response.id));
}

const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;
const UNUSED_MCP_CONNECTION_MAX_AGE_SECONDS = 60 * 60 * 24 * 90;

const SESSION_REVOKING_PATHS = new Set([
  '/revoke-session',
  '/revoke-sessions',
  '/revoke-other-sessions',
]);

function socialProviders() {
  const env = serverEnv();
  const google =
    env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
      ? { google: { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET } }
      : {};
  const github =
    env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET
      ? { github: { clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET } }
      : {};
  return { ...google, ...github };
}

export const enabledSocialProviders: readonly string[] = Object.keys(socialProviders());

export const passwordAuthEnabled: boolean = serverEnv().ORBIT_PASSWORD_AUTH;

const SIGN_IN_ATTEMPTS_PER_MINUTE = 5;
const SIGN_UP_ATTEMPTS_PER_HOUR = 5;
const SIGN_IN_CODES_PER_TEN_MINUTES = 10;
const SIGN_IN_CODE_PATH = '/email-otp/send-verification-otp';

function authRateLimit() {
  const customStorage =
    process.env['NODE_ENV'] === 'production' ? authRateLimitStorage() : undefined;
  return {
    customRules: AUTH_RATE_LIMIT_RULES,
    ...(customStorage === undefined ? {} : { customStorage }),
  };
}

const AUTH_RATE_LIMIT_RULES = {
  '/sign-in/email': { window: 60, max: SIGN_IN_ATTEMPTS_PER_MINUTE },
  '/sign-up/email': { window: 3600, max: SIGN_UP_ATTEMPTS_PER_HOUR },
  [SIGN_IN_CODE_PATH]: { window: 600, max: SIGN_IN_CODES_PER_TEN_MINUTES },
};

async function takenHandles(candidates: readonly string[]): Promise<Set<string>> {
  const rows = await db
    .select({ handle: schema.user.handle })
    .from(schema.user)
    .where(inArray(schema.user.handle, [...candidates]));
  return new Set(rows.map((row) => row.handle));
}

function handleFor(email: string, name: string): Promise<string> {
  return uniqueHandleFor(email, name, takenHandles);
}

function emailAndPassword() {
  if (!passwordAuthEnabled) return { enabled: false } as const;
  return {
    enabled: true,
    minPasswordLength: 12,
    sendResetPassword: async (
      { user, url, token }: { user: { email: string }; url: string; token: string },
      request?: Request,
    ) => {
      if (isDevLoginRequest(request)) return;
      assertEmailConfigured();
      const content = await resetPasswordEmail({ url, email: user.email });
      await sendEmail(db, {
        to: user.email,
        subject: content.subject,
        html: content.html,
        text: content.text,
        template: 'reset-password',
        idempotencyKey: `reset-password:${token}`,
      });
    },
    password: {
      hash: (password: string) => hashPassword(password),
      verify: ({ hash, password }: { hash: string; password: string }) =>
        verifyPassword(hash, password),
    },
  } as const;
}

function assertSignUpAllowed(email: string): void {
  try {
    assertEmailDomainAllowed(email);
  } catch (error: unknown) {
    if (error instanceof DomainError && error.code === 'forbidden') {
      throw new APIError('FORBIDDEN', {
        code: 'EMAIL_DOMAIN_NOT_ALLOWED',
        message: error.message,
      });
    }
    throw error;
  }
}

function signInCodeIdempotencyKey(email: string, otp: string): string {
  const digest = createHmac('sha256', serverEnv().BETTER_AUTH_SECRET)
    .update(`${email}:${otp}`)
    .digest('hex');
  return `sign-in-code:${digest}`;
}

const deployment = deploymentAuthOptions();

export const auth = betterAuth({
  appName: 'Orbit',
  ...authLoggingOptions,
  baseURL: deployment.baseURL,
  secret: serverEnv().BETTER_AUTH_SECRET,
  database: withOAuthResourceConnectionRetry(
    drizzleAdapter(db, { provider: 'pg', schema }),
    mcpServerUrl(),
  ),
  emailAndPassword: emailAndPassword(),
  rateLimit: authRateLimit(),
  socialProviders: socialProviders(),
  account: {
    accountLinking: { enabled: true, allowUnlinkingAll: true, allowDifferentEmails: true },
  },
  session: {
    expiresIn: SESSION_MAX_AGE_SECONDS,
    cookieCache: SESSION_COOKIE_CACHE_POLICY,
  },
  user: {
    additionalFields: {
      handle: { type: 'string', required: false, input: false },
      timezone: { type: 'string', required: false, input: false },
    },
  },
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path === SIGN_IN_CODE_PATH) {
        const parsed = signInCodeRequestSchema.safeParse(ctx.body);
        if (parsed.success) assertSignUpAllowed(parsed.data.email);
      }
      if (ctx.path === '/oauth2/authorize')
        await linkMigratedMcpResource(ctx.query, mcpServerUrl());
    }),
    after: createAuthMiddleware(async (ctx) => {
      if (ctx.path === '/passkey/verify-authentication' && verificationSucceeded(ctx)) {
        await touchPasskeyLastUsed(ctx.body);
      }
      if (ctx.path !== undefined && SESSION_REVOKING_PATHS.has(ctx.path)) {
        const authed = await getSessionFromCtx(ctx);
        if (authed !== null) await publishSessionRevoked(authed.user.id);
      }
    }),
  },
  databaseHooks: {
    user: {
      create: {
        before: async (user) => {
          assertSignUpAllowed(user.email);
          return { data: { ...user, handle: await handleFor(user.email, user.name) } };
        },
        after: async (user) => {
          const image = user.image ?? null;
          if (isExternalImageUrl(image)) await ingestExternalAvatar(user.id, image);
        },
      },
    },
    session: {
      create: {
        before: async (session) => {
          const rows = await db
            .select({ email: schema.user.email })
            .from(schema.user)
            .where(eq(schema.user.id, session.userId))
            .limit(1);
          const email = rows[0]?.email;
          if (email !== undefined) assertSignUpAllowed(email);
          return { data: session };
        },
      },
    },
  },
  plugins: [
    ...deployment.plugins,
    mcpTokenRateLimitProbe(),
    passkey({ rpName: 'Orbit' }),
    emailOTP({
      storeOTP: 'hashed',
      sendVerificationOTP: async ({ email, otp, type }, context) => {
        if (isDevLoginRequest(context)) return;
        if (type !== 'sign-in') return;
        assertEmailConfigured();
        assertSignUpAllowed(email);
        const content = await signInCodeEmail({ code: otp, email });
        await sendEmail(db, {
          to: email,
          subject: content.subject,
          html: content.html,
          text: content.text,
          template: 'sign-in-code',
          idempotencyKey: signInCodeIdempotencyKey(email, otp),
        });
      },
    }),
    organizationSessionPlugin(),
    jwt({
      disableSettingJwtHeader: true,
      jwt: { issuer: new URL(serverEnv().BETTER_AUTH_URL).origin },
      schema: { jwks: { modelName: 'authJwks' } },
    }),
    mcp({
      loginPage: MCP_LOGIN_PATH,
      consentPage: MCP_CONSENT_PATH,
      resource: mcpServerUrl(),
      allowDynamicClientRegistration: true,
      clientRegistrationDefaultApplicationType: 'infer',
      validateRedirectUri: (uri, _registered, matched) =>
        matched === true && isSafeMcpRedirectUri(uri),
      allowUnauthenticatedClientRegistration: true,
      scopes: [...MCP_SCOPES],
      grantTypes: ['authorization_code', 'refresh_token'],
      clientRegistrationDefaultScopes: [...MCP_SCOPES],
      clientRegistrationAllowedScopes: [...MCP_SCOPES],
      clientRegistrationAllowedResources: [mcpServerUrl()],
      enforcePerClientResources: true,
      refreshTokenExpiresIn: UNUSED_MCP_CONNECTION_MAX_AGE_SECONDS,
      refreshTokenReuseInterval: 0,
      storeTokens: { hash: providerTokenHash },
      postLogin: {
        page: MCP_CONSENT_PATH,
        shouldRedirect: () => false,
        consentReferenceId: () => mcpConsentGrantId(),
      },
      customAccessTokenClaims: async ({ user, referenceId, scopes }) => {
        if (user == null || referenceId === undefined) {
          throw new APIError('UNAUTHORIZED', {
            message: 'Explicit workspace consent is required.',
          });
        }
        await db.transaction(async (tx) => {
          await lockMcpOwner(tx, user.id);
          const [grant] = await tx
            .select()
            .from(schema.mcpGrant)
            .where(eq(schema.mcpGrant.id, referenceId))
            .limit(1);
          if (
            grant === undefined ||
            grant.userId !== user.id ||
            (grant.identityKind !== 'legacy' && grant.identityKind !== 'agent') ||
            scopes.some((scope) => !grant.scopes.split(' ').includes(scope))
          ) {
            throw new APIError('UNAUTHORIZED', { message: 'Reconnect Orbit to continue.' });
          }
          await validateMcpGrant(tx, grant, grant.identityKind);
        });
        return { orbit_grant_id: referenceId };
      },
      schema: {
        oauthClient: { modelName: 'oauthProviderClient' },
        oauthResource: { modelName: 'oauthProviderResource' },
        oauthClientResource: { modelName: 'oauthProviderClientResource' },
        oauthRefreshToken: { modelName: 'oauthProviderRefreshToken' },
        oauthAccessToken: { modelName: 'oauthProviderAccessToken' },
        oauthConsent: { modelName: 'oauthProviderConsent' },
        oauthClientAssertion: { modelName: 'oauthProviderClientAssertion' },
      },
    }),
    nextCookies(),
  ],
});

export type Auth = typeof auth;
export type Session = Awaited<ReturnType<typeof auth.api.getSession>>;
