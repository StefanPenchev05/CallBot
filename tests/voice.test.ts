import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtemp, stat, readdir, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from '../src/config/env.js';
import { decode, download, wav, run, workspace } from '../src/voice/audio.js';
import { createSpeech, spokenCommand, spokenParts } from '../src/voice/speech.js';
const base = {
  MONGODB_URI: 'mongodb://localhost/test',
  REDIS_URL: 'redis://localhost',
  TELEGRAM_OWNER_ID: '1',
  TELEGRAM_BOT_TOKEN: 'test',
  LLM_PROVIDER: 'local',
  LOCAL_LLM_MODEL: 'test',
};
const env = parseEnv(base);
afterEach(() => vi.unstubAllGlobals());
describe('speech boundaries', () => {
  it('permits local-only speech without credentials and rejects unauthorized fallback', () => {
    const local = {
      ...base,
      ENABLE_VOICE_INPUT: 'true',
      TTS_PROVIDER: 'piper',
      PIPER_MODEL_PATH: '/model',
      WHISPER_MODEL_PATH: '/model',
      SPEECH_LOCAL_ONLY: 'true',
    };
    expect(parseEnv(local).OPENAI_API_KEY).toBeUndefined();
    expect(() => parseEnv({ ...local, STT_PROVIDER: 'groq', GROQ_STT_API_KEY: 'fake' })).toThrow();
    expect(() =>
      parseEnv({ ...local, SPEECH_LOCAL_ONLY: 'false', TTS_FALLBACK_PROVIDER: 'edge' }),
    ).toThrow();
  });
  it('recognizes exact spoken commands without interpreting unrelated speech', () => {
    expect(spokenCommand('End this conversation.')).toBe('end');
    expect(spokenCommand('Please explain how to end this conversation.')).toBeUndefined();
    expect(spokenCommand('stop?')).toBe('clarify');
    expect(spokenParts('**Pay 12.50**\non 17 June.').join(' ')).toBe('Pay 12.50 on 17 June.');
  });
  it('validates streamed bytes and rejects foreign URLs before fetching', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(Buffer.alloc(22)));
    vi.stubGlobal('fetch', fetch);
    await expect(
      download(new URL('https://example.org/a'), 'test', 10, new AbortController().signal),
    ).rejects.toThrow('INVALID_TELEGRAM_FILE');
    expect(fetch).not.toHaveBeenCalled();
    await expect(
      download(
        new URL('https://api.telegram.org/file/bottest/voice/a'),
        'test',
        10,
        new AbortController().signal,
      ),
    ).rejects.toThrow('VOICE_INPUT_TOO_LARGE');
  });
  it('checks decoded sample count and rejects malformed or overlong audio', async () => {
    const signal = AbortSignal.timeout(10000);
    const pcm = Buffer.alloc(64000);
    const ogg = await run(
      env.FFMPEG_EXECUTABLE,
      ['-f', 'wav', '-i', 'pipe:0', '-c:a', 'libopus', '-f', 'ogg', 'pipe:1'],
      wav(pcm),
      10000,
      signal,
    );
    expect((await decode(env, ogg, signal)).length).toBeGreaterThan(32000);
    await expect(decode({ ...env, VOICE_MAX_DURATION_SECONDS: 1 }, ogg, signal)).rejects.toThrow();
    await expect(decode(env, Buffer.from('bad'), signal)).rejects.toThrow();
  });
  it('kills a hanging child and removes private workspaces on failure', async () => {
    const root = await mkdtemp(join(tmpdir(), 'chief-test-'));
    try {
      await expect(
        workspace({ ...env, VOICE_TEMP_DIR: root }, async (d) => {
          expect((await stat(d)).mode & 0o077).toBe(0);
          await run(
            process.execPath,
            ['-e', 'setInterval(()=>{},10000)'],
            Buffer.alloc(0),
            100,
            AbortSignal.timeout(100),
          );
        }),
      ).rejects.toThrow();
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true });
    }
  });
  it('uses the configured local Whisper executable and model and preserves chunk ordering', async () => {
    const root = await mkdtemp(join(tmpdir(), 'chief-test-'));
    try {
      const exe = join(root, 'fake-whisper'),
        model = join(root, 'model');
      await writeFile(model, 'fixture');
      await writeFile(
        exe,
        '#!/usr/bin/env node\nconst fs=require("fs"),a=process.argv;fs.writeFileSync(a[a.indexOf("-of")+1]+".txt",String(fs.readFileSync(a[a.indexOf("-f")+1]).length));',
      );
      await chmod(exe, 0o700);
      const cfg = {
        ...env,
        WHISPER_EXECUTABLE: exe,
        WHISPER_MODEL_PATH: model,
        VOICE_TEMP_DIR: root,
        VOICE_CHUNK_DURATION_SECONDS: 1,
      };
      expect(
        (await createSpeech(cfg).transcribe(Buffer.alloc(33000), AbortSignal.timeout(5000))).text,
      ).toBe('32044 1044');
      await expect(
        createSpeech({ ...cfg, WHISPER_MODEL_PATH: join(root, 'absent') }).transcribe(
          Buffer.alloc(100),
          AbortSignal.timeout(1000),
        ),
      ).rejects.toThrow('SPEECH_MODEL_UNAVAILABLE');
    } finally {
      await rm(root, { recursive: true });
    }
  });
  it.each(['piper', 'edge'] as const)(
    'produces decodable MP3 through the %s CLI contract',
    async (provider) => {
      const root = await mkdtemp(join(tmpdir(), 'chief-test-'));
      try {
        const exe = join(root, 'fake-command'),
          model = join(root, 'model'),
          pcm = wav(Buffer.alloc(3200));
        const fixture = join(root, 'fixture');
        const bytes =
          provider === 'piper'
            ? pcm
            : await run(
                env.FFMPEG_EXECUTABLE,
                ['-f', 'wav', '-i', 'pipe:0', '-f', 'mp3', 'pipe:1'],
                pcm,
                10000,
                AbortSignal.timeout(5000),
              );
        await writeFile(fixture, bytes);
        await writeFile(model, 'fixture');
        await writeFile(model + '.json', '{}');
        await writeFile(
          exe,
          '#!/usr/bin/env node\nconst fs=require("fs"),a=process.argv;fs.copyFileSync(' +
            JSON.stringify(fixture) +
            ',a[a.indexOf(' +
            JSON.stringify(provider === 'edge' ? '--write-media' : '-f') +
            ')+1]);',
        );
        await chmod(exe, 0o700);
        const cfg = {
          ...env,
          VOICE_TEMP_DIR: root,
          TTS_PROVIDER: provider,
          PIPER_MODEL_PATH: model,
          PIPER_EXECUTABLE: exe,
          EDGE_TTS_EXECUTABLE: exe,
          EDGE_TTS_VOICE: 'en-fixture',
        };
        const result = await createSpeech(cfg).synthesize(
          'synthetic sample',
          AbortSignal.timeout(5000),
        );
        expect(result.mime).toBe('audio/mpeg');
        expect((await decode(env, result.audio, AbortSignal.timeout(5000))).length).toBeGreaterThan(
          0,
        );
      } finally {
        await rm(root, { recursive: true });
      }
    },
  );
  it('sends multipart audio to Groq with explicit language and handles rate limits', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ text: 'hello' }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }));
    vi.stubGlobal('fetch', fetch);
    const service = createSpeech({ ...env, STT_PROVIDER: 'groq', GROQ_STT_API_KEY: 'test' });
    expect((await service.transcribe(Buffer.alloc(1000), AbortSignal.timeout(1000))).text).toBe(
      'hello',
    );
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
    expect(init.body.get('language')).toBe('en');
    expect(init.body.get('file').type).toBe('audio/wav');
    await expect(service.transcribe(Buffer.alloc(1000), AbortSignal.timeout(1000))).rejects.toThrow(
      'SPEECH_RATE_LIMITED',
    );
  });
});
