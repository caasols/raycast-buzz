import { describe, it, expect } from "vitest";
import { buildMessageLink, buildChannelLink } from "./buzz-link";

const CHANNEL = "23e68814-4859-4f93-966e-ba0a6366f3c5";
const MESSAGE = "a".repeat(64);

describe("buildMessageLink", () => {
  it("builds the exact format Buzz's own clients build", () => {
    expect(buildMessageLink(CHANNEL, MESSAGE)).toBe(`buzz://message?channel=${CHANNEL}&id=${MESSAGE}`);
  });

  it("puts channel before id, matching the desktop builder", () => {
    const link = buildMessageLink(CHANNEL, MESSAGE);
    expect(link.indexOf("channel=")).toBeLessThan(link.indexOf("id="));
  });

  it("percent-encodes a value that needs it", () => {
    expect(buildMessageLink("a b&c", MESSAGE)).toContain("channel=a+b%26c");
  });

  it("throws when the channel id is empty", () => {
    expect(() => buildMessageLink("", MESSAGE)).toThrow(/channelId is required/);
  });

  it("throws when the message id is empty", () => {
    expect(() => buildMessageLink(CHANNEL, "")).toThrow(/messageId is required/);
  });
});

describe("buildChannelLink", () => {
  it("builds the channel link Buzz's own Copy Link action builds", () => {
    expect(buildChannelLink(CHANNEL)).toBe(`buzz://channel/${CHANNEL}`);
  });

  it("percent-encodes an id, so it cannot add a path segment or a query", () => {
    expect(buildChannelLink("a/b?c")).toBe("buzz://channel/a%2Fb%3Fc");
  });

  it("throws when the channel id is empty", () => {
    expect(() => buildChannelLink("")).toThrow(/^buildChannelLink: channelId is required$/);
  });
});
