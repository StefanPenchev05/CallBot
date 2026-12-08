import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import mongoose from 'mongoose';
import { AppError } from '../utils/errors.js';
import { registry, snapshot, tools, type Reminder, type Snapshot, type Device } from './schema.js';

interface Stored extends Snapshot {
  _id: string;
  ownerId: number;
  deviceId: string;
  digest: string;
  syncedAt: Date;
  expiresAt: Date;
}
export function deadline(r: Reminder, now: Date, end: Date) {
  if (r.completed || r.due.kind === 'none' || r.due.kind === 'unknown') return 'other';
  if (r.due.kind === 'time') {
    const at = Date.parse(r.due.at);
    return at < +now ? 'overdue' : at <= +end ? 'upcoming' : 'later';
  }
  const format = new Intl.DateTimeFormat('sv-SE', {
    timeZone: r.due.zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return r.due.date < format.format(now)
    ? 'overdue'
    : r.due.date <= format.format(end)
      ? 'upcoming'
      : 'later';
}
export class Reminders {
  constructor(
    private file: string,
    private owner: number,
    private freshMinutes: number,
    private retentionDays: number,
  ) {}
  private get data() {
    return mongoose.connection.db!.collection<Stored>('reminder_snapshots');
  }
  async init() {
    await this.devices();
    await this.data.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  }
  private async devices() {
    const config = registry.parse(JSON.parse(await readFile(this.file, 'utf8')));
    return config.devices.filter((d) => d.ownerId === this.owner);
  }
  async authenticate(deviceId: string, auth: string) {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(auth)?.[1];
    if (!token) throw new AppError('DEVICE_UNAUTHORIZED', 401);
    const device = (await this.devices()).find((d) => d.id === deviceId);
    if (
      !device ||
      !timingSafeEqual(
        createHash('sha256').update(token).digest(),
        Buffer.from(device.tokenSha256, 'hex'),
      )
    )
      throw new AppError('DEVICE_UNAUTHORIZED', 401);
    return device;
  }
  async upload(d: Device, body: unknown, now = new Date()) {
    const parsed = snapshot.safeParse(body);
    if (!parsed.success) throw new AppError('INVALID_SNAPSHOT', 400);
    const s = parsed.data;
    const age = +now - Date.parse(s.snapshotAt);
    if (age < -30000 || age > 300000) throw new AppError('SNAPSHOT_OUTSIDE_WINDOW', 409);
    if (
      s.lists.length !== d.lists.length ||
      s.lists.some((l) => !d.lists.some((a) => a.id === l.id))
    )
      throw new AppError('LIST_SET_MISMATCH', 403);
    if (!d.allowNotes && s.lists.some((l) => l.items.some((r) => r.notes !== undefined)))
      throw new AppError('NOTES_DISABLED', 400);
    const _id = d.ownerId + ':' + d.id;
    const digest = createHash('sha256').update(JSON.stringify(s)).digest('hex');
    const doc = {
      ...s,
      _id,
      digest,
      deviceId: d.id,
      ownerId: d.ownerId,
      syncedAt: now,
      expiresAt: new Date(+now + this.retentionDays * 86400000),
    };
    // A competing newer write or an equal timestamp collides with the existing primary key.
    try {
      await this.data.replaceOne({ _id, snapshotAt: { $lt: s.snapshotAt } }, doc, { upsert: true });
      return { accepted: true, duplicate: false, snapshotAt: s.snapshotAt };
    } catch (error) {
      if (!(error instanceof mongoose.mongo.MongoServerError) || error.code !== 11000) throw error;
      // Concurrent first uploads can both take the insert path before either commits.
      const retry = await this.data.replaceOne({ _id, snapshotAt: { $lt: s.snapshotAt } }, doc);
      if (retry.matchedCount) return { accepted: true, duplicate: false, snapshotAt: s.snapshotAt };
      if (
        await this.data.findOne(
          { _id, digest, snapshotAt: s.snapshotAt },
          { projection: { _id: 1 } },
        )
      )
        return { accepted: true, duplicate: true, snapshotAt: s.snapshotAt };
      throw new AppError('SNAPSHOT_CONFLICT', 409);
    }
  }
  async query(name: string, args: unknown, now = new Date()) {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new AppError('UNKNOWN_TOOL', 400);
    const a = tool.schema.parse(args) as {
      listId?: string;
      completed?: boolean;
      query?: string;
      days?: number;
      offset?: number;
      limit?: number;
    };
    const devices = (await this.devices()).filter(
      (d) => !a.listId || d.lists.some((l) => l.id === a.listId),
    );
    const docs = await this.data
      .find({
        ownerId: this.owner,
        deviceId: { $in: devices.map((d) => d.id) },
        expiresAt: { $gt: now },
      })
      .toArray();
    const sources = devices.map((d) => {
      const s = docs.find((doc) => doc.deviceId === d.id);
      const full = s && d.lists.every((l) => s.lists.some((sl) => sl.id === l.id));
      return {
        deviceId: d.id,
        snapshotAt: s?.snapshotAt ?? null,
        lastSuccessfulSync: s?.syncedAt ?? null,
        freshness: !s
          ? 'unavailable'
          : full && +now - Date.parse(s.snapshotAt) <= this.freshMinutes * 60000
            ? 'fresh'
            : 'stale',
      };
    });
    const metadata = {
      asOf: now.toISOString(),
      freshness:
        sources.length && sources.every((s) => s.freshness === 'fresh')
          ? 'fresh'
          : sources.some((s) => s.snapshotAt)
            ? 'stale'
            : 'unavailable',
      sources,
    };
    if (name === 'get_reminders_sync_status') return metadata;
    if (name === 'list_reminder_lists')
      return {
        ...metadata,
        lists: devices.flatMap((d) => d.lists.map((l) => ({ ...l, deviceId: d.id }))),
      };
    const rows = [];
    let incompleteWithUnknownDeadline = 0;
    const until = new Date(+now + (a.days ?? 7) * 86400000);
    for (const d of devices) {
      const s = docs.find((doc) => doc.deviceId === d.id);
      if (!s) continue;
      for (const list of s.lists) {
        const approved = d.lists.find((l) => l.id === list.id);
        if (!approved || (a.listId && list.id !== a.listId)) continue;
        for (const [index, item] of list.items.entries()) {
          const { notes, ...r } = item;
          if (!r.completed && r.due.kind === 'unknown') incompleteWithUnknownDeadline++;
          if (a.completed !== undefined && r.completed !== a.completed) continue;
          if (
            a.query &&
            ![r.title, d.allowNotes ? notes : '']
              .join(' ')
              .toLowerCase()
              .includes(a.query.toLowerCase())
          )
            continue;
          if (name === 'get_overdue_reminders' && deadline(r, now, until) !== 'overdue') continue;
          if (name === 'get_upcoming_reminders' && deadline(r, now, until) !== 'upcoming') continue;
          rows.push({
            ...r,
            ...(d.allowNotes && notes ? { notes } : {}),
            deviceId: d.id,
            listId: list.id,
            listName: approved.name,
            snapshotAt: s.snapshotAt,
            row: index,
          });
        }
      }
    }
    const offset = a.offset ?? 0;
    return {
      ...metadata,
      incompleteWithUnknownDeadline,
      total: rows.length,
      items: rows.slice(offset, offset + (a.limit ?? 20)),
    };
  }
}
