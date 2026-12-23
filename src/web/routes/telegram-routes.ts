import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { isMultiUserMode } from '../../config/multiuser.js';
import { ALERT_LANGUAGES, type AlertLanguage, type TelegramAlerts } from '../../telegram-alerts.js';
import { ApiErrorCode, createErrorResponse } from '../../types.js';
import { isAdmin } from '../route-helpers.js';

const telegramSettings = z.object({
  enabled: z.boolean().optional(),
  token: z.string().trim().max(150).optional(),
  chatId: z.string().trim().max(17).optional(),
  topics: z.boolean().optional(),
  language: z.enum(ALERT_LANGUAGES as [AlertLanguage, ...AlertLanguage[]]).optional(),
});

export function registerTelegramRoutes(app: FastifyInstance, alerts: TelegramAlerts): void {
  const denied = (req: FastifyRequest) => isMultiUserMode() && !isAdmin(req);
  const adminOnly = createErrorResponse(ApiErrorCode.FORBIDDEN, 'Apenas administradores podem configurar o Telegram.');
  const unavailable = createErrorResponse(
    ApiErrorCode.OPERATION_FAILED,
    'Não foi possível acessar a configuração do Telegram.'
  );

  app.get('/api/telegram-alerts', async (req, reply) => {
    if (denied(req)) return reply.code(403).send(adminOnly);
    reply.header('Cache-Control', 'no-store');
    try {
      return { success: true, data: await alerts.status() };
    } catch {
      return reply.code(500).send(unavailable);
    }
  });

  app.put('/api/telegram-alerts', async (req, reply) => {
    if (denied(req)) return reply.code(403).send(adminOnly);
    const patch = telegramSettings.safeParse(req.body);
    if (!patch.success) {
      return reply
        .code(400)
        .send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Configuração do Telegram inválida.'));
    }
    try {
      const error = await alerts.update(patch.data);
      if (error) return reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, error));
      return { success: true, data: await alerts.status() };
    } catch {
      return reply.code(500).send(unavailable);
    }
  });

  app.post('/api/telegram-alerts/test', async (req, reply) => {
    if (denied(req)) return reply.code(403).send(adminOnly);
    try {
      return { success: true, data: await alerts.test() };
    } catch {
      return reply.code(500).send(unavailable);
    }
  });
}
