import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { withDeadline } from "./deadline";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const after = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

describe("withDeadline", () => {
  it("passes on what finishes in time and leaves no timer behind", async () => {
    const result = withDeadline(after(999, "done"), 1000);
    await vi.advanceTimersByTimeAsync(999);
    expect(await result).toBe("done");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("passes on a failure and leaves no timer behind", async () => {
    await expect(withDeadline(Promise.reject(new Error("refused")), 1000)).rejects.toThrow("refused");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up at the deadline and says why", async () => {
    const result = expect(withDeadline(after(5000, "late"), 1000)).rejects.toThrow(
      /^Your relay took too long to answer\.$/,
    );
    await vi.advanceTimersByTimeAsync(1000);
    await result;
  });
});
