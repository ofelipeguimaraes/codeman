import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { TelegramAlerts } from '../../telegram-alerts.js';
import type { SessionPort } from '../ports/session-port.js';
import { findSessionOrFail, parseBody } from '../route-helpers.js';

const acknowledgeSchema = z.object({ noticeId: z.string().uuid() }).strict();

/** Acknowledge only the notice the user actually opened, scoped to its session owner. */
export function registerSessionAttentionRoutes(app: FastifyInstance, ctx: SessionPort, alerts: TelegramAlerts): void {
  app.post('/api/sessions/:id/attention/acknowledge', async (req) => {
    const { id } = req.params as { id: string };
    findSessionOrFail(ctx, id, req);
    const { noticeId } = parseBody(acknowledgeSchema, req.body, 'Invalid notice acknowledgement');
    const acknowledged = alerts.acknowledge(id, noticeId);
    return { success: true, data: { acknowledged, attention: alerts.attentionFor(id) } };
  });
}
