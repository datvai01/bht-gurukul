/**
 * Lets several servers share email sending (Send Email and Campaigns) without emailing anyone twice.
 *
 * During a release the old and the new version run side by side. A server claims an email before
 * sending it and renews that claim while the email is going out. A claim that is no longer renewed
 * means its server stopped midway, so only those emails are reported as interrupted.
 */
import { logger } from "./logger";

export const INTERRUPTED = "Interrupted by a server restart; delivery was not confirmed.";
/** A claim this old has missed several renewals. */
export const CLAIM_EXPIRES_MINUTES = 5;
const RENEW_MS = 60_000;

const inProgress = new Set<Promise<void>>();
let stopping = false;

/** True once this server is shutting down: it finishes its current emails and claims no more. */
export const isStopping = () => stopping;

/** Sends one claimed email and records the result, renewing the claim until that is done. */
export async function holdClaim(renew: () => Promise<unknown>, sendAndRecord: () => Promise<void>): Promise<void> {
  const timer = setInterval(() => { renew().catch(err => logger.warn({ err }, "An email claim could not be renewed")); }, RENEW_MS);
  const work = sendAndRecord().finally(() => { clearInterval(timer); inProgress.delete(work); });
  inProgress.add(work);
  return work;
}

/** Stops claiming emails and waits for the ones being sent. The rest are sent by another server or after the restart. */
export async function finishCurrentEmails(maxMs = 45_000): Promise<void> {
  stopping = true;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([Promise.allSettled(inProgress), new Promise(resolve => { timer = setTimeout(resolve, maxMs); })]);
  clearTimeout(timer);
}
