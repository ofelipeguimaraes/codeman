/**
 * @fileoverview Keeps crawlers away: a Codeman is a private tool, never a public page.
 *
 * Every response carries `X-Robots-Tag`, and `GET /robots.txt` disallows everything.
 * Both are registered before the Host guard and the sign-in, because a crawler has
 * neither: refusing it with a 401 would leave it without the instruction (a robots.txt
 * that answers 4xx means "crawl everything"). This only asks: it stops search engines
 * and other bots that follow the convention, and protects nothing from a scanner.
 */
import type { FastifyInstance } from 'fastify';

export const ROBOTS_TAG = 'noindex, nofollow, noarchive, nosnippet, noimageindex';

export function registerRobotsPolicy(app: FastifyInstance): void {
  app.addHook('onRequest', (req, reply, done) => {
    reply.header('X-Robots-Tag', ROBOTS_TAG);
    const isRead = req.method === 'GET' || req.method === 'HEAD';
    if (isRead && req.url.split('?')[0] === '/robots.txt') {
      reply.type('text/plain; charset=utf-8').send('User-agent: *\nDisallow: /\n');
      return;
    }
    done();
  });
}
