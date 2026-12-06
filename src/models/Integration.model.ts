import { Schema, model } from 'mongoose';
export interface IntegrationRecord {
  key: string;
  source: 'gmail' | 'github' | 'monitoring' | 'icloud' | 'whatsapp';
  status: 'unknown' | 'connected' | 'error' | 'disabled';
  cursor?: string;
  lastSyncedAt?: Date;
  lastAttemptAt?: Date;
  errorCode?: string;
  encryptedCredentials?: string;
  accountId?: string;
  state: Record<string, unknown>;
}
const schema = new Schema<IntegrationRecord>(
  {
    key: { type: String, required: true, unique: true },
    source: { type: String, required: true },
    status: { type: String, default: 'unknown' },
    cursor: String,
    lastSyncedAt: Date,
    lastAttemptAt: Date,
    errorCode: String,
    encryptedCredentials: { type: String, select: false },
    accountId: String,
    state: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true },
);
export const Integration = model<IntegrationRecord>('Integration', schema);
