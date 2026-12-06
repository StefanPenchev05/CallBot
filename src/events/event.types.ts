export type Source = 'gmail' | 'github' | 'monitoring' | 'icloud' | 'whatsapp';
export type Priority = 'low' | 'medium' | 'high' | 'critical';
export interface AssistantEvent {
  id: string;
  source: Source;
  sourceEventId: string;
  type: string;
  title: string;
  description: string;
  occurredAt: Date;
  detectedAt: Date;
  priority: Priority;
  metadata: Record<string, unknown>;
}
export type NewEvent = Omit<AssistantEvent, 'id' | 'detectedAt'>;
export interface SourceStatus {
  source: string;
  status: 'connected' | 'unknown' | 'error' | 'disabled';
  lastSyncedAt: string | null;
  detail: string;
}
