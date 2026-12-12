import { describe, it, expect } from "vitest";
import { matchesMention } from "./mentions";
import type { Mention } from "./types";

const MENTION: Mention = {
  id: "m1",
  author: "ad".repeat(32),
  authorName: "José Álvares",
  content: "can you check the Budget\nbefore Friday?",
  createdAt: 1_700_000_000,
  channelId: "chan-1",
  replyCount: 0,
  place: "#Finance Team",
};

describe("matchesMention", () => {
  it.each([
    ["nothing typed", ""],
    ["only spaces", "   "],
    ["the sender", "josé"],
    ["the sender without accents", "jose alvares"],
    ["the sender with accents typed as separate marks", "josé"],
    ["the sender as Buzz writes a mention", "@José"],
    ["the sender's surname written as a mention", "@alvares"],
    ["the channel", "finance"],
    ["the channel as it is shown", "#finance"],
    ["a word of the message, whatever its capitals", "bUDGET"],
    ["part of a word", "udg"],
    ["words on different lines", "budget friday"],
    ["a person, a channel and a word, in any order", "friday  team   jose"],
  ])("finds it by %s", (_case, query) => {
    expect(matchesMention(MENTION, query)).toBe(true);
  });

  it.each([
    ["a word that is nowhere", "invoice"],
    ["one word of several that is nowhere", "jose invoice"],
    ["a word made up across two fields", "álvares#finance"],
    ["somebody else's name", "@budget"],
  ])("does not find it by %s", (_case, query) => {
    expect(matchesMention(MENTION, query)).toBe(false);
  });
});
