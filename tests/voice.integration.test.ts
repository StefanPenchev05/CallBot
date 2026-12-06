import {afterAll,beforeAll,expect,it,describe,vi} from 'vitest';
import mongoose from 'mongoose';import {Redis} from 'ioredis';import {randomUUID} from 'node:crypto';import type {Telegram} from 'telegraf';
import {parseEnv} from '../src/config/env.js';import {VoiceConversation} from '../src/voice/conversation.js';
import {SessionService} from '../src/conversation/session.service.js';import {AssistantService} from '../src/ai/assistant.service.js';import {ToolExecutor} from '../src/ai/tools/tool.executor.js';
import {Preference} from '../src/models/Preference.model.js';import {VoiceJob} from '../src/models/VoiceJob.model.js';import {StoredMessage} from '../src/models/Message.model.js';import {Conversation} from '../src/models/Conversation.model.js';import {wav} from '../src/voice/audio.js';
describe.skipIf(process.env.RUN_INTEGRATION_TESTS!=='true')('mixed conversation worker',()=>{
 const ownerId=42,actor={userId:42,chatId:42,chatType:'private'};
 let service:VoiceConversation,redis:Redis;let db:string;const prefix='voice-'+randomUUID();
 const speech={transcribe:vi.fn(async()=>({text:'synthetic question',provider:'fixture',language:'en' as const,milliseconds:1})),synthesize:vi.fn(async()=>({audio:Buffer.from('ID3fixture'),mime:'audio/mpeg' as const,provider:'fixture',milliseconds:1}))};
 const telegram={getFileLink:vi.fn(async()=>new URL('https://api.telegram.org/file/bottest/voice/file')),sendMessage:vi.fn(async()=>({})),sendVoice:vi.fn(async()=>({}))};
 const generate=vi.fn(async()=>({role:'assistant' as const,content:'A synthetic answer.'}));
 beforeAll(async()=>{
 const uri=process.env.TEST_MONGODB_URI??'mongodb://127.0.0.1:27018/chief_test';
 if(!new URL(uri).pathname.endsWith('_test'))throw new Error('test database required');
 db='voice_'+randomUUID().replaceAll('-','')+'_test';
 await mongoose.connect(uri,{dbName:db});await Promise.all([Conversation.init(),Preference.init(),StoredMessage.init(),VoiceJob.init()]);
 const env=parseEnv({MONGODB_URI:uri,REDIS_URL:process.env.TEST_REDIS_URL??'redis://localhost:6380',TELEGRAM_OWNER_ID:'42',TELEGRAM_BOT_TOKEN:'test',LLM_PROVIDER:'local',LOCAL_LLM_MODEL:'fixture',ENABLE_VOICE_INPUT:'true',WHISPER_MODEL_PATH:'/fixture',TTS_PROVIDER:'piper',PIPER_MODEL_PATH:'/fixture',QUEUE_PREFIX:prefix});
 redis=new Redis(env.REDIS_URL,{maxRetriesPerRequest:null});const sessions=new SessionService(env,redis);const assistant=new AssistantService({model:'fixture',capabilities:async()=>({tools:true,structured:true}),generate},env,new ToolExecutor(new Map(),ownerId),sessions);
 service=new VoiceConversation(env,speech,assistant,sessions,telegram as unknown as Telegram,redis);
 await Preference.create({ownerId,chatId:ownerId,timezone:'UTC'});
 vi.stubGlobal('fetch',async()=>new Response(new Uint8Array(wav(Buffer.alloc(3200)))));
 await service.start(redis);
 });
 afterAll(async()=>{vi.unstubAllGlobals();await service?.close();if(redis){const keys=await redis.keys(prefix+':*');if(keys.length)await redis.del(...keys);await redis.quit()}if(mongoose.connection.name===db)await mongoose.connection.dropDatabase();await mongoose.disconnect()});
 it('authorizes before downloading, serializes mixed turns and deduplicates replay',async()=>{
 await expect(service.accept({...actor,userId:2},{id:1,updateId:1,fileId:'x'})).rejects.toThrow('UNAUTHORIZED');expect(telegram.getFileLink).not.toHaveBeenCalled();
 await service.accept(actor,{id:2,updateId:2,fileId:'fake'});await service.accept(actor,{id:3,updateId:3,text:'follow up'});
 await vi.waitFor(async()=>expect(await VoiceJob.countDocuments({ownerId,state:'completed'})).toBe(2),{timeout:8000});
 await service.accept(actor,{id:2,updateId:2,fileId:'fake'});
 const messages=await StoredMessage.find({ownerId}).sort({sequence:1});expect(messages.map(m=>m.content)).toEqual(['synthetic question','A synthetic answer.','follow up','A synthetic answer.']);expect(new Set(messages.map(m=>m.conversationId)).size).toBe(1);expect(speech.transcribe).toHaveBeenCalledOnce();expect(telegram.sendVoice).toHaveBeenCalledOnce();expect(telegram.sendMessage).toHaveBeenCalledOnce();
 });
 it('handles ambiguous Telegram sends without replaying and honors cancellation watermarks',async()=>{
 telegram.sendVoice.mockRejectedValueOnce(new Error('synthetic timeout'));await service.accept(actor,{id:4,updateId:4,fileId:'fake'});
 await vi.waitFor(async()=>expect((await VoiceJob.findOne({ownerId,messageId:4}))?.state).toBe('delivery_unknown'),{timeout:5000});
 await service.cancel(8);await service.accept(actor,{id:7,updateId:7,fileId:'fake'});expect(await VoiceJob.exists({ownerId,messageId:7})).toBeNull();
 });
});
