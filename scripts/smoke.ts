import { BuzzClient } from "../src/lib/buzz-client";
import { getPublicKeyHex, parseSecretKey } from "../src/lib/nostr";
import { errorMessage } from "../src/lib/errors";
import { searchPeople } from "../src/lib/directory";

const envRelayUrl = process.env.BUZZ_RELAY_URL;
const envPrivateKey = process.env.BUZZ_PRIVATE_KEY;

if (!envRelayUrl || !envPrivateKey) {
  process.stderr.write(
    "Smoke test requires BUZZ_RELAY_URL and BUZZ_PRIVATE_KEY environment variables.\n" +
      "Example: BUZZ_RELAY_URL=https://relay.example.com BUZZ_PRIVATE_KEY=nsec1... npm run smoke\n",
  );
  process.exit(1);
}

const relayUrl: string = envRelayUrl;
const privateKey: string = envPrivateKey;

async function main() {
  try {
    const secretKey = parseSecretKey(privateKey);
    const client = new BuzzClient(relayUrl, secretKey);

    console.log("Listing channels...");
    const { items: channels, complete: channelsComplete } = await client.listChannels();
    console.log(`Found ${channels.length} channel(s)${channelsComplete ? "" : " (list may be incomplete)"}`);

    if (channels.length === 0) {
      console.log("No channels available; skipping send/read test (auth verified)");
    } else {
      const channelId = channels[0].id;
      console.log(`Sending message to channel: ${channelId}`);

      const marker = `smoke-test-${new Date().toISOString()}`;
      await client.sendMessage(channelId, marker);
      console.log(`Message sent with marker: ${marker}`);

      console.log("Reading messages back...");
      const { messages } = await client.getMessages(channelId, 50);
      const marked = messages.find((msg) => msg.content === marker);

      if (marked) {
        console.log("Reacting to the test message (kind 7)...");
        await client.react(marked.id, channelId, "+");
        console.log("Reaction accepted.");
        console.log("PASS: Marker message found in channel");
      } else {
        console.log("FAIL: Marker message not found in channel");
        process.exit(1);
      }
    }

    console.log("Listing the latest direct messages...");
    const recent = await client.listRecentConversations(12);
    const times = recent.items.map((item) => item.lastMessage.createdAt);
    if (times.some((time, i) => i > 0 && time > times[i - 1])) {
      console.log("FAIL: The latest conversations are out of order");
      process.exit(1);
    }
    console.log(`PASS: ${recent.items.length} conversation(s), by their latest message`);

    // Read-only: it counts from the read positions Buzz stored, and writes none.
    console.log("Counting unread messages...");
    const unread = await client.listUnread();
    const unreadMessages = unread.items.reduce((total, item) => total + item.count, 0);
    console.log(
      `PASS: ${unreadMessages} unread message(s) in ${unread.items.length} channel(s) and conversation(s)` +
        `${unread.complete ? "" : " (may be incomplete)"}${unread.readStateComplete ? "" : " (may be too high)"}`,
    );

    // Read-only, all three. An older relay falls back, which is worth knowing here.
    console.log("Listing mentions...");
    const mentions = await client.listMentions();
    console.log(`PASS: ${mentions.items.length} mention(s)${mentions.complete ? "" : " (there are older ones)"}`);

    // Our own name is the one name that has to be there: the relay does not
    // leave out whoever is searching, and puts an exact match first.
    console.log("Searching people by name...");
    const me = getPublicKeyHex(secretKey);
    const myName = (await client.lookupProfiles([me])).get(me);
    if (myName === undefined) {
      console.log("Skipping the people check: your Buzz profile has no name to search for");
    } else {
      const byName = await client.searchProfiles(myName, 20);
      const people = await searchPeople(client, myName);
      if (!people.some((person) => person.pubkey === me)) {
        console.log(`FAIL: Searching for your own name, "${myName}", found ${people.length} person(s) but not you`);
        process.exit(1);
      }
      console.log(
        `PASS: Searching for your own name, "${myName}", found you` +
          `${byName ? "" : " (this relay has no name search; used NIP-50)"}`,
      );
    }

    if (channels.length > 0) {
      console.log("Reading reply counts...");
      const { messages: conversations } = await client.getMessages(channels[0].id);
      const replies = conversations.reduce((total, message) => total + message.replyCount, 0);
      console.log(`PASS: ${conversations.length} conversation(s) with ${replies} replies in total`);

      console.log("Reading the same conversations a page at a time...");
      const first = await client.getMessages(channels[0].id, 1);
      if (first.older) {
        const second = await client.getMessages(channels[0].id, 1, first.older);
        const paged = [...first.messages, ...second.messages].map((message) => message.id);
        const expected = conversations.slice(0, 2).map((message) => message.id);
        if (paged.join() !== expected.join()) {
          console.log(`FAIL: Two pages of one gave ${paged.join()} instead of ${expected.join()}`);
          process.exit(1);
        }
        console.log("PASS: The second page goes on where the first one ends");
      } else {
        console.log("Skipping the paging check: one conversation only, or a relay without pages");
      }
    }

    console.log("Setting status with text, an emoji and an end...");
    const statusMarker = `smoke-test-status-${new Date().toISOString()}`;
    const statusEmoji = "\u{1F41D}";
    const statusEnd = Math.floor(Date.now() / 1000) + 3600;
    await client.setStatus(statusMarker, statusEmoji, statusEnd);
    console.log("Status set.");

    console.log("Reading status back...");
    const status = await client.getStatus();
    if (status && status.text === statusMarker && status.emoji === statusEmoji && status.expiresAt === statusEnd) {
      console.log(
        "PASS: Status text, end and emoji round-tripped, the emoji in its own field and not embedded in the text",
      );
    } else {
      console.log(`FAIL: Status round-trip mismatch (got ${JSON.stringify(status)})`);
      process.exit(1);
    }

    console.log("Clearing status...");
    await client.clearStatus();
    const cleared = await client.getStatus();
    if (cleared === null) {
      console.log("PASS: Status cleared");
    } else {
      console.log(`FAIL: Status was not cleared (got ${JSON.stringify(cleared)})`);
      process.exit(1);
    }

    // Optional: set BUZZ_SMOKE_DM_PUBKEY to a 64-char hex pubkey to exercise the
    // DM path. This publishes a real kind:41010 event that opens a real
    // conversation with that pubkey, which the other person will see appear, so
    // it is opt-in rather than automatic. Use somebody else's pubkey, or one
    // belonging to an agent you own: a conversation needs somebody besides you,
    // and the relay refuses one without.
    const dmPubkey = process.env.BUZZ_SMOKE_DM_PUBKEY;
    if (dmPubkey) {
      console.log(`Opening a DM with ${dmPubkey}...`);
      const channelId = await client.openDirectMessage(dmPubkey);
      if (!channelId) {
        console.log("FAIL: openDirectMessage returned an empty channel id");
        process.exit(1);
      }
      console.log(`Opened DM channel: ${channelId}`);

      const again = await client.openDirectMessage(dmPubkey);
      if (again !== channelId) {
        console.log(`FAIL: opening the same DM twice gave different ids: ${channelId} then ${again}`);
        process.exit(1);
      }
      console.log("PASS: opening the same DM twice is idempotent");

      const { items: conversations, complete: conversationsComplete } = await client.listDirectMessages();
      if (!conversations.some((c) => c.channelId === channelId)) {
        console.log(`FAIL: listDirectMessages did not include the just-opened ${channelId}`);
        process.exit(1);
      }
      console.log(
        `PASS: listDirectMessages includes it, ${conversations.length} conversation(s) total${conversationsComplete ? "" : " (list may be incomplete)"}`,
      );
    } else {
      console.log("Skipping the DM check: set BUZZ_SMOKE_DM_PUBKEY to run it");
    }

    process.exit(0);
  } catch (e) {
    process.stderr.write(`Error: ${errorMessage(e)}\n`);
    process.exit(1);
  }
}

main();
