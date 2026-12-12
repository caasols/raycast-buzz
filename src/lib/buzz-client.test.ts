import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import * as nip44 from "nostr-tools/nip44";
import {
  BuzzClient,
  RelayError,
  __resetProfileSearch,
  __resetReplaceableClock,
  __nextReplaceableCreatedAt,
} from "./buzz-client";
import { parseSecretKey, signEvent, getPublicKeyHex } from "./nostr";
import type { Filter, NostrEvent } from "./types";

const SK = parseSecretKey("0000000000000000000000000000000000000000000000000000000000000001");
const fetchMock = () => globalThis.fetch as unknown as ReturnType<typeof vi.fn>;

afterEach(() => vi.unstubAllGlobals());

/**
 * The error a rejected promise settles with, so a test can assert the WHOLE
 * message. `rejects.toThrow("...")` only substring-matches, which lets an
 * added prefix or suffix (an untruncated relay body, for instance) survive.
 */
async function rejection(promise: Promise<unknown>): Promise<Error> {
  return promise.then(
    () => {
      throw new Error("expected the promise to reject, but it resolved");
    },
    (err: Error) => err,
  );
}

/** A tag the relay sent as a bare string instead of an array. */
function stringTag(value: string): string[] {
  return value as unknown as string[];
}

/**
 * A client whose fetch is stubbed to answer a sequence of POST calls in order,
 * one response per call. A response that is an array is returned as-is (the
 * `/query` shape); an object is returned as-is too (the `/events` shape).
 * `calls` records each call's parsed JSON body, in order, for assertions.
 */
function clientWithResponses(responses: unknown[]): { client: BuzzClient; calls: { body: unknown }[] } {
  const calls: { body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      const body: unknown = JSON.parse(init.body as string);
      calls.push({ body });
      const response = responses[calls.length - 1];
      return new Response(JSON.stringify(response), { status: 200 });
    }),
  );
  const client = new BuzzClient("https://relay.test", SK);
  return { client, calls };
}

function ownPubkey(): string {
  return getPublicKeyHex(SK);
}

function profileEvent(pubkey: string, content: string, created_at = 1000): NostrEvent {
  return { id: `${pubkey}-${created_at}`, pubkey, created_at, kind: 0, tags: [], content, sig: "s" };
}

function dmEvent(channelId: string, participants: string[]): NostrEvent {
  return {
    id: channelId,
    pubkey: participants[0],
    created_at: 1000,
    kind: 39000,
    tags: [["d", channelId], ["t", "dm"], ...participants.map((p) => ["p", p])],
    content: "",
    sig: "s",
  };
}

describe("BuzzClient.query", () => {
  it("posts filters as a JSON array to /query with a NIP-98 header", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify([{ id: "e1" }]), { status: 200 })),
    );
    const client = new BuzzClient("https://relay.test", SK);
    const events = await client.query([{ kinds: [39000] }]);
    expect(events).toEqual([{ id: "e1" }]);

    const [url, init] = fetchMock().mock.calls[0];
    expect(url).toBe("https://relay.test/query");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect((init.headers as Record<string, string>).Authorization.startsWith("Nostr ")).toBe(true);
    expect(JSON.parse(init.body as string)).toEqual([{ kinds: [39000] }]);
  });

  it("names its errors RelayError, so callers can tell relay trouble from bugs", () => {
    expect(new RelayError("boom").name).toBe("RelayError");
  });

  it("signs the NIP-98 header for exactly the request it sends", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("[]", { status: 200 })),
    );
    const client = new BuzzClient("https://relay.test", SK);
    // A non-ASCII search term, so the payload hash is only right if the header
    // hashes the very bytes the body carries.
    await client.query([{ kinds: [9], search: "café \u{1F4C5}" }]);

    const [url, init] = fetchMock().mock.calls[0];
    const header: string = (init.headers as Record<string, string>).Authorization;
    expect(header.startsWith("Nostr ")).toBe(true);
    const auth = JSON.parse(Buffer.from(header.slice("Nostr ".length), "base64").toString("utf8")) as NostrEvent;
    const authTag = (name: string) => auth.tags.find((t) => t[0] === name)?.[1];

    // The header must describe the request that actually carries it: a `u`,
    // `method` or `payload` that drifts from the real call 401s every request
    // while a header-shape-only assertion stays green.
    expect(auth.kind).toBe(27235);
    expect(authTag("u")).toBe(url);
    expect(authTag("method")).toBe(init.method);
    expect(authTag("payload")).toBe(
      createHash("sha256")
        .update(init.body as string, "utf8")
        .digest("hex"),
    );
    // NIP-98 created_at is in seconds; milliseconds would be ~1000x too large.
    expect(Math.abs(auth.created_at - Math.floor(Date.now() / 1000))).toBeLessThanOrEqual(5);
  });

  it("signs the /events URL, not the /query one, when publishing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ accepted: true }), { status: 200 })),
    );
    const client = new BuzzClient("https://relay.test", SK);
    await client.publish(signEvent({ kind: 9, created_at: 1700000000, tags: [], content: "hi" }, SK));

    const [url, init] = fetchMock().mock.calls[0];
    const header: string = (init.headers as Record<string, string>).Authorization;
    const auth = JSON.parse(Buffer.from(header.slice("Nostr ".length), "base64").toString("utf8")) as NostrEvent;
    expect(url).toBe("https://relay.test/events");
    expect(auth.tags.find((t) => t[0] === "u")?.[1]).toBe("https://relay.test/events");
  });

  it("strips a trailing slash from the relay URL", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("[]", { status: 200 })),
    );
    const client = new BuzzClient("https://relay.test/", SK);
    await client.query([{ kinds: [9] }]);
    expect(fetchMock().mock.calls[0][0]).toBe("https://relay.test/query");
  });

  it("throws RelayError on a non-2xx response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("denied", { status: 401 })),
    );
    const client = new BuzzClient("https://relay.test", SK);
    await expect(client.query([{ kinds: [9] }])).rejects.toBeInstanceOf(RelayError);
  });

  it("surfaces the relay's JSON error body in the RelayError message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: "invalid: kind 20001 is only accepted via WebSocket" }), {
            status: 400,
          }),
      ),
    );
    const client = new BuzzClient("https://relay.test", SK);
    await expect(client.query([{ kinds: [9] }])).rejects.toThrow(/invalid: kind 20001/);
  });

  it("reports an unreachable relay without echoing the underlying fetch error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED 10.0.0.1:443 body=<secret>");
      }),
    );
    const client = new BuzzClient("https://relay.test", SK);
    await expect(client.query([{ kinds: [9] }])).rejects.toThrow("Cannot reach relay at https://relay.test");
    await expect(client.query([{ kinds: [9] }])).rejects.not.toThrow(/secret|ECONNREFUSED/);
  });

  it("omits the detail suffix when an error response has an empty body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 500 })),
    );
    const client = new BuzzClient("https://relay.test", SK);
    // Whole-message equality, not toThrow's substring match: a stray ": " or a
    // detail appended to the end has to fail a test whose name says "omits".
    const err = await rejection(client.query([{ kinds: [9] }]));
    expect(err.message).toBe("Relay rejected the request (status 500)");
  });

  it("still reports the status when the error body cannot be read", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 502,
        text: async () => {
          throw new Error("stream closed");
        },
      })),
    );
    const client = new BuzzClient("https://relay.test", SK);
    const err = await rejection(client.query([{ kinds: [9] }]));
    expect(err.message).toBe("Relay rejected the request (status 502)");
  });

  it("uses a non-JSON error body verbatim", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("upstream timeout", { status: 504 })),
    );
    const client = new BuzzClient("https://relay.test", SK);
    const err = await rejection(client.query([{ kinds: [9] }]));
    expect(err.message).toBe("Relay rejected the request (status 504): upstream timeout");
  });

  it("bounds a long JSON relay error to 200 characters", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "x".repeat(500) }), { status: 400 })),
    );
    const client = new BuzzClient("https://relay.test", SK);
    // Asserting the whole message pins the length: a regex for 200 x's also
    // matches an untruncated 500-character one.
    const err = await rejection(client.query([{ kinds: [9] }]));
    expect(err.message).toBe(`Relay rejected the request (status 400): ${"x".repeat(200)}`);
  });

  it("bounds a long non-JSON relay error to 200 characters", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("y".repeat(500), { status: 400 })),
    );
    const client = new BuzzClient("https://relay.test", SK);
    const err = await rejection(client.query([{ kinds: [9] }]));
    expect(err.message).toBe(`Relay rejected the request (status 400): ${"y".repeat(200)}`);
  });

  it("ignores a JSON error body whose error field is not a string", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: { code: 7 } }), { status: 400 })),
    );
    const client = new BuzzClient("https://relay.test", SK);
    // Falls back to the raw body rather than rendering "[object Object]".
    await expect(client.query([{ kinds: [9] }])).rejects.toThrow(/\{"error":\{"code":7\}\}/);
  });

  it("uses the raw body for a non-string error field even when that field is sliceable", async () => {
    // An array has a .slice too, so only the string type check keeps it from
    // being returned directly and rendering as "oops" instead of the raw body.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: ["oops"] }), { status: 400 })),
    );
    const client = new BuzzClient("https://relay.test", SK);
    const err = await rejection(client.query([{ kinds: [9] }]));
    expect(err.message).toBe('Relay rejected the request (status 400): {"error":["oops"]}');
  });

  it("throws RelayError instead of a TypeError when the body is not an array", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: null }), { status: 200 })),
    );
    const client = new BuzzClient("https://relay.test", SK);
    await expect(client.query([{ kinds: [9] }])).rejects.toBeInstanceOf(RelayError);
    await expect(client.query([{ kinds: [9] }])).rejects.toThrow(/unexpected response/);
  });
});

describe("BuzzClient.publish", () => {
  it("defaults accepted to false and message to empty when the relay omits them", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ event_id: "abc" }), { status: 200 })),
    );
    const client = new BuzzClient("https://relay.test", SK);
    const ev = signEvent({ kind: 9, created_at: 1700000000, tags: [], content: "hi" }, SK);
    expect(await client.publish(ev)).toEqual({ accepted: false, message: "" });
  });

  it("posts a single signed event to /events and returns accepted/message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response(JSON.stringify({ event_id: "abc", accepted: true, message: "" }), { status: 200 }),
      ),
    );
    const client = new BuzzClient("https://relay.test", SK);
    const ev = signEvent({ kind: 9, created_at: 1700000000, tags: [["h", "c"]], content: "hi" }, SK);
    const res = await client.publish(ev);
    expect(res).toEqual({ accepted: true, message: "" });

    const [url, init] = fetchMock().mock.calls[0];
    expect(url).toBe("https://relay.test/events");
    expect(JSON.parse(init.body as string).kind).toBe(9);
  });
});

function ev(partial: Partial<NostrEvent>): NostrEvent {
  return { id: "", pubkey: "", created_at: 0, kind: 0, tags: [], content: "", sig: "", ...partial };
}

describe("BuzzClient paging over the shared kind:39000 space", () => {
  /** A full page of 500 distinct channel events, oldest last. */
  function page(startId: number, createdFrom: number): NostrEvent[] {
    return Array.from({ length: 500 }, (_, i) =>
      ev({
        id: `e${startId + i}`,
        kind: 39000,
        created_at: createdFrom - i,
        tags: [
          ["d", `chan-${startId + i}`],
          ["name", `c${startId + i}`],
        ],
      }),
    );
  }

  /**
   * A relay that answers the way Buzz's HTTP bridge does: newest first with
   * ties broken by ascending id, `until` inclusive on its own, and the keyset
   * `created_at < until OR (created_at = until AND id > before_id)` once
   * `before_id` is present (upstream crates/buzz-db/src/event.rs).
   * `honoursBeforeId: false` models a build older than relay-v0.1.1, whose
   * filter parser drops the unknown field.
   */
  function keysetRelay(client: BuzzClient, events: NostrEvent[], { honoursBeforeId = true } = {}) {
    const ordered = [...events].sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return vi.spyOn(client, "query").mockImplementation(async ([filter]) =>
      ordered
        .filter((e) => filter.kinds === undefined || filter.kinds.includes(e.kind))
        .filter((e) =>
          Object.entries(filter)
            .filter(([key]) => key.startsWith("#"))
            .every(([key, values]) => e.tags.some((t) => t[0] === key.slice(1) && (values as string[]).includes(t[1]))),
        )
        .filter((e) => {
          if (filter.until === undefined) return true;
          if (honoursBeforeId && filter.before_id !== undefined) {
            return e.created_at < filter.until || (e.created_at === filter.until && e.id > filter.before_id);
          }
          return e.created_at <= filter.until;
        })
        .slice(0, filter.limit),
    );
  }

  /** `count` channel events that all share one created_at, ids sorting in order. */
  function sameSecond(count: number, createdAt = 5000, extraTags: string[][] = []): NostrEvent[] {
    return Array.from({ length: count }, (_, i) => {
      const n = String(i).padStart(5, "0");
      return ev({ id: `s${n}`, kind: 39000, created_at: createdAt, tags: [["d", `same-${n}`], ...extraTags] });
    });
  }

  it("finds an old channel behind 5,000 newer conversations (reviewer's repro)", async () => {
    const dms = Array.from({ length: 5000 }, (_, i) =>
      ev({
        id: `dm${String(i).padStart(5, "0")}`,
        kind: 39000,
        created_at: 20000 - Math.floor(i / 1000),
        tags: [
          ["d", `dm-${i}`],
          ["t", "dm"],
          ["p", "aa".repeat(32)],
        ],
      }),
    );
    const channel = ev({
      id: "old",
      kind: 39000,
      created_at: 1,
      tags: [
        ["d", "chan-old"],
        ["name", "general"],
      ],
    });
    const client = new BuzzClient("https://relay.test", SK);
    keysetRelay(client, [...dms, channel]);

    const { items, complete } = await client.listChannels();

    expect(items.map((c) => c.id)).toEqual(["chan-old"]);
    expect(complete).toBe(true);
  });

  it("keeps paging through a full page that shares one timestamp", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    keysetRelay(client, sameSecond(1000));

    const { items, complete } = await client.listChannels();

    expect(items).toHaveLength(1000);
    expect(new Set(items.map((c) => c.id)).size).toBe(1000);
    expect(complete).toBe(true);
  });

  it("resumes from the last event of the page with until and before_id together", async () => {
    const events = Array.from({ length: 600 }, (_, i) =>
      ev({ id: `e${String(i).padStart(5, "0")}`, kind: 39000, created_at: 9000 - i, tags: [["d", `c${i}`]] }),
    );
    const client = new BuzzClient("https://relay.test", SK);
    const q = keysetRelay(client, events);

    await client.listChannels();

    expect(q.mock.calls[0][0]).toEqual([{ kinds: [39000], limit: 500 }]);
    expect(q.mock.calls[1][0]).toEqual([{ kinds: [39000], limit: 500, until: 8501, before_id: "e00499" }]);
    // `toEqual` ignores keys whose value is undefined, so the first page
    // carrying no cursor at all is pinned explicitly.
    expect(q.mock.calls[0][0][0]).not.toHaveProperty("until");
    expect(q.mock.calls[0][0][0]).not.toHaveProperty("before_id");
    expect(q).toHaveBeenCalledTimes(2);
  });

  it("reports incomplete when a relay ignoring before_id repeats a full page", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    const q = keysetRelay(client, sameSecond(1000), { honoursBeforeId: false });

    const { items, complete } = await client.listChannels();

    expect(items).toHaveLength(500);
    expect(complete).toBe(false);
    expect(q).toHaveBeenCalledTimes(2);
  });

  it("reports complete when the last page is short", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    keysetRelay(client, sameSecond(10));

    expect((await client.listChannels()).complete).toBe(true);
  });

  it("keeps paging while the relay returns a full page, so nothing is lost past 500", async () => {
    // Channels and conversations share kind 39000, so a single capped query
    // would hand back an arbitrary 500 of the combined set and each caller
    // would filter that truncated slice.
    const client = new BuzzClient("https://relay.test", SK);
    const q = vi
      .spyOn(client, "query")
      .mockResolvedValueOnce(page(0, 9000))
      .mockResolvedValueOnce(page(500, 8000))
      .mockResolvedValueOnce([ev({ id: "tail", kind: 39000, tags: [["d", "chan-tail"]] })]);

    const channels = (await client.listChannels()).items;

    expect(channels).toHaveLength(1001);
    expect(channels[0].id).toBe("chan-0");
    expect(channels[channels.length - 1].id).toBe("chan-tail");
    expect(q).toHaveBeenCalledTimes(3);
  });

  it("deduplicates the overlap the inclusive cursor causes", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    const first = page(0, 9000);
    // The relay repeats the boundary event on the next page, as an inclusive
    // `until` invites it to.
    const second = [first[first.length - 1], ...page(500, 8000).slice(0, 499)];
    // The second page is full too, so paging correctly asks for a third.
    vi.spyOn(client, "query").mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockResolvedValueOnce([]);

    const channels = (await client.listChannels()).items;
    const ids = channels.map((c) => c.id);

    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => id === "chan-499")).toHaveLength(1);
  });

  it("stops when a full page carries nothing new, so a relay ignoring until cannot spin", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    const repeated = page(0, 9000);
    const q = vi.spyOn(client, "query").mockResolvedValue(repeated);

    const { items, complete } = await client.listChannels();

    expect(items).toHaveLength(500);
    expect(complete).toBe(false);
    expect(q).toHaveBeenCalledTimes(2);
  });

  it("stops at the page cap and reports the list as incomplete", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    let n = 0;
    const q = vi.spyOn(client, "query").mockImplementation(async () => {
      const events = page(n * 500, 90000 - n * 500);
      n++;
      return events;
    });

    const { items, complete } = await client.listChannels();

    expect(q).toHaveBeenCalledTimes(40);
    expect(items).toHaveLength(20000);
    expect(complete).toBe(false);
  });

  it("pages the conversation list too, since it reads the same shared space", async () => {
    const me = ownPubkey();
    const client = new BuzzClient("https://relay.test", SK);
    const q = vi
      .spyOn(client, "query")
      .mockResolvedValueOnce(page(0, 9000))
      .mockResolvedValueOnce([dmEvent("chan-dm", [me, "aa".repeat(32)])])
      .mockResolvedValueOnce([]);

    const dms = (await client.listDirectMessages()).items;

    expect(q.mock.calls.filter(([[filter]]) => filter.kinds?.includes(39000))).toHaveLength(2);
    expect(dms.map((d) => d.channelId)).toEqual(["chan-dm"]);
  });
});

