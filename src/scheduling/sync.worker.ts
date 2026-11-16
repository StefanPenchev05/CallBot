import type { Env } from '../config/env.js';
import type { EventRepository } from '../events/event.repository.js';
import type { GitHubClient } from '../integrations/github/github.client.js';
import { syncGitHub } from '../integrations/github/github.service.js';
import { authorizedGmail } from '../integrations/gmail/gmail.client.js';
import { GmailSync, MongoGmailSyncStore } from '../integrations/gmail/gmail.sync.js';
import { Integration } from '../models/Integration.model.js';
import { logger } from '../utils/logger.js';
import { AppError, errorInfo } from '../utils/errors.js';
export async function syncSources(env: Env, events: EventRepository, github?: GitHubClient) {
  let failed = false;
  if (github) {
    try {
      await syncGitHub(github, events);
    } catch (error) {
      failed = true;
      logger.warn({ source: 'github', error: errorInfo(error) }, 'Synchronization failed');
    }
  }
  if (env.ENABLE_GMAIL) {
    try {
      await new GmailSync(
        await authorizedGmail(env),
        new MongoGmailSyncStore(events),
        env.GMAIL_INITIAL_LOOKBACK_DAYS,
      ).run();
    } catch (error) {
      failed = true;
      await Integration.updateOne(
        { key: 'gmail' },
        {
          $set: {
            source: 'gmail',
            status: 'error',
            errorCode: 'GMAIL_SYNC_FAILED',
            lastAttemptAt: new Date(),
          },
        },
        { upsert: true },
      );
      logger.warn({ source: 'gmail', error: errorInfo(error) }, 'Synchronization failed');
    }
  }
  if (failed) throw new AppError('SOURCE_SYNC_FAILED');
}
