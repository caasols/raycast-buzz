import { LocalStorage } from "@raycast/api";
import { describe, it, expect, beforeEach } from "vitest";
import { __resetLocalStorage } from "../../test/raycast-api-stub";
import { getFeedChannel, setFeedChannel } from "./feed-channel";

beforeEach(() => __resetLocalStorage());

describe("the Channel Feed widget's channel", () => {
  it("is null until one is chosen", async () => {
    expect(await getFeedChannel()).toBeNull();
  });

  it("is the last one chosen", async () => {
    await setFeedChannel("c1");
    await setFeedChannel("c2");
    expect(await getFeedChannel()).toBe("c2");
    // Renaming the key would forget everybody's choice.
    expect(await LocalStorage.getItem("buzz.widgets.feedChannel")).toBe("c2");
  });
});
