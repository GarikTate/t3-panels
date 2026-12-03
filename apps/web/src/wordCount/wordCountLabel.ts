const WORDS_PER_MINUTE = 250;

/** "1,240 words · ~5 min" for highlighted text; the time appears once it rounds to a minute. */
export function selectionWordCountLabel(text: string): string {
  const words = text.split(/\s+/).filter(Boolean).length;
  const count = `${words.toLocaleString("en-US")} ${words === 1 ? "word" : "words"}`;
  const minutes = Math.round(words / WORDS_PER_MINUTE);
  return minutes >= 1 ? `${count} · ~${minutes} min` : count;
}
