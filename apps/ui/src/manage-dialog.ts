import type { Snapshot, StreamView } from "@aceswarm/shared/api-types";
import { api } from "./api.ts";
import { confirmButton, dialogShell, errorMessage, h, icon, toast } from "./dom.ts";
import { shownState, STATE_LABELS } from "./format.ts";
import type { Navigator } from "./navigation.ts";

/** The line under a stream's name: its whole infohash, or why it has none yet. */
function infohashLine(stream: StreamView): string {
  if (stream.infohash === null) {
    return `${stream.id}… · ${stream.message ?? "its infohash is still to be looked up"}`;
  }
  return `${stream.infohash}${stream.transportFileKeptAt === null ? "" : " · transport file kept"}`;
}

/**
 * How long a row's Restart, Disable and Enable ignore presses after Enable took the place of the
 * other two, or gave it back. The new button appears under the pointer and takes the focus, so the
 * second half of a double press would land on it and undo the first.
 */
const SWAP_SETTLE_MS = 500;

interface Row {
  element: HTMLElement;
  name: HTMLElement;
  infohash: HTMLElement;
  state: HTMLElement;
  /** Restart and Disable, and the one Enable button that takes their place while the stream is disabled. */
  pair: HTMLElement;
  restart: HTMLButtonElement;
  disable: HTMLButtonElement;
  enable: HTMLButtonElement;
  /** When the pair last changed between its two looks (see `SWAP_SETTLE_MS`). */
  swap: { at: number };
}

/** Lists every stream with restart, enable/disable and remove actions. */
export class ManageDialog {
  private readonly navigator: Navigator;
  private readonly dialog: HTMLDialogElement;
  private readonly list: HTMLElement;
  private readonly empty: HTMLElement;
  private readonly rows = new Map<string, Row>();

  constructor(navigator: Navigator) {
    this.navigator = navigator;
    const shell = dialogShell("Streams", () => {
      this.navigator.back();
    });
    this.dialog = shell.dialog;
    this.list = h("ul", { className: "rows" });
    this.empty = h("p", { className: "muted", text: "No streams yet." });
    shell.body.append(this.list, this.empty);
  }

  open(snapshot: Snapshot | undefined): void {
    if (snapshot !== undefined) {
      this.update(snapshot);
    }
    // Open the layer first: it remembers the focused element, and showModal() moves focus.
    this.navigator.open({
      root: this.dialog,
      close: () => {
        this.dialog.close();
      },
    });
    this.dialog.showModal();
    this.navigator.focusFirst(this.dialog);
  }

  update(snapshot: Snapshot): void {
    // First the rows of the streams that are gone, so that the others stay in place. One that got its
    // infohash has another ID, and a new row where its old one was.
    const ids = new Set(snapshot.streams.map((stream) => stream.id));
    let focused: Row | undefined;
    for (const row of this.rows.values()) {
      if (row.element.contains(document.activeElement)) {
        focused = row;
      }
    }
    const place = focused === undefined ? -1 : [...this.list.children].indexOf(focused.element);
    for (const [id, row] of this.rows) {
      if (!ids.has(id)) {
        row.element.remove();
        this.rows.delete(id);
      }
    }
    for (const [index, stream] of snapshot.streams.entries()) {
      let row = this.rows.get(stream.id);
      if (row === undefined) {
        row = this.createRow(stream);
        this.rows.set(stream.id, row);
      }
      if (this.list.children[index] !== row.element) {
        this.list.insertBefore(row.element, this.list.children[index] ?? null);
      }
      this.renderRow(row, stream);
    }
    if (focused?.element.isConnected === false) {
      // The focus was in a row that went: on to the first button of the one in its place.
      const next = this.list.children[Math.min(place, this.list.children.length - 1)];
      this.navigator.focusFirst(next instanceof HTMLElement ? next : this.dialog);
    }
    this.empty.hidden = this.rows.size > 0;
  }

  private renderRow(row: Row, stream: StreamView): void {
    row.name.textContent = stream.name;
    row.infohash.textContent = infohashLine(stream);
    const state = shownState(stream);
    row.state.textContent = STATE_LABELS[state];
    row.state.className = `badge state-${state}`;
    // A disabled stream has nothing to restart, and enabling it starts it afresh: one Enable
    // button takes the place of Restart and Disable, so every button a remote lands on does
    // something. Focus follows to the button that is there now.
    const focused = document.activeElement;
    if (row.enable.hidden !== stream.enabled) {
      row.swap.at = performance.now();
    }
    row.pair.classList.toggle("single", !stream.enabled);
    row.enable.hidden = stream.enabled;
    if (!stream.enabled && (focused === row.restart || focused === row.disable)) {
      row.enable.focus();
    } else if (stream.enabled && focused === row.enable) {
      row.disable.focus();
    }
  }

  private createRow(stream: StreamView): Row {
    const name = h("span", { className: "row-title" });
    const state = h("span", { className: "badge" });
    const swap = { at: -Infinity };
    const settled = (): boolean => performance.now() - swap.at >= SWAP_SETTLE_MS;
    const restart = h("button", { className: "button", attrs: { type: "button" } }, [icon("refresh"), "Restart"]);
    restart.addEventListener("click", () => {
      if (!settled()) {
        return;
      }
      api
        .restartStream(stream.id)
        .then(() => {
          toast("Restarting the stream");
        })
        .catch((error: unknown) => {
          toast(errorMessage(error), "error");
        });
    });
    const setEnabled = (enabled: boolean): void => {
      if (!settled()) {
        return;
      }
      api
        .updateStream(stream.id, { enabled })
        .then((updated) => {
          // Without waiting for the next snapshot: the row shows what the press did.
          const row = this.rows.get(stream.id);
          if (row !== undefined) {
            this.renderRow(row, updated);
          }
        })
        .catch((error: unknown) => {
          toast(errorMessage(error), "error");
        });
    };
    const disable = h("button", { className: "button", text: "Disable", attrs: { type: "button" } });
    disable.addEventListener("click", () => {
      setEnabled(false);
    });
    const enable = h("button", { className: "button", text: "Enable", attrs: { type: "button" } });
    enable.hidden = stream.enabled;
    enable.addEventListener("click", () => {
      setEnabled(true);
    });
    // Restart and Disable stay in the layout while Enable lies over them, so it is exactly as wide
    // as the two together and Remove stays where it is (see `.row-pair` in the styles).
    const pair = h("div", { className: "row-pair" }, [
      h("div", { className: "row-pair-buttons" }, [restart, disable]),
      enable,
    ]);
    const remove = confirmButton("Remove", "Press again to remove", async () => {
      await api.removeStream(stream.id);
      toast("Stream removed");
    });
    const infohash = h("span", { className: "row-sub mono" });
    const element = h("li", { className: "row" }, [
      h("div", { className: "row-main" }, [name, infohash]),
      state,
      h("div", { className: "row-actions" }, [pair, remove]),
    ]);
    return { element, name, infohash, state, pair, restart, disable, enable, swap };
  }
}
