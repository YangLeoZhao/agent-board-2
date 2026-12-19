// GitHub's webhook as the deployed object mounts it (server/worker.ts). A delivery only
// says what to read now: a ticket's PR (onTicketDue: the observer reads it at the next alarm),
// main, or the alert issues. Only a delivery that was taken moves the alarm: a refused
// one must not put off the alarm, or a stream of them would keep `tick_at` from advancing.
import type { Factory } from "../do.ts";
import { handleWebhook } from "../github/webhook.ts";

export async function webhook(f: Factory, secret: string, req: Request): Promise<Response> {
  const c = f.x.env.config;
  const res = await handleWebhook(req, {
    secret, repoFullName: c.repo.name, alertsRepoFullName: c.alerts.repo, defaultBranch: c.repo.main,
    db: f.x.db, clock: f.x.clock,
    onTicketDue: (ids) => f.readNow(ids),
    onMainPush: () => f.mainMoved(),
    onIssues: () => f.checkAlertsNow(),
  });
  if (res.status === 200) await f.observeSoon();
  return res;
}