describe("BuzzClient.listChannels", () => {
  it("queries kind 39000 and maps d/name/about tags", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    const qSpy = vi.spyOn(client, "query").mockResolvedValue([
      ev({
        kind: 39000,
        tags: [
          ["d", "uuid-1"],
          ["name", "general"],
          ["about", "the main room"],
        ],
      }),
    ]);
    const channels = (await client.listChannels()).items;
    expect(qSpy).toHaveBeenCalledWith([{ kinds: [39000], limit: 500 }]);
    expect(channels).toEqual([{ id: "uuid-1", name: "general", about: "the main room" }]);
  });

  it("asks for the relay's documented 500-result ceiling explicitly", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    const qSpy = vi.spyOn(client, "query").mockResolvedValue([]);
    await client.listChannels();
    // Channels and DM conversations share the kind:39000 space, so an
    // unlimited query silently competes with listDirectMessages for the ceiling.
    expect((qSpy.mock.calls[0][0][0] as { limit?: number }).limit).toBe(500);
  });

  it("keeps an identified channel that carries no name or about tag", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([ev({ kind: 39000, tags: [["d", "uuid-9"]] })]);
    expect((await client.listChannels()).items).toEqual([{ id: "uuid-9", name: "", about: undefined }]);
  });

  it("drops channels with no d tag, which have no usable identifier", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([
      ev({ kind: 39000, tags: [["name", "no-identifier"]] }),
      ev({
        kind: 39000,
        tags: [
          ["d", "uuid-1"],
          ["name", "general"],
        ],
      }),
      ev({ kind: 39000, tags: [["name", "also-no-identifier"]] }),
    ]);
    const channels = (await client.listChannels()).items;
    expect(channels).toEqual([{ id: "uuid-1", name: "general", about: undefined }]);
  });

  it("excludes a DM channel (tagged t=dm) and keeps a normal channel", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([
      ev({
        kind: 39000,
        tags: [
          ["d", "dm-channel"],
          ["name", "DM"],
          ["t", "dm"],
        ],
      }),
      ev({
        kind: 39000,
        tags: [
          ["d", "normal-channel"],
          ["name", "general"],
        ],
      }),
    ]);
    const channels = (await client.listChannels()).items;
    expect(channels.map((c) => c.id)).toEqual(["normal-channel"]);
  });

  it("leaves out an archived channel and keeps one that was unarchived", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    const channel = (id: string, ...extra: string[][]) =>
      ev({ kind: 39000, tags: [["d", id], ["name", id], ...extra] });
    vi.spyOn(client, "query").mockResolvedValue([
      channel("open"),
      channel("archived", ["archived", "true"]),
      channel("unarchived", ["archived", "false"]),
    ]);
    expect((await client.listChannels()).items.map((c) => c.id)).toEqual(["open", "unarchived"]);
  });

  it("keeps a channel whose t tag is an ordinary topic rather than dm", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    // The DM test above only proves the tag NAME is read. Without checking the
    // VALUE too, any channel carrying a topic tag is taken for a DM and
    // disappears from the channel list into a phantom conversation.
    vi.spyOn(client, "query").mockResolvedValue([
      ev({
        kind: 39000,
        tags: [
          ["d", "topical-channel"],
          ["name", "announcements"],
          ["t", "announcements"],
        ],
      }),
    ]);
    expect((await client.listChannels()).items.map((c) => c.id)).toEqual(["topical-channel"]);
  });

  it("reads the real d tag past a valueless one", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    // Live Buzz 39000 events carry valueless tags; a valueless `d` that
    // shadowed the real one would resolve the id to "" and drop the channel.
    vi.spyOn(client, "query").mockResolvedValue([
      ev({ kind: 39000, tags: [["d"], ["d", "real-id"], ["name", "General"]] }),
    ]);
    expect((await client.listChannels()).items).toEqual([{ id: "real-id", name: "General", about: undefined }]);
  });

  it("ignores a tag the relay sent as a bare string", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    // "dinner"[0] === "d" and "dinner"[1] === "i", so an unguarded lookup reads
    // the string character by character and gives this channel the id "i".
    vi.spyOn(client, "query").mockResolvedValue([
      ev({ kind: 39000, tags: [stringTag("dinner"), ["d", "real-id"], ["name", "General"]] }),
    ]);
    expect((await client.listChannels()).items).toEqual([{ id: "real-id", name: "General", about: undefined }]);
  });

  it("does not take a channel for a DM on the strength of malformed tags", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    // Only a well-formed ["t","dm"] array marks a DM. A "dm" value under
    // another tag name, or an object-shaped tag a broken relay might send,
    // must not make this channel vanish into a phantom conversation.
    vi.spyOn(client, "query").mockResolvedValue([
      ev({
        kind: 39000,
        tags: [
          ["d", "still-a-channel"],
          ["name", "General"],
          ["subject", "dm"],
          { 0: "t", 1: "dm" } as unknown as string[],
        ],
      }),
    ]);
    expect((await client.listChannels()).items.map((c) => c.id)).toEqual(["still-a-channel"]);
  });
});

describe("BuzzClient.getMessages", () => {
  it("asks for chat and agent messages by #h with an over-fetched limit and returns newest-first", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    const qSpy = vi
      .spyOn(client, "query")
      .mockResolvedValue([
        ev({ id: "old", pubkey: "a", created_at: 100, kind: 9, tags: [["h", "chan"]], content: "old" }),
        ev({ id: "new", pubkey: "b", created_at: 200, kind: 9, tags: [["h", "chan"]], content: "new" }),
      ]);
    const { messages: msgs } = await client.getMessages("chan", 10);
    expect(qSpy).toHaveBeenCalledWith([{ kinds: [9, 40002], "#h": ["chan"], limit: 40 }]);
    expect(msgs.map((m) => m.content)).toEqual(["new", "old"]);
    expect(msgs[0]).toMatchObject({ id: "new", author: "b", channelId: "chan", createdAt: 200, replyCount: 0 });
  });

  it("defaults the limit to 50, over-fetched", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    const qSpy = vi.spyOn(client, "query").mockResolvedValue([]);
    await client.getMessages("chan");
    expect(qSpy).toHaveBeenCalledWith([{ kinds: [9, 40002], "#h": ["chan"], limit: 200 }]);
  });
});

describe("BuzzClient.getMessages thread collapsing", () => {
  const ROOT = "a".repeat(64);

  function reply(id: string, rootId: string, extraTags: string[][] = []) {
    return ev({
      id,
      kind: 9,
      created_at: 50,
      content: "a reply",
      tags: [["h", "chan"], ["e", rootId, "", "root"], ["e", rootId, "", "reply"], ...extraTags],
    });
  }

  it("hides thread replies and keeps the root", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([
      ev({ id: ROOT, kind: 9, created_at: 10, content: "the question", tags: [["h", "chan"]] }),
      reply("r1", ROOT),
      reply("r2", ROOT),
    ]);
    const { messages: msgs } = await client.getMessages("chan");
    expect(msgs.map((m) => m.id)).toEqual([ROOT]);
  });

  it("counts the hidden replies against their root", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([
      ev({ id: ROOT, kind: 9, created_at: 10, content: "the question", tags: [["h", "chan"]] }),
      reply("r1", ROOT),
      reply("r2", ROOT),
    ]);
    expect((await client.getMessages("chan")).messages[0].replyCount).toBe(2);
  });

  it("reports zero replies for a message that has none", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([
      ev({ id: ROOT, kind: 9, created_at: 10, content: "alone", tags: [["h", "chan"]] }),
    ]);
    expect((await client.getMessages("chan")).messages[0].replyCount).toBe(0);
  });

  it("keeps a broadcast reply visible, as Buzz does", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([
      ev({ id: ROOT, kind: 9, created_at: 10, content: "the question", tags: [["h", "chan"]] }),
      reply("b1", ROOT, [["broadcast", "1"]]),
    ]);
    const { messages: msgs } = await client.getMessages("chan");
    expect(msgs.map((m) => m.id).sort()).toEqual([ROOT, "b1"].sort());
  });

  it("counts a broadcast reply against its root as well as showing it", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([
      ev({ id: ROOT, kind: 9, created_at: 10, content: "the question", tags: [["h", "chan"]] }),
      reply("b1", ROOT, [["broadcast", "1"]]),
    ]);
    const { messages: msgs } = await client.getMessages("chan");
    const root = msgs.find((m) => m.id === ROOT);
    expect(root?.replyCount).toBe(1);
  });

  it("loses the count when the root fell outside the fetched window", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([reply("r1", "some-root-we-did-not-fetch")]);
    // The reply is hidden and there is no visible root to attribute it to. This
    // is accepted rather than papered over: fetchedCount stays 1 so the caller
    // can tell "all replies, root out of window" apart from a truly empty channel.
    expect(await client.getMessages("chan")).toEqual({ messages: [], fetchedCount: 1 });
  });

  it("reports fetchedCount 0 for a genuinely empty channel", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([]);
    expect(await client.getMessages("chan")).toEqual({ messages: [], fetchedCount: 0 });
  });

  it("over-fetches so filtering does not empty a channel that is mostly replies", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    // 3 roots plus 12 replies to the first root: a plain (non-over-fetched)
    // limit of 5 would return only replies to root0, none of which are roots.
    const events = [
      ev({ id: "root0", kind: 9, created_at: 100, content: "root0", tags: [["h", "chan"]] }),
      ev({ id: "root1", kind: 9, created_at: 90, content: "root1", tags: [["h", "chan"]] }),
      ev({ id: "root2", kind: 9, created_at: 80, content: "root2", tags: [["h", "chan"]] }),
      ...Array.from({ length: 12 }, (_, i) => reply(`r${i}`, "root0")),
    ];
    vi.spyOn(client, "query").mockResolvedValue(events);
    const { messages: msgs } = await client.getMessages("chan", 5);
    expect(msgs.map((m) => m.id)).toEqual(["root0", "root1", "root2"]);
  });

  it("never asks for more than the relay's 500 result ceiling", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    const qSpy = vi.spyOn(client, "query").mockResolvedValue([]);
    await client.getMessages("chan", 400);
    expect(qSpy.mock.calls.map(([[filter]]) => filter.limit)).toEqual([200, 500]);
  });

  it("trims the collapsed result back to the requested limit", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue(
      Array.from({ length: 10 }, (_, i) =>
        ev({ id: `m${i}`, kind: 9, created_at: i, content: "x", tags: [["h", "chan"]] }),
      ),
    );
    const { messages: msgs } = await client.getMessages("chan", 3);
    // Fixture is 10 root messages with ascending created_at (m0..m9), so the
    // newest three, newest-first, are m9/m8/m7. Asserting only the length would
    // still pass if the implementation sliced before sorting instead of after.
    expect(msgs.map((m) => m.id)).toEqual(["m9", "m8", "m7"]);
  });

  it("still returns newest first after collapsing", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([
      ev({ id: "old", kind: 9, created_at: 10, content: "old", tags: [["h", "chan"]] }),
      ev({ id: "new", kind: 9, created_at: 99, content: "new", tags: [["h", "chan"]] }),
    ]);
    expect((await client.getMessages("chan")).messages.map((m) => m.id)).toEqual(["new", "old"]);
  });

  it("orders messages sharing a created_at by id, so a limit boundary is stable", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    // Buzz stamps whole seconds, so ties are ordinary. Fed in descending id
    // order: without a tie-break a stable sort would hand them back unchanged.
    vi.spyOn(client, "query").mockResolvedValue([
      ev({ id: "m-c", kind: 9, created_at: 42, content: "c", tags: [["h", "chan"]] }),
      ev({ id: "m-b", kind: 9, created_at: 42, content: "b", tags: [["h", "chan"]] }),
      ev({ id: "m-a", kind: 9, created_at: 42, content: "a", tags: [["h", "chan"]] }),
    ]);
    expect((await client.getMessages("chan")).messages.map((m) => m.id)).toEqual(["m-a", "m-b", "m-c"]);
  });

  it("counts a nested reply against the thread root rather than its parent", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    // A genuine nested thread, where root and parent differ: R is the root, A
    // replies to R, and B replies to A. Both replies belong to R's count.
    const nested = (id: string, rootId: string, parentId: string) =>
      ev({
        id,
        kind: 9,
        created_at: 50,
        content: "a reply",
        tags: [
          ["h", "chan"],
          ["e", rootId, "", "root"],
          ["e", parentId, "", "reply"],
        ],
      });
    vi.spyOn(client, "query").mockResolvedValue([
      ev({ id: ROOT, kind: 9, created_at: 10, content: "the question", tags: [["h", "chan"]] }),
      nested("reply-a", ROOT, ROOT),
      nested("reply-b", ROOT, "reply-a"),
    ]);
    const { messages: msgs } = await client.getMessages("chan");
    expect(msgs.map((m) => m.id)).toEqual([ROOT]);
    expect(msgs[0].replyCount).toBe(2);
  });

  it("dedupes an event the relay echoed twice", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    // A duplicate would otherwise become a duplicate React key downstream and
    // count twice against its root.
    const duplicate = ev({ id: ROOT, kind: 9, created_at: 10, content: "the question", tags: [["h", "chan"]] });
    const echoedReply = reply("r1", ROOT);
    vi.spyOn(client, "query").mockResolvedValue([duplicate, duplicate, echoedReply, echoedReply]);
    const { messages: msgs } = await client.getMessages("chan");
    expect(msgs.map((m) => m.id)).toEqual([ROOT]);
    expect(msgs[0].replyCount).toBe(1);
  });
});

