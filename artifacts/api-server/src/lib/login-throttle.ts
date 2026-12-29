/**
 * Slows down password and PIN guessing. Attempts are counted before the password is checked, so
 * sending many guesses at once does not get around the limit. Counts live in memory: they reset
 * when the server restarts and are kept separately by each server instance.
 */
const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 5;
const MAX_KEYS = 10_000;

const attempts = new Map<string, { count: number; resetAt: number }>();

/** One limit per admin account, shared by every place that checks an admin's password or PIN. */
export const adminAttemptKey = (account: string | number) => `admin:${account}`;

/** Counts one attempt. Returns the minutes to wait when the limit is reached, otherwise 0. */
export function startAttempt(key: string, now = Date.now()): number {
  const entry = attempts.get(key);
  if (entry && entry.resetAt > now) {
    if (entry.count >= MAX_FAILURES) return Math.ceil((entry.resetAt - now) / 60_000);
    entry.count++;
    return 0;
  }
  if (attempts.size >= MAX_KEYS) {
    for (const [name, value] of attempts) if (value.resetAt <= now) attempts.delete(name);
  }
  attempts.set(key, { count: 1, resetAt: now + WINDOW_MS });
  return 0;
}

/** Forgets the attempts after a correct password. */
export function clearAttempts(key: string): void { attempts.delete(key); }

export function throttleMessage(minutes: number): string {
  return `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
}
