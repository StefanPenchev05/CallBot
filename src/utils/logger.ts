import pino from 'pino';
export const logger = pino({
  level: process.env.NODE_ENV === 'test' ? 'silent' : 'info',
  redact: {
    paths: [
      'authorization',
      'token',
      'secret',
      'password',
      'credentials',
      '*.token',
      '*.access_token',
      '*.refresh_token',
      'req.headers',
      'req.body',
    ],
    censor: '[REDACTED]',
  },
});
