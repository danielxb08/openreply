import nodemailer from "nodemailer";
import { prisma } from "@/lib/db/client";
import { getMetaGraphApiVersion } from "@/lib/env";
import { createInstagramContext } from "@/lib/instagram/context";
import { REQUIRED_WEBHOOK_FIELDS } from "@/lib/meta/client";
import { getRedisConnection } from "@/lib/queue/client";
import { recordWorkerAlert } from "@/lib/ops/worker-health";

// Two guards against a campaign silently stalling after its first DM.
//
// 1. Subscriptions. Instagram only delivers a webhook field the app and the
//    account both subscribed to. Without `messaging_postbacks` every DM button
//    tap is dropped: the opening DM goes out and nothing ever follows it. The
//    guard reads both subscriptions and adds any missing field.
// 2. Silence. Even with the subscriptions right, taps can stop arriving. If an
//    account sent many button DMs and received no tap at all, something is
//    broken: record it and email the workspace owner, at most once a day.

const WATCH_WINDOW_MS = 12 * 60 * 60 * 1000;
const MIN_BUTTON_DMS = 15;
const ALERT_COOLDOWN_S = 24 * 60 * 60;

type GuardResult = { fixed: string[]; alerts: string[]; errors: string[] };

function graph(path: string) {
  return `https://graph.facebook.com/${getMetaGraphApiVersion()}/${path}`;
}

async function readJson(response: Response): Promise<any> {
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body?.error) {
    throw new Error(body?.error?.message ?? `HTTP ${response.status}`);
  }
  return body;
}

function missing(fields: string[]): string[] {
  return REQUIRED_WEBHOOK_FIELDS.filter((f) => !fields.includes(f));
}

async function ensureAppSubscription(result: GuardResult) {
  const appId = process.env.META_APP_ID;
  const secret = process.env.FACEBOOK_APP_SECRET;
  const verifyToken = process.env.WEBHOOK_VERIFY_TOKEN;
  if (!appId || !secret) return;
  const appToken = `${appId}|${secret}`;
  const url = graph(`${appId}/subscriptions`);
  const current = await readJson(
    await fetch(`${url}?access_token=${encodeURIComponent(appToken)}`)
  );
  const sub = (current.data ?? []).find((s: any) => s.object === "instagram");
  if (!sub) {
    result.errors.push("The Meta app has no Instagram webhook subscription");
    return;
  }
  const have: string[] = (sub.fields ?? []).map((f: any) => f.name);
  const lacking = missing(have);
  if (lacking.length === 0) return;
  if (!verifyToken) {
    result.errors.push(`App webhook lacks ${lacking.join(", ")} and WEBHOOK_VERIFY_TOKEN is not set to fix it`);
    return;
  }
  await readJson(
    await fetch(url, {
      method: "POST",
      body: new URLSearchParams({
        object: "instagram",
        callback_url: sub.callback_url,
        verify_token: verifyToken,
        fields: [...new Set([...have, ...REQUIRED_WEBHOOK_FIELDS])].join(","),
        access_token: appToken,
      }),
    })
  );
  result.fixed.push(`app webhook: added ${lacking.join(", ")}`);
}

async function ensureAccountSubscriptions(result: GuardResult) {
  const accounts = await prisma.instagramAccount.findMany({
    where: { provider: "META", metaLogin: "UNIFIED" },
  });
  for (const account of accounts) {
    if (!account.accessToken) continue;
    try {
      const context = await createInstagramContext(account);
      if (context.provider !== "META") continue;
      const auth = `Bearer ${context.accessToken}`;
      const url = graph(`${account.instagramId}/subscribed_apps`);
      const current = await readJson(await fetch(url, { headers: { Authorization: auth } }));
      const mine = (current.data ?? []).find(
        (s: any) => s.app_id === process.env.META_APP_ID
      );
      const lacking = missing(mine?.subscribed_fields ?? []);
      if (lacking.length === 0) continue;
      await readJson(
        await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: auth },
          body: JSON.stringify({
            subscribed_fields: [
              ...new Set([...(mine?.subscribed_fields ?? []), ...REQUIRED_WEBHOOK_FIELDS]),
            ],
          }),
        })
      );
      result.fixed.push(`@${account.username ?? account.instagramId}: added ${lacking.join(", ")}`);
    } catch (error) {
      result.errors.push(
        `@${account.username ?? account.instagramId}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}

async function sendOwnerEmail(workspaceId: string, subject: string, text: string) {
  const server = process.env.EMAIL_SERVER;
  if (!server) return;
  const workspace = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { owner: { select: { email: true } } },
  });
  const to = workspace?.owner?.email;
  if (!to) return;
  await nodemailer.createTransport(server).sendMail({
    from: process.env.EMAIL_FROM ?? "OpenReply <login@example.com>",
    to,
    subject,
    text,
  });
}

async function watchForSilentButtons(result: GuardResult) {
  const since = new Date(Date.now() - WATCH_WINDOW_MS);
  const campaigns = await prisma.automation.findMany({
    where: { isActive: true, openingDmEnabled: true },
    select: { instagramAccountId: true, workspaceId: true, instagramAccount: { select: { instagramId: true, username: true } } },
  });
  const accounts = new Map(campaigns.map((c) => [c.instagramAccountId, c]));
  for (const [accountId, c] of accounts) {
    const buttonDms = await prisma.dmLog.count({
      where: {
        instagramAccountId: accountId,
        status: "SENT",
        dmSentAt: { gte: since },
        NOT: { commentId: { startsWith: "reveal:" } },
      },
    });
    if (buttonDms < MIN_BUTTON_DMS) continue;
    const taps = await prisma.$queryRaw<{ n: bigint }[]>`
      select count(*) as n from "WebhookEvent"
      where "createdAt" >= ${since}
        and payload::text like ${`%${c.instagramAccount.instagramId}%`}
        and payload::text like '%"postback"%'`;
    if (Number(taps[0]?.n ?? 0) > 0) continue;

    const message =
      `@${c.instagramAccount.username ?? c.instagramAccount.instagramId} sent ${buttonDms} DMs with a button in the last 12 hours and received no button tap at all. ` +
      `People are probably stuck after the first DM. Check that the Meta app webhook and the account subscribe to messaging_postbacks.`;
    result.alerts.push(message);

    const redis = getRedisConnection();
    const first = await redis.set(`ops:silent-buttons:${accountId}`, "1", "EX", ALERT_COOLDOWN_S, "NX");
    if (!first) continue;
    await prisma.operationalEvent.create({
      data: { workspaceId: c.workspaceId, source: "HEALTH", level: "ERROR", message },
    });
    await recordWorkerAlert({ level: "error", message });
    await sendOwnerEmail(c.workspaceId, "OpenReply: los botones de los DMs no están llegando", message).catch(
      (error) => result.errors.push(`alert email: ${error instanceof Error ? error.message : String(error)}`)
    );
  }
}

export async function runWebhookGuard(): Promise<GuardResult> {
  const result: GuardResult = { fixed: [], alerts: [], errors: [] };
  try {
    await ensureAppSubscription(result);
  } catch (error) {
    result.errors.push(`app webhook: ${error instanceof Error ? error.message : String(error)}`);
  }
  await ensureAccountSubscriptions(result);
  try {
    await watchForSilentButtons(result);
  } catch (error) {
    result.errors.push(`watchdog: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (result.fixed.length > 0) {
    await recordWorkerAlert({ level: "warning", message: `Webhook subscriptions repaired: ${result.fixed.join("; ")}` }).catch(() => {});
  }
  return result;
}
