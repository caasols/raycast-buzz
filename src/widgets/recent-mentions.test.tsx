/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { launchCommand } from "@raycast/api";
import type { Mention } from "../lib/types";

const mocks = vi.hoisted(() => ({ getClient: vi.fn() }));
vi.mock("../lib/preferences", () => ({ getClient: mocks.getClient }));

import RecentMentions from "./recent-mentions";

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

function mention(id: string, fields: Partial<Mention> = {}): Mention {
  return {
    id,
    author: "aa",
    authorName: "Ana",
    content: "can you\nlook at this?",
    createdAt: NOW - 300,
    channelId: "c1",
    replyCount: 0,
    place: "#finance",
    ...fields,
  };
}

async function setUp(items: Mention[], complete = true) {
  const listMentions = vi.fn(async () => ({ items, complete }));
  mocks.getClient.mockReturnValue({ listMentions });
  render(<RecentMentions />);
  await waitFor(() => expect(screen.getByTestId("widget-list").dataset.loading).toBe("false"));
  return listMentions;
}

const empty = () => screen.getByTestId("widget-empty-state").dataset;

describe("Recent Mentions widget", () => {
  it("shows who said what, how long ago and where", async () => {
    const listMentions = await setUp([mention("m1"), mention("m2", { authorName: "Bo" })]);
    const rows = screen.getAllByTestId("widget-item");
    expect(rows.map((row) => row.dataset.title)).toEqual(["Ana: can you look at this?", "Bo: can you look at this?"]);
    // With a subtitle Raycast cuts the title first, down to one letter of the name.
    expect(rows[0].dataset.subtitle).toBeUndefined();
    expect(rows[0].dataset.accessories).toBe("5m");
    expect(rows[0].dataset.tooltips).toBe("#finance");
    expect(listMentions).toHaveBeenCalledExactlyOnceWith(12);
  });

  it("opens the message in Buzz from its row", async () => {
    await setUp([mention("m1")]);
    const [open] = screen.getAllByTestId("action");
    expect(open.dataset.title).toBe("Open in Buzz");
    expect(open.dataset.target).toBe("buzz://message?channel=c1&id=m1");
  });

  it("shows a mention Buzz could not open, without offering to", async () => {
    await setUp([mention("m1", { channelId: "", place: "" })]);
    expect(screen.getAllByTestId("widget-item")).toHaveLength(1);
    expect(screen.getAllByTestId("action").map((action) => action.dataset.title)).toEqual([
      "Search Mentions",
      "Refresh",
    ]);
  });

  it("opens the search from the card", async () => {
    await setUp([]);
    fireEvent.click(screen.getByText("Search Mentions"));
    expect(launchCommand).toHaveBeenCalledWith({ name: "search-mentions", type: "userInitiated" });
  });

  it("says when nobody has tagged you", async () => {
    await setUp([]);
    expect(empty().title).toBe("No mentions yet");
    expect(empty().subtitle).toBe("Messages that tag you will show up here");
  });

  it("does not say so when there may be older ones", async () => {
    await setUp([], false);
    expect(empty().title).toBe("No recent mentions");
    expect(empty().subtitle).toBe("Search Messages goes further back");
  });
});
