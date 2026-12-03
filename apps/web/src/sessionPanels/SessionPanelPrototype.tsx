import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useRef, useState } from "react";
import { LinkPullRequestDialogHost } from "../components/pullRequest/LinkPullRequestDialog";
import { PanelRenderer } from "./PanelRenderer";
import { useResizeDrag } from "../hooks/useResizeDrag";

/** Stage 0 harness only: three existing conversations, two groups, no persistence or runtimes. */
export function SessionPanelPrototype({
  threads,
}: {
  readonly threads: readonly [ScopedThreadRef, ScopedThreadRef, ScopedThreadRef];
}) {
  const [groups, setGroups] = useState([0, 1, 0]);
  const [selected, setSelected] = useState([0, 1]);
  const [order, setOrder] = useState([0, 1]);
  const [focused, setFocused] = useState(0);
  const [leftWidth, setLeftWidth] = useState(50);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const {
    ref: resizeRef,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onLostPointerCapture,
  } = useResizeDrag<HTMLDivElement>(() => {
    const width = containerRef.current?.clientWidth;
    if (!width) return null;
    return {
      width: (width * leftWidth) / 100,
      edge: "right",
      bounds: { min: width * 0.25, max: width * 0.75 },
      resize: (value) => {
        setLeftWidth((value / width) * 100);
        return value;
      },
      finish: () => {},
    };
  });
  return (
    <div
      ref={containerRef}
      style={{ position: "relative", height: "100vh", width: "100%", minWidth: 0 }}
    >
      {/* Every renderer stays a sibling with the same key. Group moves change only geometry. */}
      {threads.map((thread, index) => {
        const group = groups[index]!;
        const left = order[0] === group;
        const visible = selected[group] === index;
        return (
          <section
            key={scopedThreadKey(thread)}
            data-testid={`panel-${index}`}
            data-session-panel-key={scopedThreadKey(thread)}
            data-session-panel-focused={focused === index ? "true" : "false"}
            hidden={!visible}
            inert={!visible}
            onPointerDownCapture={() => setFocused(index)}
            onFocusCapture={() => setFocused(index)}
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              left: left ? 0 : `${leftWidth}%`,
              width: `${left ? leftWidth : 100 - leftWidth}%`,
              display: visible ? "flex" : "none",
              flexDirection: "column",
              minWidth: 0,
            }}
          >
            <div style={{ display: "flex", flexShrink: 0 }}>
              {threads.map((tab, tabIndex) =>
                groups[tabIndex] === group ? (
                  <button
                    key={scopedThreadKey(tab)}
                    onClick={() => {
                      setSelected(selected.map((value, i) => (i === group ? tabIndex : value)));
                      setFocused(tabIndex);
                    }}
                  >
                    Show tab {tabIndex + 1}
                  </button>
                ) : null,
              )}
              <button onClick={() => setOrder([order[1]!, order[0]!])}>Swap groups</button>
              <button
                onClick={() => {
                  const destination = 1 - group;
                  const remaining = groups.findIndex((next, i) => next === group && i !== index);
                  if (remaining < 0) return;
                  setGroups(groups.map((value, i) => (i === index ? destination : value)));
                  setSelected(selected.map((value, i) => (i === group ? remaining : index)));
                  setFocused(index);
                }}
              >
                Move tab to other group
              </button>
            </div>
            <PanelRenderer
              thread={thread}
              prototype
              focused={visible && focused === index}
              visible={visible}
            />
          </section>
        );
      })}
      <div
        ref={resizeRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onLostPointerCapture={onLostPointerCapture}
        role="separator"
        aria-label="Resize session panels"
        aria-orientation="vertical"
        style={{
          position: "absolute",
          top: 0,
          bottom: 0,
          left: `calc(${leftWidth}% - 3px)`,
          width: 6,
          cursor: "col-resize",
          background: "var(--border)",
          zIndex: 10,
        }}
      />
      <LinkPullRequestDialogHost />
    </div>
  );
}
