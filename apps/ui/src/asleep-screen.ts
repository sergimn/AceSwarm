import "./asleep-screen.css";
import type { Snapshot } from "@aceswarm/shared/api-types";
import { api } from "./api.ts";
import { errorMessage, h } from "./dom.ts";
import { isBackKey, keyDirection } from "./spatial.ts";

/** What the screen says about the wait, as the owner asked for it. */
export const WAKE_UP_WAIT = "After waking up, Ace Swarm may take 2–3 minutes to show images.";

const SVG = "http://www.w3.org/2000/svg";

/** An SVG element with its attributes. */
function svg(tag: string, attrs: Record<string, string>, children: Element[] = []): SVGElement {
  const element = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attrs)) {
    element.setAttribute(name, value);
  }
  element.append(...children);
  return element;
}

/**
 * Someone asleep in a bed, under a night sky: the blanket rises and falls with their breath, and
 * Zs drift up from their pillow. Only shapes, so it scales to any window; the styles animate it,
 * and keep it still for those who ask for less motion.
 */
function sleeperArt(): SVGElement {
  const stars = [
    [34, 26, 1.6],
    [78, 14, 1.2],
    [132, 30, 1.8],
    [196, 12, 1.3],
    [292, 54, 1.5],
    [18, 70, 1.1],
  ].map(([cx, cy, r], index) =>
    svg("circle", {
      class: "star",
      cx: String(cx),
      cy: String(cy),
      r: String(r),
      style: `animation-delay: ${String(index * 0.7)}s`,
    }),
  );
  const zs = [0, 1, 2].map((index) =>
    svg("text", { class: "z", x: "112", y: "86", style: `animation-delay: ${String(index * 1.4)}s` }, []),
  );
  for (const z of zs) {
    z.textContent = "Z";
  }
  return svg("svg", { class: "asleep-art", viewBox: "0 0 320 200", "aria-hidden": "true", focusable: "false" }, [
    ...stars,
    // A crescent moon: a disc, less the part another disc over it would hide.
    svg("mask", { id: "asleep-crescent" }, [
      svg("rect", { x: "230", y: "6", width: "56", height: "56", fill: "#fff" }),
      svg("circle", { cx: "266", cy: "28", r: "16", fill: "#000" }),
    ]),
    svg("circle", { class: "moon", cx: "258", cy: "34", r: "18", mask: "url(#asleep-crescent)" }),
    // The bed: headboard, footboard, frame and legs, mattress.
    svg("rect", { class: "wood", x: "34", y: "74", width: "16", height: "94", rx: "5" }),
    svg("rect", { class: "wood", x: "272", y: "112", width: "14", height: "56", rx: "5" }),
    svg("rect", { class: "wood", x: "34", y: "146", width: "252", height: "14", rx: "4" }),
    svg("rect", { class: "mattress", x: "50", y: "126", width: "222", height: "22", rx: "6" }),
    // The pillow, and the head on it: hair, closed eyes, and a nightcap with its bobble.
    svg("ellipse", { class: "pillow", cx: "82", cy: "120", rx: "28", ry: "12" }),
    svg("circle", { class: "face", cx: "92", cy: "108", r: "15" }),
    svg("path", { class: "hair", d: "M78 104a15 15 0 0 1 12-11c-2 4-1 7 2 9-5 0-9 1-14 2z" }),
    svg("path", { class: "eye", d: "M90 109q3 3 6 0" }),
    svg("path", { class: "eye", d: "M99 107q2.5 2.5 5 0" }),
    svg("path", { class: "cap", d: "M80 98c4-10 18-14 26-8l-30 10z" }),
    svg("path", { class: "cap", d: "M86 93c-6-8-14-12-24-10 6 4 10 9 12 15z" }),
    svg("circle", { class: "bobble", cx: "62", cy: "84", r: "4.5" }),
    // The blanket over the body, which breathes, with a fold at the top.
    svg("g", { class: "blanket" }, [
      svg("path", {
        class: "cover",
        d: "M100 128c4-20 30-28 62-26 34 2 66 2 88 8 14 4 22 10 22 18z",
      }),
      svg("path", { class: "fold", d: "M104 118c10-6 22-8 34-7" }),
    ]),
    ...zs,
  ]);
}

/**
 * The whole window while AceSwarm is asleep (see `ActivityMode`): no engine runs, so nothing can
 * be watched, and one button wakes it up. It is a modal dialog, so the page under it can't be used,
 * and only waking up closes it, once a snapshot says so.
 */
