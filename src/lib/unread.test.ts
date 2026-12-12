import { describe, it, expect } from "vitest";
import { countUnread, readThrough, threadsToCheck, type UnreadContext } from "./unread";
import { RETENTION_SECONDS, type ReadState } from "./read-state";
import type { NostrEvent } from "./types";

const NOW = 1_800_000_000;
const FLOOR = NOW - RETENTION_SECONDS;
const ME = "me";

type Options = {
  frontiers?: Record<string, number>;
  follows?: Record<string, boolean>;
  muted?: string[];
  dms?: string[];
  joined?: string[];
};

function context(options: Options = {}): UnreadContext {
  const read: ReadState = {
    frontiers: new Map(Object.entries(options.frontiers ?? {})),
    marks: new Map(),
    follows: new Map(Object.entries(options.follows ?? {})),
    muted: new Set(options.muted),
    complete: true,
  };
  return { me: ME, read, dms: new Set(options.dms), joined: new Set(options.joined), now: NOW };
}

let serial = 0;
/** A message from somebody else in `chan`, recent enough to count. */
function message(fields: Partial<NostrEvent> = {}, ...extra: string[][]): NostrEvent {
  serial += 1;
  return {
    id: `m${serial}`,
    pubkey: "ada",
    created_at: NOW - 100,
    kind: 9,
    content: "hi",
    sig: "s",
    ...fields,
    tags: [["h", "chan"], ...extra],
  };
}
const reply = (fields: Partial<NostrEvent> = {}, ...extra: string[][]) =>
  message(fields, ["e", "root", "", "root"], ["e", "parent", "", "reply"], ...extra);

/** How many of these count as unread in `chan`. */
const count = (events: NostrEvent[], options?: Options) =>
  countUnread(events, context(options)).get("chan")?.count ?? 0;

