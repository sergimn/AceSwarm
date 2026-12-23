import type { Snapshot, StreamView } from "@aceswarm/shared/api-types";
import { api } from "./api.ts";
import { confirmButton, dialogShell, errorMessage, h, icon, toast } from "./dom.ts";
import { shownState, STATE_LABELS } from "./format.ts";
import type { Navigator } from "./navigation.ts";
import { groupStreams } from "./stream-order.ts";

const KIND_LABELS = { "content-id": " · content ID", infohash: " · infohash", unknown: "" } as const;

/**
 * How long a row's Restart, Disable and Enable ignore presses after Enable took the place of the
 * other two, or gave it back. The new button appears under the pointer and takes the focus, so the
 * second half of a double press would land on it and undo the first.
 */
const SWAP_SETTLE_MS = 500;

interface Row {
  element: HTMLElement;
  name: HTMLElement;
  identifier: HTMLElement;
  state: HTMLElement;
  /** Restart and Disable, and the one Enable button that takes their place while the stream is disabled. */
  pair: HTMLElement;
  restart: HTMLButtonElement;
  disable: HTMLButtonElement;
  enable: HTMLButtonElement;
  /** When the pair last changed between its two looks (see `SWAP_SETTLE_MS`). */
  swap: { at: number };
}

/**
 * Lists every stream with restart, enable/disable and remove actions. The disabled streams come
 * last, under a heading, as they are when the dialog opens: while it is open, a stream that is
 * disabled or enabled stays in its row, so that nothing moves under the pointer or the remote and
 * a press can be undone on the spot.
 */
export class ManageDialog {
  private readonly navigator: Navigator;
  private readonly onChange: () => void;
  private readonly dialog: HTMLDialogElement;
  private readonly enabled = h("ul", { className: "rows" });
  private readonly disabled = h("ul", { className: "rows" });
  /** The disabled streams and their heading. */
  private readonly disabledGroup: HTMLElement;
  private readonly empty: HTMLElement;
  private readonly rows = new Map<string, Row>();

  /** `onChange` hears that a stream was disabled or enabled from here. */
  constructor(navigator: Navigator, onChange: () => void) {
    this.navigator = navigator;
    this.onChange = onChange;
    const shell = dialogShell("Streams", () => {
      this.navigator.back();
    });
    this.dialog = shell.dialog;
    this.disabledGroup = h("section", {}, [h("h3", { className: "group-heading", text: "Disabled" }), this.disabled]);
    this.empty = h("p", { className: "muted", text: "No streams yet." });
    shell.body.append(this.enabled, this.disabledGroup, this.empty);
  }

  open(snapshot: Snapshot | undefined): void {
    if (snapshot !== undefined) {
      this.update(snapshot);
      this.arrange(snapshot);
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
    const seen = new Set<string>();
    for (const stream of snapshot.streams) {
      seen.add(stream.id);
      let row = this.rows.get(stream.id);
      if (row === undefined) {
        row = this.createRow(stream);
        this.rows.set(stream.id, row);
        (stream.enabled ? this.enabled : this.disabled).append(row.element);
      }
      this.renderRow(row, stream);
    }
    for (const [id, row] of this.rows) {
      if (!seen.has(id)) {
        row.element.remove();
        this.rows.delete(id);
      }
    }
    this.showGroups();
  }

  /** Puts every row in the group its stream is in by now. */
  private arrange(snapshot: Snapshot): void {
    const { enabled, disabled } = groupStreams(snapshot.streams);
    const rows = (streams: readonly StreamView[]): HTMLElement[] =>
      streams.flatMap((stream) => this.rows.get(stream.id)?.element ?? []);
    this.enabled.replaceChildren(...rows(enabled));
    this.disabled.replaceChildren(...rows(disabled));
    this.showGroups();
  }

  /** An empty group takes no room, and a heading with nothing under it says nothing. */
  private showGroups(): void {
    this.enabled.hidden = this.enabled.childElementCount === 0;
    this.disabledGroup.hidden = this.disabled.childElementCount === 0;
    this.empty.hidden = this.rows.size > 0;
  }

  private renderRow(row: Row, stream: StreamView): void {
    row.name.textContent = stream.name;
    const kept = stream.transportFileKeptAt === null ? "" : " · transport file kept";
    row.identifier.textContent = `${stream.aceId}${KIND_LABELS[stream.aceIdKind ?? "unknown"]}${kept}`;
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
    row.element.classList.toggle("disabled", !stream.enabled);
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
          this.onChange();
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
    const identifier = h("span", { className: "row-sub mono", text: stream.aceId });
    const element = h("li", { className: "row" }, [
      h("div", { className: "row-main" }, [name, identifier]),
      state,
      h("div", { className: "row-actions" }, [pair, remove]),
    ]);
    return { element, name, identifier, state, pair, restart, disable, enable, swap };
  }
}
