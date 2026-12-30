/** Every minute: carries on with Send Email and Campaign emails that are waiting, and runs the campaign calendar. */
import { recoverBulkEmails } from "./bulk-email-delivery";
import { runCampaignSchedule } from "./campaign-delivery";
import { isStopping } from "./email-lease";
import { logger } from "./logger";

const TICK_MS = 60_000;

export function startEmailScheduler(): void {
  const tick = () => {
    if (isStopping()) return;
    recoverBulkEmails().catch(err => logger.error({ err }, "Waiting emails could not be checked"));
    runCampaignSchedule().catch(err => logger.error({ err }, "Campaign schedule failed"));
  };
  tick();
  setInterval(tick, TICK_MS).unref();
}
