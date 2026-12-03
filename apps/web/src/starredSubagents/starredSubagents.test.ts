import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { makeThreadFixture } from "../test-fixtures";
import { groupStarredSubagents } from "./starredSubagents";

const environmentId = EnvironmentId.make("environment-star");
const PINNED_AT = "2026-11-14T00:00:00.000Z";
const keyOf = (thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId }) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
const subagentOf = (id: string, parentId: ThreadId, pinned = true) =>
  makeThreadFixture({
    id: ThreadId.make(id),
    environmentId,
    lineage: { rootThreadId: parentId, parentThreadId: parentId, relationshipToParent: "subagent" },
    pinnedAt: pinned ? PINNED_AT : null,
  });

describe("groupStarredSubagents", () => {
  const master = makeThreadFixture({ id: ThreadId.make("thread-master"), environmentId });
  const first = subagentOf("thread-first", master.id);
  const second = subagentOf("thread-second", master.id);

  it("groups pinned sub-agents under their master in list order", () => {
    const grouped = groupStarredSubagents([master, first, second]);
    expect([...grouped.keys()]).toEqual([keyOf(master)]);
    expect(grouped.get(keyOf(master))?.map((thread) => thread.id)).toEqual([first.id, second.id]);
  });

  it("nests a grandchild under the listed master", () => {
    // The unpinned middle child has no row, so the grandchild goes under the master.
    const middle = subagentOf("thread-middle", master.id, false);
    const nested = subagentOf("thread-nested", middle.id);
    const grouped = groupStarredSubagents([master, middle, nested]);
    expect(grouped.get(keyOf(master))?.map((thread) => thread.id)).toEqual([nested.id]);
  });

  it("ignores unpinned, non-subagent and orphaned threads", () => {
    const fork = makeThreadFixture({
      id: ThreadId.make("thread-fork"),
      environmentId,
      lineage: { rootThreadId: master.id, parentThreadId: master.id, relationshipToParent: "fork" },
      pinnedAt: PINNED_AT,
    });
    const orphan = subagentOf("thread-orphan", ThreadId.make("thread-missing"));
    const unpinned = subagentOf("thread-unpinned", master.id, false);
    const pinnedMaster = { ...master, pinnedAt: PINNED_AT };
    const grouped = groupStarredSubagents([pinnedMaster, unpinned, fork, orphan]);
    expect(grouped.size).toBe(0);
  });
});
