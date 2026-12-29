/**
 * Follow-up sequences.
 *
 * A campaign's follow-up message can hold several messages, sent one after
 * another. A line made only of `[[+N]]` starts a new message and means "wait N
 * minutes after the previous one". The first message waits the campaign's
 * followUpDelayMinutes, as before, so a message with no marker behaves exactly
 * like the old single follow-up.
 *
 *   ¿Ya viste las recetas?
 *   [[+300]]
 *   Te cuento de la app...
 *
 * Instagram only allows automated messages within 24 hours of the person's
 * last interaction, so steps that would land after FOLLOW_UP_WINDOW_MS from
 * the start of the sequence are never sent. A sequence also stops as soon as
 * the person writes back, so it never talks over a real conversation.
 */

import { getRedisConnection } from "./client";

export interface FollowUpStep {
  message: string;
  delayMinutes: number;
}

/** 23.5 hours: a margin under Instagram's 24-hour messaging window. */
export const FOLLOW_UP_WINDOW_MS = 23.5 * 60 * 60 * 1000;

const STEP_MARKER = /^\s*\[\[\s*\+\s*(\d{1,4})\s*\]\]\s*$/;

export function parseFollowUpSteps(
  text: string | null | undefined,
  firstDelayMinutes: number | null | undefined
): FollowUpStep[] {
  const steps: FollowUpStep[] = [];
  let delay = Math.max(0, firstDelayMinutes ?? 0);
  let lines: string[] = [];

  const flush = () => {
    const message = lines.join("\n").trim();
    if (message) steps.push({ message, delayMinutes: delay });
    lines = [];
  };

  for (const line of (text ?? "").split(/\r?\n/)) {
    const marker = line.match(STEP_MARKER);
    if (marker) {
      flush();
      delay = Number(marker[1]);
    } else {
      lines.push(line);
    }
  }
  flush();
  return steps;
}

/** Milliseconds from the start of the sequence until step `index` is due. */
export function stepOffsetMs(steps: FollowUpStep[], index: number): number {
  let total = 0;
  for (let i = 0; i <= index && i < steps.length; i++) {
    total += steps[i].delayMinutes * 60_000;
  }
  return total;
}

/** BullMQ job id for one step; step 0 keeps the id single follow-ups used. */
export function followUpJobId(
  automationId: string,
  userId: string,
  step: number
): string {
  const base = `followup_${automationId}_${userId}`;
  return step === 0 ? base : `${base}_s${step}`;
}

function replyKey(instagramAccountId: string, userId: string): string {
  return `openreply:last-inbound:${instagramAccountId}:${userId}`;
}

/** Note that this person just wrote to the account. */
export async function recordInboundMessage(
  instagramAccountId: string,
  userId: string,
  at: number = Date.now()
): Promise<void> {
  try {
    await getRedisConnection().set(
      replyKey(instagramAccountId, userId),
      String(at),
      "EX",
      2 * 24 * 60 * 60
    );
  } catch (error) {
    console.log(
      "[DM Worker] Could not record inbound message:",
      error instanceof Error ? error.message : error
    );
  }
}

/** True when the person wrote to the account after the sequence started. */
export async function repliedSince(
  instagramAccountId: string,
  userId: string,
  startedAt: number
): Promise<boolean> {
  try {
    const value = await getRedisConnection().get(
      replyKey(instagramAccountId, userId)
    );
    // A few seconds of slack: the keyword DM that started a sequence is itself
    // an inbound message recorded just before the sequence began.
    return value !== null && Number(value) > startedAt + 5_000;
  } catch {
    return false;
  }
}
