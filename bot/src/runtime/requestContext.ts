import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Whether the code running now is answering a person or working in the background.
 *
 * Background is the default, so work nobody marked is the work that stops first when
 * Discord starts refusing requests (`backgroundGate.ts`).
 */
const storage = new AsyncLocalStorage<'interactive' | 'background' | 'operator'>();

/** Runs `fn` as the answer to an interaction. Its requests are never held back. */
export function runInteractive<T>(fn: () => T): T {
  return storage.run('interactive', fn);
}

/**
 * Runs `fn` as background work. Use it for anything an interaction starts and does not
 * wait for, because timers and promises inherit the context they were created in.
 */
export function runBackground<T>(fn: () => T): T {
  return storage.run('background', fn);
}

/** Runs `fn` as a message to whoever runs the bot, which a lost shard must not hold back. */
export function runForOperator<T>(fn: () => T): T {
  return storage.run('operator', fn);
}

export function isOperator(): boolean {
  return storage.getStore() === 'operator';
}

export function isInteractive(): boolean {
  return storage.getStore() === 'interactive';
}