describe("BuzzClient.getMessages from a relay that pages by conversation", () => {
  const BOUNDS = ev({ id: "bounds", kind: 39006, tags: [["h", "chan"]], content: '{"has_more":false}' });

  function root(id: string, created_at = 10) {
    return ev({ id, pubkey: "ad".repeat(32), kind: 9, created_at, content: id, tags: [["h", "chan"]] });
  }

  function summary(rootId: string, content: string) {
    return ev({
      id: `summary-${rootId}`,
      kind: 39005,
      content,
      tags: [
        ["e", rootId],
        ["d", rootId],
        ["h", "chan"],
      ],
    });
  }

  /** A client over a relay whose channel window holds these events. */
  function windowClient(events: NostrEvent[], profiles: NostrEvent[] = []) {
    const client = new BuzzClient("https://relay.test", SK);
    const qSpy = vi
      .spyOn(client, "query")
      .mockImplementation(async ([filter]) => (filter.kinds?.includes(0) ? profiles : [...events, BOUNDS]));
    return { client, qSpy };
  }

  it("asks for the latest conversations with their reply totals and edits, and for nothing else but names", async () => {
    const { client, qSpy } = windowClient([root("m1")]);
    await client.getMessages("chan");
    expect(qSpy.mock.calls.map(([filters]) => filters)).toEqual([
      [
        {
          kinds: [9, 40002],
          "#h": ["chan"],
          limit: 50,
          top_level: true,
          include_summaries: true,
          include_aux: true,
        },
      ],
      [{ kinds: [0], authors: ["ad".repeat(32)] }],
    ]);
  });

  const CURSOR = { created_at: 10, id: "c".repeat(64) };

  function boundedClient(content: string) {
    const client = new BuzzClient("https://relay.test", SK);
    const bounds = ev({ id: "bounds", kind: 39006, tags: [["h", "chan"]], content });
    const qSpy = vi
      .spyOn(client, "query")
      .mockImplementation(async ([filter]) => (filter.kinds?.includes(0) ? [] : [root("m1"), bounds]));
    return { client, qSpy };
  }

  it("says where older conversations start when the relay has more", async () => {
    const { client } = boundedClient(JSON.stringify({ has_more: true, next_cursor: CURSOR }));
    expect((await client.getMessages("chan")).older).toEqual({ until: 10, before_id: "c".repeat(64) });
  });

  it("asks for the conversations after that point", async () => {
    const { client, qSpy } = boundedClient('{"has_more":false,"next_cursor":null}');
    const older = { until: 10, before_id: "c".repeat(64) };
    expect((await client.getMessages("chan", 50, older)).older).toBeUndefined();
    expect(qSpy.mock.calls[0][0][0]).toMatchObject({ "#h": ["chan"], top_level: true, limit: 50, ...older });
  });

  it("fails rather than list the latest conversations again when a later page is no window", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    const qSpy = vi.spyOn(client, "query").mockResolvedValue([root("m1")]);
    await expect(client.getMessages("chan", 50, { until: 10, before_id: "c".repeat(64) })).rejects.toThrow(
      "Relay returned an unexpected response to a query",
    );
    expect(qSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["is the last page", JSON.stringify({ has_more: false, next_cursor: null })],
    ["is the last page but names a point", JSON.stringify({ has_more: false, next_cursor: CURSOR })],
    ["names no point to go on from", JSON.stringify({ has_more: true, next_cursor: null })],
    ["names half a point", JSON.stringify({ has_more: true, next_cursor: { created_at: 10 } })],
    ["names the other half", JSON.stringify({ has_more: true, next_cursor: { id: "c".repeat(64) } })],
    ["cannot be read", "not json"],
    ["is empty", "null"],
  ])("stops there when the relay's end of page %s", async (_case, content) => {
    const { client } = boundedClient(content);
    const page = await client.getMessages("chan");
    expect(page.messages).toHaveLength(1);
    expect(page.older).toBeUndefined();
  });

  it("asks for no more conversations than the relay's window holds", async () => {
    const { client, qSpy } = windowClient([]);
    await client.getMessages("chan", 400);
    expect(qSpy.mock.calls[0][0][0].limit).toBe(200);
  });

  it("shows the whole thread's reply total, not just the direct replies", async () => {
    const { client } = windowClient([
      root("m2", 20),
      root("m1", 10),
      summary("m1", '{"reply_count":3,"descendant_count":57}'),
    ]);
    const { messages, fetchedCount } = await client.getMessages("chan");
    expect(messages.map((m) => [m.id, m.replyCount])).toEqual([
      ["m2", 0],
      ["m1", 57],
    ]);
    expect(fetchedCount).toBe(2);
  });

  it.each([
    ["no thread total", '{"reply_count":3}', 3],
    ["a thread total that is not a number", '{"reply_count":3,"descendant_count":"57"}', 3],
    ["a negative thread total", '{"reply_count":3,"descendant_count":-1}', 3],
    ["a fractional thread total", '{"reply_count":3,"descendant_count":1.5}', 3],
    ["a thread total of zero", '{"reply_count":3,"descendant_count":0}', 0],
    ["no total at all", "{}", 0],
    ["JSON null", "null", 0],
    ["something that is not JSON", "oops", 0],
  ])("copes with a summary carrying %s", async (_case, content, expected) => {
    const { client } = windowClient([root("m1"), summary("m1", content)]);
    expect((await client.getMessages("chan")).messages[0].replyCount).toBe(expected);
  });

  it("applies the edits that came along, and takes nothing else for a message or a reply total", async () => {
    const { client } = windowClient([
      root("m1"),
      ev({ id: "edit", kind: 40003, created_at: 20, content: "fixed", tags: [["e", "m1"]] }),
      summary("m1", '{"descendant_count":4}'),
      ev({ id: "like", kind: 7, created_at: 21, content: "+", tags: [["e", "m1"]] }),
      ev({ id: "deletion", kind: 5, created_at: 22, tags: [["e", "like"]] }),
    ]);
    expect((await client.getMessages("chan")).messages.map((m) => [m.id, m.content, m.replyCount])).toEqual([
      ["m1", "fixed", 4],
    ]);
  });

  it("lists an event the relay echoed twice once, newest first", async () => {
    const { client } = windowClient([root("m1", 10), root("m2", 20), root("m1", 10)]);
    const { messages, fetchedCount } = await client.getMessages("chan");
    expect(messages.map((m) => m.id)).toEqual(["m2", "m1"]);
    expect(fetchedCount).toBe(2);
  });
});

describe("BuzzClient sender names", () => {
  const ADA = "ad".repeat(32);
  const BO = "b0".repeat(32);

  function namesClient(messages: NostrEvent[], profiles: () => NostrEvent[]) {
    const client = new BuzzClient("https://relay.test", SK);
    const qSpy = vi.spyOn(client, "query").mockImplementation(async ([filter]) => {
      if (filter.kinds?.includes(0)) return profiles();
      return filter.kinds?.includes(40003) ? [] : messages;
    });
    return { client, qSpy };
  }

  const said = (id: string, pubkey: string) =>
    ev({ id, pubkey, kind: 9, created_at: 10, content: id, tags: [["h", "chan"]] });

  const lists: [string, (client: BuzzClient) => Promise<{ author: string; authorName: string }[]>][] = [
    ["getMessages", async (client) => (await client.getMessages("chan")).messages],
    ["searchMessages", (client) => client.searchMessages("hello")],
  ];

  it.each(lists)("%s names the sender, or shortens the key of somebody with no name", async (_name, list) => {
    const { client, qSpy } = namesClient([said("m1", ADA), said("m2", BO), said("m3", ADA)], () => [
      profileEvent(ADA, '{"name":"Ada"}'),
    ]);
    expect((await list(client)).map((m) => [m.author, m.authorName])).toEqual([
      [ADA, "Ada"],
      [BO, "b0b0b0b0"],
      [ADA, "Ada"],
    ]);
    expect(qSpy).toHaveBeenCalledWith([{ kinds: [0], authors: [ADA, BO] }]);
  });

  it.each(lists)("%s still lists the messages when the names cannot be read", async (_name, list) => {
    const { client } = namesClient([said("m1", ADA)], () => {
      throw new RelayError("Cannot reach relay");
    });
    expect((await list(client)).map((m) => m.authorName)).toEqual(["adadadad"]);
  });
});

describe("BuzzClient message mapping", () => {
  it("maps a message with no h tag to an empty channel id", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([ev({ id: "m", pubkey: "a", created_at: 1, kind: 9, content: "x" })]);
    const { messages: msgs } = await client.getMessages("chan");
    expect(msgs[0].channelId).toBe("");
  });

  async function shownText(kind: number, content: string) {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([ev({ id: "m", pubkey: "a", created_at: 1, kind, content })]);
    return (await client.getMessages("chan")).messages[0].content;
  }

  it("shows the text inside an agent message's JSON envelope", async () => {
    expect(await shownText(40002, '{"content":"Build finished","model":"x"}')).toBe("Build finished");
  });

  it.each([
    ["plain text", "Build finished"],
    ["an envelope with no text", '{"model":"x"}'],
    ["an envelope whose text is not a string", '{"content":7}'],
    ["JSON null", "null"],
  ])("shows an agent message's content as it is when it is %s", async (_case, content) => {
    expect(await shownText(40002, content)).toBe(content);
  });

  it("does not unwrap JSON somebody typed into an ordinary message", async () => {
    expect(await shownText(9, '{"content":"hello"}')).toBe('{"content":"hello"}');
  });
});

describe("BuzzClient edited messages", () => {
  const ADA = "aa".repeat(32);

  function edit(target: string, content: string, created_at: number, id = `edit-${created_at}`) {
    return ev({
      id,
      pubkey: ADA,
      kind: 40003,
      created_at,
      content,
      tags: [
        ["h", "chan"],
        ["e", target],
      ],
    });
  }

  function message(id: string, content: string, fields: Partial<NostrEvent> = {}) {
    return ev({ id, pubkey: ADA, kind: 9, created_at: 10, content, tags: [["h", "chan"]], ...fields });
  }

  /** A client over a relay that holds these messages and these edits. */
  function editedClient(messages: NostrEvent[], edits: NostrEvent[]) {
    const client = new BuzzClient("https://relay.test", SK);
    const qSpy = vi
      .spyOn(client, "query")
      .mockImplementation(async ([filter]) => (filter.kinds?.includes(40003) ? edits : messages));
    return { client, qSpy };
  }

  function editQueries(qSpy: ReturnType<typeof editedClient>["qSpy"]) {
    return qSpy.mock.calls.map(([filters]) => filters).filter(([filter]) => filter.kinds?.includes(40003));
  }

  it("shows a channel message as it was last edited", async () => {
    const { client } = editedClient([message("m1", "helo")], [edit("m1", "hello", 20)]);
    expect((await client.getMessages("chan")).messages.map((m) => m.content)).toEqual(["hello"]);
  });

  it("shows a search hit as it was last edited", async () => {
    const { client } = editedClient([message("m1", "helo")], [edit("m1", "hello", 20)]);
    expect((await client.searchMessages("hello")).map((m) => m.content)).toEqual(["hello"]);
  });

  it("leaves the messages nobody edited alone", async () => {
    const { client } = editedClient(
      [message("m1", "first", { created_at: 12 }), message("m2", "second")],
      [edit("m2", "second, fixed", 20)],
    );
    expect((await client.getMessages("chan")).messages.map((m) => m.content)).toEqual(["first", "second, fixed"]);
  });

  it.each([
    ["oldest first", [20, 30]],
    ["newest first", [30, 20]],
  ])("uses the newest of several edits, given %s", async (_order, times) => {
    const { client } = editedClient(
      [message("m1", "v0")],
      times.map((at) => edit("m1", `edited at ${at}`, at)),
    );
    expect((await client.getMessages("chan")).messages[0].content).toBe("edited at 30");
  });

  it.each([
    ["lowest id first", ["edit-a", "edit-b"]],
    ["lowest id last", ["edit-b", "edit-a"]],
  ])("settles two edits in the same second on the lowest id, as Buzz does, given %s", async (_order, ids) => {
    const { client } = editedClient(
      [message("m1", "v0")],
      ids.map((id) => edit("m1", id, 20, id)),
    );
    expect((await client.getMessages("chan")).messages[0].content).toBe("edit-a");
  });

  it("shows the text inside the envelope of an edited agent message", async () => {
    const { client } = editedClient(
      [message("m1", '{"content":"v0"}', { kind: 40002 })],
      [edit("m1", '{"content":"v1"}', 20)],
    );
    expect((await client.getMessages("chan")).messages[0].content).toBe("v1");
  });

  it("keeps the message's own author and time", async () => {
    const { client } = editedClient([message("m1", "helo")], [edit("m1", "hello", 20)]);
    expect((await client.getMessages("chan")).messages[0]).toMatchObject({ id: "m1", author: ADA, createdAt: 10 });
  });

  it("asks once for the edits of the messages it will show, and of no others", async () => {
    const reply = message("r1", "a reply", {
      created_at: 99,
      tags: [
        ["h", "chan"],
        ["e", "m1", "", "reply"],
      ],
    });
    const { client, qSpy } = editedClient(
      [message("m1", "a", { created_at: 30 }), message("m2", "b", { created_at: 20 }), message("m3", "c"), reply],
      [],
    );
    await client.getMessages("chan", 2);
    expect(editQueries(qSpy)).toEqual([[{ kinds: [40003], "#e": ["m1", "m2"], limit: 500 }]]);
  });

  it("does not take a reply for an edit when the relay ignores the kinds filter", async () => {
    const reply = message("r1", "a reply", {
      created_at: 99,
      tags: [
        ["h", "chan"],
        ["e", "m1", "", "reply"],
      ],
    });
    const { client } = editedClient([message("m1", "the question")], [reply]);
    expect((await client.getMessages("chan")).messages[0].content).toBe("the question");
  });

  it("asks for no edits when there are no messages", async () => {
    const { client, qSpy } = editedClient([], []);
    await client.getMessages("chan");
    expect(editQueries(qSpy)).toEqual([]);
  });

  it("reports a failed edits query rather than showing text that may be out of date", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockImplementation(async ([filter]) => {
      if (filter.kinds?.includes(40003)) throw new RelayError("Cannot reach relay");
      return [message("m1", "helo")];
    });
    await expect(client.getMessages("chan")).rejects.toThrow("Cannot reach relay");
  });
});

