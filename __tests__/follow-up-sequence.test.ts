import { describe, expect, it } from "vitest";
import {
  FOLLOW_UP_WINDOW_MS,
  followUpJobId,
  parseFollowUpSteps,
  stepOffsetMs,
} from "@/lib/queue/follow-up-sequence";

describe("parseFollowUpSteps", () => {
  it("keeps a plain message as one step with the campaign delay", () => {
    expect(parseFollowUpSteps("Thanks!", 15)).toEqual([
      { message: "Thanks!", delayMinutes: 15 },
    ]);
  });

  it("splits on [[+N]] lines, each waiting after the previous message", () => {
    const steps = parseFollowUpSteps(
      "First\nline two\n[[+300]]\nSecond\n  [[ + 1020 ]]  \nThird",
      60
    );
    expect(steps).toEqual([
      { message: "First\nline two", delayMinutes: 60 },
      { message: "Second", delayMinutes: 300 },
      { message: "Third", delayMinutes: 1020 },
    ]);
    expect(stepOffsetMs(steps, 2)).toBe((60 + 300 + 1020) * 60_000);
    expect(stepOffsetMs(steps, 2)).toBeLessThan(FOLLOW_UP_WINDOW_MS);
  });

  it("drops empty steps and handles empty input", () => {
    expect(parseFollowUpSteps("[[+10]]\n\n[[+20]]\nOnly", 0)).toEqual([
      { message: "Only", delayMinutes: 20 },
    ]);
    expect(parseFollowUpSteps(null, 5)).toEqual([]);
  });

  it("does not treat inline markers as separators", () => {
    expect(parseFollowUpSteps("wait [[+5]] here", 0)).toEqual([
      { message: "wait [[+5]] here", delayMinutes: 0 },
    ]);
  });
});

describe("followUpJobId", () => {
  it("keeps the legacy id for the first step", () => {
    expect(followUpJobId("a", "u", 0)).toBe("followup_a_u");
    expect(followUpJobId("a", "u", 2)).toBe("followup_a_u_s2");
  });
});
