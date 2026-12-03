import { selectionWordCountLabel } from "./wordCountLabel";

/** T3 Panels: the highlighted text's word count, shown inside upstream's Cite selection bubble. */
export function SelectionWordCount({ text }: { text: string }) {
  return (
    <span className="border-r border-current/20 pr-2 tabular-nums opacity-80">
      {selectionWordCountLabel(text)}
    </span>
  );
}
