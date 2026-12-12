/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, act } from "@testing-library/react";
import { launchCommand } from "@raycast/api";
import { __resetLocalStorage } from "../../test/raycast-api-stub";
import { setFeedChannel } from "../lib/feed-channel";
import type { Message, MessagePage } from "../lib/types";

const mocks = vi.hoisted(() => ({ getClient: vi.fn() }));
vi.mock("../lib/preferences", () => ({ getClient: mocks.getClient }));

import ChannelFeed from "./channel-feed";

const NOW = 1_800_000_000;

beforeEach(async () => {
  vi.clearAllMocks();
  __resetLocalStorage();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW * 1000);
  await setFeedChannel("c1");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function message(id: string, fields: Partial<Message> = {}): Message {
  return {
    id,
    author: "aa",
    authorName: "Ana",
    content: "numbers\nare in",
    createdAt: NOW - 3 * 86400,
    channelId: "c1",
    replyCount: 0,
    ...fields,
  };
}

async function setUp(messages: Message[], page: Partial<MessagePage> = {}) {
  const getMessages = vi.fn(async () => ({ messages, fetchedCount: messages.length, ...page }));
  mocks.getClient.mockReturnValue({ getMessages });
  render(<ChannelFeed />);
  await waitFor(() => expect(screen.getByTestId("widget-list").dataset.loading).toBe("false"));
  return getMessages;
}

const rows = () => screen.getAllByTestId("widget-item");
const empty = () => screen.getByTestId("widget-empty-state").dataset;
const action = (title: string) => screen.getByText(title);

describe("Channel Feed widget", () => {
  it("shows the latest messages of the chosen channel", async () => {
    const getMessages = await setUp([message("m1"), message("m2", { authorName: "Bo" })]);
    expect(rows().map((row) => row.dataset.title)).toEqual(["Ana: numbers are in", "Bo: numbers are in"]);
    // With a subtitle Raycast cuts the title first, down to one letter of the name.
    expect(rows()[0].dataset.subtitle).toBeUndefined();
    expect(getMessages).toHaveBeenCalledExactlyOnceWith("c1", 12);
  });

  it.each([
    [0, "3d", ""],
    [1, "SpeechBubble:1 3d", "1 reply | "],
    [4, "SpeechBubble:4 3d", "4 replies | "],
  ])("with %i replies shows %j", async (replyCount, accessories, tooltips) => {
    await setUp([message("m1", { replyCount })]);
    expect(rows()[0].dataset.accessories).toBe(accessories);
    expect(rows()[0].dataset.tooltips).toBe(tooltips);
  });

  it("opens the message in Buzz from its row, even one that lost its channel", async () => {
    await setUp([message("m1", { channelId: "" })]);
    const [open] = screen.getAllByTestId("action");
    expect(open.dataset.title).toBe("Open in Buzz");
    expect(open.dataset.target).toBe("buzz://message?channel=c1&id=m1");
  });

  it("opens the channel, or writes in it, from the card", async () => {
    await setUp([]);
    expect(screen.getAllByTestId("action").map((a) => a.dataset.title)).toEqual([
      "Open Channel in Buzz",
      "Write Message",
      "Change Channel",
      "Refresh",
    ]);
    expect(action("Open Channel in Buzz").dataset.target).toBe("buzz://channel/c1");
    fireEvent.click(action("Write Message"));
    expect(launchCommand).toHaveBeenCalledWith({
      name: "send-message",
      type: "userInitiated",
      context: { channelId: "c1" },
    });
  });

  it("says nothing before it knows which channel was chosen", () => {
    render(<ChannelFeed />);
    expect(screen.getByTestId("widget-list").dataset.loading).toBe("true");
    expect(screen.queryByTestId("widget-empty-state")).toBeNull();
  });

  it("asks for a channel until one is chosen, and opens the list of them on Enter", async () => {
    __resetLocalStorage();
    const getMessages = await setUp([message("m1")]);
    expect(empty().title).toBe("No channel chosen");
    expect(empty().subtitle).toBe("Press Enter to choose one");
    expect(getMessages).not.toHaveBeenCalled();
    const actions = screen.getAllByTestId("action");
    expect(actions.map((a) => a.dataset.title)).toEqual(["Choose Channel"]);
    fireEvent.click(actions[0]);
    expect(launchCommand).toHaveBeenCalledWith({
      name: "search-channels",
      type: "userInitiated",
      context: { chooseFeedChannel: true },
    });
  });

  it("opens the same list to change the channel", async () => {
    await setUp([message("m1")]);
    fireEvent.click(action("Change Channel"));
    expect(launchCommand).toHaveBeenCalledWith({
      name: "search-channels",
      type: "userInitiated",
      context: { chooseFeedChannel: true },
    });
  });

  it("follows a channel chosen while the card is still running, and stops looking when it ends", async () => {
    vi.useFakeTimers();
    const getMessages = vi.fn(async (id: string) => ({ messages: [message(`in-${id}`)], fetchedCount: 1 }));
    mocks.getClient.mockReturnValue({ getMessages });
    render(<ChannelFeed />);
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(rows().map((row) => row.dataset.id)).toEqual(["in-c1"]);
    // Looking again must not load again.
    expect(getMessages).toHaveBeenCalledTimes(1);
    await setFeedChannel("c2");
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(rows().map((row) => row.dataset.id)).toEqual(["in-c2"]);
    cleanup();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("says when the channel is empty", async () => {
    await setUp([]);
    expect(empty().title).toBe("No messages yet");
    expect(empty().subtitle).toBeUndefined();
  });

  it("tells an empty channel from one whose latest messages are all replies", async () => {
    await setUp([], { fetchedCount: 48 });
    expect(empty().title).toBe("Only thread replies here");
    expect(empty().subtitle).toBe("Open the channel in Buzz to see them");
  });
});
