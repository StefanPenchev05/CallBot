import { z } from 'zod';
import type { AssistantEvent } from '../events/event.types.js';
export const briefingSchema = z
  .object({
    headline: z.string().min(1).max(200),
    summary: z.string().max(1000),
    priority: z.enum(['low', 'medium', 'high', 'critical']),
    sections: z
      .array(
        z
          .object({
            source: z.enum(['gmail', 'github', 'monitoring', 'icloud', 'whatsapp']),
            title: z.string().max(200),
            content: z.string().max(1500),
            eventIds: z.array(z.string()).max(100),
          })
          .strict(),
      )
      .max(20),
    actionItems: z.array(z.string().max(300)).max(10),
    spokenBriefing: z.string().min(1).max(3000),
  })
  .strict();
export type BriefingContent = z.infer<typeof briefingSchema>;
export function validateBriefing(value: unknown, events: AssistantEvent[]) {
  const briefing = briefingSchema.parse(value);
  const allowed = new Map(events.map((e) => [e.id, e.source]));
  const covered = new Set<string>();
  for (const section of briefing.sections)
    for (const id of section.eventIds) {
      if (allowed.get(id) !== section.source) throw new Error('Invalid event reference');
      covered.add(id);
    }
  if (covered.size !== allowed.size) throw new Error('Briefing omitted selected events');
  return briefing;
}
