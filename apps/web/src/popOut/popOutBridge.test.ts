import { expect, it } from "vite-plus/test";

import { popOutErrorMessage, readPopOutFilePath } from "./popOutBridge";

it.each([
  {
    error: new Error(
      "Error invoking remote method 'desktop:pop-out-open': PopOutNotLocalError: Only local chats.",
    ),
    expected: "Only local chats.",
  },
  {
    error: new Error("Error invoking remote method 'desktop:pop-out-open': Error: Load failed"),
    expected: "Load failed",
  },
  { error: new Error("Plain failure"), expected: "Plain failure" },
  { error: "a thrown string", expected: "a thrown string" },
])("popOutErrorMessage($error) is $expected", ({ error, expected }) => {
  expect(popOutErrorMessage(error)).toBe(expected);
});

it.each([
  { search: "?file=docs%2FRead%20me.md", expected: "docs/Read me.md" },
  { search: "?file=%2Fworkspace%2Fnotes.md&other=1", expected: "/workspace/notes.md" },
  { search: "?file=", expected: null },
  { search: "", expected: null },
])("readPopOutFilePath($search) is $expected", ({ search, expected }) => {
  expect(readPopOutFilePath(search)).toBe(expected);
});
