import { describe, it, expect } from "vitest";
import { parseReadState, isMarkedUnread, RETENTION_SECONDS } from "./read-state";
import type { NostrEvent } from "./types";

const NOW = 1_800_000_000;
const SLOT = "a".repeat(32);
const OTHER_SLOT = "b".repeat(32);
const ROOT = "c".repeat(64);

/** A stored record. `decrypt` below is the identity, so content is the plaintext. */
function stored(d: string, plaintext: unknown): NostrEvent {
  return {
    id: d,
    pubkey: "me",
    created_at: 1,
    kind: 30078,
    tags: [["d", d]],
    content: typeof plaintext === "string" ? plaintext : JSON.stringify(plaintext),
    sig: "s",
  };
}

const positions = (contexts: unknown, slot = SLOT, v: unknown = 1) =>
  stored(`read-state:${slot}`, { v, client_id: "mac", contexts });
const marks = (contexts: unknown, slot = SLOT, v: unknown = 2) =>
  stored(`read-state-unread-v2:${slot}`, { v, client_id: "mac", contexts });
const follows = (threads: unknown, slot = SLOT, v: unknown = 1) =>
  stored(`thread-follows:${slot}`, { v, client_id: "mac", threads });
const mutes = (channels: unknown, version: unknown = 1) => stored("channel-mutes", { version, channels });

const parse = (...events: NostrEvent[]) => parseReadState(events, (content) => content, NOW);

