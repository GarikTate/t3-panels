import "../index.css";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { RightPanelSheet } from "./RightPanelSheet";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "./ui/menu";
import { SheetTitle } from "./ui/sheet";

function ContainedSheet() {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(true);
  return (
    <>
      <div
        ref={setContainer}
        data-testid="owner"
        style={{ position: "relative", width: 700, height: 500 }}
      >
        {container && (
          <RightPanelSheet
            container={container}
            animationDurationMs={0}
            open={open}
            onClose={() => setOpen(false)}
          >
            <SheetTitle>Panel surface</SheetTitle>
            <input aria-label="Inside surface" />
          </RightPanelSheet>
        )}
      </div>
      <input aria-label="Other panel composer" />
    </>
  );
}

it("dismisses a contained sheet by clicking its own backdrop", async () => {
  await using screen = await render(<ContainedSheet />);
  await expect.element(page.getByRole("dialog")).toBeVisible();
  const sheet = page.getByRole("dialog").element();
  const viewport = screen.container.querySelector<HTMLElement>('[data-slot="sheet-viewport"]')!;
  await userEvent.click(viewport, { position: { x: 10, y: 250 } });
  await expect.element(sheet).not.toBeVisible();
});

it("keeps a contained sheet open when another panel receives a click or Escape", async () => {
  await using screen = await render(<ContainedSheet />);
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await screen.getByRole("textbox", { name: "Other panel composer" }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog")).toBeVisible();
});

it("dismisses a contained sheet with Escape inside its own surface", async () => {
  await using screen = await render(<ContainedSheet />);
  await expect.element(page.getByRole("dialog")).toBeVisible();
  const sheet = page.getByRole("dialog").element();
  await screen.getByRole("textbox", { name: "Inside surface" }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(sheet).not.toBeVisible();
});

it("names the open right-panel dialog", async () => {
  await using _screen = await render(
    <RightPanelSheet open animationDurationMs={0} onClose={() => {}}>
      <div>Panel content</div>
    </RightPanelSheet>,
  );
  const dialog = page.getByRole("dialog");
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog).not.toHaveAccessibleName("");
});

it("stays open when a held Esc repeats after closing a nested menu", async () => {
  const onClose = vi.fn();
  await using _screen = await render(
    <RightPanelSheet open animationDurationMs={0} onClose={onClose}>
      <Menu>
        <MenuTrigger>Add panel surface</MenuTrigger>
        <MenuPopup>
          <MenuItem>Terminal</MenuItem>
        </MenuPopup>
      </Menu>
    </RightPanelSheet>,
  );
  const trigger = page.getByRole("button", { name: "Add panel surface" });
  await expect.element(trigger).toBeVisible();

  (trigger.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("menu")).toBeVisible();

  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
  expect(onClose).not.toHaveBeenCalled();

  await act(() =>
    trigger.element().dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        repeat: true,
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
  expect(onClose).not.toHaveBeenCalled();

  await userEvent.keyboard("{Escape}");
  expect(onClose).toHaveBeenCalledTimes(1);
});