describe("BuzzClient.searchMessages", () => {
  it("defaults the limit to 50 when no options are given", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    const qSpy = vi.spyOn(client, "query").mockResolvedValue([]);
    await client.searchMessages("hello");
    expect(qSpy).toHaveBeenCalledWith([{ search: "hello", kinds: [9, 40002], limit: 50 }]);
  });

  it("builds a NIP-50 search filter and maps results", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    const qSpy = vi
      .spyOn(client, "query")
      .mockResolvedValue([
        ev({ id: "m", pubkey: "a", created_at: 5, kind: 9, tags: [["h", "chan"]], content: "hello world" }),
      ]);
    const msgs = await client.searchMessages("hello", { limit: 25 });
    expect(qSpy).toHaveBeenCalledWith([{ search: "hello", kinds: [9, 40002], limit: 25 }]);
    expect(msgs[0]).toMatchObject({ content: "hello world", channelId: "chan" });
  });

  it("shows the text inside an agent message's JSON envelope", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([
      ev({ id: "m", pubkey: "a", created_at: 5, kind: 40002, content: '{"content":"hello from an agent"}' }),
    ]);
    expect((await client.searchMessages("hello"))[0].content).toBe("hello from an agent");
  });

  it("returns hits newest first whatever order the relay used", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([
      ev({ id: "old", pubkey: "a", created_at: 5, kind: 9, tags: [["h", "chan"]], content: "hello old" }),
      ev({ id: "new", pubkey: "a", created_at: 90, kind: 9, tags: [["h", "chan"]], content: "hello new" }),
    ]);
    expect((await client.searchMessages("hello")).map((m) => m.id)).toEqual(["new", "old"]);
  });

  it("orders hits sharing a created_at by id", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([
      ev({ id: "s-b", pubkey: "a", created_at: 7, kind: 9, tags: [["h", "chan"]], content: "hello b" }),
      ev({ id: "s-a", pubkey: "a", created_at: 7, kind: 9, tags: [["h", "chan"]], content: "hello a" }),
    ]);
    expect((await client.searchMessages("hello")).map((m) => m.id)).toEqual(["s-a", "s-b"]);
  });
});

/**
 * A client with both relay calls stubbed: `publish` to capture the signed
 * event, and `query` because publishing a replaceable kind first reads the
 * event the relay already stores for that coordinate. `stored` is what that
 * pre-read finds.
 */
function writeClient(stored: NostrEvent[] = []) {
  const client = new BuzzClient("https://relay.test", SK);
  const qSpy = vi.spyOn(client, "query").mockResolvedValue(stored);
  const pSpy = vi.spyOn(client, "publish").mockResolvedValue({ accepted: true, message: "" });
  return { client, qSpy, pSpy };
}

describe("BuzzClient write helpers", () => {
  it("sendMessage publishes a signed kind:9 with an h tag", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    const pSpy = vi.spyOn(client, "publish").mockResolvedValue({ accepted: true, message: "" });
    await client.sendMessage("chan", "hello");
    const published = pSpy.mock.calls[0][0];
    expect(published.kind).toBe(9);
    expect(published.content).toBe("hello");
    expect(published.tags).toContainEqual(["h", "chan"]);
    expect(published.sig).toMatch(/^[0-9a-f]{128}$/);
  });

  it("react publishes a signed kind:7 with e and h tags", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    const pSpy = vi.spyOn(client, "publish").mockResolvedValue({ accepted: true, message: "" });
    await client.react("m1", "chan", "+");
    const published = pSpy.mock.calls[0][0];
    expect(published.kind).toBe(7);
    expect(published.content).toBe("+");
    expect(published.tags).toContainEqual(["e", "m1"]);
    expect(published.tags).toContainEqual(["h", "chan"]);
  });

  it("puts the emoji in an emoji tag rather than concatenating it into the content", async () => {
    const { client, pSpy } = writeClient();
    await client.setStatus("in a meeting", "\u{1F4C5}");
    const published = pSpy.mock.calls[0][0];
    expect(published.kind).toBe(30315);
    expect(published.content).toBe("in a meeting");
    expect(published.tags).toContainEqual(["d", "general"]);
    expect(published.tags).toContainEqual(["emoji", "\u{1F4C5}"]);
  });

  it("omits the emoji tag entirely when no emoji is given", async () => {
    const { client, pSpy } = writeClient();
    await client.setStatus("heads down");
    const published = pSpy.mock.calls[0][0];
    expect(published.content).toBe("heads down");
    expect(published.tags.some((t) => t[0] === "emoji")).toBe(false);
  });

  it("treats a blank emoji as no emoji", async () => {
    const { client, pSpy } = writeClient();
    await client.setStatus("heads down", "   ");
    expect(pSpy.mock.calls[0][0].tags.some((t) => t[0] === "emoji")).toBe(false);
  });

  it("trims the status text and the emoji", async () => {
    const { client, pSpy } = writeClient();
    await client.setStatus("  heads down  ", "  \u{1F9E0}  ");
    const published = pSpy.mock.calls[0][0];
    expect(published.content).toBe("heads down");
    expect(published.tags).toContainEqual(["emoji", "\u{1F9E0}"]);
  });

  it("publishes a status of exactly 100 characters", async () => {
    const { client, pSpy } = writeClient();
    await client.setStatus(`  ${"x".repeat(100)}  `);
    expect(pSpy.mock.calls[0][0].content).toBe("x".repeat(100));
  });

  it("refuses a status Buzz would not show, without publishing it", async () => {
    const { client, pSpy } = writeClient();
    const err = await rejection(client.setStatus("x".repeat(101)));
    expect(err.message).toBe("Keep your status to one line of 100 characters or fewer");
    expect(pSpy).not.toHaveBeenCalled();
  });

  it("says when a status ends in an expiration tag", async () => {
    const { client, pSpy } = writeClient();
    const expiresAt = Math.floor(Date.now() / 1000) + 3600;
    await client.setStatus("lunch", undefined, expiresAt);
    expect(pSpy.mock.calls[0][0].tags).toEqual([
      ["d", "general"],
      ["expiration", String(expiresAt)],
    ]);
  });

  it("refuses a status that would already be over, without publishing it", async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ["Date"] });
    try {
      const { client, pSpy } = writeClient();
      const error = await rejection(client.setStatus("lunch", undefined, 1_800_000_000));
      expect(error.message).toBe("Choose a time in the future");
      expect(pSpy).not.toHaveBeenCalled();
      await client.setStatus("lunch", undefined, 1_800_000_001);
      expect(pSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clearStatus publishes empty content with no emoji tag", async () => {
    const { client, pSpy } = writeClient();
    await client.clearStatus();
    const published = pSpy.mock.calls[0][0];
    expect(published.kind).toBe(30315);
    expect(published.content).toBe("");
    expect(published.tags).toEqual([["d", "general"]]);
  });

  it("setPresence publishes ephemeral kind:20001 with the state as content", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    const pSpy = vi.spyOn(client, "publish").mockResolvedValue({ accepted: true, message: "" });
    await client.setPresence("away");
    const published = pSpy.mock.calls[0][0];
    expect(published.kind).toBe(20001);
    expect(published.content).toBe("away");
  });

  it("throws RelayError when a publish is not accepted", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "publish").mockResolvedValue({ accepted: false, message: "restricted" });
    await expect(client.sendMessage("chan", "x")).rejects.toBeInstanceOf(RelayError);
  });

  it("surfaces the relay's reason when it rejects a publish", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "publish").mockResolvedValue({
      accepted: false,
      message: "invalid: kind 20001 is only accepted via WebSocket",
    });
    await expect(client.setPresence("online")).rejects.toThrow(/only accepted via WebSocket/);
  });

  it("falls back to a generic reason when the relay gives no message", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "publish").mockResolvedValue({ accepted: false, message: "" });
    await expect(client.sendMessage("chan", "x")).rejects.toThrow(/auth or permission/);
  });

  it("bounds a long rejection reason to 200 characters", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "publish").mockResolvedValue({ accepted: false, message: "z".repeat(500) });
    const err = await rejection(client.sendMessage("chan", "x"));
    expect(err.message).toBe(`Relay rejected the request: ${"z".repeat(200)}`);
  });
});

describe("BuzzClient.getStatus", () => {
  it("queries kind 30315 for our own pubkey on the general coordinate", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    const qSpy = vi.spyOn(client, "query").mockResolvedValue([]);
    await client.getStatus();
    const filter = qSpy.mock.calls[0][0][0] as Record<string, unknown>;
    expect(filter.kinds).toEqual([30315]);
    expect(filter["#d"]).toEqual(["general"]);
    expect((filter.authors as string[])[0]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("returns the text and the emoji tag", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([
      ev({
        kind: 30315,
        created_at: 10,
        content: "in a meeting",
        tags: [
          ["d", "general"],
          ["emoji", "\u{1F4C5}"],
        ],
      }),
    ]);
    expect(await client.getStatus()).toEqual({ text: "in a meeting", emoji: "\u{1F4C5}" });
  });

  it("returns an empty emoji when the event carries no emoji tag", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([
      ev({ kind: 30315, created_at: 10, content: "heads down", tags: [["d", "general"]] }),
    ]);
    expect(await client.getStatus()).toEqual({ text: "heads down", emoji: "" });
  });

  it("returns null when there is no status event at all", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([]);
    expect(await client.getStatus()).toBeNull();
  });

  it("reads a cleared status as null", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([
      ev({ kind: 30315, created_at: 10, content: "", tags: [["d", "general"]] }),
    ]);
    expect(await client.getStatus()).toBeNull();
  });

  it("keeps a status that has an emoji but no text", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([
      ev({
        kind: 30315,
        created_at: 10,
        content: "",
        tags: [
          ["d", "general"],
          ["emoji", "\u{1F334}"],
        ],
      }),
    ]);
    expect(await client.getStatus()).toEqual({ text: "", emoji: "\u{1F334}" });
  });

  it("uses the newest event when the relay returns several", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([
      ev({ kind: 30315, created_at: 10, content: "old", tags: [["d", "general"]] }),
      ev({ kind: 30315, created_at: 99, content: "new", tags: [["d", "general"]] }),
    ]);
    expect(await client.getStatus()).toEqual({ text: "new", emoji: "" });
  });

  it("still uses the newest event when it is the first in the list", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([
      ev({ kind: 30315, created_at: 99, content: "new", tags: [["d", "general"]] }),
      ev({ kind: 30315, created_at: 10, content: "old", tags: [["d", "general"]] }),
    ]);
    expect(await client.getStatus()).toEqual({ text: "new", emoji: "" });
  });

  describe("with an expiration", () => {
    const NOW = 1_800_000_000;
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW * 1000);
    });
    afterEach(() => vi.useRealTimers());

    async function statusExpiring(expiration: string) {
      const client = new BuzzClient("https://relay.test", SK);
      vi.spyOn(client, "query").mockResolvedValue([
        ev({
          kind: 30315,
          created_at: 10,
          content: "lunch",
          tags: [
            ["d", "general"],
            ["expiration", expiration],
          ],
        }),
      ]);
      return client.getStatus();
    }

    it("reads a status that has expired as no status", async () => {
      expect(await statusExpiring(String(NOW - 1))).toBeNull();
    });

    it("reads a status as expired from the very second it expires", async () => {
      expect(await statusExpiring(String(NOW))).toBeNull();
    });

    it("keeps a status that expires later", async () => {
      expect(await statusExpiring(String(NOW + 1))).toEqual({ text: "lunch", emoji: "", expiresAt: NOW + 1 });
    });

    it("ignores an expiration that is not a number", async () => {
      expect(await statusExpiring("tomorrow")).toStrictEqual({ text: "lunch", emoji: "" });
    });
  });

  it("does not fall back to an older status when the newest has expired", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    vi.spyOn(client, "query").mockResolvedValue([
      ev({ kind: 30315, created_at: 10, content: "old", tags: [["d", "general"]] }),
      ev({
        kind: 30315,
        created_at: 99,
        content: "lunch",
        tags: [
          ["d", "general"],
          ["expiration", "100"],
        ],
      }),
    ]);
    expect(await client.getStatus()).toBeNull();
  });

  it("reads the real emoji tag past a valueless one", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    // A valueless `emoji` tag shadowing the real one would report no emoji.
    vi.spyOn(client, "query").mockResolvedValue([
      ev({ kind: 30315, created_at: 10, content: "in a meeting", tags: [["d", "general"], ["emoji"], ["emoji", "X"]] }),
    ]);
    expect(await client.getStatus()).toEqual({ text: "in a meeting", emoji: "X" });
  });

  it("prefers a valid event over one whose created_at is missing", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    // `undefined > number` and `number > undefined` are both false, so a junk
    // timestamp arriving first would win the comparison by default.
    const junk = { ...ev({ kind: 30315, content: "junk", tags: [["d", "general"]] }), created_at: undefined };
    vi.spyOn(client, "query").mockResolvedValue([
      junk as unknown as NostrEvent,
      ev({ kind: 30315, created_at: 10, content: "real", tags: [["d", "general"]] }),
    ]);
    expect(await client.getStatus()).toEqual({ text: "real", emoji: "" });
  });

  it("prefers a valid event over one whose created_at is missing, in either order", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    const junk = { ...ev({ kind: 30315, content: "junk", tags: [["d", "general"]] }), created_at: undefined };
    vi.spyOn(client, "query").mockResolvedValue([
      ev({ kind: 30315, created_at: 10, content: "real", tags: [["d", "general"]] }),
      junk as unknown as NostrEvent,
    ]);
    expect(await client.getStatus()).toEqual({ text: "real", emoji: "" });
  });

  it("keeps the first event when two share a created_at", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    // A tie is not "newer": treating it as such would let arrival order flip
    // which status wins between refreshes.
    vi.spyOn(client, "query").mockResolvedValue([
      ev({ kind: 30315, created_at: 10, content: "first", tags: [["d", "general"]] }),
      ev({ kind: 30315, created_at: 10, content: "second", tags: [["d", "general"]] }),
    ]);
    expect(await client.getStatus()).toEqual({ text: "first", emoji: "" });
  });

  it("keeps the first event when every created_at is unusable", async () => {
    const client = new BuzzClient("https://relay.test", SK);
    const junk = (content: string) =>
      ({ ...ev({ kind: 30315, content, tags: [["d", "general"]] }), created_at: undefined }) as unknown as NostrEvent;
    // With no timestamp to compare there is no basis to prefer the later one.
    vi.spyOn(client, "query").mockResolvedValue([junk("first"), junk("second")]);
    expect(await client.getStatus()).toEqual({ text: "first", emoji: "" });
  });
});

