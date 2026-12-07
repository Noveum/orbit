import type {
  AnalyticsDrilldownQuery,
  AnalyticsInsightsQuery,
  AnalyticsLens,
  AnalyticsQuery,
} from '@orbit/shared/validators';
import {
  canonicalAnalyticsQuery,
  canonicalDrilldownQuery,
  canonicalInsightsQuery,
  searchParamsForInsightConfig,
} from './query-state.ts';

export const ANALYTICS_ROOT = 'analytics';

export const analyticsKeys = {
  root: [ANALYTICS_ROOT] as const,
  lens: (lens: AnalyticsLens, query: AnalyticsQuery) =>
    [ANALYTICS_ROOT, 'lens', lens, query.measure, canonicalAnalyticsQuery(query)] as const,
  drilldown: (query: AnalyticsDrilldownQuery) =>
    [ANALYTICS_ROOT, 'drilldown', canonicalDrilldownQuery(query)] as const,
  insights: (input: AnalyticsInsightsQuery) =>
    [
      ANALYTICS_ROOT,
      'insights',
      searchParamsForInsightConfig(input.insight).toString(),
      canonicalInsightsQuery(input),
    ] as const,
} as const;
