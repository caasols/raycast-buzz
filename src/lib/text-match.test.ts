import { describe, it, expect } from "vitest";
import { containsWords, matchingByName } from "./text-match";

describe("containsWords", () => {
  it.each([
    ["nothing typed", ""],
    ["only spaces", "   "],
    ["a word, whatever its capitals", "PAULINO"],
    ["part of a word", "aulin"],
    ["words in another order", "page roger"],
    ["a word without its accent", "joao"],
    ["a word with its accent", "joão"],
  ])("finds the text by %s", (_case, query) => {
    expect(containsWords("roger-paulino-page João", query)).toBe(true);
  });

  it.each([
    ["a word that is not there", "hari"],
    ["letters that are there but apart", "rgp"],
    ["one word of several that is not there", "roger hari"],
  ])("does not find the text by %s", (_case, query) => {
    expect(containsWords("roger-paulino-page João", query)).toBe(false);
  });
});

describe("matchingByName", () => {
  const items = ["devops", "general", "ops", "Ops Lisbon"].map((label) => ({ label }));
  const matching = (query: string) => matchingByName(items, (item) => item.label, query).map((item) => item.label);

  it("keeps everything in order when nothing is typed", () => {
    expect(matching("")).toEqual(["devops", "general", "ops", "Ops Lisbon"]);
    expect(matching("  ")).toEqual(["devops", "general", "ops", "Ops Lisbon"]);
  });

  it("puts names that start with the query first, since Enter picks the first row", () => {
    expect(matching("ops")).toEqual(["ops", "Ops Lisbon", "devops"]);
  });

  it("ignores spaces around the query when looking at how a name starts", () => {
    expect(matching(" ops ")).toEqual(["ops", "Ops Lisbon", "devops"]);
  });

  it("is empty when no name matches", () => {
    expect(matching("hari")).toEqual([]);
  });
});
