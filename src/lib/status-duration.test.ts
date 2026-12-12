import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { STATUS_DURATIONS, describeExpiry, durationTitle, expiryOf, isStatusDuration } from "./status-duration";

// A zone with clock changes, whatever the machine is set to: 29 March and
// 25 October 2026 are 23 and 25 hours long in Lisbon.
const zone = process.env.TZ;
beforeAll(() => {
  process.env.TZ = "Europe/Lisbon";
});
afterAll(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

/** Local time, with the month as people count it. */
function at(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): Date {
  return new Date(year, month - 1, day, hour, minute, second);
}

function seconds(date: Date): number {
  return date.getTime() / 1000;
}

describe("the durations on offer", () => {
  it("are Buzz's own, in its order", () => {
    expect(STATUS_DURATIONS).toEqual([
      { value: "hour", title: "1 hour" },
      { value: "eightHours", title: "8 hours" },
      { value: "today", title: "Today" },
      { value: "week", title: "This week" },
      { value: "never", title: "Don't clear" },
    ]);
  });

  it("are the only values recognised", () => {
    expect(STATUS_DURATIONS.every(({ value }) => isStatusDuration(value))).toBe(true);
    for (const value of ["custom", "", "toString", undefined, null, 3600]) expect(isStatusDuration(value)).toBe(false);
  });

  it("go by their titles", () => {
    expect(durationTitle("hour")).toBe("1 hour");
    expect(durationTitle("never")).toBe("Don't clear");
  });
});

describe("expiryOf", () => {
  const now = at(2026, 12, 12, 13, 30, 15);

  it("counts hours from now", () => {
    expect(expiryOf("hour", now)).toBe(seconds(at(2026, 12, 12, 14, 30, 15)));
    expect(expiryOf("eightHours", now)).toBe(seconds(at(2026, 12, 12, 21, 30, 15)));
  });

  it("never ends for never", () => {
    expect(expiryOf("never", now)).toBeUndefined();
  });

  it("takes a chosen moment as it is, in whole seconds", () => {
    expect(expiryOf(new Date(1_800_000_000_900), now)).toBe(1_800_000_000);
  });

  it("drops the milliseconds of now", () => {
    expect(expiryOf("hour", new Date(1_800_000_000_900))).toBe(1_800_003_600);
  });

  it.each([
    ["an ordinary day", at(2026, 12, 12, 13, 30), at(2026, 12, 13)],
    ["the last second of a day", at(2026, 12, 12, 23, 59, 59), at(2026, 12, 13)],
    ["midnight itself", at(2026, 12, 12), at(2026, 12, 13)],
    ["the last day of a year", at(2026, 12, 31, 9), at(2027, 1, 1)],
    ["the day the clocks go forward", at(2026, 3, 29, 0, 30), at(2026, 3, 30)],
    ["the day the clocks go back", at(2026, 10, 25, 0, 30), at(2026, 10, 26)],
  ])("ends today at the next local midnight on %s", (_case, from, expected) => {
    expect(expiryOf("today", from)).toBe(seconds(expected));
  });

  it.each([
    ["Saturday", at(2026, 12, 12, 13), at(2026, 12, 14)],
    ["Sunday", at(2026, 12, 13, 13), at(2026, 12, 14)],
    ["Monday", at(2026, 12, 14, 13), at(2026, 12, 21)],
    ["Monday at midnight", at(2026, 12, 14), at(2026, 12, 21)],
    ["Tuesday", at(2026, 12, 15, 13), at(2026, 12, 21)],
    ["a week with a clock change", at(2026, 10, 21, 13), at(2026, 10, 26)],
  ])("ends this week at the start of next Monday from %s", (_case, from, expected) => {
    expect(expiryOf("week", from)).toBe(seconds(expected));
  });
});

describe("describeExpiry", () => {
  const now = at(2026, 12, 12, 13, 30);

  it.each([
    ["only the time later today", at(2026, 12, 12, 14, 5), "14:05"],
    ["the end of today as midnight", at(2026, 12, 13), "midnight"],
    ["the day as well from tomorrow on", at(2026, 12, 13, 0, 1), "13 Dec, 00:01"],
    ["another day's midnight with its date", at(2026, 12, 14), "14 Dec, 00:00"],
    ["the same day of another month with its date", at(2027, 1, 12, 14, 5), "12 Jan 2027, 14:05"],
  ])("gives %s", (_case, expiry, expected) => {
    expect(describeExpiry(seconds(expiry), now)).toBe(expected);
  });
});
