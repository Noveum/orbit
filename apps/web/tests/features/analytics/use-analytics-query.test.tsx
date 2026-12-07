import { afterEach, describe, expect, it, mock } from 'bun:test';
import { analyticsInsightsQuerySchema, analyticsQuerySchema } from '@orbit/shared/validators';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import {
  useAnalyticsQuery,
  useInsightsQuery,
} from '../../../src/features/analytics/use-analytics-query.ts';
import { createQueryClient } from '../../../src/lib/query/provider.tsx';

const response = {
  lens: 'overview',
  asOf: '2026-08-13T12:00:00.000Z',
  coverage: { kind: 'live', from: null, asOf: '2026-08-13T12:00:00.000Z' },
  cards: [],
  delivery: [],
  state: [],
  projects: [],
  priorities: [],
  outliers: [],
  outliersWithheldCount: 0,
};

const calls: Array<{ readonly path: string; readonly signal: AbortSignal | null }> = [];
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  calls.length = 0;
});

function wrapper(client: ReturnType<typeof createQueryClient>) {
  return function QueryWrapper({ children }: { readonly children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

describe('useAnalyticsQuery', () => {
  it('fetches the active lens with canonical state and an abort signal', async () => {
    globalThis.fetch = mock((input: string | URL | Request, init?: RequestInit) => {
      calls.push({ path: String(input), signal: init?.signal ?? null });
      return Promise.resolve(Response.json(response));
    }) as unknown as typeof fetch;
    const query = analyticsQuerySchema.parse({ measure: 'points' });

    const view = renderHook(() => useAnalyticsQuery(query), {
      wrapper: wrapper(createQueryClient()),
    });
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true));

    expect(calls.map((call) => call.path)).toEqual(['/api/analytics/overview?measure=points']);
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(view.result.current.data?.lens).toBe('overview');
  });

  it('reuses the provider stale window instead of immediately fetching twice', async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve(Response.json(response)),
    ) as unknown as typeof fetch;
    const query = analyticsQuerySchema.parse({});
    const client = createQueryClient();
    const first = renderHook(() => useAnalyticsQuery(query), { wrapper: wrapper(client) });
    await waitFor(() => expect(first.result.current.isSuccess).toBe(true));
    first.unmount();

    const second = renderHook(() => useAnalyticsQuery(query), { wrapper: wrapper(client) });
    await waitFor(() => expect(second.result.current.isSuccess).toBe(true));

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects a valid response belonging to a different lens', async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve(Response.json(response)),
    ) as unknown as typeof fetch;
    const query = analyticsQuerySchema.parse({ lens: 'people' });

    const view = renderHook(() => useAnalyticsQuery(query), {
      wrapper: wrapper(createQueryClient()),
    });
    await waitFor(() => expect(view.result.current.isError).toBe(true), { timeout: 3_000 });

    expect(view.result.current.data).toBeUndefined();
  });
});

describe('analytics data across filter changes', () => {
  function firstResponseThenPending(body: unknown) {
    let served = false;
    globalThis.fetch = mock(() => {
      if (served) return new Promise<Response>(() => undefined);
      served = true;
      return Promise.resolve(Response.json(body));
    }) as unknown as typeof fetch;
  }

  it('keeps the current lens on screen while a filter change reloads it', async () => {
    firstResponseThenPending(response);
    const view = renderHook(({ query }) => useAnalyticsQuery(query), {
      wrapper: wrapper(createQueryClient()),
      initialProps: { query: analyticsQuerySchema.parse({}) },
    });
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true));

    view.rerender({ query: analyticsQuerySchema.parse({ includeArchived: true }) });

    expect(view.result.current.isPlaceholderData).toBe(true);
    expect(view.result.current.data?.lens).toBe('overview');
  });

  it('does not show one lens with the data of another', async () => {
    firstResponseThenPending(response);
    const view = renderHook(({ query }) => useAnalyticsQuery(query), {
      wrapper: wrapper(createQueryClient()),
      initialProps: { query: analyticsQuerySchema.parse({}) },
    });
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true));

    view.rerender({ query: analyticsQuerySchema.parse({ lens: 'people' }) });

    expect(view.result.current.data).toBeUndefined();
  });

  it('does not label the data of one measure with another', async () => {
    firstResponseThenPending(response);
    const view = renderHook(({ query }) => useAnalyticsQuery(query), {
      wrapper: wrapper(createQueryClient()),
      initialProps: { query: analyticsQuerySchema.parse({}) },
    });
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true));

    view.rerender({ query: analyticsQuerySchema.parse({ measure: 'points' }) });

    expect(view.result.current.data).toBeUndefined();
  });

  it('keeps an insight on screen across a filter change but not across a new chart config', async () => {
    firstResponseThenPending({ kind: 'bars', unit: 'issues', buckets: [] });
    const view = renderHook(({ query }) => useInsightsQuery(query), {
      wrapper: wrapper(createQueryClient()),
      initialProps: { query: analyticsInsightsQuerySchema.parse({ lens: 'insights' }) },
    });
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true));

    view.rerender({
      query: analyticsInsightsQuerySchema.parse({ lens: 'insights', includeArchived: true }),
    });
    expect(view.result.current.isPlaceholderData).toBe(true);
    expect(view.result.current.data?.kind).toBe('bars');

    view.rerender({
      query: analyticsInsightsQuerySchema.parse({
        lens: 'insights',
        includeArchived: true,
        insight: { measure: 'cycle_time' },
      }),
    });
    expect(view.result.current.data).toBeUndefined();
  });
});
