import { z } from 'zod';

export const id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const label = z.string().trim().min(1).max(256);
const unique = (values: string[]) => new Set(values).size === values.length;
const zone = z
  .string()
  .max(80)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: value });
      return true;
    } catch {
      return false;
    }
  });
const timestamp = z.iso
  .datetime({ offset: true, precision: 3 })
  .transform((value) => new Date(value).toISOString());
export const reminder = z
  .strictObject({
    externalId: z.string().min(1).max(512).optional(),
    occurrenceId: z.string().min(1).max(256).optional(),
    recurring: z.boolean().optional(),
    title: z.string().trim().min(1).max(500),
    notes: z.string().max(2000).optional(),
    priority: z.number().int().min(0).max(9).optional(),
    completed: z.boolean(),
    completedAt: z.iso.datetime({ offset: true }).optional(),
    due: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('none') }),
      z.strictObject({ kind: z.literal('unknown') }),
      z.strictObject({ kind: z.literal('date'), date: z.iso.date(), zone }),
      z.strictObject({ kind: z.literal('time'), at: z.iso.datetime({ offset: true }), zone }),
    ]),
  })
  .refine((r) => r.completed || !r.completedAt);
export const snapshot = z
  .strictObject({
    snapshotAt: timestamp,
    complete: z.literal(true),
    lists: z
      .array(z.strictObject({ id, items: z.array(reminder).max(1000) }))
      .min(1)
      .max(20),
  })
  .refine(
    (s) =>
      unique(s.lists.map((l) => l.id)) && s.lists.reduce((n, l) => n + l.items.length, 0) <= 1000,
  );
export const registry = z
  .strictObject({
    devices: z
      .array(
        z.strictObject({
          id,
          ownerId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
          tokenSha256: z.string().regex(/^[a-f0-9]{64}$/),
          lists: z
            .array(z.strictObject({ id, name: label }))
            .min(1)
            .max(20),
          allowNotes: z.boolean().default(false),
        }),
      )
      .max(16),
  })
  .refine(
    (r) =>
      unique(r.devices.map((d) => d.id)) &&
      unique(r.devices.map((d) => d.tokenSha256)) &&
      unique(r.devices.flatMap((d) => d.lists.map((l) => d.ownerId + ':' + l.id))),
  );
export type Device = z.output<typeof registry>['devices'][number];
export type Snapshot = z.output<typeof snapshot>;
export type Reminder = z.output<typeof reminder>;

export const filters = z.strictObject({
  listId: id.optional(),
  completed: z.boolean().optional(),
  offset: z.number().int().min(0).max(16000).default(0),
  limit: z.number().int().min(1).max(50).default(20),
});
export const tools = [
  {
    name: 'list_reminder_lists',
    schema: z.strictObject({}),
    description: 'List approved reminder lists and source sync status.',
  },
  {
    name: 'list_reminders',
    schema: filters,
    description: 'Read reminders from the latest complete device snapshots.',
  },
  {
    name: 'search_reminders',
    schema: filters.extend({ query: label }),
    description: 'Search reminder titles and permitted notes by literal substring.',
  },
  {
    name: 'get_overdue_reminders',
    schema: filters.omit({ completed: true }),
    description: 'Read incomplete reminders past their timed or local calendar deadline.',
  },
  {
    name: 'get_upcoming_reminders',
    schema: filters
      .omit({ completed: true })
      .extend({ days: z.number().int().min(1).max(90).default(7) }),
    description: 'Read incomplete reminders due within the upcoming window.',
  },
  {
    name: 'get_reminders_sync_status',
    schema: z.strictObject({}),
    description: 'Check freshness and last successful synchronization per device.',
  },
] as const;