export class AsleepScreen {
  readonly dialog: HTMLDialogElement;
  private readonly button: HTMLButtonElement;
  private readonly problem: HTMLElement;
  private waking = false;
  /** What the last snapshot said: the screen stays open while it is asleep. */
  private asleep = false;
  /** Puts the focus back on the page once it is awake, where closing the screen left it nowhere. */
  private readonly focusPage: () => void;

  constructor(focusPage: () => void) {
    this.focusPage = focusPage;
    this.button = h("button", {
      className: "button primary wake-button",
      text: "Wake up",
      attrs: { type: "button" },
    });
    this.button.addEventListener("click", () => {
      void this.wakeUp();
    });
    this.problem = h("p", { className: "asleep-problem", attrs: { role: "alert" } });
    this.dialog = h(
      "dialog",
      {
        className: "asleep",
        attrs: { "aria-labelledby": "asleep-title", "aria-describedby": "asleep-text asleep-wait" },
      },
      [
        h("div", { className: "asleep-content" }, [
          sleeperArt(),
          h("h1", { text: "Ace Swarm is asleep", attrs: { id: "asleep-title" } }),
          h("p", {
            className: "muted",
            text: "Nobody watched a stream for a while, so it stopped every engine to save memory and download.",
            attrs: { id: "asleep-text" },
          }),
          this.button,
          h("p", { className: "muted small", text: WAKE_UP_WAIT, attrs: { id: "asleep-wait" } }),
          this.problem,
        ]),
      ],
    );
    // Escape would close a modal dialog: this one only closes once AceSwarm is awake. A browser may
    // close it all the same (Chrome on Android, for a back gesture before anything was pressed): it
    // shows again at once.
    this.dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
    });
    this.dialog.addEventListener("close", () => {
      if (!this.asleep || this.dialog.open) {
        return;
      }
      this.dialog.showModal();
      this.button.focus();
    });
    addEventListener(
      "keydown",
      (event) => {
        this.onKey(event);
      },
      { capture: true },
    );
    document.body.append(this.dialog);
  }

  update(snapshot: Snapshot): void {
    const asleep = snapshot.mode.mode === "asleep";
    this.asleep = asleep;
    if (asleep && !this.dialog.open) {
      this.waking = false;
      this.showWaking();
      this.problem.textContent = "";
      this.dialog.showModal();
      this.button.focus();
    } else if (!asleep && this.dialog.open) {
      this.dialog.close();
      // The screen gives the focus back to what had it before, if anything did (see `focusPage`).
      if (document.activeElement === null || document.activeElement === document.body) {
        this.focusPage();
      }
    }
  }

  /**
   * Before the page's own keys (see `Navigator`): the arrows would move to what the screen covers,
   * and Back would close what is open under it, so they only keep the focus on the one button. OK
   * presses that button, and nothing under the screen hears it: the player would take it to show
   * its controls. The browser's own shortcuts (with Ctrl, Alt or Meta, as a reload or the zoom)
   * stay the browser's, as do the keys the page doesn't use.
   */
  private onKey(event: KeyboardEvent): void {
    if (!this.dialog.open || event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      // The button's press is the key's own action, which this leaves alone. With the focus
      // elsewhere (a tap beside the button took it), OK presses the button all the same.
      event.stopImmediatePropagation();
      if (document.activeElement !== this.button) {
        event.preventDefault();
        this.button.focus();
        this.button.click();
      }
      return;
    }
    // Some TV remotes only report the legacy key code for Back.
    // eslint-disable-next-line @typescript-eslint/no-deprecated, unicorn/prefer-keyboard-event-key
    const legacyCode = event.keyCode;
    if (keyDirection(event.key) === undefined && !isBackKey(event.key, legacyCode) && event.key !== "Backspace") {
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    this.button.focus();
  }

  private async wakeUp(): Promise<void> {
    if (this.waking) {
      return;
    }
    this.waking = true;
    this.showWaking();
    this.problem.textContent = "";
    try {
      // The next snapshot says it is awake, which closes the screen. Waking asks for no mode, so a
      // page that still showed this screen never ends Hyperactive that someone turned on meanwhile.
      await api.wake();
    } catch (error) {
      this.waking = false;
      this.showWaking();
      this.problem.textContent = `Could not wake it up: ${errorMessage(error)}`;
    }
  }

  private showWaking(): void {
    this.button.textContent = this.waking ? "Waking up…" : "Wake up";
    this.button.setAttribute("aria-busy", String(this.waking));
  }
}
