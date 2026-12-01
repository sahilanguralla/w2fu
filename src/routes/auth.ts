import { Router } from 'express';
import {
  generateToken,
  hashPassword,
  hashToken,
  sessionCookieName,
  verifyPassword,
} from '../security.js';
import { type AppContext, readJsonBody, sendJson, wrapAsync } from './context.js';

let dummyPasswordHashPromise: Promise<string> | null = null;

function getDummyPasswordHash(): Promise<string> {
  if (!dummyPasswordHashPromise) {
    dummyPasswordHashPromise = hashPassword('dummy-timing-equalizer-password-123');
  }
  return dummyPasswordHashPromise;
}

export function clientIp(req: { ip?: string; socket?: { remoteAddress?: string } }): string {
  return req.socket?.remoteAddress || req.ip || 'unknown';
}

export function createAuthRouter(ctx: AppContext): Router {
  const router = Router();

  router.get('/api/health', (_req, res) => {
    sendJson(res, { status: 'ok' });
  });

  router.post(
    '/api/auth/login',
    wrapAsync(async (req, res) => {
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      const username = payload.username;
      const password = payload.password;
      if (
        typeof username !== 'string' ||
        typeof password !== 'string' ||
        !username.trim() ||
        !password ||
        username.length > 256 ||
        password.length > 4096
      ) {
        sendJson(res, { error: 'Username and password are required' }, 400);
        return;
      }

      const cleanUsername = username.trim();
      const ip = clientIp(req);
      if (
        !ctx.loginLimiter.allow(`${ip}:${cleanUsername.toLowerCase()}`) ||
        !ctx.loginIpLimiter.allow(ip)
      ) {
        sendJson(res, { error: 'Too many login attempts; please try again later' }, 429, {
          'Retry-After': '60',
        });
        return;
      }

      const user = await ctx.db.getUserByUsername(cleanUsername);
      if (!user || !user.is_active) {
        const dummy = await getDummyPasswordHash();
        await verifyPassword(dummy, password);
        sendJson(res, { error: 'Invalid credentials' }, 401);
        return;
      }

      const valid = await verifyPassword(String(user.password_hash || ''), password);
      if (!valid) {
        sendJson(res, { error: 'Invalid credentials' }, 401);
        return;
      }

      const rawToken = generateToken(32);
      const csrfToken = generateToken(32);
      const ttlSeconds = ctx.config.sessionTtlHours * 3600;
      const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
      await ctx.db.createSession(user.id, hashToken(rawToken), csrfToken, expiresAt);

      res.cookie(sessionCookieName(ctx.config.secureCookies), rawToken, {
        maxAge: ttlSeconds * 1000,
        path: '/',
        secure: ctx.config.secureCookies,
        httpOnly: true,
        sameSite: 'strict',
      });
      sendJson(res, { username: user.username, csrf_token: csrfToken });
    }),
  );

  router.post(
    '/api/auth/logout',
    wrapAsync(async (req, res) => {
      const session = req.session;
      if (session) {
        await ctx.db.deleteUserSessions(session.user_id);
      }
      res.cookie(sessionCookieName(ctx.config.secureCookies), '', {
        maxAge: 0,
        expires: new Date(0),
        path: '/',
        secure: ctx.config.secureCookies,
        httpOnly: true,
        sameSite: 'strict',
      });
      sendJson(res, { status: 'ok' });
    }),
  );

  router.get('/api/auth/me', (req, res) => {
    const session = (req as { session?: { username: string; csrf_token: string } }).session!;
    sendJson(res, { username: session.username, csrf_token: session.csrf_token });
  });

  return router;
}
