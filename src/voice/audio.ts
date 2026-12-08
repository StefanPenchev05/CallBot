import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
export async function run(
  exe: string,
  args: string[],
  input: Buffer,
  limit: number,
  signal: AbortSignal,
  onOutput?: (chunk: Buffer) => void,
) {
  signal.throwIfAborted();
  return new Promise<Buffer>((resolve, reject) => {
    const linux = process.platform === 'linux';
    // Bound virtual memory, generated files and core dumps for native media processes.
    const child = spawn(
      linux ? '/usr/bin/prlimit' : exe,
      linux ? ['--as=4294967296', '--fsize=50000000', '--core=0', '--', exe, ...args] : args,
      {
        stdio: ['pipe', 'pipe', 'ignore'],
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          LANG: 'C.UTF-8',
          OMP_NUM_THREADS: '2',
          OPENBLAS_NUM_THREADS: '1',
        },
      },
    );
    let bytes = 0;
    const chunks: Buffer[] = [];
    const stop = () => {
      child.kill('SIGKILL');
    };
    signal.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', (b: Buffer) => {
      bytes += b.length;
      if (bytes > limit) stop();
      else {
        chunks.push(b);
        onOutput?.(b);
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.on('error', () => reject(new AppError('SPEECH_EXECUTABLE_UNAVAILABLE')));
    child.on('close', (code) => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted || bytes > limit || code !== 0)
        reject(new AppError('SPEECH_PROCESS_FAILED'));
      else resolve(Buffer.concat(chunks));
    });
  });
}
async function root(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await lstat(dir);
  if (!st.isDirectory() || (st.mode & 0o077) !== 0 || st.uid !== process.getuid?.())
    throw new AppError('UNSAFE_VOICE_TEMP_DIR');
}
export async function cleanup(env: Env) {
  await root(env.VOICE_TEMP_DIR);
  for (const name of await readdir(env.VOICE_TEMP_DIR)) {
    if (!/^turn-[a-zA-Z0-9]{6}$/.test(name)) continue;
    const path = join(env.VOICE_TEMP_DIR, name);
    const st = await lstat(path);
    if (st.isDirectory() && Date.now() - st.mtimeMs > env.VOICE_TEMP_RETENTION_SECONDS * 1000)
      await rm(path, { recursive: true, force: true });
  }
}
export async function workspace<T>(env: Env, work: (dir: string) => Promise<T>) {
  await root(env.VOICE_TEMP_DIR);
  const dir = await mkdtemp(join(env.VOICE_TEMP_DIR, 'turn-'));
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
export async function download(url: URL, token: string, limit: number, signal: AbortSignal) {
  if (
    url.origin !== 'https://api.telegram.org' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.startsWith('/file/bot' + token + '/')
  )
    throw new AppError('INVALID_TELEGRAM_FILE');
  const r = await fetch(url, { signal, redirect: 'error' });
  if (!r.ok || !r.body) throw new AppError('VOICE_DOWNLOAD_FAILED');
  const reader = r.body.getReader(),
    chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new AppError('VOICE_INPUT_TOO_LARGE');
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(chunks);
}
export function wav(pcm: Buffer) {
  const h = Buffer.alloc(44);
  h.write('RIFF');
  h.writeUInt32LE(pcm.length + 36, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
export async function decode(env: Env, input: Buffer, signal: AbortSignal) {
  if (input.length > env.VOICE_MAX_INPUT_BYTES) throw new AppError('VOICE_INPUT_TOO_LARGE');
  const formats = [
    '-protocol_whitelist',
    'pipe',
    '-format_whitelist',
    'ogg,mp3,wav,flac,matroska,webm,mov',
  ];
  const probe = await run(
    env.FFPROBE_EXECUTABLE,
    ['-v', 'error', ...formats, '-show_entries', 'stream=codec_type', '-of', 'json', 'pipe:0'],
    input,
    8192,
    signal,
  );
  const streams = JSON.parse(probe.toString()).streams;
  if (streams?.length !== 1 || streams[0].codec_type !== 'audio')
    throw new AppError('INVALID_VOICE_MEDIA');
  const pcm = await run(
    env.FFMPEG_EXECUTABLE,
    [
      '-v',
      'error',
      '-xerror',
      ...formats,
      '-threads',
      '1',
      '-i',
      'pipe:0',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-f',
      's16le',
      'pipe:1',
    ],
    input,
    env.VOICE_MAX_DURATION_SECONDS * 32000,
    signal,
  );
  if (!pcm.length) throw new AppError('EMPTY_VOICE_MEDIA');
  return pcm;
}
