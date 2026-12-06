import { randomInt } from 'node:crypto';
import { Schema, model } from 'mongoose';
import { z } from 'zod';
import { assertOwner, type Actor } from '../bot/middleware/owner-auth.middleware.js';

const body = z.string().trim().min(1).max(2400);
const repo = z.string().regex(/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/);
const number = z.number().int().positive();
export const actionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('email'), to: z.email(), subject: z.string().max(400).regex(/^[^\r\n]*$/), inReplyTo: z.string().regex(/^[^\r\n]*$/), body }),
  z.object({ kind: z.literal('whatsapp'), to: z.string().regex(/^\d+(?:-\d+)?@(s\.whatsapp\.net|lid|g\.us)$/), body }),
  z.object({ kind: z.literal('issue'), repo, title: z.string().trim().min(1).max(240), body }),
  z.object({ kind: z.literal('comment'), repo, number, body }),
  z.object({ kind: z.literal('state'), repo, number, state: z.enum(['open','closed']) }),
  z.object({ kind: z.literal('project'), project: z.string().min(1), item: z.string().min(1), title: z.string(), field: z.string(), option: z.string(), label: z.string() }),
]);
export type Action = z.infer<typeof actionSchema>;
type Stage = 'pending' | 'executing' | 'done' | 'rejected' | 'uncertain';
interface Proposal {
  origin: string; code: string; action: Action; status: Stage; priority: boolean; approvedAt?: Date;
}
const schema = new Schema<Proposal>({
  origin: {type:String, required:true, unique:true}, code:{type:String, required:true, unique:true},
  action:{type:Schema.Types.Mixed, required:true}, status:{type:String, required:true}, priority:Boolean, approvedAt:Date
},{timestamps:true});
schema.index({status:1, priority:-1, createdAt:1});
export const Draft = model<Proposal>('ChiefDraft', schema);
const newCode = () => String(randomInt(10000000,100000000));
export function describeAction(a: Action) {
  switch(a.kind) {
    case 'email': return `Email to ${a.to}\n${a.subject}\n${a.body}`;
    case 'whatsapp': return `WhatsApp to ${a.to}\n${a.body}`;
    case 'issue': return `Create issue in ${a.repo}\n${a.title}\n${a.body}`;
    case 'comment': return `Comment on ${a.repo}#${a.number}\n${a.body}`;
    case 'state': return `Set ${a.repo}#${a.number} to ${a.state}`;
    case 'project': return `Set Status on ${a.title} (project ${a.project}, item ${a.item}) to ${a.label}`;
  }
}
function preview(d:Proposal) {
  return `${d.priority?'High priority · ':''}${d.status} · ${d.code}\n${describeAction(d.action)}`;
}
export async function propose(origin:string, action:Action, priority=false) {
  const validated=actionSchema.parse(action);
  const draft=await Draft.findOneAndUpdate({origin},{$setOnInsert:{origin,code:newCode(),action:validated,priority,status:'pending'}},{upsert:true,returnDocument:'after'}).lean();
  return preview(draft);
}
export class Approvals {
  constructor(private readonly owner:number, private readonly dispatch:(action:Action)=>Promise<void>) {}
  async command(input:string, actor:Actor):Promise<string|undefined> {
    assertOwner(actor,this.owner);
    const match=/^\/?(pending|review|approve|reject|edit)\b(?:\s+([\s\S]+))?$/i.exec(input.trim());
    if(!match) return;
    const verb=match[1]!.toLowerCase();
    const args=match[2]?.trim() ?? '';
    if(verb==='pending' && !args) {
      const drafts=await Draft.find({status:{$in:['pending','uncertain','executing']}}).sort({priority:-1,createdAt:1}).limit(25).lean();
      return drafts.length ? drafts.map(d=>`${d.code} · ${d.status} · ${describeAction(d.action).split('\n')[0]}`).join('\n')+'\nUse review CODE to see the full action.' : 'Your approval queue is empty.';
    }
    const parts=/^(\d{8})(?:\s+([\s\S]+))?$/.exec(args);
    if(!parts || (verb==='edit') !== Boolean(parts[2])) return 'Use review, approve or reject followed by the eight-digit code, or edit CODE followed by the replacement text.';
    const code=parts[1]!;
    if(verb==='review' || verb==='pending'){
      const d=await Draft.findOne({code}).lean();
      return d ? preview(d) : 'Unknown draft code.';
    }
    if(verb==='edit'){
      const replacement=body.safeParse(parts[2]);
      if(!replacement.success) return 'Use 1–2400 characters for the replacement text.';
      const d=await Draft.findOneAndUpdate({code,status:'pending','action.body':{$exists:true}},{$set:{'action.body':replacement.data,code:newCode()}},{returnDocument:'after'}).lean();
      return d ? preview(d) : 'This draft is unavailable or has no editable message.';
    }
    if(verb==='reject'){
      const r=await Draft.updateOne({code,status:'pending'},{$set:{status:'rejected'}});
      return r.modifiedCount ? 'Draft rejected.' : 'No pending draft with that code.';
    }
    const claimed=await Draft.findOneAndUpdate({code,status:'pending'},{$set:{status:'executing',approvedAt:new Date()}},{returnDocument:'after'}).lean();
    if(!claimed) return 'No pending draft with that code.';
    try {
      await this.dispatch(actionSchema.parse(claimed.action));
    } catch {
      await Draft.updateOne({code,status:'executing'},{$set:{status:'uncertain'}});
      return `Action ${code} could not be confirmed. Check the destination before preparing another action.`;
    }
    await Draft.updateOne({code,status:'executing'},{$set:{status:'done'}});
    return `Completed action ${code}.`;
  }
}
