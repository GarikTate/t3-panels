import { describe, expect, it } from "vite-plus/test";

import { selectionWordCountLabel } from "./wordCountLabel";

describe("selectionWordCountLabel", () => {
  it.each([
    { row: "one word", text: "Hello", label: "1 word" },
    {
      row: "whitespace and line breaks between words",
      text: "  one\ntwo\t three  ",
      label: "3 words",
    },
    { row: "under a minute shows no time", text: "word ".repeat(124), label: "124 words" },
    {
      row: "a minute or more shows the time",
      text: "word ".repeat(1240),
      label: "1,240 words · ~5 min",
    },
    { row: "only whitespace", text: " \n ", label: "0 words" },
  ])("$row", ({ text, label }) => {
    expect(selectionWordCountLabel(text)).toBe(label);
  });
});
