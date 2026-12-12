/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { launchCommand } from "@raycast/api";
import type { RecentConversation } from "../lib/types";

const mocks = vi.hoisted(() => ({ getClient: vi.fn() }));
vi.mock("../lib/preferences", () => ({ getClient: mocks.getClient }));

import RecentDirectMessages from "./recent-direct-messages";

const NOW = 1_800_000_000;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW * 1000);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function conversation(channelId: string, fields: Partial<RecentConversation> = {}): RecentConversation {
  return {
    channelId,
    participants: ["aa"],
    name: "Ana",
    lastMessage: {
      id: `last-${channelId}`,
      author: "aa",
      authorName: "Ana",
      content: "see\nyou",
      createdAt: NOW - 7200,
      channelId,
      replyCount: 0,
    },
    lastMessageIsMine: false,
    ...fields,
  };
}

async function setUp(items: RecentConversation[], complete = true) {
  const listRecentConversations = vi.fn(async () => ({ items, complete }));
  mocks.getClient.mockReturnValue({ listRecentConversations });
  render(<RecentDirectMessages />);
  await waitFor(() => expect(screen.getByTestId("widget-list").dataset.loading).toBe("false"));
  return listRecentConversations;
}

const rows = () => screen.getAllByTestId("widget-item");
const empty = () => screen.getByTestId("widget-empty-state").dataset;

describe("Recent Direct Messages widget", () => {
  it("shows each conversation with its last message and how long ago that was", async () => {
    const list = await setUp([conversation("d1")]);
    expect(rows()[0].dataset.title).toBe("Ana: see you");
    // With a subtitle Raycast cuts the title first, down to one letter of the name.
    expect(rows()[0].dataset.subtitle).toBeUndefined();
    expect(rows()[0].dataset.accessories).toBe("2h");
    expect(list).toHaveBeenCalledExactlyOnceWith(12);
  });

  it.each<[string, Partial<RecentConversation>, string]>([
    ["you", { lastMessageIsMine: true }, "Ana · You: see you"],
    [
      "you, among several people",
      { lastMessageIsMine: true, participants: ["aa", "bb"], name: "Ana, Bo" },
      "Ana, Bo · You: see you",
    ],
    ["one of several people", { participants: ["aa", "bb"], name: "Ana, Bo" }, "Ana, Bo · Ana: see you"],
  ])("says who wrote last when it was %s", async (_who, fields, title) => {
    await setUp([conversation("d1", fields)]);
    expect(rows()[0].dataset.title).toBe(title);
  });

  it("opens the conversation in Buzz from its row, or writes in it", async () => {
    await setUp([conversation("d1")]);
    const [open, write] = screen.getAllByTestId("action");
    expect(open.dataset.title).toBe("Open in Buzz");
    expect(open.dataset.target).toBe("buzz://channel/d1");
    expect(write.dataset.title).toBe("Write Message");
    fireEvent.click(write);
    expect(launchCommand).toHaveBeenCalledWith({
      name: "send-message",
      type: "userInitiated",
      context: { channelId: "d1" },
    });
  });

  it("opens Send Message from the card", async () => {
    await setUp([]);
    fireEvent.click(screen.getByText("Send Message"));
    expect(launchCommand).toHaveBeenCalledWith({ name: "send-message", type: "userInitiated" });
  });

  it("says when there are no conversations", async () => {
    await setUp([]);
    expect(empty().title).toBe("No direct messages yet");
    expect(empty().subtitle).toBe("Send a message to start a conversation");
  });

  it("does not say so when it could not read them all", async () => {
    await setUp([], false);
    expect(empty().title).toBe("No direct messages to show");
    expect(empty().subtitle).toBe("There were more conversations than this widget could read");
  });
});
