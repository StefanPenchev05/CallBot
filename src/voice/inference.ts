import { AppError } from '../utils/errors.js';
// Shared by scheduled speech and conversational inference in this process.
export class InferencePool {
  private active = 0;
  private readonly waiting = new Set<() => void>();
  constructor(private readonly capacity: number) {}
  async run<T>(signal: AbortSignal, task: () => Promise<T>) {
    signal.throwIfAborted();
    if (this.active >= this.capacity) {
      if (this.waiting.size >= 16) throw new AppError('SPEECH_BUSY');
      await new Promise<void>((resolve, reject) => {
        const acquire = () => {
          signal.removeEventListener('abort', cancel);
          this.waiting.delete(acquire);
          resolve();
        };
        const cancel = () => {
          this.waiting.delete(acquire);
          reject(new AppError('SPEECH_CANCELLED'));
        };
        this.waiting.add(acquire);
        signal.addEventListener('abort', cancel, { once: true });
      });
    } else this.active++;
    try {
      signal.throwIfAborted();
      return await task();
    } finally {
      const next = this.waiting.values().next().value;
      if (next) next();
      else this.active--;
    }
  }
}
