import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopManagedPolicy from "../app/DesktopManagedPolicy.ts";
import * as DesktopUpdatePolicy from "./DesktopUpdatePolicy.ts";

it.effect("disables fork updates even without a machine update restriction", () =>
  Effect.gen(function* () {
    const policy = yield* DesktopUpdatePolicy.DesktopUpdatePolicy;
    assert.equal(policy.mode, "off");
    assert.equal(policy.feedUrl, undefined);
    assert.isFalse(policy.allowNightly);
    assert.match(policy.message ?? "", /T3 Panels/);
  }).pipe(
    Effect.provide(DesktopUpdatePolicy.layer.pipe(Layer.provide(DesktopManagedPolicy.layerTest()))),
  ),
);
