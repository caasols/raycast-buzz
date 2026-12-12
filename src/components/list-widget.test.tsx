/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, act } from "@testing-library/react";
import { Action, launchCommand, openExtensionPreferences, showToast, Widget } from "@raycast/api";

const mocks = vi.hoisted(() => ({ getClient: vi.fn() }));
vi.mock("../lib/preferences", () => ({ getClient: mocks.getClient }));

import { ListWidget, OpenCommand } from "./list-widget";
import type { BuzzClient } from "../lib/buzz-client";

const CLIENT = { name: "the client" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getClient.mockReset().mockReturnValue(CLIENT);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function setUp(load: (client: BuzzClient) => Promise<string[]>) {
  render(
    <ListWidget
      load={load}
      emptyState={(names) => ({ title: "Nobody", subtitle: `${names.length} people` })}
      actions={<Action title="Open" />}
    >
      {(names) => names.map((name) => <Widget.List.Item key={name} title={name} />)}
    </ListWidget>,
  );
}

const card = () => screen.getByTestId("widget-list");
const loaded = () => waitFor(() => expect(card().dataset.loading).toBe("false"));
const titles = () => screen.queryAllByTestId("widget-item").map((item) => item.dataset.title);
const actions = () => screen.getAllByTestId("action").map((action) => action.dataset.title);

describe("ListWidget", () => {
  it("shows one line per item from what it loaded", async () => {
    const load = vi.fn(async () => ["Ana", "Bo"]);
    setUp(load);
    await loaded();
    expect(card().dataset.layout).toBe("rows");
    expect(titles()).toEqual(["Ana", "Bo"]);
    expect(load).toHaveBeenCalledExactlyOnceWith(CLIENT);
    expect(actions()).toEqual(["Open", "Refresh"]);
  });

  it("claims nothing until it has loaded", () => {
    setUp(() => new Promise(() => undefined));
    expect(card().dataset.loading).toBe("true");
    expect(screen.queryByTestId("widget-empty-state")).toBeNull();
  });

  it("has its own words for an empty list", async () => {
    setUp(async () => []);
    await loaded();
    const empty = screen.getByTestId("widget-empty-state");
    expect(empty.dataset.title).toBe("Nobody");
    expect(empty.dataset.subtitle).toBe("0 people");
  });

  it("loads again on Refresh", async () => {
    const load = vi.fn<() => Promise<string[]>>().mockResolvedValueOnce(["Ana"]).mockResolvedValueOnce(["Bo"]);
    setUp(load);
    await loaded();
    fireEvent.click(screen.getByText("Refresh"));
    await waitFor(() => expect(titles()).toEqual(["Bo"]));
  });

  it("replaces the list with the reason when it cannot load", async () => {
    const load = vi.fn<() => Promise<string[]>>().mockResolvedValueOnce(["Ana"]).mockRejectedValueOnce("offline");
    setUp(load);
    await loaded();
    fireEvent.click(screen.getByText("Refresh"));
    const empty = await waitFor(() => screen.getByTestId("widget-empty-state"));
    expect(titles()).toEqual([]);
    expect(empty.dataset.title).toBe("Could not load from Buzz");
    expect(empty.dataset.subtitle).toBe("offline");
    expect(card().dataset.loading).toBe("false");
    // Raycast throws on a toast outside an action.
    expect(showToast).not.toHaveBeenCalled();
  });

  it("offers a way out when the preferences are wrong", async () => {
    mocks.getClient.mockImplementation(() => {
      throw new Error("Set your Buzz relay URL");
    });
    setUp(async () => ["Ana"]);
    await loaded();
    expect(screen.getByTestId("widget-empty-state").dataset.subtitle).toBe("Set your Buzz relay URL");
    expect(actions()).toEqual(["Refresh", "Open Extension Preferences"]);
    fireEvent.click(screen.getByText("Open Extension Preferences"));
    expect(openExtensionPreferences).toHaveBeenCalledOnce();
  });

  it("gives up before Raycast stops the run at 30 seconds", async () => {
    vi.useFakeTimers();
    setUp(() => new Promise(() => undefined));
    await act(() => vi.advanceTimersByTimeAsync(24_999));
    expect(card().dataset.loading).toBe("true");
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(card().dataset.loading).toBe("false");
    expect(screen.getByTestId("widget-empty-state").dataset.subtitle).toBe("Your relay took too long to answer.");
  });
});

describe("OpenCommand", () => {
  it("opens a command of this extension", () => {
    render(<OpenCommand name="send-message" title="Send Message" />);
    fireEvent.click(screen.getByText("Send Message"));
    expect(launchCommand).toHaveBeenCalledExactlyOnceWith({ name: "send-message", type: "userInitiated" });
  });

  it("tells the command what it is about", () => {
    render(<OpenCommand name="send-message" title="Write Message" context={{ channelId: "c1" }} />);
    fireEvent.click(screen.getByText("Write Message"));
    expect(launchCommand).toHaveBeenCalledExactlyOnceWith({
      name: "send-message",
      type: "userInitiated",
      context: { channelId: "c1" },
    });
  });
});
