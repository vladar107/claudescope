import type { FastifyInstance } from 'fastify';
import type {
  ActivityQuery,
  AnalyticsQuery,
  AnalyticsScopeQuery,
  DigestQuery,
  ImpactQuery,
  InsightsQuery,
  SessionEfficiencyQuery,
  ToolUsageQuery,
} from '@claudescope/shared';
import { analyticsBreakdown } from '../data/analytics/breakdown.js';
import { analyticsActivity } from '../data/analytics/activity.js';
import { analyticsAgents } from '../data/analytics/agents.js';
import { analyticsDigest } from '../data/analytics/digest.js';
import { analyticsErrors } from '../data/analytics/errors.js';
import { analyticsImpact } from '../data/analytics/impact.js';
import { analyticsCorrections, analyticsInsights } from '../data/insights/query.js';
import { analyticsSessions } from '../data/analytics/sessions.js';
import { analyticsTools } from '../data/analytics/tools.js';
import type { RawQuery } from '../params.js';

export async function registerAnalyticsRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: RawQuery<AnalyticsQuery> }>('/api/analytics', (req) => analyticsBreakdown(req.query));
  app.get<{ Querystring: RawQuery<ActivityQuery> }>('/api/analytics/activity', (req) => analyticsActivity(req.query));
  app.get<{ Querystring: RawQuery<AnalyticsScopeQuery> }>('/api/analytics/agents', (req) => analyticsAgents(req.query));
  app.get<{ Querystring: RawQuery<InsightsQuery> }>('/api/analytics/corrections', (req) => analyticsCorrections(req.query));
  app.get<{ Querystring: RawQuery<DigestQuery> }>('/api/analytics/digest', (req) => analyticsDigest(req.query));
  app.get<{ Querystring: RawQuery<AnalyticsScopeQuery> }>('/api/analytics/errors', (req) => analyticsErrors(req.query));
  app.get<{ Querystring: RawQuery<ImpactQuery> }>('/api/analytics/impact', (req) => analyticsImpact(req.query));
  app.get<{ Querystring: RawQuery<InsightsQuery> }>('/api/analytics/insights', (req) => analyticsInsights(req.query));
  app.get<{ Querystring: RawQuery<SessionEfficiencyQuery> }>('/api/analytics/sessions', (req) => analyticsSessions(req.query));
  app.get<{ Querystring: RawQuery<ToolUsageQuery> }>('/api/analytics/tools', (req) => analyticsTools(req.query));
}
