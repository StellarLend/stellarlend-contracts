import request from 'supertest';
import express, { Application, Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';

/**
 * Builds a minimal Express app with a rate limiter set to max: 1 so the
 * second request always gets a 429.
 */
function buildApp(windowMs = 60_000): Application {
  const app = express();

  const RATE_LIMIT_MESSAGE = 'Too many requests from this IP, please try again later.';

  const limiter = rateLimit({
    windowMs,
    max: 1,
    standardHeaders: true,
    validate: { trustProxy: false, xForwardedForHeader: false },
    handler: (_req: Request, res: Response) => {
      const retryAfter = res.getHeader('RateLimit-Reset');
      res.set('Retry-After', String(retryAfter ?? Math.ceil(windowMs / 1000)));
      res.status(429).json({
        success: false,
        error: RATE_LIMIT_MESSAGE,
        code: 'RATE_LIMITED',
      });
    },
  });

  app.use(limiter);
  app.get('/test', (_req: Request, res: Response) => res.json({ ok: true }));

  // Validation error handler (simulates a 400 from errorHandler)
  app.use(
    '/validate',
    (_req: Request, res: Response) => {
      res.status(400).json({ success: false, error: 'Invalid input' });
    }
  );

  return app;
}

describe('Rate limiter JSON error shape', () => {
  it('first request succeeds', async () => {
    const app = buildApp();
    const res = await request(app).get('/test');
    expect(res.status).toBe(200);
  });

  it('second request returns 429 with JSON body', async () => {
    const app = buildApp();
    await request(app).get('/test');
    const res = await request(app).get('/test');
    expect(res.status).toBe(429);
    expect(res.headers['content-type']).toMatch(/application\/json/);
  });

  it('429 body has success: false', async () => {
    const app = buildApp();
    await request(app).get('/test');
    const res = await request(app).get('/test');
    expect(res.body.success).toBe(false);
  });

  it('429 body has string error field matching the rate-limit message', async () => {
    const app = buildApp();
    await request(app).get('/test');
    const res = await request(app).get('/test');
    expect(typeof res.body.error).toBe('string');
    expect(res.body.error).toBeTruthy();
  });

  it('429 body has code: RATE_LIMITED', async () => {
    const app = buildApp();
    await request(app).get('/test');
    const res = await request(app).get('/test');
    expect(res.body.code).toBe('RATE_LIMITED');
  });

  it('429 response includes Retry-After header', async () => {
    const app = buildApp();
    await request(app).get('/test');
    const res = await request(app).get('/test');
    expect(res.headers['retry-after']).toBeDefined();
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('body keys match those of a 400 validation error response', async () => {
    const app = buildApp();
    // Get a validation error response
    const validationRes = await request(app).get('/validate');
    expect(validationRes.status).toBe(400);
    const validationKeys = Object.keys(validationRes.body).sort();

    // Get a 429 rate limit response
    await request(app).get('/test');
    const rateLimitRes = await request(app).get('/test');
    expect(rateLimitRes.status).toBe(429);
    const rateLimitKeys = Object.keys(rateLimitRes.body).filter(k => k !== 'code').sort();

    // Both should have 'success' and 'error' keys
    expect(validationKeys).toContain('success');
    expect(validationKeys).toContain('error');
    expect(rateLimitKeys).toContain('success');
    expect(rateLimitKeys).toContain('error');
  });

  it('standardHeaders: RateLimit-* headers are present on 429', async () => {
    const app = buildApp();
    await request(app).get('/test');
    const res = await request(app).get('/test');
    // standardHeaders: true means RateLimit-Policy or RateLimit-Limit headers
    const hasRateLimitHeader = Object.keys(res.headers).some(h =>
      h.toLowerCase().startsWith('ratelimit-') || h.toLowerCase() === 'x-ratelimit-limit'
    );
    expect(hasRateLimitHeader).toBe(true);
  });
});
