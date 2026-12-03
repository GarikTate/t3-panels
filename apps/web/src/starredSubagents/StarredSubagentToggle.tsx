import { ChevronDownIcon, StarIcon } from "lucide-react";
import { cn } from "../lib/utils";
import { setStarredMasterCollapsed } from "./starredSubagents";

/** Sits under a master row and shows or hides that master's starred sub-agents. */
export function StarredSubagentToggle(props: {
  readonly masterKey: string;
  readonly count: number;
  readonly collapsed: boolean;
}) {
  return (
    <li className="list-none" data-testid="starred-subagent-toggle">
      <button
        type="button"
        aria-expanded={!props.collapsed}
        aria-label={props.collapsed ? "Show starred sub-agents" : "Hide starred sub-agents"}
        onClick={() => setStarredMasterCollapsed(props.masterKey, !props.collapsed)}
        className="flex h-6 w-full cursor-pointer items-center gap-1.5 rounded-(--control-radius) ps-9 pe-(--sidebar-row-content-inset) text-left text-xs text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <StarIcon aria-hidden className="size-3 shrink-0" />
        <span className="min-w-0 flex-1 truncate">
          {props.count === 1 ? "1 starred sub-agent" : `${props.count} starred sub-agents`}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3 shrink-0 transition-transform", props.collapsed && "-rotate-90")}
        />
      </button>
    </li>
  );
}
