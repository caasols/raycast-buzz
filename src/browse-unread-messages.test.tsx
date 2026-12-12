/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { showToast, Toast } from "@raycast/api";
import type { UnreadChannel, UnreadListing } from "./lib/types";

const mocks = vi.hoisted(() => ({ getClient: vi.fn() }));
vi.mock("./lib/preferences", () => ({ getClient: mocks.getClient }));

import Command from "./browse-unread-messages";

afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  mocks.getClient.mockReset();
});

const LATEST = 1_800_000_000;
const DATE = new Date(LATEST * 1000).toISOString();

function unread(id: string, fields: Partial<UnreadChannel> = {}): UnreadChannel {
  return {
    channel: { id, name: `Name of ${id}` },
    isDm: false,
    count: 1,
    mentions: 0,
    marked: false,
    latestAt: LATEST,
    ...fields,
  };
}

function setUp(items: UnreadChannel[], listing: Partial<UnreadListing> = {}) {
  const client = {
    listUnread: vi.fn(async () => ({ items, complete: true, readStateComplete: true, ...listing })),
    getMessages: vi.fn(async () => ({ messages: [], fetchedCount: 0 })),
  };
  mocks.getClient.mockReturnValue(client);
  render(<Command />);
  return client;
}

const rows = () => waitFor(() => screen.getAllByTestId("list-item"));
const emptyView = (title: string) =>
  waitFor(() => {
    const view = screen.getByTestId("empty-view");
    expect(view).toHaveAttribute("data-title", title);
    return view;
  });
const subtitles = () => screen.getAllByTestId("list-section").map((section) => section.dataset.subtitle);

describe("Browse Unread Messages", () => {
  it("puts conversations ahead of channels, each in the order it was given", async () => {
    setUp([unread("c1"), unread("d1", { isDm: true }), unread("c2"), unread("d2", { isDm: true })]);
    expect((await rows()).map((row) => [row.dataset.section, row.dataset.title])).toEqual([
      ["Direct Messages", "Name of d1"],
      ["Direct Messages", "Name of d2"],
      ["Channels", "Name of c1"],
      ["Channels", "Name of c2"],
    ]);
  });

  it.each<[string, Partial<UnreadChannel>, string]>([
    ["how many are unread and when the last came", { count: 5 }, `5 unread ${DATE}`],
    ["one mention", { count: 5, mentions: 1 }, `1 mention 5 unread ${DATE}`],
    ["several mentions", { count: 5, mentions: 2 }, `2 mentions 5 unread ${DATE}`],
    ["a channel only marked unread", { count: 0, marked: true, latestAt: undefined }, "Marked unread"],
    ["a channel marked unread with new messages", { count: 5, marked: true }, `5 unread ${DATE}`],
  ])("shows %s", async (_case, fields, expected) => {
    setUp([unread("c1", fields)]);
    expect((await rows())[0].dataset.accessories).toBe(expected);
  });

  it("opens the channel in Buzz on Enter", async () => {
    setUp([unread("c1")]);
    await rows();
    const actions = screen.getAllByTestId("action");
    expect(actions.map((action) => action.dataset.title)).toEqual([
      "Open in Buzz",
      "Show Messages",
      "Copy Channel ID",
      "Refresh",
    ]);
    expect(actions[0].dataset.target).toBe("buzz://channel/c1");
    expect(actions[2].dataset.content).toBe("c1");
  });

  it("shows the messages without leaving Raycast", async () => {
    const client = setUp([unread("c1")]);
    await rows();
    fireEvent.click(screen.getByText("Show Messages"));
    await waitFor(() => expect(client.getMessages).toHaveBeenCalledWith("c1", 50, undefined));
  });

  it("counts again on Refresh", async () => {
    const client = setUp([unread("c1")]);
    await rows();
    const refresh = screen.getByText("Refresh");
    expect(refresh.dataset.shortcut).toBe("cmd+r/ctrl+r");
    fireEvent.click(refresh);
    await waitFor(() => expect(client.listUnread).toHaveBeenCalledTimes(2));
  });

  it("says nothing is unread without claiming it when a filter could be why", async () => {
    setUp([]);
    const view = await emptyView("Nothing unread to show");
    expect(screen.getByTestId("list").dataset.nativeFiltering).toBe("true");
    expect(view.dataset.description).toBe("You are caught up, or nothing matches the current filter.");
    expect(showToast).not.toHaveBeenCalled();
  });

  it("does not say you are caught up while it is still counting", async () => {
    mocks.getClient.mockReturnValue({ listUnread: () => new Promise(() => undefined) });
    render(<Command />);
    expect(screen.getByTestId("list").dataset.loading).toBe("true");
    expect(screen.getByTestId("empty-view").dataset.title).toBe("Counting unread messages");
  });

  it("adds no warning when everything was read", async () => {
    setUp([unread("c1")]);
    await rows();
    expect(subtitles()).toEqual([undefined, undefined]);
    expect(showToast).not.toHaveBeenCalled();
  });

  it("says when there were more messages than it could read", async () => {
    setUp([unread("c1")], { complete: false });
    await rows();
    expect(subtitles()).toEqual(["May be incomplete", "May be incomplete"]);
    expect(showToast).toHaveBeenCalledExactlyOnceWith({
      style: Toast.Style.Failure,
      title: "Unread counts may be incomplete",
      message: "There are more messages than this extension could read.",
    });
  });

  it("does not say you are caught up when there were more messages than it could read", async () => {
    setUp([], { complete: false });
    const view = await emptyView("Nothing unread to show");
    expect(view.dataset.description).toBe(
      "There are more messages than this extension could read, so something unread may be missing.",
    );
  });

  it("does not say you are caught up when some of your read state could not be read", async () => {
    setUp([], { readStateComplete: false });
    const view = await emptyView("Nothing unread to show");
    expect(view.dataset.description).toBe(
      "Part of what Buzz stored about what you have read could not be opened, so something unread may be missing.",
    );
  });

  it("says when some of your read state could not be read", async () => {
    setUp([unread("c1")], { readStateComplete: false });
    await rows();
    expect(subtitles()).toEqual(["Counts may be off", "Counts may be off"]);
    expect(showToast).toHaveBeenCalledExactlyOnceWith({
      style: Toast.Style.Failure,
      title: "Unread counts may be off",
      message: "Part of what Buzz stored about what you have read could not be opened.",
    });
  });

  it("gives one warning when both went wrong", async () => {
    setUp([unread("c1")], { complete: false, readStateComplete: false });
    await rows();
    expect(subtitles()).toEqual(["May be incomplete", "May be incomplete"]);
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it("shows the error view when the relay cannot say what was read", async () => {
    mocks.getClient.mockReturnValue({
      listUnread: async () => {
        throw new Error("This relay cannot say what you have already read");
      },
    });
    render(<Command />);
    await waitFor(() =>
      expect(screen.getByTestId("empty-view").dataset.description).toBe(
        "This relay cannot say what you have already read",
      ),
    );
  });
});
