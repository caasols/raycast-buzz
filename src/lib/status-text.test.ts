import { describe, it, expect } from "vitest";
import { statusTextProblem } from "./status-text";

const PROBLEM = "Keep your status to one line of 100 characters or fewer";

describe("statusTextProblem", () => {
  it("accepts text of exactly 100 characters", () => {
    expect(statusTextProblem("x".repeat(100))).toBeUndefined();
  });

  it("refuses text of 101 characters", () => {
    expect(statusTextProblem("x".repeat(101))).toBe(PROBLEM);
  });

  // Buzz measures JavaScript string length, so most emoji count twice.
  it("counts an emoji in the text as Buzz does", () => {
    expect(statusTextProblem("\u{1F334}".repeat(50))).toBeUndefined();
    expect(statusTextProblem("\u{1F334}".repeat(51))).toBe(PROBLEM);
  });

  it.each(["one\ntwo", "one\rtwo"])("refuses a line break in %j", (text) => {
    expect(statusTextProblem(text)).toBe(PROBLEM);
  });

  it("accepts empty text, which is how a status is cleared", () => {
    expect(statusTextProblem("")).toBeUndefined();
  });
});
