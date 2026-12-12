import { describe, it, expect } from "vitest";
import { oneLine, shortAge } from "./widget-text";

describe("shortAge", () => {
  const NOW = 1_800_000_000;
  const MINUTE = 60;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;

  it.each([
    [0, "now"],
    [59, "now"],
    [MINUTE, "1m"],
    [HOUR - 1, "59m"],
    [HOUR, "1h"],
    [DAY - 1, "23h"],
    [DAY, "1d"],
    [7 * DAY - 1, "6d"],
    [7 * DAY, "1w"],
    [365 * DAY - 1, "52w"],
    [365 * DAY, "1y"],
    [800 * DAY, "2y"],
  ])("%i seconds ago is %s", (seconds, expected) => {
    expect(shortAge(NOW - seconds, NOW)).toBe(expected);
  });

  it("takes a message from a clock running ahead as new", () => {
    expect(shortAge(NOW + 30, NOW)).toBe("now");
  });
});

describe("oneLine", () => {
  it("puts a message with line breaks on one line", () => {
    expect(oneLine("  Done:\n\n- one\n\t- two ")).toBe("Done: - one - two");
  });

  it("says so when there is no text, as the commands do", () => {
    expect(oneLine(" \n ")).toBe("(no content)");
  });
});
