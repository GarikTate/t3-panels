import "../index.css";
import { EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { AppRouteModal, AppRouteModalClose } from "../components/AppRouteModal";
import { ScheduledTaskEditorForm } from "../components/settings/ScheduledTasksSettings";
import { SettingsScopeProvider } from "../components/settings/SettingsScopeContext";
import { createFormBridge, useBridged, type FormBridge } from "./editorSeam";
import { forkEditorSeam } from "./scheduledModes";

const TASK_PATH = "/scheduled/environment-spike/task-1";

/** The task page as W5 will mount it: the stock form inline, Save and the leave guard on the page. */
function InlineTaskPage({ bridge }: { bridge: FormBridge }) {
  const [saving, setSaving] = useState(false);
  const form = useBridged(bridge);
  const dirty = (form?.draft.prompt ?? "") !== "";
  return (
    <AppRouteModal label="Scheduled task" beforeClose={() => !dirty}>
      <AppRouteModalClose />
      <SettingsScopeProvider search={{}} onChange={() => {}}>
        <ScheduledTaskEditorForm
          initialEnvironmentId={EnvironmentId.make("environment-spike")}
          task={null}
          saving={saving}
          onSavingChange={setSaving}
          onClose={() => {}}
          seam={{
            ...forkEditorSeam({ current: null, presentation: "inline" }),
            formBridge: bridge,
          }}
        />
      </SettingsScopeProvider>
      <output data-testid="bridged-prompt">{form?.draft.prompt}</output>
    </AppRouteModal>
  );
}

function modalPopup() {
  return document.querySelector<HTMLElement>("[data-app-modal]")!;
}

/** Closing starts synchronously in the dismissing event, so a refused close shows no closing state. */
function expectStillOpen(field: Element, pathname: () => string) {
  expect(modalPopup()).not.toHaveAttribute("data-ending-style");
  expect(modalPopup()).not.toHaveAttribute("data-closed");
  expect(page.getByLabelText("Prompt").element()).toBe(field);
  expect(field).toHaveValue("abc");
  expect(pathname()).toBe(TASK_PATH);
}

it("a dirty inline form survives Esc, the close button and a backdrop press when beforeClose refuses", async () => {
  await page.viewport(1400, 1000);
  const bridge = createFormBridge();
  await using screen = await render(<InlineTaskPage bridge={bridge} />, { router: TASK_PATH });
  const pathname = () => screen.router!.state.location.pathname;
  // The stock header and footer stay out of an inline form.
  expect(page.getByRole("heading", { name: "New task" }).elements()).toHaveLength(0);
  expect(page.getByRole("button", { name: "Cancel" }).elements()).toHaveLength(0);
  const prompt = page.getByLabelText("Prompt");
  await userEvent.type(prompt, "abc");
  await expect.element(page.getByTestId("bridged-prompt")).toHaveTextContent("abc");
  const field = prompt.element();

  await userEvent.keyboard("{Escape}");
  expectStillOpen(field, pathname);

  await page.getByRole("button", { name: "Close", exact: true }).click();
  expectStillOpen(field, pathname);

  const viewport = modalPopup().parentElement!;
  await userEvent.click(viewport, { position: { x: 10, y: 10 } });
  expectStillOpen(field, pathname);

  // Clean again, so beforeClose allows it: Esc closes and navigates back.
  await userEvent.clear(prompt);
  await expect.element(page.getByTestId("bridged-prompt")).toHaveTextContent("");
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(pathname()).toBe("/"));
});

it("Settings without beforeClose still closes on Escape", async () => {
  await using screen = await render(
    <AppRouteModal label="Settings">
      <input aria-label="Search settings" />
    </AppRouteModal>,
    { router: "/settings/general" },
  );
  await page.getByRole("textbox", { name: "Search settings" }).click();
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(screen.router!.state.location.pathname).toBe("/"));
});

it("reports the user's enabled flip, not one the page applies itself or a remount", async () => {
  const bridge = createFormBridge();
  const flips = vi.fn();
  await using screen = await render(<InlineTaskPage bridge={bridge} />, { router: TASK_PATH });
  using _listener = { [Symbol.dispose]: bridge.onEnabledFlip(flips) };
  const enabled = page.getByRole("switch", { name: "Enabled" });
  await expect.element(enabled).toBeChecked();

  await enabled.click();
  await expect.element(enabled).not.toBeChecked();
  expect(flips.mock.calls).toEqual([[false]]);

  // An agent's change copied in by the page: the switch moves, nothing is reported.
  bridge.setDraftSilently((draft) => ({ ...draft, enabled: true }));
  await expect.element(enabled).toBeChecked();
  expect(flips.mock.calls).toEqual([[false]]);
  await enabled.click();
  await expect.element(enabled).not.toBeChecked();
  expect(flips.mock.calls).toEqual([[false], [false]]);

  // A remount from the live task starts a new baseline: its enabled draft is not a flip.
  await screen.unmount();
  // With no form mounted there is nothing to save, and saying so beats a silent no-op.
  expect(() => bridge.submit()).toThrow("No form mounted");
  await using _again = await render(<InlineTaskPage bridge={bridge} />, { router: TASK_PATH });
  await expect.element(page.getByRole("switch", { name: "Enabled" })).toBeChecked();
  expect(flips.mock.calls).toEqual([[false], [false]]);
});