describe("parseReadState", () => {
  it("has read nothing, and is complete, when nothing is stored", () => {
    const state = parse();
    expect([state.frontiers.size, state.marks.size, state.follows.size, state.muted.size]).toEqual([0, 0, 0, 0]);
    expect(state.complete).toBe(true);
  });

  it("decrypts each record", () => {
    const state = parseReadState(
      [stored(`read-state:${SLOT}`, "sealed")],
      (content) => (content === "sealed" ? '{"v":1,"contexts":{"chan":5}}' : ""),
      NOW,
    );
    expect(state.frontiers.get("chan")).toBe(5);
  });

  it("keeps the furthest position any device reached", () => {
    const state = parse(positions({ one: 10, two: 50 }), positions({ one: 20, two: 5 }, OTHER_SLOT));
    expect([...state.frontiers]).toEqual([
      ["one", 20],
      ["two", 50],
    ]);
  });

  it("drops positions that are not whole seconds in range", () => {
    const state = parse(
      positions({ negative: -1, big: 4294967296, fraction: 1.5, text: "7", zero: 0, max: 4294967295 }),
    );
    expect([...state.frontiers]).toEqual([
      ["zero", 0],
      ["max", 4294967295],
    ]);
    expect(state.complete).toBe(true);
  });

  it("ignores marked-unread keys in a position record, which Buzz no longer reads there", () => {
    const state = parse(positions({ "ov_s:chan": 9, "ov_c:chan": 1, "ov_b:chan": 1, chan: 4 }));
    expect([...state.frontiers]).toEqual([["chan", 4]]);
    expect(state.marks.size).toBe(0);
  });

  it("reads a channel marked unread, with the position stored beside it", () => {
    const state = parse(marks({ "ov_s:chan": NOW, "ov_c:chan": 3, "ov_b:chan": 70, chan: 70 }));
    expect(state.marks.get("chan")).toEqual({ set: NOW, clear: 3, baseline: 70 });
    expect(state.frontiers.get("chan")).toBe(70);
  });

  it("merges one channel's marks from several devices by the greatest of each part", () => {
    const state = parse(
      marks({ "ov_s:chan": NOW, "ov_c:chan": 3, "ov_b:chan": 70 }),
      marks({ "ov_s:chan": NOW - 9, "ov_c:chan": NOW - 5, "ov_b:chan": 80 }, OTHER_SLOT),
    );
    expect(state.marks.get("chan")).toEqual({ set: NOW, clear: NOW - 5, baseline: 80 });
  });

  it("reads a lone clear as a mark that was removed", () => {
    const state = parse(marks({ "ov_c:chan": NOW }));
    expect(state.marks.get("chan")).toEqual({ set: 0, clear: NOW, baseline: 0 });
  });

  it("drops a mark whose last change is older than the retention window", () => {
    const edge = NOW - RETENTION_SECONDS;
    const state = parse(
      marks({
        "ov_s:kept": edge,
        "ov_c:kept": 0,
        "ov_b:kept": 1,
        "ov_s:old": edge - 1,
        "ov_c:old": 0,
        "ov_b:old": 1,
      }),
    );
    expect([...state.marks.keys()]).toEqual(["kept"]);
  });

  it("reads followed and unfollowed threads", () => {
    const state = parse(follows({ [`chan:${ROOT}`]: { follow: true, at: 5 }, "chan:other": { follow: false, at: 5 } }));
    expect([...state.follows]).toEqual([
      [`chan:${ROOT}`, true],
      ["chan:other", false],
    ]);
  });

  it.each([
    ["the later choice", { follow: false, at: 5 }, { follow: true, at: 6 }, true],
    ["the later choice, whichever record comes first", { follow: true, at: 6 }, { follow: false, at: 5 }, true],
    ["a choice carried over from before choices had times", { follow: true, at: 0 }, { follow: true, at: 0 }, true],
    ["unfollow on a tie", { follow: false, at: 5 }, { follow: true, at: 5 }, false],
    ["unfollow on a tie, whichever record comes first", { follow: true, at: 5 }, { follow: false, at: 5 }, false],
  ])("settles a thread two devices disagree on by %s", (_rule, first, second, expected) => {
    const state = parse(follows({ "chan:root": first }), follows({ "chan:root": second }, OTHER_SLOT));
    expect(state.follows.get("chan:root")).toBe(expected);
  });

  it("leaves out a part of a mark that is not a whole second", () => {
    const state = parse(marks({ "ov_s:chan": "soon", "ov_c:chan": NOW, "ov_b:chan": 1 }));
    expect(state.marks.get("chan")).toEqual({ set: 0, clear: NOW, baseline: 1 });
  });

  it("reads muted channels, and not ones that were unmuted", () => {
    const state = parse(mutes({ loud: { muted: true, updatedAt: 1 }, back: { muted: false, updatedAt: 2 } }));
    expect([...state.muted]).toEqual(["loud"]);
  });

  it("ignores other records the account stores under the same kind", () => {
    const state = parse(stored("channel-stars", "not even json"), {
      ...stored("x", "{}"),
      tags: [["t", "read-state"]],
    });
    expect(state.complete).toBe(true);
  });

  it("ignores a record whose name is missing", () => {
    expect(parse({ ...stored("x", "{}"), tags: [["d"]] }).complete).toBe(true);
  });

  it.each([
    ["is not JSON", stored(`read-state:${SLOT}`, "not json")],
    ["is not an object", stored(`read-state:${SLOT}`, "null")],
    ["has no contexts", stored(`read-state:${SLOT}`, { v: 1 })],
    ["has a list for contexts", positions([1])],
    ["has text for contexts", positions("chan")],
    ["is a newer version of read positions", positions({ lost: 9 }, OTHER_SLOT, 2)],
    ["is a newer version of unread marks", marks({ lost: 9 }, OTHER_SLOT, 3)],
    ["is a newer version of thread follows", follows({}, OTHER_SLOT, 2)],
    ["has a thread follow with no choice", follows({ "chan:root": { at: 1 } })],
    ["has a thread follow with no time", follows({ "chan:root": { follow: true } })],
    ["is a newer version of mutes", mutes({}, 2)],
    ["has a mute that is not an object", mutes({ chan: null })],
  ])("says so when a record %s, and still reads the rest", (_case, broken) => {
    const state = parse(broken, positions({ chan: 5 }, "d".repeat(32)));
    expect(state.complete).toBe(false);
    expect([...state.frontiers]).toEqual([["chan", 5]]);
  });

  it("says so when a record cannot be decrypted", () => {
    const state = parseReadState(
      [positions({ chan: 5 })],
      () => {
        throw new Error("invalid MAC");
      },
      NOW,
    );
    expect(state.complete).toBe(false);
  });
});

describe("isMarkedUnread", () => {
  const state = (set: number, clear: number, baseline: number, frontier?: number) =>
    parse(
      marks({ "ov_s:chan": set, "ov_c:chan": clear, "ov_b:chan": baseline }),
      ...(frontier === undefined ? [] : [positions({ chan: frontier })]),
    );

  it.each([
    ["a channel marked unread", state(NOW, 0, 50, 50), true],
    ["a channel marked unread that was never read", state(NOW, 0, 0), true],
    ["a channel read past where it was marked", state(NOW, 0, 50, 51), false],
    ["a mark cleared later", state(NOW - 5, NOW, 50, 50), false],
    ["a mark cleared in the same second", state(NOW, NOW, 50, 50), false],
    ["a channel with no mark", parse(), false],
  ])("decides %s", (_case, read, expected) => {
    expect(isMarkedUnread(read, "chan")).toBe(expected);
  });
});
