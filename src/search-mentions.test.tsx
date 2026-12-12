/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import type { Listing, Mention } from "./lib/types";

const mocks = vi.hoisted(() => ({ getClient: vi.fn() }));
vi.mock("./lib/preferences", () => ({ getClient: mocks.getClient }));

import Command from "./search-mentions";

afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  mocks.getClient.mockReset();
});

function mention(partial: Partial<Mention>): Mention {
  return {
    id: "m1",
    author: "abcdef0123456789",
    authorName: "Ana",
    content: "can you check the budget?",
    createdAt: 1_700_000_000,
    channelId: "chan-1",
    replyCount: 0,
    place: "#finance",
    ...partial,
  };
}

const BUDGET = mention({});
const LAUNCH = mention({ id: "m2", authorName: "Bo", content: "launch is on", place: "#general", channelId: "chan-2" });

function show(items: Mention[], complete = true) {
  const listMentions = vi.fn(async (): Promise<Listing<Mention>> => ({ items, complete }));
  mocks.getClient.mockReturnValue({ listMentions });
  render(<Command />);
  return listMentions;
}

function type(text: string) {
  fireEvent.change(screen.getByTestId("search-bar"), { target: { value: text } });
}

const titles = () => screen.queryAllByTestId("list-item").map((item) => item.dataset.title);
const actionNamed = (title: string) => screen.getAllByTestId("action").find((b) => b.dataset.title === title);

describe("Search Mentions", () => {
  it("shows what was said, by whom, where and when", async () => {
    show([BUDGET]);
    const row = await screen.findByTestId("list-item");
    expect(row).toHaveAttribute("data-title", "can you check the budget?");
    expect(row).toHaveAttribute("data-subtitle", "Ana · #finance");
    expect(row).toHaveAttribute("data-accessories", new Date(1_700_000_000 * 1000).toISOString());
    expect(row).toHaveAttribute("data-section", "Mentions");
    expect(screen.getByTestId("search-bar")).toHaveAttribute("placeholder", "Search by person, channel or words");
  });

  it("names only the sender when there is no place to name", async () => {
    show([mention({ place: "" })]);
    expect(await screen.findByTestId("list-item")).toHaveAttribute("data-subtitle", "Ana");
  });

  it("does not leave a message without text blank", async () => {
    show([mention({ content: "" })]);
    expect(await screen.findByTestId("list-item")).toHaveAttribute("data-title", "(no content)");
  });

  it("narrows the list as you type, without asking the relay again", async () => {
    const listMentions = show([BUDGET, LAUNCH]);
    await waitFor(() => expect(titles()).toHaveLength(2));
    type("ana finance");
    await waitFor(() => expect(titles()).toEqual([BUDGET.content]));
    type("");
    await waitFor(() => expect(titles()).toEqual([BUDGET.content, LAUNCH.content]));
    expect(listMentions).toHaveBeenCalledTimes(1);
    // Raycast filtering on top of ours would hide rows matched by channel.
    expect(screen.getByTestId("list")).toHaveAttribute("data-native-filtering", "false");
  });

  it("says so when there are older mentions than it shows", async () => {
    show([BUDGET, LAUNCH], false);
    await waitFor(() => expect(titles()).toHaveLength(2));
    expect(screen.getAllByTestId("list-item")[0]).toHaveAttribute("data-section", "Latest 2 mentions");
  });

  it("offers what Search Messages offers, and a refresh", async () => {
    const listMentions = show([BUDGET]);
    await screen.findByTestId("list-item");
    const link = "buzz://message?channel=chan-1&id=m1";
    expect(screen.getAllByTestId("action").map((b) => b.dataset.title)).toEqual([
      "Open in Buzz",
      "Copy Link",
      "Copy Message",
      "Copy Message ID",
      "Refresh",
    ]);
    expect(actionNamed("Open in Buzz")).toHaveAttribute("data-target", link);
    expect(actionNamed("Copy Link")).toHaveAttribute("data-content", link);
    expect(actionNamed("Copy Message")).toHaveAttribute("data-content", BUDGET.content);
    expect(actionNamed("Copy Message ID")).toHaveAttribute("data-content", "m1");
    expect(actionNamed("Refresh")).toHaveAttribute("data-shortcut", "cmd+r/ctrl+r");
    fireEvent.click(actionNamed("Refresh")!);
    await waitFor(() => expect(listMentions).toHaveBeenCalledTimes(2));
  });

  it("offers no link to a message that is in no channel", async () => {
    show([mention({ channelId: "", place: "" })]);
    await screen.findByTestId("list-item");
    expect(actionNamed("Open in Buzz")).toBeUndefined();
    expect(actionNamed("Copy Link")).toBeUndefined();
    expect(actionNamed("Copy Message")).toBeDefined();
  });

  it.each([
    ["nobody has mentioned me", [], true, "", "No mentions yet", "Messages that tag you will show up here."],
    ["nothing matches", [BUDGET], true, "invoice", "No matches", "None of your mentions match this search."],
    [
      "nothing matches but there are older ones",
      [BUDGET, LAUNCH],
      false,
      "invoice",
      "No matches",
      "Only your latest mentions were searched, so an older one may still match. Search Messages goes further back.",
    ],
  ])("explains an empty list when %s", async (_case, items, complete, query, title, description) => {
    show(items, complete);
    await waitFor(() => expect(screen.getByTestId("list")).toHaveAttribute("data-loading", "false"));
    type(query);
    await waitFor(() => expect(screen.getByTestId("empty-view")).toHaveAttribute("data-title", title));
    expect(screen.getByTestId("empty-view")).toHaveAttribute("data-description", description);
  });

  it("does not claim there are no mentions while still looking", () => {
    mocks.getClient.mockReturnValue({ listMentions: () => new Promise(() => undefined) });
    render(<Command />);
    expect(screen.getByTestId("empty-view")).toHaveAttribute("data-title", "Looking for your mentions");
    expect(screen.getByTestId("list")).toHaveAttribute("data-loading", "true");
  });

  it("shows why when they cannot be read", async () => {
    mocks.getClient.mockReturnValue({ listMentions: vi.fn().mockRejectedValue(new Error("Cannot reach relay")) });
    render(<Command />);
    await waitFor(() =>
      expect(screen.getByTestId("empty-view")).toHaveAttribute("data-description", "Cannot reach relay"),
    );
  });
});