// Regression coverage for a bug the live smoke test caught: the relay
// (crates/buzz-db/src/event.rs in block/buzz) breaks a created_at tie on a
// replaceable coordinate by keeping the event with the LOWEST id, so a
// set-then-clear within the same wall-clock second was effectively a coin
// flip on whose sha256 sorted lower. Publishing a replaceable kind must stamp
// a created_at that is strictly greater than both the last one this process
// used for that coordinate and the one the relay already stores there: the
// in-process value alone dies with the Raycast command process.
describe("BuzzClient replaceable created_at monotonicity", () => {
  const NOW_MS = 1_700_000_000_000;
  const NOW_S = 1_700_000_000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    __resetReplaceableClock();
  });

  afterEach(() => {
    __resetReplaceableClock();
    vi.useRealTimers();
  });

  function storedStatus(created_at: number): NostrEvent {
    return ev({ kind: 30315, created_at, content: "stored", tags: [["d", "general"]] });
  }

  it("gives two setStatus calls in the same second strictly increasing created_at", async () => {
    const { client, pSpy } = writeClient();
    await client.setStatus("first");
    await client.setStatus("second");
    const [firstAt, secondAt] = pSpy.mock.calls.map((c) => c[0].created_at);
    expect(secondAt).toBeGreaterThan(firstAt);
  });

  it("gives a clearStatus that follows setStatus in the same second a strictly increasing created_at", async () => {
    const { client, pSpy } = writeClient();
    await client.setStatus("in a meeting");
    await client.clearStatus();
    const [setAt, clearAt] = pSpy.mock.calls.map((c) => c[0].created_at);
    expect(clearAt).toBeGreaterThan(setAt);
  });

  it("uses the real current time once it has caught up, instead of drifting ahead forever", async () => {
    const { client, pSpy } = writeClient();
    await client.setStatus("first");
    vi.setSystemTime(1_700_000_010_000); // 10 real seconds later
    await client.setStatus("second");
    const [firstAt, secondAt] = pSpy.mock.calls.map((c) => c[0].created_at);
    expect(secondAt).toBe(firstAt + 10);
  });

  it("reads the stored event for the coordinate before publishing a replaceable kind", async () => {
    const { client, qSpy } = writeClient();
    await client.setStatus("first");
    expect(qSpy).toHaveBeenCalledWith([{ kinds: [30315], authors: [ownPubkey()], "#d": ["general"], limit: 1 }]);
  });

  it("does not read anything before publishing a non-replaceable kind", async () => {
    const { client, qSpy } = writeClient();
    await client.sendMessage("chan", "hello");
    expect(qSpy).not.toHaveBeenCalled();
  });

  it("outruns an event the relay stores in the future after the process restarted", async () => {
    const { client, qSpy, pSpy } = writeClient();
    // Five rapid status changes in one wall-clock second, which the Set Status
    // command really can produce; the last is stamped four seconds ahead.
    for (const text of ["one", "two", "three", "four", "five"]) {
      await client.setStatus(text);
    }
    const lastAt = pSpy.mock.calls[4][0].created_at;
    expect(lastAt).toBe(NOW_S + 4);

    // The Raycast command process ends, taking the in-process clock with it,
    // and one real second passes. The relay still holds that future event, so
    // stamping plain "now" here would publish something OLDER than what the
    // relay stores: it would keep the stale status and still answer "accepted".
    __resetReplaceableClock();
    vi.setSystemTime(NOW_MS + 1_000);
    qSpy.mockResolvedValue([storedStatus(lastAt)]);
    await client.setStatus("after the restart");

    expect(pSpy.mock.calls[5][0].created_at).toBeGreaterThan(lastAt);
  });

  it("publishes anyway when the stored-event read fails", async () => {
    const { client, qSpy, pSpy } = writeClient();
    qSpy.mockRejectedValue(new RelayError("Cannot reach relay at https://relay.test"));
    await client.setStatus("first");
    // The publish itself reports any real relay trouble; a failed pre-read
    // must not block a status change.
    expect(pSpy.mock.calls[0][0].created_at).toBe(NOW_S);
  });

  it("ignores a stored event whose created_at is unusable", async () => {
    const junk = { ...storedStatus(0), created_at: undefined } as unknown as NostrEvent;
    const { client, pSpy } = writeClient([junk]);
    await client.setStatus("first");
    expect(pSpy.mock.calls[0][0].created_at).toBe(NOW_S);
  });

  it("stamps above the newest stored event when the relay returns several", async () => {
    const { client, pSpy } = writeClient([storedStatus(NOW_S + 30), storedStatus(NOW_S + 90)]);
    await client.setStatus("first");
    expect(pSpy.mock.calls[0][0].created_at).toBe(NOW_S + 91);
  });

  it("tracks separate d tags on the same kind independently", () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const first = __nextReplaceableCreatedAt(30315, [["d", "general"]]);
    const second = __nextReplaceableCreatedAt(30315, [["d", "general"]]);
    const other = __nextReplaceableCreatedAt(30315, [["d", "other"]]);
    expect(second).toBeGreaterThan(first);
    // A different coordinate is untouched by the bump on "general".
    expect(other).toBe(nowSeconds);
  });

  it("keys the coordinate on the d tag, not on whichever tag happens to come first", () => {
    const stored = NOW_S + 1000;
    const first = __nextReplaceableCreatedAt(
      30315,
      [
        ["x", "noise"],
        ["d", "general"],
      ],
      stored,
    );
    expect(first).toBe(stored + 1);
    // Same d tag behind different leading tags: this is the SAME coordinate,
    // so the clock keeps climbing from the first call.
    const second = __nextReplaceableCreatedAt(30315, [
      ["y", "other-noise"],
      ["d", "general"],
    ]);
    expect(second).toBe(stored + 2);
  });

  it("treats exactly the two replaceable kind ranges as replaceable, boundaries included", () => {
    const stored = NOW_S + 1000;
    // A replaceable kind climbs above the stored event; an ordinary kind
    // ignores it and stamps plain now. Each range boundary sits on the
    // replaceable side, its neighbours on the ordinary side.
    for (const kind of [10000, 19999, 30000, 39999]) {
      expect(__nextReplaceableCreatedAt(kind, [["d", `bound-${kind}`]], stored)).toBe(stored + 1);
    }
    for (const kind of [9999, 20000, 29999, 40000]) {
      expect(__nextReplaceableCreatedAt(kind, [["d", `bound-${kind}`]], stored)).toBe(NOW_S);
    }
  });

  it("falls back to an empty d tag for a replaceable kind that carries none", () => {
    // Kind 15000 sits in the 10000-19999 (non-parameterized) replaceable
    // range, which never carries a d tag; the coordinate key still has to
    // resolve without one. Two calls, because a single one answers "now"
    // whether or not the kind is treated as replaceable at all.
    const nowSeconds = Math.floor(Date.now() / 1000);
    const first = __nextReplaceableCreatedAt(15000, []);
    const second = __nextReplaceableCreatedAt(15000, []);
    expect(first).toBe(nowSeconds);
    expect(second).toBeGreaterThan(first);
  });

  it("stamps above an explicitly supplied stored created_at", () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    expect(__nextReplaceableCreatedAt(30315, [["d", "general"]], nowSeconds + 60)).toBe(nowSeconds + 61);
  });

  it("does not bump a non-replaceable kind: two kind:9 messages in the same second share created_at", async () => {
    const { client, pSpy } = writeClient();
    await client.sendMessage("chan", "one");
    await client.sendMessage("chan", "two");
    const [firstAt, secondAt] = pSpy.mock.calls.map((c) => c[0].created_at);
    expect(secondAt).toBe(firstAt);
  });

  it("resets cleanly between tests via __resetReplaceableClock", async () => {
    const { client, pSpy } = writeClient();
    await client.setStatus("first");
    __resetReplaceableClock();
    await client.setStatus("second");
    const [firstAt, secondAt] = pSpy.mock.calls.map((c) => c[0].created_at);
    // Without the reset, the second call would be bumped ahead of the first;
    // a clean reset makes it start over at the current simulated time.
    expect(secondAt).toBe(firstAt);
  });
});