describe("countUnread", () => {
  it("counts per channel, with the time of the newest one", () => {
    const elsewhere = { ...message({ created_at: NOW - 5 }), tags: [["h", "other"]] };
    const counts = countUnread(
      [
        message({ created_at: NOW - 30 }),
        message({ created_at: NOW - 10 }),
        message({ created_at: NOW - 20 }),
        elsewhere,
      ],
      context(),
    );
    expect(Object.fromEntries(counts)).toEqual({
      chan: { count: 3, mentions: 0, latestAt: NOW - 10 },
      other: { count: 1, mentions: 0, latestAt: NOW - 5 },
    });
  });

  it("counts an event the relay sent twice once", () => {
    const twice = message();
    expect(count([twice, twice])).toBe(1);
  });

  it("leaves out my own messages", () => {
    expect(count([message({ pubkey: ME })])).toBe(0);
  });

  it("leaves out messages agents address to each other, even when they name me", () => {
    expect(count([message({}, ["audience", "agents"], ["p", ME])])).toBe(0);
    expect(count([message({}, ["audience", "details"])])).toBe(1);
  });

  it("finds the channel wherever its tag is", () => {
    expect(
      countUnread(
        [
          {
            ...message(),
            tags: [
              ["p", "bo"],
              ["h", "chan"],
            ],
          },
        ],
        context(),
      ).has("chan"),
    ).toBe(true);
  });

  it("leaves out a message that names no channel", () => {
    expect(countUnread([{ ...message(), tags: [] }], context()).size).toBe(0);
  });

  it.each([
    ["the channel", "chan"],
    ["the message itself", "msg:x"],
    ["the channel's catch-up", "activity:chan"],
    ["the channel's row", "seen:chan"],
  ])("goes by how far %s was read", (_what, key) => {
    const at = (created_at: number) => [message({ id: "x", created_at })];
    expect(count(at(NOW - 50), { frontiers: { [key]: NOW - 50 } })).toBe(0);
    expect(count(at(NOW - 49), { frontiers: { [key]: NOW - 50 } })).toBe(1);
  });

  it("counts anything older than Buzz keeps positions for as read", () => {
    expect(count([message({ created_at: FLOOR })])).toBe(0);
    expect(count([message({ created_at: FLOOR + 1 })])).toBe(1);
  });

  describe("thread replies", () => {
    it("leaves out replies in threads I have no part in", () => {
      expect(count([reply()])).toBe(0);
    });

    it.each(["root", "parent"])("counts a reply when I wrote or answered its %s", (joined) => {
      expect(count([reply()], { joined: [joined] })).toBe(1);
    });

    it("counts a reply in a thread I follow", () => {
      expect(count([reply()], { follows: { "chan:root": true } })).toBe(1);
    });

    it("leaves out a reply in a thread I unfollowed, though I wrote in it", () => {
      expect(count([reply()], { follows: { "chan:root": false }, joined: ["root"] })).toBe(0);
    });

    it("counts a reply also sent to the channel", () => {
      expect(count([reply({}, ["broadcast", "1"])])).toBe(1);
    });

    it("counts a reply that mentions me, even in a thread I unfollowed", () => {
      expect(count([reply({}, ["p", ME])], { follows: { "chan:root": false } })).toBe(1);
    });

    it.each(["thread:root", "thread-activity:root"])("goes by how far the thread was read (%s)", (key) => {
      const joined = ["root"];
      expect(count([reply()], { joined, frontiers: { [key]: NOW - 100 } })).toBe(0);
      expect(count([reply()], { joined, frontiers: { [key]: NOW - 101 } })).toBe(1);
    });

    it.each(["activity:chan", "seen:chan"])("is not read by catching up on the channel (%s)", (key) => {
      expect(count([reply()], { joined: ["root"], frontiers: { [key]: NOW } })).toBe(1);
    });
  });

  describe("mentions", () => {
    const mentions = (events: NostrEvent[], options?: Options) =>
      countUnread(events, context(options)).get("chan")?.mentions;

    it("counts the messages that mention me apart", () => {
      expect(mentions([message({}, ["p", ME]), message({}, ["p", "bo"]), message()])).toBe(1);
    });

    it.each(["activity:chan", "seen:chan"])("is not read by catching up on the channel (%s)", (key) => {
      expect(count([message({}, ["p", ME])], { frontiers: { [key]: NOW } })).toBe(1);
    });

    it("does not call every direct message a mention, though each names me", () => {
      expect(mentions([message({}, ["p", ME])], { dms: ["chan"] })).toBe(0);
    });

    it("does not take a workflow crediting its owner for a mention", () => {
      const run = [
        ["buzz:workflow", "true"],
        ["buzz:workflow-owner", ME],
        ["p", ME],
      ];
      expect(mentions([message({}, ...run)])).toBe(0);
      expect(mentions([message({}, ...run, ["buzz:workflow-mention", ME])])).toBe(1);
      expect(mentions([message({}, ["buzz:workflow-owner", "bo"], ["p", ME])])).toBe(1);
    });
  });

  describe("direct messages", () => {
    it("counts every reply", () => {
      expect(count([reply()], { dms: ["chan"] })).toBe(1);
    });

    it.each(["activity:chan", "seen:chan"])("is not read by catching up (%s)", (key) => {
      expect(count([message()], { dms: ["chan"], frontiers: { [key]: NOW } })).toBe(1);
    });

    it("still counts when muted", () => {
      expect(count([message()], { dms: ["chan"], muted: ["chan"] })).toBe(1);
    });
  });

  it("counts only mentions and my own threads in a muted channel", () => {
    const events = [message(), reply({}, ["broadcast", "1"]), message({}, ["p", ME])];
    expect(count(events, { muted: ["chan"] })).toBe(1);
    expect(count([reply()], { muted: ["chan"], joined: ["root"] })).toBe(1);
    expect(count(events, { muted: ["other"] })).toBe(3);
  });
});

describe("threadsToCheck", () => {
  const check = (events: NostrEvent[], options?: Options) => threadsToCheck(events, context(options));

  it("names the thread and the message an undecided reply answers, once each", () => {
    expect(check([reply(), reply()])).toEqual(["root", "parent"]);
  });

  it.each<[string, NostrEvent, Options]>([
    ["a top-level message", message(), {}],
    ["my own reply", reply({ pubkey: ME }), {}],
    ["a reply between agents", reply({}, ["audience", "agents"]), {}],
    ["a reply that mentions me", reply({}, ["p", ME]), {}],
    ["a reply in a direct message", reply(), { dms: ["chan"] }],
    ["a thread I follow", reply(), { follows: { "chan:root": true } }],
    ["a thread I unfollowed", reply(), { follows: { "chan:root": false } }],
    ["a reply already read", reply({ created_at: NOW - 50 }), { frontiers: { chan: NOW - 50 } }],
  ])("does not ask about %s", (_case, event, options) => {
    expect(check([event], options)).toEqual([]);
  });
});

describe("readThrough", () => {
  it("is how far the channel was read", () => {
    expect(readThrough(context({ frontiers: { chan: NOW - 9 } }).read, "chan", NOW)).toBe(NOW - 9);
  });

  it("is never further back than Buzz keeps positions for", () => {
    expect(readThrough(context({ frontiers: { chan: 5 } }).read, "chan", NOW)).toBe(FLOOR);
    expect(readThrough(context().read, "chan", NOW)).toBe(FLOOR);
  });
});
