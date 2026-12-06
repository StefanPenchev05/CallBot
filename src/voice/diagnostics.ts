import {access,stat} from 'node:fs/promises';
import {constants} from 'node:fs';
import {join,delimiter} from 'node:path';
import type {Env} from '../config/env.js';
export async function speechReadiness(env:Env){
 const items:Record<string,[string,boolean]>={};
 const tts=[env.TTS_PROVIDER??env.VOICE_PROVIDER,env.TTS_FALLBACK_PROVIDER];
 const stt=[env.STT_PROVIDER,env.STT_FALLBACK_PROVIDER];
 if(env.ENABLE_VOICE_INPUT){
 items.ffprobe=[env.FFPROBE_EXECUTABLE,true];items.ffmpeg=[env.FFMPEG_EXECUTABLE,true];
 if(stt.includes('whisper-local')){items.whisper=[env.WHISPER_EXECUTABLE,true];items.whisperModel=[env.WHISPER_MODEL_PATH!,false]}
 }
 if(env.ENABLE_VOICE_BRIEFINGS || env.ENABLE_VOICE_REPLIES){
 if(tts.includes('piper')){items.ffmpeg=[env.FFMPEG_EXECUTABLE,true];items.piper=[env.PIPER_EXECUTABLE,true];items.piperModel=[env.PIPER_MODEL_PATH!,false];items.piperConfig=[env.PIPER_CONFIG_PATH??env.PIPER_MODEL_PATH+'.json',false]}
 if(tts.includes('edge')){items.ffmpeg=[env.FFMPEG_EXECUTABLE,true];items.edge=[env.EDGE_TTS_EXECUTABLE,true]}
 }
 const checks=await Promise.all(Object.entries(items).map(async([name,[value,exe]])=>{
 const paths=exe&&!value.includes('/')?(process.env.PATH??'').split(delimiter).map(p=>join(p,value)):[value];
 for(const p of paths){try{await access(p,exe?constants.X_OK:constants.R_OK);if((await stat(p)).isFile())return [name,true] as const}catch{/* try next path */}}
 return [name,false] as const;
 }));
 return {ok:checks.every(([,ok])=>ok),detail:checks.map(([name,ok])=>name+' '+(ok?'available':'missing')).join(', ')||'No external speech executables required'};
}