describe("BuzzClient.searchProfiles", () => {
  beforeEach(() => __resetProfileSearch());

  /** A fetch that always answers this, remembering what was asked of it. */
  function relayAnswering(status: number, body: unknown) {
    const fetchSpy = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
      async () => new Response(JSON.stringify(body), { status }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    return fetchSpy;
  }

  const search = (query: string, relayUrl = "https://relay.test") =>
    new BuzzClient(relayUrl, SK).searchProfiles(query, 20);

  it("asks the relay's name search and keeps its order, best match first", async () => {
    const ada = profileEvent("aa".repeat(32), '{"name":"ada"}', 1);
    const adaline = profileEvent("bb".repeat(32), '{"name":"adaline"}', 9);
    const fetchSpy = relayAnswering(200, [ada, adaline]);

    expect(await search("ada")).toEqual([ada, adaline]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][0]).toBe("https://relay.test/profiles/search");
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body as string)).toEqual({ query: "ada", limit: 20 });
  });

  it("leaves out the relay's own records about people, which carry the relay's key", async () => {
    const ada = profileEvent("aa".repeat(32), '{"name":"ada"}');
    relayAnswering(200, [ada, { ...ada, id: "verified", pubkey: "ff".repeat(32), kind: 30382 }]);
    expect(await search("ada")).toEqual([ada]);
  });

  it.each([404, 405])("says the relay cannot do it on a %i, and does not ask that relay again", async (status) => {
    const fetchSpy = relayAnswering(status, { error: "not found" });
    expect(await search("a")).toBeUndefined();
    expect(await search("ad")).toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await search("ada", "https://other.test");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("reports any other failure, and asks again next time", async () => {
    const fetchSpy = relayAnswering(500, { error: "database is down" });
    const error = await rejection(search("ada"));
    expect(error.message).toBe("Relay rejected the request (status 500): database is down");
    await rejection(search("ada"));
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("does not take an unreachable relay for one without the search", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    await expect(search("ada")).rejects.toThrow("Cannot reach relay at https://relay.test");
  });

  it("leaves a query longer than the relay accepts to the other search, counting characters as it does", async () => {
    const fetchSpy = relayAnswering(200, []);
    expect(await search("a".repeat(101))).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();

    expect(await search("\u{1F41D}".repeat(100))).toEqual([]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects an answer that is not a list", async () => {
    relayAnswering(200, { people: [] });
    const error = await rejection(search("ada"));
    expect(error).toBeInstanceOf(RelayError);
    expect(error.message).toBe("Relay returned an unexpected response to a people search");
  });
});

describe("lookupProfiles", () => {
  it("queries kind:0 for the given authors and maps names", async () => {
    const { client, calls } = clientWithResponses([
      [profileEvent("aa".repeat(32), '{"display_name":"Ada"}'), profileEvent("bb".repeat(32), '{"name":"bot"}')],
    ]);
    const names = await client.lookupProfiles(["aa".repeat(32), "bb".repeat(32)]);

    expect(calls[0].body).toEqual([{ kinds: [0], authors: ["aa".repeat(32), "bb".repeat(32)] }]);
    expect(names.get("aa".repeat(32))).toBe("Ada");
    expect(names.get("bb".repeat(32))).toBe("bot");
  });

  it("omits authors whose profile carries no usable name", async () => {
    const { client } = clientWithResponses([[profileEvent("cc".repeat(32), "{}")]]);
    const names = await client.lookupProfiles(["cc".repeat(32)]);
    expect(names.has("cc".repeat(32))).toBe(false);
  });

  it("keeps the newest profile when an author has several", async () => {
    // Newest first, so plain last-write-wins would answer "old": the fixture
    // has to be out of order for this test to say anything.
    const { client } = clientWithResponses([
      [profileEvent("dd".repeat(32), '{"name":"new"}', 20), profileEvent("dd".repeat(32), '{"name":"old"}', 10)],
    ]);
    const names = await client.lookupProfiles(["dd".repeat(32)]);
    expect(names.get("dd".repeat(32))).toBe("new");
  });

  it("does not touch the relay for an empty author list", async () => {
    const { client, calls } = clientWithResponses([]);
    expect(await client.lookupProfiles([])).toEqual(new Map());
    expect(calls).toHaveLength(0);
  });
});

describe("listDirectMessages", () => {
  it("reports incomplete when the narrowed query could not be walked to the end", async () => {
    const me = ownPubkey();
    const client = new BuzzClient("https://relay.test", SK);
    const tied = Array.from({ length: 1000 }, (_, i) => ({
      ...dmEvent(`chan-t${String(i).padStart(5, "0")}`, [me]),
      created_at: 5000,
    }));
    // An old relay: honours #p/#t but ignores before_id, so the tie repeats.
    vi.spyOn(client, "query").mockImplementation(async ([filter]) => {
      if (filter.kinds?.[0] === 0) return [];
      return [...tied].sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, filter.limit);
    });

    const { items, complete } = await client.listDirectMessages();

    expect(items).toHaveLength(500);
    expect(complete).toBe(false);
  });

  it("takes complete from the unfiltered retry when the narrowed query came back empty", async () => {
    const me = ownPubkey();
    const client = new BuzzClient("https://relay.test", SK);
    const tied = Array.from({ length: 1000 }, (_, i) => ({
      ...dmEvent(`chan-u${String(i).padStart(5, "0")}`, [me]),
      created_at: 5000,
    }));
    // A relay without tag-filter support answers the narrowed query with
    // nothing, then repeats a full page on the unfiltered walk.
    vi.spyOn(client, "query").mockImplementation(async ([filter]) => {
      if (filter.kinds?.[0] === 0 || filter["#p"] !== undefined) return [];
      return [...tied].sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, filter.limit);
    });

    const { items, complete } = await client.listDirectMessages();

    expect(items).toHaveLength(500);
    expect(complete).toBe(false);
  });

  describe("conversations closed in Buzz", () => {
    const ADA = "aa".repeat(32);

    function visibility(created_at: number, hidden: string[]): NostrEvent {
      const tags = [["d", ownPubkey()], ["p", ownPubkey()], ...hidden.map((id) => ["h", id])];
      return ev({ id: `visibility-${created_at}`, kind: 30622, created_at, tags });
    }

    /** A client whose relay holds two conversations and answers 30622 with `answer`. */
    function dmClient(answer: () => Promise<NostrEvent[]>) {
      const client = new BuzzClient("https://relay.test", SK);
      const qSpy = vi.spyOn(client, "query").mockImplementation(async ([filter]) => {
        if (filter.kinds?.includes(30622)) return answer();
        if (filter.kinds?.includes(0)) return [profileEvent(ADA, '{"name":"Ada"}')];
        return [dmEvent("chan-open", [ownPubkey(), ADA]), dmEvent("chan-closed", [ownPubkey(), ADA])];
      });
      return { client, qSpy };
    }

    const listed = async (client: BuzzClient) => (await client.listDirectMessages()).items.map((dm) => dm.channelId);

    it("leaves out a conversation the person closed", async () => {
      const { client, qSpy } = dmClient(async () => [visibility(20, ["chan-closed"])]);
      expect(await listed(client)).toEqual(["chan-open"]);
      expect(qSpy).toHaveBeenCalledWith([{ kinds: [30622], "#p": [ownPubkey()], limit: 1 }]);
    });

    it("goes by the newest record, so a reopened conversation comes back", async () => {
      const { client } = dmClient(async () => [visibility(20, ["chan-closed"]), visibility(30, [])]);
      expect(await listed(client)).toEqual(["chan-open", "chan-closed"]);
    });

    it("lists everything when the relay has no record", async () => {
      const { client } = dmClient(async () => []);
      expect(await listed(client)).toEqual(["chan-open", "chan-closed"]);
    });

    it("lists everything when the record cannot be read", async () => {
      const { client } = dmClient(async () => {
        throw new RelayError("Cannot reach relay");
      });
      expect(await listed(client)).toEqual(["chan-open", "chan-closed"]);
    });
  });

  it("lists conversations, naming them by the other participants", async () => {
    const me = ownPubkey();
    const { client } = clientWithResponses([
      [dmEvent("chan-1", [me, "aa".repeat(32)])],
      [profileEvent("aa".repeat(32), '{"display_name":"Ada"}')],
    ]);
    expect(await client.listDirectMessages()).toEqual({
      items: [{ channelId: "chan-1", participants: ["aa".repeat(32)], name: "Ada" }],
      complete: true,
    });
  });

  it("falls back to a shortened pubkey when a participant has no profile", async () => {
    const me = ownPubkey();
    const { client } = clientWithResponses([[dmEvent("chan-2", [me, "ab".repeat(32)])], []]);
    const dms = (await client.listDirectMessages()).items;
    expect(dms[0].name).toBe("abababab");
  });

  it("joins several other participants into one name", async () => {
    const me = ownPubkey();
    const { client } = clientWithResponses([
      [dmEvent("chan-3", [me, "aa".repeat(32), "bb".repeat(32)])],
      [profileEvent("aa".repeat(32), '{"name":"Ada"}'), profileEvent("bb".repeat(32), '{"name":"Bo"}')],
    ]);
    const dms = (await client.listDirectMessages()).items;
    expect(dms[0].name).toBe("Ada, Bo");
    expect(dms[0].participants).toEqual(["aa".repeat(32), "bb".repeat(32)]);
  });

  it("names a conversation with nobody else 'Direct message'", async () => {
    const me = ownPubkey();
    const { client } = clientWithResponses([[dmEvent("chan-4", [me])]]);
    const dms = (await client.listDirectMessages()).items;
    expect(dms[0]).toEqual({ channelId: "chan-4", participants: [], name: "Direct message" });
  });

  it("drops a conversation with no d tag, which has no usable channel id", async () => {
    const me = ownPubkey();
    const { client } = clientWithResponses([
      [
        {
          ...dmEvent("chan-5", [me]),
          tags: [
            ["t", "dm"],
            ["p", me],
          ],
        },
        dmEvent("chan-6", [me]),
      ],
    ]);
    const dms = (await client.listDirectMessages()).items;
    expect(dms.map((d) => d.channelId)).toEqual(["chan-6"]);
  });

  it("asks for each other participant's profile exactly once", async () => {
    const me = ownPubkey();
    const { client, calls } = clientWithResponses([
      [dmEvent("chan-7", [me, "aa".repeat(32)]), dmEvent("chan-8", [me, "aa".repeat(32)])],
      [profileEvent("aa".repeat(32), '{"name":"Ada"}')],
    ]);
    await client.listDirectMessages();
    expect(calls[1].body).toEqual([{ kinds: [0], authors: ["aa".repeat(32)] }]);
  });

  it("does not look up profiles when there is nobody to name", async () => {
    // Two empty answers: the narrowed query, then the unfiltered retry it
    // falls back to. Neither yields a participant, so no kind:0 query follows.
    const { client, calls } = clientWithResponses([[], []]);
    expect((await client.listDirectMessages()).items).toEqual([]);
    expect(calls.map((call) => (call.body as Filter[])[0].kinds)).toEqual([[39000], [39000]]);
  });

  it("omits a p tag with no value rather than crashing on it", async () => {
    const me = ownPubkey();
    const malformed: NostrEvent = {
      ...dmEvent("chan-9", [me, "aa".repeat(32)]),
      tags: [["d", "chan-9"], ["t", "dm"], ["p", me], ["p"], ["p", "aa".repeat(32)]],
    };
    const { client } = clientWithResponses([[malformed], [profileEvent("aa".repeat(32), '{"name":"Ada"}')]]);
    const dms = (await client.listDirectMessages()).items;
    expect(dms).toEqual([{ channelId: "chan-9", participants: ["aa".repeat(32)], name: "Ada" }]);
  });

  it("dedupes conversations that share a d tag, keeping the first one seen", async () => {
    const me = ownPubkey();
    const { client } = clientWithResponses([
      [dmEvent("chan-10", [me, "aa".repeat(32)]), dmEvent("chan-10", [me, "bb".repeat(32)])],
      [profileEvent("aa".repeat(32), '{"name":"Ada"}')],
    ]);
    const dms = (await client.listDirectMessages()).items;
    expect(dms.map((d) => d.channelId)).toEqual(["chan-10"]);
    expect(dms[0].participants).toEqual(["aa".repeat(32)]);
  });

  it("ignores a DM channel whose p tags do not include us", async () => {
    const me = ownPubkey();
    // Both conversations are returned by the relay; only the one we are a
    // participant in may be listed. Two events rather than one so that
    // dropping the participant check produces a wrong LIST rather than merely
    // exhausting the queued fixtures, which would fail for the wrong reason.
    const ours = dmEvent("chan-ours", [me, "aa".repeat(32)]);
    const notOurs = dmEvent("chan-11", ["aa".repeat(32), "bb".repeat(32)]);
    const { client } = clientWithResponses([[ours, notOurs], []]);
    const dms = (await client.listDirectMessages()).items;
    expect(dms.map((dm) => dm.channelId)).toEqual(["chan-ours"]);
  });

  it("ignores a normal (non-DM) 39000 channel", async () => {
    const me = ownPubkey();
    const normalChannel: NostrEvent = {
      id: "chan-12",
      pubkey: me,
      created_at: 1000,
      kind: 39000,
      tags: [
        ["d", "chan-12"],
        ["name", "general"],
        ["p", me],
      ],
      content: "",
      sig: "s",
    };
    const { client } = clientWithResponses([[normalChannel]]);
    const dms = (await client.listDirectMessages()).items;
    expect(dms).toEqual([]);
  });

  it("ignores a dm-tagged event that is not kind 39000", async () => {
    const me = ownPubkey();
    // Only channel-metadata events are conversations. A message-kind event
    // carrying the same tags (from a relay ignoring the kinds filter) must not
    // fabricate one. A real DM alongside it, so dropping the kind check
    // produces a wrong list rather than merely an empty one.
    const imposter: NostrEvent = { ...dmEvent("chan-imposter", [me]), kind: 9 };
    const { client } = clientWithResponses([[imposter, dmEvent("chan-real", [me])], []]);
    const dms = (await client.listDirectMessages()).items;
    expect(dms.map((dm) => dm.channelId)).toEqual(["chan-real"]);
  });

  it("does not count someone as a participant on the strength of malformed p tags", async () => {
    const me = ownPubkey();
    // Membership needs a well-formed ["p", <us>] array: our pubkey under
    // another tag name, or inside an object-shaped tag a broken relay might
    // send, is not participation, so this conversation is not ours to list.
    const notReallyOurs: NostrEvent = {
      ...dmEvent("chan-not-ours", [me]),
      tags: [["d", "chan-not-ours"], ["t", "dm"], ["x", me], { 0: "p", 1: me } as unknown as string[]],
    };
    const { client } = clientWithResponses([[notReallyOurs]]);
    const dms = (await client.listDirectMessages()).items;
    expect(dms).toEqual([]);
  });

  it("ignores a 39000 channel whose t tag is an ordinary topic", async () => {
    const me = ownPubkey();
    // The mirror of the channel-list case: a topic tag is not a DM tag, so this
    // channel must not turn up as a phantom conversation. A real DM alongside
    // it, so dropping the value check produces a wrong LIST rather than merely
    // exhausting the queued fixtures.
    const topical: NostrEvent = {
      ...dmEvent("chan-topic", [me]),
      tags: [
        ["d", "chan-topic"],
        ["name", "announcements"],
        ["t", "announcements"],
        ["p", me],
      ],
    };
    const { client } = clientWithResponses([[topical, dmEvent("chan-real", [me])]]);
    const dms = (await client.listDirectMessages()).items;
    expect(dms.map((d) => d.channelId)).toEqual(["chan-real"]);
  });

  it("reads the real d tag past a valueless one", async () => {
    const me = ownPubkey();
    const shadowed: NostrEvent = {
      ...dmEvent("chan-14", [me, "aa".repeat(32)]),
      tags: [["d"], ["d", "chan-14"], ["t", "dm"], ["p", me], ["p", "aa".repeat(32)]],
    };
    const { client } = clientWithResponses([[shadowed], [profileEvent("aa".repeat(32), '{"name":"Ada"}')]]);
    const dms = (await client.listDirectMessages()).items;
    // A valueless `d` shadowing the real one empties the channel id, which
    // drops the whole conversation from the list.
    expect(dms).toEqual([{ channelId: "chan-14", participants: ["aa".repeat(32)], name: "Ada" }]);
  });

  it("ignores a tag the relay sent as a bare string", async () => {
    const me = ownPubkey();
    // "private"[0] === "p" and "private"[1] === "r", so an unguarded read adds a
    // phantom participant "r" and titles the row "r".
    const withStringTag: NostrEvent = {
      ...dmEvent("chan-15", [me, "aa".repeat(32)]),
      tags: [stringTag("private"), ["d", "chan-15"], ["t", "dm"], ["p", me], ["p", "aa".repeat(32)]],
    };
    const { client } = clientWithResponses([[withStringTag], [profileEvent("aa".repeat(32), '{"name":"Ada"}')]]);
    const dms = (await client.listDirectMessages()).items;
    expect(dms).toEqual([{ channelId: "chan-15", participants: ["aa".repeat(32)], name: "Ada" }]);
  });

  it("handles a DM channel carrying valueless tags without throwing", async () => {
    const me = ownPubkey();
    const withValuelessTags: NostrEvent = {
      id: "chan-13",
      pubkey: me,
      created_at: 1000,
      kind: 39000,
      tags: [
        ["d", "chan-13"],
        ["name", "DM"],
        ["private"],
        ["hidden"],
        ["p", me],
        ["p", "aa".repeat(32)],
        ["closed"],
        ["t", "dm"],
      ],
      content: "",
      sig: "s",
    };
    const { client } = clientWithResponses([[withValuelessTags], [profileEvent("aa".repeat(32), '{"name":"Ada"}')]]);
    const dms = (await client.listDirectMessages()).items;
    expect(dms).toEqual([{ channelId: "chan-13", participants: ["aa".repeat(32)], name: "Ada" }]);
  });

  it("asks the relay for our own conversations rather than the whole 39000 space", async () => {
    const me = ownPubkey();
    const { client, calls } = clientWithResponses([[dmEvent("chan-narrow", [me])]]);
    await client.listDirectMessages();
    expect(calls[0].body).toEqual([{ kinds: [39000], "#p": [me], "#t": ["dm"], limit: 500 }]);
  });

  it("falls back to the unfiltered query when the narrowed one comes back empty", async () => {
    const me = ownPubkey();
    // A relay that does not support the tag filters answers the narrowed query
    // with nothing rather than an error, which would silently empty the list.
    const { client, calls } = clientWithResponses([[], [dmEvent("chan-fallback", [me])]]);
    const dms = (await client.listDirectMessages()).items;
    expect(calls[1].body).toEqual([{ kinds: [39000], limit: 500 }]);
    expect(dms.map((dm) => dm.channelId)).toEqual(["chan-fallback"]);
  });
});

