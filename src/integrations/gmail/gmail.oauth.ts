import { randomBytes, createHash } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type { Redis } from 'ioredis';
import type { Env } from '../../config/env.js';
import { Integration } from '../../models/Integration.model.js';
import { encrypt } from '../../utils/encryption.js';
import { AppError } from '../../utils/errors.js';
import { newOAuthClient, GmailClient } from './gmail.client.js';
const SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
const stateKey = (state: string) =>
  `callbot:oauth:${createHash('sha256').update(state).digest('hex')}`;
export class GmailOAuth {
  constructor(
    private readonly env: Env,
    private readonly redis: Redis,
  ) {}
  async authorizationLink() {
    if (!this.env.ENABLE_GMAIL) throw new AppError('GMAIL_DISABLED');
    const auth = newOAuthClient(this.env);
    const state = randomBytes(32).toString('base64url');
    const { codeVerifier, codeChallenge } = await auth.generateCodeVerifierAsync();
    await this.redis.set(
      stateKey(state),
      JSON.stringify({ codeVerifier, ownerId: this.env.TELEGRAM_OWNER_ID }),
      'EX',
      600,
    );
    return auth.generateAuthUrl({
      access_type: 'offline',
      scope: [SCOPE],
      prompt: 'consent',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256' as import('google-auth-library').CodeChallengeMethod,
    });
  }
  router() {
    const router = Router();
    router.get('/callback', async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      const { state, code } = z
        .object({ state: z.string().regex(/^[\w-]{43}$/), code: z.string().min(1).max(4096) })
        .parse(req.query);
      const saved = await this.redis.getdel(stateKey(state));
      if (!saved) throw new AppError('OAUTH_STATE_INVALID', 400);
      const pending = z
        .object({ codeVerifier: z.string(), ownerId: z.number() })
        .parse(JSON.parse(saved) as unknown);
      if (pending.ownerId !== this.env.TELEGRAM_OWNER_ID)
        throw new AppError('OAUTH_OWNER_MISMATCH', 403);
      const auth = newOAuthClient(this.env);
      const { tokens } = await auth.getToken({ code, codeVerifier: pending.codeVerifier });
      auth.setCredentials(tokens);
      const profile = await new GmailClient(auth).profile();
      if (profile.emailAddress.toLowerCase() !== this.env.GMAIL_ACCOUNT_EMAIL?.toLowerCase())
        throw new AppError('GMAIL_ACCOUNT_NOT_ALLOWED', 403);
      if (!tokens.refresh_token) throw new AppError('OAUTH_REFRESH_TOKEN_MISSING', 400);
      await Integration.updateOne(
        { key: 'gmail' },
        {
          $set: {
            source: 'gmail',
            status: 'unknown',
            encryptedCredentials: encrypt(tokens.refresh_token, this.env.ENCRYPTION_KEY!),
            accountId: profile.emailAddress.toLowerCase(),
          },
          $unset: { errorCode: 1 },
        },
        { upsert: true },
      );
      res
        .type('text')
        .send('Gmail connected. Return to Telegram. Synchronization will run shortly.');
    });
    return router;
  }
}
