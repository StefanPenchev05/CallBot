import { z } from 'zod';
export const issueSchema = z.object({
  id: z.number(),
  number: z.number().int(),
  title: z.string(),
  body: z.string().nullable().optional(),
  state: z.string(),
  updated_at: z.iso.datetime({ offset: true }),
  created_at: z.iso.datetime({ offset: true }),
  pull_request: z.unknown().optional(),
});
export const commentSchema = z.object({
  id: z.number(),
  body: z.string().nullable().optional(),
  updated_at: z.iso.datetime({ offset: true }),
  created_at: z.iso.datetime({ offset: true }),
});
export const runSchema = z.object({
  id: z.number(),
  name: z.string().nullable(),
  conclusion: z.string().nullable(),
  status: z.string(),
  run_attempt: z.number().optional(),
  updated_at: z.iso.datetime({ offset: true }),
});
export const deploymentSchema = z.object({
  id: z.number(),
  environment: z.string(),
  description: z.string().nullable().optional(),
  created_at: z.iso.datetime({ offset: true }),
});
export const deploymentStatusSchema = z.object({
  id: z.number(),
  state: z.string(),
  description: z.string().nullable().optional(),
  created_at: z.iso.datetime({ offset: true }),
});