describe("openDirectMessage", () => {
  it("publishes kind 41010 with a p tag and a generated d tag", async () => {
    const { client, calls } = clientWithResponses([
      { accepted: true, message: 'response:{"channel_id":"relay-id","created":true}' },
    ]);
    const channelId = await client.openDirectMessage("ee".repeat(32));

    const event = calls[0].body as NostrEvent;
    expect(event.kind).toBe(41010);
    expect(event.content).toBe("");
    expect(event.tags[0]).toEqual(["p", "ee".repeat(32)]);
    expect(event.tags[1][0]).toBe("d");
    expect(event.tags[1][1]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(channelId).toBe("relay-id");
  });

  it("returns the id we generated when the relay does not echo one", async () => {
    const { client, calls } = clientWithResponses([{ accepted: true, message: "ok" }]);
    const channelId = await client.openDirectMessage("ff".repeat(32));
    const event = calls[0].body as NostrEvent;
    expect(channelId).toBe(event.tags[1][1]);
    expect(channelId).not.toBe("");
  });

  it("generates a different id on each call", async () => {
    const { client, calls } = clientWithResponses([
      { accepted: true, message: "" },
      { accepted: true, message: "" },
    ]);
    await client.openDirectMessage("ee".repeat(32));
    await client.openDirectMessage("ee".repeat(32));
    const first = (calls[0].body as NostrEvent).tags[1][1];
    const second = (calls[1].body as NostrEvent).tags[1][1];
    expect(first).not.toBe(second);
  });

  it("throws with the relay's reason when the open is rejected", async () => {
    const { client } = clientWithResponses([{ accepted: false, message: "not allowed" }]);
    await expect(client.openDirectMessage("ee".repeat(32))).rejects.toThrow("Relay rejected the request: not allowed");
  });
});

describe("BuzzClient.listUnread", () => {
  const ADA = "aa".repeat(32);
  const BO = "bb".repeat(32);
  const NOW = 1_800_000_000;
  const DAY = 24 * 60 * 60;
  const me = ownPubkey();

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW * 1000);
  });
  afterEach(() => vi.useRealTimers());

  let serial = 0;
  function message(channel: string, fields: Partial<NostrEvent> = {}, ...extra: string[][]) {
    serial += 1;
    return ev({
      id: `message-${serial}`,
      pubkey: ADA,
      kind: 9,
      created_at: NOW - 60,
      content: "hi",
      ...fields,
      tags: [["h", channel], ...extra],
    });
  }
  const reply = (channel: string, root: string, fields: Partial<NostrEvent> = {}) =>
    message(channel, fields, ["e", root, "", "reply"]);

  /** A channel I belong to: its metadata and its member list. */
  function channel(id: string, name: string, ...extra: string[][]) {
    return [
      ev({ id: `meta-${id}`, kind: 39000, created_at: 1, tags: [["d", id], ["name", name], ...extra] }),
      ev({
        id: `members-${id}`,
        kind: 39002,
        created_at: 1,
        tags: [
          ["d", id],
          ["p", me],
        ],
      }),
    ];
  }
  const conversation = (id: string, ...others: string[]) =>
    channel(id, "DM", ["t", "dm"], ...[me, ...others].map((pubkey) => ["p", pubkey]));

  /** One of my own encrypted records, as another device stored it. */
  function record(d: string, body: unknown) {
    const content = nip44.encrypt(JSON.stringify(body), nip44.getConversationKey(SK, me));
    return ev({ id: d, pubkey: me, kind: 30078, tags: [["d", d]], content });
  }
  const readUpTo = (contexts: Record<string, number>) => record("read-state:1", { v: 1, contexts });

  type Query = Record<string, unknown> & Filter;

  /** A relay holding these events that applies the filters it is sent, as Buzz's does. */
  function relay(
    events: NostrEvent[],
    answer: { snapshot?: unknown; fail?: (filter: Query) => boolean; info?: () => Response } = {},
  ) {
    const queries: Query[][] = [];
    const matches = (event: NostrEvent, filter: Query) =>
      filter.kinds!.includes(event.kind) &&
      (filter.ids?.includes(event.id) ?? true) &&
      (filter.authors?.includes(event.pubkey) ?? true) &&
      event.created_at >= (filter.since ?? 0) &&
      (filter.until === undefined ||
        event.created_at < filter.until ||
        (event.created_at === filter.until && event.id > filter.before_id!)) &&
      Object.entries(filter).every(
        ([key, values]) =>
          !key.startsWith("#") ||
          event.tags.some((tag) => tag[0] === key.slice(1) && (values as string[]).includes(tag[1])),
      );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        if (url === "https://relay.test/") {
          expect(init.headers).toEqual({ Accept: "application/nostr+json" });
          return answer.info?.() ?? new Response(JSON.stringify({ name: "Buzz Relay" }), { status: 200 });
        }
        const filters = JSON.parse(init.body as string) as Query[];
        queries.push(filters);
        if (filters.some((filter) => answer.fail?.(filter))) return new Response("", { status: 503 });
        const found = filters.flatMap((filter) =>
          events
            .filter((event) => matches(event, filter))
            .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1))
            .slice(0, filter.limit),
        );
        const snapshot = { read_state_snapshot: 1, complete: true, events: found };
        const body = "read_state_snapshot" in filters[0] ? (answer.snapshot ?? snapshot) : found;
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    return { client: new BuzzClient("https://relay.test", SK), queries };
  }

  const asking = (queries: Query[][], kind: number) =>
    queries.filter(([filter]) => filter.kinds?.includes(kind)).map(([filter]) => filter);

  it("lists the channels with unread messages, newest first", async () => {
    const { client } = relay([
      ...channel("read", "Read"),
      ...channel("older", "Older"),
      ...channel("newer", "Newer"),
      message("read", { created_at: NOW - 500 }),
      message("older", { created_at: NOW - 400 }),
      message("older", { created_at: NOW - 300 }),
      message("newer", { created_at: NOW - 200 }, ["p", me]),
      readUpTo({ read: NOW - 500 }),
    ]);
    expect(await client.listUnread()).toEqual({
      items: [
        {
          channel: { id: "newer", name: "Newer" },
          isDm: false,
          count: 1,
          mentions: 1,
          marked: false,
          latestAt: NOW - 200,
        },
        {
          channel: { id: "older", name: "Older" },
          isDm: false,
          count: 2,
          mentions: 0,
          marked: false,
          latestAt: NOW - 300,
        },
      ],
      complete: true,
      readStateComplete: true,
    });
  });

  it("names a conversation by the people in it", async () => {
    const { client } = relay([...conversation("dm", ADA, BO), message("dm"), profileEvent(ADA, '{"name":"Ada"}')]);
    const [item] = (await client.listUnread()).items;
    expect(item).toMatchObject({ channel: { id: "dm", name: "Ada, bbbbbbbb" }, isDm: true, count: 1 });
  });

  it("looks up the names only of people in unread conversations", async () => {
    const { client, queries } = relay(
      [...conversation("quiet", BO), ...conversation("dm", ADA), message("dm")].concat(
        // A channel can name people too; its own name is what it goes by.
        channel("chan", "General", ["p", BO]),
        message("chan"),
      ),
    );
    await client.listUnread();
    expect(asking(queries, 0)).toEqual([{ kinds: [0], authors: [ADA] }]);
  });

  it("asks for my read state exactly as the relay demands", async () => {
    const { client, queries } = relay([]);
    await client.listUnread();
    expect(queries).toContainEqual([{ kinds: [30078], authors: [me], read_state_snapshot: 1 }]);
  });

  it("leaves out channels I am not in", async () => {
    const [metadata] = channel("open", "Open");
    const { client } = relay([metadata, message("open")]);
    expect((await client.listUnread()).items).toEqual([]);
  });

  it("ignores a member list that names no channel", async () => {
    const { client, queries } = relay([
      ev({ id: "members", kind: 39002, tags: [["p", me]] }),
      ...channel("chan", "General"),
    ]);
    await client.listUnread();
    expect(asking(queries, 39000)[0]["#d"]).toEqual(["chan"]);
  });

  it("stops early when I am in no channels", async () => {
    const { client, queries } = relay([]);
    expect(await client.listUnread()).toEqual({ items: [], complete: true, readStateComplete: true });
    expect(queries).toHaveLength(2);
  });

  it("leaves out archived channels and conversations closed in Buzz", async () => {
    const { client } = relay([
      ...channel("gone", "Gone", ["archived", "true"]),
      ...conversation("closed", ADA),
      ...channel("chan", "General"),
      message("gone"),
      message("closed"),
      message("chan"),
      ev({
        id: "v",
        kind: 30622,
        tags: [
          ["d", me],
          ["p", me],
          ["h", "closed"],
        ],
      }),
    ]);
    expect((await client.listUnread()).items.map((item) => item.channel.id)).toEqual(["chan"]);
  });

  it("asks for no messages when every channel I am in is archived", async () => {
    const { client, queries } = relay([...channel("gone", "Gone", ["archived", "true"])]);
    expect((await client.listUnread()).items).toEqual([]);
    expect(asking(queries, 9)).toEqual([]);
  });

  it("falls back to the id of a channel with no name", async () => {
    const [metadata, members] = channel("chan", "");
    const { client } = relay([{ ...metadata, tags: [["d", "chan"]] }, members, message("chan")]);
    expect((await client.listUnread()).items[0].channel.name).toBe("chan");
  });

  it("counts chat, agent and diff messages, since the earliest place still unread", async () => {
    const { client, queries } = relay([
      ...channel("one", "One"),
      ...channel("two", "Two"),
      message("one", { kind: 40002 }),
      message("one", { kind: 40008 }),
      readUpTo({ one: NOW - DAY, two: NOW - 2 * DAY }),
    ]);
    expect((await client.listUnread()).items[0].count).toBe(2);
    expect(asking(queries, 9)).toEqual([
      { kinds: [9, 40002, 40008], "#h": ["one", "two"], since: NOW - 2 * DAY + 1, limit: 500 },
    ]);
  });

  it("goes back no further than Buzz keeps read positions for", async () => {
    const { client, queries } = relay([...channel("chan", "General")]);
    await client.listUnread();
    expect(asking(queries, 9)[0].since).toBe(NOW - 30 * DAY + 1);
  });

  it("lists a channel marked unread though everything in it was read", async () => {
    const { client } = relay([
      ...channel("chan", "General"),
      message("chan", { created_at: NOW - 900 }),
      readUpTo({ chan: NOW - 900 }),
      record("read-state-unread-v2:1", {
        v: 2,
        contexts: { "ov_s:chan": NOW - 10, "ov_c:chan": 0, "ov_b:chan": NOW - 900 },
      }),
    ]);
    expect((await client.listUnread()).items).toEqual([
      {
        channel: { id: "chan", name: "General" },
        isDm: false,
        count: 0,
        mentions: 0,
        marked: true,
        latestAt: undefined,
      },
    ]);
  });

  it("puts a channel that is only marked unread after those with new messages", async () => {
    const { client } = relay([
      ...channel("a-marked", "Marked"),
      ...channel("b-new", "New"),
      ...channel("c-marked", "Marked too"),
      message("b-new"),
      readUpTo({}),
      record("read-state-unread-v2:1", { v: 2, contexts: { "ov_s:a-marked": NOW, "ov_s:c-marked": NOW } }),
    ]);
    expect((await client.listUnread()).items.map((item) => item.channel.id)).toEqual(["b-new", "a-marked", "c-marked"]);
  });

  it("counts a reply when I wrote the message it answers, or answered it too", async () => {
    const { client, queries } = relay([
      ...channel("chan", "General"),
      message("chan", { id: "mine", pubkey: me, created_at: NOW - 60 * DAY }),
      message("chan", { id: "theirs", created_at: NOW - 60 * DAY }),
      reply("chan", "theirs", { id: "my-answer", pubkey: me, created_at: NOW - 50 * DAY }),
      message("chan", { id: "unrelated", created_at: NOW - 60 * DAY }),
      reply("chan", "mine"),
      reply("chan", "theirs"),
      reply("chan", "unrelated"),
    ]);
    expect((await client.listUnread()).items[0].count).toBe(2);
    const ids = [...(queries.at(-1)![0].ids as string[])].sort();
    expect(ids).toEqual(["mine", "theirs", "unrelated"]);
    expect(queries.at(-1)).toEqual([
      { kinds: [9, 40002, 40008], authors: [me], ids: queries.at(-1)![0].ids, limit: 500 },
      { kinds: [9, 40002, 40008], authors: [me], "#e": queries.at(-1)![0].ids, limit: 500 },
    ]);
  });

  it("counts a reply deep in a thread I answered elsewhere in", async () => {
    const deep = (root: string, parent: string, fields: Partial<NostrEvent>) =>
      message("chan", fields, ["e", root, "", "root"], ["e", parent, "", "reply"]);
    const { client } = relay([
      ...channel("chan", "General"),
      deep("root", "branch-1", { pubkey: me, created_at: NOW - 50 * DAY }),
      deep("root", "branch-2", {}),
    ]);
    expect((await client.listUnread()).items[0].count).toBe(1);
  });

  it("does not look up threads when no reply needs it", async () => {
    const { client, queries } = relay([...channel("chan", "General"), message("chan")]);
    await client.listUnread();
    expect(queries.filter(([filter]) => filter.ids !== undefined)).toEqual([]);
  });

  it("splits the work into requests the relay accepts", async () => {
    const ids = Array.from({ length: 129 }, (_, i) => `chan-${String(i).padStart(3, "0")}`);
    const { client, queries } = relay([
      ...ids.flatMap((id) => channel(id, id)),
      ...ids.map((id) => message(id)),
      ...ids.map((id) => reply(id, `root-${id}`)),
    ]);
    expect((await client.listUnread()).items).toHaveLength(129);
    const sizes = (key: string, kind: number) =>
      asking(queries, kind)
        .filter((filter) => filter[key as "ids"] !== undefined)
        .map((filter) => filter[key as "ids"]!.length);
    expect(sizes("#h", 9)).toEqual([128, 1]);
    expect(sizes("#d", 39000)).toEqual([128, 1]);
    expect(sizes("ids", 9)).toEqual([128, 1]);
  });

  it("says so when there were more messages than it reads, and counts those it read", async () => {
    const { client, queries } = relay([
      ...channel("chan", "General"),
      ...Array.from({ length: 2100 }, (_, i) => message("chan", { created_at: NOW - 60 - i })),
    ]);
    const { items, complete } = await client.listUnread();
    expect(items[0].count).toBe(2000);
    expect(complete).toBe(false);
    expect(asking(queries, 9)).toHaveLength(4);
  });

  it.each([
    [499, true],
    [500, false],
  ])("after finding %i of my own replies, its count being whole is %s", async (count, complete) => {
    // One answer holds 500. A thread I answered often enough to fill it pushes
    // out my older answer in "quiet", whose new reply is then not counted.
    const { client } = relay([
      ...channel("chan", "General"),
      ...Array.from({ length: count - 1 }, (_, i) =>
        reply("chan", "busy", { pubkey: me, created_at: NOW - 40 * DAY - i }),
      ),
      reply("chan", "quiet", { pubkey: me, created_at: NOW - 60 * DAY }),
      reply("chan", "busy"),
      reply("chan", "quiet"),
    ]);
    expect((await client.listUnread()).complete).toBe(complete);
  });

  it("says so when some of my read state could not be read", async () => {
    const { client } = relay([...channel("chan", "General"), message("chan"), record("read-state:2", { v: 9 })]);
    expect(await client.listUnread()).toMatchObject({ complete: true, readStateComplete: false });
  });

  it.each([
    ["answers with ordinary events", []],
    ["sends a snapshot it calls incomplete", { read_state_snapshot: 1, complete: false, events: [] }],
    ["sends a snapshot of another version", { read_state_snapshot: 2, complete: true, events: [] }],
    ["sends a snapshot with no events", { read_state_snapshot: 1, complete: true }],
  ])("refuses to guess when the relay %s", async (_case, snapshot) => {
    const { client } = relay([...channel("chan", "General"), message("chan")], { snapshot });
    const err = await rejection(client.listUnread());
    expect(err).toBeInstanceOf(RelayError);
    expect(err.message).toBe(
      "This relay cannot say what you have already read, so there is nothing to count from. It may need a newer version of Buzz.",
    );
  });

  it("does not count on a relay where Buzz keeps what was read somewhere else", async () => {
    // With the newer API on, Buzz stops updating the records this reads, so the
    // numbers would go on looking right while being wrong.
    const { client } = relay([...channel("chan", "General"), message("chan")], {
      info: () => new Response(JSON.stringify({ buzz_v1: { version: 2 } }), { status: 200 }),
    });
    const err = await rejection(client.listUnread());
    expect(err).toBeInstanceOf(RelayError);
    expect(err.message).toBe(
      "Your workspace now stores what you have read in a new way that this extension cannot read yet, so any count would be wrong. Check your unread messages in Buzz.",
    );
  });

  it.each([
    ["has no description", () => new Response("not found", { status: 404 })],
    ["answers with a web page", () => new Response("<!doctype html>", { status: 200 })],
    ["answers with nothing useful", () => new Response("null", { status: 200 })],
    ["says the newer API is off", () => new Response('{"buzz_v1":null}', { status: 200 })],
  ])("still counts when the relay %s", async (_case, info) => {
    const { client } = relay([...channel("chan", "General"), message("chan")], { info });
    expect((await client.listUnread()).items).toHaveLength(1);
  });

  it("reports a relay that cannot describe itself right now instead of risking a wrong count", async () => {
    const { client } = relay([...channel("chan", "General"), message("chan")], {
      info: () => new Response("", { status: 500 }),
    });
    const err = await rejection(client.listUnread());
    expect(err).toMatchObject({ name: "RelayError", status: 500 });
    expect(err.message).toBe("Relay rejected the request (status 500)");
  });

  it("says the relay is out of reach when its description cannot be fetched", async () => {
    const { client } = relay([...channel("chan", "General"), message("chan")], {
      info: () => {
        throw new TypeError("fetch failed");
      },
    });
    await expect(client.listUnread()).rejects.toThrow("Cannot reach relay at https://relay.test");
  });

  it.each([
    ["messages", (filter: Query) => filter["#h"] !== undefined],
    ["channels", (filter: Query) => filter.kinds!.includes(39002)],
    ["threads", (filter: Query) => filter.ids !== undefined],
  ])("reports a relay failure on %s instead of a wrong count", async (_what, fail) => {
    const { client } = relay([...channel("chan", "General"), reply("chan", "root")], { fail });
    await expect(client.listUnread()).rejects.toThrow("status 503");
  });
});

