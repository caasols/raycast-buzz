/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { launchCommand } from "@raycast/api";
import type { UnreadChannel, UnreadListing } from "../lib/types";

const mocks = vi.hoisted(() => ({ getClient: vi.fn() }));
vi.mock("../lib/preferences", () => ({ getClient: mocks.getClient }));

import UnreadMessages from "./unread-messages";

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

function unread(id: string, fields: Partial<UnreadChannel> = {}): UnreadChannel {
  return {
    channel: { id, name: `Name of ${id}` },
    isDm: false,
    count: 1,
    mentions: 0,
    marked: false,
    latestAt: 1,
    ...fields,
  };
}

async function setUp(items: UnreadChannel[], listing: Partial<UnreadListing> = {}) {
  mocks.getClient.mockReturnValue({
    listUnread: async () => ({ items, complete: true, readStateComplete: true, ...listing }),
  });
  render(<UnreadMessages />);
  await waitFor(() => expect(screen.getByTestId("widget-list").dataset.loading).toBe("false"));
}

const rows = () => screen.getAllByTestId("widget-item");
const empty = () => screen.getByTestId("widget-empty-state").dataset;

describe("Unread Messages widget", () => {
  it("puts what is meant for you first, each group in the order it was given", async () => {
    await setUp([
      unread("busy"),
      unread("dm", { isDm: true }),
      unread("quiet"),
      unread("tagged", { count: 3, mentions: 1 }),
    ]);
    expect(rows().map((row) => row.dataset.title)).toEqual([
      "Name of dm",
      "Name of tagged",
      "Name of busy",
      "Name of quiet",
    ]);
    expect(rows().map((row) => row.dataset.icon)).toEqual(["Person", "Hashtag", "Hashtag", "Hashtag"]);
  });

  it.each<[string, Partial<UnreadChannel>, Partial<UnreadListing>, string, string]>([
    ["the count", { count: 5 }, {}, "5", "5 unread"],
    ["one mention", { count: 5, mentions: 1 }, {}, "AtSymbol:1 5", "1 mention | 5 unread"],
    ["several mentions", { count: 5, mentions: 2 }, {}, "AtSymbol:2 5", "2 mentions | 5 unread"],
    ["no total when every unread message is a mention", { count: 2, mentions: 2 }, {}, "AtSymbol:2", "2 mentions"],
    [
      "the total anyway when it may be off",
      { count: 2, mentions: 2 },
      { complete: false },
      "AtSymbol:2 2+",
      "2 mentions | At least 2 unread",
    ],
    [
      "the total anyway when my read state may be off",
      { count: 2, mentions: 2 },
      { readStateComplete: false },
      "AtSymbol:2 ~2",
      "2 mentions | 2 unread, but the count may be off",
    ],
    ["a channel only marked unread", { count: 0, marked: true, latestAt: undefined }, {}, "Dot", "Marked unread"],
    ["a count that may be too low", { count: 5 }, { complete: false }, "5+", "At least 5 unread"],
    [
      "a count that may be too high or too low",
      { count: 5 },
      { readStateComplete: false },
      "~5",
      "5 unread, but the count may be off",
    ],
    [
      "no lower bound when the read state is missing a part too",
      { count: 5 },
      { complete: false, readStateComplete: false },
      "~5",
      "5 unread, but the count may be off",
    ],
  ])("shows %s", async (_what, fields, listing, accessories, tooltips) => {
    await setUp([unread("c1", fields)], listing);
    expect(rows()[0].dataset.accessories).toBe(accessories);
    expect(rows()[0].dataset.tooltips).toBe(tooltips);
  });

  it("opens the channel in Buzz from its row", async () => {
    await setUp([unread("c1")]);
    const [open] = screen.getAllByTestId("action");
    expect(open.dataset.title).toBe("Open in Buzz");
    expect(open.dataset.target).toBe("buzz://channel/c1");
  });

  it("opens the full list from the card", async () => {
    await setUp([]);
    const [open] = screen.getAllByTestId("action");
    expect(open.dataset.title).toBe("Browse Unread Messages");
    fireEvent.click(open);
    expect(launchCommand).toHaveBeenCalledWith({ name: "browse-unread-messages", type: "userInitiated" });
  });

  it("shows the first twelve", async () => {
    await setUp(Array.from({ length: 13 }, (_, i) => unread(`c${i}`)));
    expect(rows().map((row) => row.dataset.id)).toEqual(Array.from({ length: 12 }, (_, i) => `c${i}`));
  });

  it("says when you are caught up", async () => {
    await setUp([]);
    expect(empty().title).toBe("Nothing unread");
    expect(empty().subtitle).toBe("You are caught up in Buzz");
  });

  it("does not say so when there were more messages than it read", async () => {
    await setUp([], { complete: false });
    expect(empty().title).toBe("Nothing unread to show");
    expect(empty().subtitle).toBe("There were more messages than this widget could read");
  });

  it("does not say so when some of my read state could not be read", async () => {
    await setUp([], { readStateComplete: false });
    expect(empty().title).toBe("Nothing unread to show");
    expect(empty().subtitle).toBe("Part of what you have read in Buzz could not be opened");
  });
});