describe("BuzzClient.listMentions", () => {
  const ADA = "ad".repeat(32);
  const BO = "b0".repeat(32);

  function tagged(id: string, fields: Partial<NostrEvent> = {}, tags: string[][] = []) {
    return ev({
      id,
      pubkey: ADA,
      kind: 9,
      created_at: 10,
      content: id,
      tags: [["h", "chan"], ["p", ownPubkey()], ...tags],
      ...fields,
    });
  }

  function channel(id: string, tags: string[][]) {
    return ev({ id: `meta-${id}`, kind: 39000, tags: [["d", id], ...tags] });
  }

  const dm = (id: string, others: string[]) =>
    channel(id, [["t", "dm"], ["p", ownPubkey()], ...others.map((pk) => ["p", pk])]);

  /** A client over a relay holding these, which fails any query for a kind in `broken`. */
  function mentionsClient(
    held: { messages: NostrEvent[]; channels?: NostrEvent[]; edits?: NostrEvent[]; profiles?: NostrEvent[] },
    broken?: number,
  ) {
    const client = new BuzzClient("https://relay.test", SK);
    const qSpy = vi.spyOn(client, "query").mockImplementation(async ([{ kinds = [] }]) => {
      if (broken !== undefined && kinds.includes(broken)) throw new RelayError("Cannot reach relay");
      if (kinds.includes(39000)) return held.channels ?? [channel("chan", [["name", "finance"]])];
      if (kinds.includes(40003)) return held.edits ?? [];
      if (kinds.includes(0)) return held.profiles ?? [profileEvent(ADA, '{"name":"Ada"}')];
      return held.messages;
    });
    return { client, qSpy };
  }

  it("lists the messages that tag me, newest first, with who sent them and where", async () => {
    const { client, qSpy } = mentionsClient({
      messages: [tagged("old", { created_at: 10 }), tagged("new", { created_at: 20, content: "look at this" })],
    });
    const { items, complete } = await client.listMentions();
    expect(items.map((m) => m.id)).toEqual(["new", "old"]);
    expect(items[0]).toEqual({
      id: "new",
      author: ADA,
      authorName: "Ada",
      content: "look at this",
      createdAt: 20,
      channelId: "chan",
      replyCount: 0,
      place: "#finance",
    });
    expect(complete).toBe(true);
    expect(qSpy.mock.calls[0][0]).toEqual([{ kinds: [9, 40002], "#p": [ownPubkey()], limit: 500 }]);
    expect(qSpy).toHaveBeenCalledWith([{ kinds: [39000], "#d": ["chan"], limit: 500 }]);
    expect(qSpy).toHaveBeenCalledTimes(4);
  });

  it("shows a mention as it was last edited", async () => {
    const { client } = mentionsClient({
      messages: [tagged("m1")],
      edits: [ev({ id: "e1", kind: 40003, created_at: 20, content: "fixed", tags: [["e", "m1"]] })],
    });
    expect((await client.listMentions()).items[0].content).toBe("fixed");
  });

  const many = (count: number, fields: (i: number) => Partial<NostrEvent> = () => ({})) =>
    Array.from({ length: count }, (_, i) => tagged(`m${i}`, { created_at: 1000 - i, ...fields(i) }));

  it("stops at the latest 100, and says when there are older ones", async () => {
    const exactly = await mentionsClient({ messages: many(100) }).client.listMentions();
    expect([exactly.items.length, exactly.complete]).toEqual([100, true]);

    const more = await mentionsClient({ messages: many(101) }).client.listMentions();
    expect([more.items.length, more.items[99].id, more.complete]).toEqual([100, "m99", false]);
  });

  it("looks nothing up for the mentions it does not show", async () => {
    const { client, qSpy } = mentionsClient({ messages: many(3) });
    await client.listMentions(2);
    expect(qSpy).toHaveBeenCalledWith([{ kinds: [40003], "#e": ["m0", "m1"], limit: 500 }]);
  });

  it("leaves out my own messages, what agents say to each other, and what only credits me as a workflow's owner", async () => {
    const credit = ["buzz:workflow-owner", ownPubkey()];
    const { client } = mentionsClient({
      messages: [
        tagged("mine", { pubkey: ownPubkey() }),
        tagged("credit", {}, [credit]),
        tagged("workflow", {}, [credit, ["buzz:workflow-mention", ownPubkey()]]),
        tagged("untagged", { tags: [["h", "chan"]] }),
        tagged("between agents", {}, [["audience", "agents"]]),
      ],
    });
    expect((await client.listMentions()).items.map((m) => m.id)).toEqual(["workflow"]);
  });

  it("does not let messages that only credit me use up the 100, nor hide that there may be older ones", async () => {
    const messages = many(500, (i) =>
      i < 499
        ? {
            tags: [
              ["h", "chan"],
              ["p", ownPubkey()],
              ["buzz:workflow-owner", ownPubkey()],
            ],
          }
        : {},
    );
    const full = await mentionsClient({ messages }).client.listMentions();
    expect([full.items.map((m) => m.id), full.complete]).toEqual([["m499"], false]);

    const notFull = await mentionsClient({ messages: messages.slice(1) }).client.listMentions();
    expect([notFull.items.map((m) => m.id), notFull.complete]).toEqual([["m499"], true]);
  });

  it("lists a message the relay echoed twice once", async () => {
    const { client } = mentionsClient({ messages: [tagged("m1"), tagged("m1")] });
    expect((await client.listMentions()).items).toHaveLength(1);
  });

  it("names every kind of place a mention can be in", async () => {
    const inChannel = (id: string) =>
      tagged(id, {
        tags: [
          ["h", id],
          ["p", ownPubkey()],
        ],
      });
    const { client, qSpy } = mentionsClient({
      messages: [
        inChannel("archived"),
        inChannel("pair"),
        inChannel("group"),
        inChannel("unnamed"),
        inChannel("unknown"),
        tagged("nowhere", { tags: [["p", ownPubkey()]] }),
      ],
      channels: [
        channel("archived", [
          ["p", "cc".repeat(32)],
          ["name", "old-project"],
          ["archived", "true"],
        ]),
        dm("pair", [ADA]),
        dm("group", [ADA, BO]),
        channel("unnamed", []),
      ],
    });
    const places = Object.fromEntries((await client.listMentions()).items.map((m) => [m.id, m.place]));
    expect(places).toEqual({
      archived: "#old-project",
      pair: "Direct message",
      group: "DM with Ada, b0b0b0b0",
      unnamed: "#unnamed",
      unknown: "#unknown",
      nowhere: "",
    });
    expect(qSpy).toHaveBeenCalledWith([{ kinds: [0], authors: [ADA, BO] }]);
  });

  it("asks for no channels when no mention is in one, since an empty filter could mean all of them", async () => {
    const { client, qSpy } = mentionsClient({ messages: [tagged("nowhere", { tags: [["p", ownPubkey()]] })] });
    expect((await client.listMentions()).items.map((m) => m.place)).toEqual([""]);
    expect(qSpy.mock.calls.some(([[filter]]) => filter.kinds?.includes(39000))).toBe(false);
  });

  it("asks nothing more when nobody has mentioned me", async () => {
    const { client, qSpy } = mentionsClient({ messages: [] });
    expect(await client.listMentions()).toEqual({ items: [], complete: true });
    expect(qSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["names", 0],
    ["channels", 39000],
    ["edits", 40003],
  ])("fails rather than show a list that cannot be searched when the %s cannot be read", async (_what, kind) => {
    const { client } = mentionsClient({ messages: [tagged("m1")] }, kind);
    await expect(client.listMentions()).rejects.toThrow("Cannot reach relay");
  });
});

describe("BuzzClient.listRecentConversations", () => {
  const ADA = "ad".repeat(32);
  const BO = "b0".repeat(32);
  const me = ownPubkey();

  const said = (id: string, channel: string, created_at: number, fields: Partial<NostrEvent> = {}) =>
    ev({ id, pubkey: ADA, kind: 9, created_at, content: `text of ${id}`, tags: [["h", channel]], ...fields });

  function recentClient(held: { conversations: NostrEvent[]; messages: NostrEvent[]; edits?: NostrEvent[] }) {
    const client = new BuzzClient("https://relay.test", SK);
    const qSpy = vi.spyOn(client, "query").mockImplementation(async ([{ kinds = [], "#h": channels }]) => {
      if (kinds.includes(39000)) return held.conversations;
      if (kinds.includes(40003)) return held.edits ?? [];
      if (kinds.includes(0)) return [profileEvent(ADA, '{"name":"Ada"}'), profileEvent(BO, '{"name":"Bo"}')];
      if (channels) return held.messages.filter((event) => channels.includes(event.tags[0][1]));
      return [];
    });
    const messageQueries = () => qSpy.mock.calls.filter(([[filter]]) => filter["#h"]).map(([[filter]]) => filter);
    return { client, messageQueries };
  }

  it("lists conversations by their latest message, all from one query", async () => {
    const { client, messageQueries } = recentClient({
      conversations: [dmEvent("with-ada", [me, ADA]), dmEvent("with-bo", [me, BO])],
      messages: [said("a1", "with-ada", 10), said("b1", "with-bo", 30, { pubkey: BO }), said("a2", "with-ada", 20)],
    });
    const { items, complete } = await client.listRecentConversations(12);
    expect(items.map((item) => [item.name, item.lastMessage.id])).toEqual([
      ["Bo", "b1"],
      ["Ada", "a2"],
    ]);
    expect(items[0]).toEqual({
      channelId: "with-bo",
      participants: [BO],
      name: "Bo",
      lastMessage: {
        id: "b1",
        author: BO,
        authorName: "Bo",
        content: "text of b1",
        createdAt: 30,
        channelId: "with-bo",
        replyCount: 0,
      },
      lastMessageIsMine: false,
    });
    expect(complete).toBe(true);
    expect(messageQueries()).toEqual([{ kinds: [9, 40002], "#h": ["with-ada", "with-bo"], limit: 500 }]);
  });

  it("stops at the limit, and says when there are more", async () => {
    const ids = ["c1", "c2", "c3"];
    const { client } = recentClient({
      conversations: ids.map((id) => dmEvent(id, [me, ADA])),
      messages: ids.map((id, i) => said(`m${i}`, id, i)),
    });
    const two = await client.listRecentConversations(2);
    expect(two.items.map((item) => item.channelId)).toEqual(["c3", "c2"]);
    expect(two.complete).toBe(false);
    expect((await client.listRecentConversations(3)).complete).toBe(true);
  });

  it("leaves out a conversation nobody has written in", async () => {
    const { client } = recentClient({
      conversations: [dmEvent("silent", [me, BO]), dmEvent("with-ada", [me, ADA])],
      messages: [said("a1", "with-ada", 10)],
    });
    expect((await client.listRecentConversations(12)).items.map((item) => item.channelId)).toEqual(["with-ada"]);
  });

  it("marks a last message I wrote, and shows it as last edited", async () => {
    const { client } = recentClient({
      conversations: [dmEvent("with-ada", [me, ADA])],
      messages: [said("a1", "with-ada", 10, { pubkey: me })],
      edits: [ev({ id: "e1", kind: 40003, created_at: 20, content: "fixed", tags: [["e", "a1"]] })],
    });
    const [item] = (await client.listRecentConversations(12)).items;
    expect(item.lastMessageIsMine).toBe(true);
    expect(item.lastMessage.content).toBe("fixed");
  });

  it("asks for no more channels at once than the relay takes", async () => {
    const ids = Array.from({ length: 129 }, (_, i) => `c${i}`);
    const { client, messageQueries } = recentClient({
      conversations: ids.map((id) => dmEvent(id, [me, ADA])),
      messages: [said("first", "c0", 10), said("last", "c128", 20)],
    });
    expect((await client.listRecentConversations(12)).items.map((item) => item.channelId)).toEqual(["c128", "c0"]);
    expect(messageQueries().map((filter) => filter["#h"]?.length)).toEqual([128, 1]);
  });

  it("ignores messages from elsewhere that a relay sends anyway", async () => {
    const { client } = recentClient({ conversations: [dmEvent("with-ada", [me, ADA])], messages: [] });
    const answer = vi.mocked(client.query).getMockImplementation()!;
    vi.mocked(client.query).mockImplementation(async (filters) =>
      filters[0]["#h"]
        ? [said("other", "general", 30), said("lost", "", 20, { tags: [] }), said("a1", "with-ada", 10)]
        : answer(filters),
    );
    const { items } = await client.listRecentConversations(12);
    expect(items.map((item) => item.lastMessage.id)).toEqual(["a1"]);
  });

  it("says when it could not read every conversation", async () => {
    const { client } = recentClient({ conversations: [], messages: [] });
    vi.spyOn(client, "listDirectMessages").mockResolvedValue({ items: [], complete: false });
    expect((await client.listRecentConversations(12)).complete).toBe(false);
  });

  it("asks for no messages without conversations", async () => {
    const { client, messageQueries } = recentClient({ conversations: [], messages: [] });
    expect(await client.listRecentConversations(12)).toEqual({ items: [], complete: true });
    expect(messageQueries()).toEqual([]);
  });
});
