import type { Snapshot, StreamState, StreamView } from "@aceswarm/shared/api-types";
import { h, placeInOrder, setText } from "./dom.ts";
import {
  countryHint,
  formatFreshness,
  formatPeers,
  formatSpeed,
  formatStandbys,
  isFresh,
  pathLabel,
  peersHint,
  shownState,
  standbyReasons,
  STATE_LABELS,
  topCountries,
} from "./format.ts";
import type { PageTime } from "./liveness.ts";
import type { PreviewManager } from "./previews.ts";
import { groupStreams, placeTaker } from "./stream-order.ts";

const THUMBNAIL_REFRESH_MS = 10_000;
/** How long the tiles take to slide to their new places when a stream is disabled or enabled. */
const SLIDE_MS = 300;
const PREVIEW_STATES = new Set(["playing", "buffering", "stalled", "recovering", "switching"]);

function statRow(label: string, value: HTMLElement): HTMLElement {
  return h("div", { className: "stat" }, [h("span", { className: "stat-label", text: label }), value]);
}

class Tile {
  readonly element: HTMLButtonElement;
  readonly video: HTMLVideoElement;
  /** Which of the two groups of tiles it is in (see `groupStreams`). */
  enabled: boolean;
  private readonly poster: HTMLImageElement;
  private readonly name: HTMLElement;
  private readonly badge: HTMLElement;
  private readonly path: HTMLElement;
  private readonly freshness: HTMLElement;
  private readonly peers: HTMLElement;
  private readonly countries: HTMLElement;
  private readonly speed: HTMLElement;
  private readonly standbys: HTMLElement;
  private readonly message: HTMLElement;
  private thumbnailTick = -1;
  /** What the age shown in Freshness is measured from, kept to show it older every second. */
  private lastFrameAt: string | null = null;
  private playing = false;
  /** The countries it shows, as a key; none yet, so that the first render also shows that there are none. */
  private countryKey: string | undefined;

  constructor(stream: StreamView, onOpen: (id: string) => void) {
    this.enabled = stream.enabled;
    this.video = h("video", {
      className: "tile-video",
      attrs: { muted: true, playsinline: true, "aria-hidden": "true" },
    });
    // Missing until its first picture is here: a browser draws a frame around an image without one,
    // which is all a disabled stream would show.
    this.poster = h("img", {
      className: "tile-poster missing",
      attrs: { alt: "", loading: "lazy", decoding: "async" },
    });
    this.poster.addEventListener("error", () => {
      this.poster.classList.add("missing");
    });
    this.poster.addEventListener("load", () => {
      this.poster.classList.remove("missing");
    });
    this.video.addEventListener("playing", () => {
      this.element.classList.add("has-video");
    });
    this.video.addEventListener("emptied", () => {
      this.element.classList.remove("has-video");
    });
    this.name = h("span", { className: "tile-name" });
    this.badge = h("span", { className: "badge" });
    this.path = h("span", { className: "badge path" });
    this.freshness = h("span", { className: "stat-value" });
    this.peers = h("span", { className: "stat-value" });
    this.countries = h("span", { className: "stat-value flags" });
    this.speed = h("span", { className: "stat-value" });
    this.standbys = h("span", { className: "stat-value" });
    this.message = h("p", { className: "tile-message" });
    this.element = h("button", { className: "tile", attrs: { type: "button", "data-stream": stream.id } }, [
      h("div", { className: "tile-media" }, [h("div", { className: "tile-placeholder" }), this.poster, this.video]),
      h("div", { className: "tile-top" }, [this.badge, this.path]),
      h("div", { className: "tile-bottom" }, [this.name]),
      h("div", { className: "tile-stats" }, [
        statRow("Freshness", this.freshness),
        statRow("Peers", this.peers),
        statRow("Countries", this.countries),
        statRow("Download", this.speed),
        statRow("Standby", this.standbys),
        this.message,
      ]),
    ]);
    this.element.addEventListener("click", () => {
      onOpen(stream.id);
    });
  }

  update(stream: StreamView, snapshot: Snapshot, time: PageTime): void {
    this.enabled = stream.enabled;
    const state = shownState(stream);
    this.element.dataset["state"] = state;
    this.element.setAttribute("aria-label", `${stream.name}, ${STATE_LABELS[state]}`);
    this.name.textContent = stream.name;
    this.badge.textContent = STATE_LABELS[state];
    this.badge.className = `badge state-${state}`;
    this.path.textContent = pathLabel(stream.path, snapshot.paths);
    // A stopped stream is on no path, whatever path it was on.
    this.path.hidden = stream.path === null || state === "stopped";

    this.lastFrameAt = stream.lastFrameAt;
    this.playing = state === "playing";
    this.refreshAge(time);
    const shared = stream.engine?.shared === true;
    this.peers.textContent = formatPeers(stream.peers, state, shared);
    this.peers.title = state === "stopped" ? "" : peersHint(shared);
    this.speed.textContent = formatSpeed(stream.downloadKBps);
    // The tile has room for one reason: with several standbys, the reasons are in the tooltip (the
    // player's overlay shows them beside each state).
    const several = stream.standbys.length > 1;
    this.standbys.textContent = formatStandbys(stream.standbys, snapshot.paths, !several);
    this.standbys.title = several ? standbyReasons(stream.standbys, snapshot.paths) : "";
    this.message.textContent = stream.message ?? "";
    this.message.hidden = stream.message === null;
    this.renderCountries(stream);

    this.renderPoster(stream, state, time.now);
  }

  /**
   * The age of the last frame. A page that hears nothing doesn't know that the stream still plays:
   * "Now", and its green, would say it does.
   */
  refreshAge(time: PageTime): void {
    const playing = this.playing && !time.stale;
    setText(this.freshness, formatFreshness(this.lastFrameAt, time.now, playing));
    this.freshness.classList.toggle("fresh", isFresh(this.lastFrameAt, time.now, playing));
  }

  private renderPoster(stream: StreamView, state: StreamState, now: number): void {
    if (state === "stopped") {
      // Its picture went with its output. Without this, a page that was open when the stream was
      // disabled would keep its last thumbnail, and every other page would show none.
      if (this.thumbnailTick !== -1) {
        this.thumbnailTick = -1;
        this.poster.removeAttribute("src");
        this.poster.classList.add("missing");
      }
      return;
    }
    const tick = Math.floor(now / THUMBNAIL_REFRESH_MS);
    if (tick === this.thumbnailTick) {
      return;
    }
    this.thumbnailTick = tick;
    this.poster.src = `${stream.hls.thumbnail}?t=${String(tick)}`;
  }

  private renderCountries(stream: StreamView): void {
    const shared = stream.engine?.shared === true;
    const top = topCountries(stream.peers.countries);
    const key = `${String(shared)}|${top.map((country) => `${country.code}:${String(country.count)}`).join(",")}`;
    if (key === this.countryKey) {
      return;
    }
    this.countryKey = key;
    if (top.length === 0) {
      this.countries.replaceChildren("–");
      return;
    }
    this.countries.replaceChildren(
      ...top.map((country) =>
        h("span", { className: "country", attrs: { title: countryHint(country.code, country.count, shared) } }, [
          h("span", { className: `fi fi-${country.code.toLowerCase()}`, attrs: { "aria-hidden": "true" } }),
          h("span", { className: "country-code", text: country.code }),
        ]),
      ),
    );
  }
}

/**
 * The home screen grid: one tile per stream, kept in sync with the live snapshot. The disabled
 * streams come last, under a heading.
 */
export class Grid {
  private readonly container: HTMLElement;
  private readonly previews: PreviewManager;
  private readonly onOpen: (id: string) => void;
  private readonly tiles = new Map<string, Tile>();
  /** Above the disabled streams, while there are any. */
  private readonly heading = h("h2", { className: "group-heading", text: "Disabled", attrs: { hidden: true } });

  constructor(container: HTMLElement, previews: PreviewManager, onOpen: (id: string) => void) {
    this.container = container;
    this.previews = previews;
    this.onOpen = onOpen;
  }

  get size(): number {
    return this.tiles.size;
  }

  firstTile(): HTMLElement | undefined {
    return this.container.querySelector<HTMLElement>(".tile") ?? undefined;
  }

  /** Ages the Freshness of every tile, between snapshots. */
  refreshAges(time: PageTime): void {
    for (const tile of this.tiles.values()) {
      tile.refreshAge(time);
    }
  }

  render(snapshot: Snapshot, time: PageTime): void {
    const { streams } = snapshot;
    // First the tiles of the streams that are gone, so that the others stay in place. One that got
    // its infohash has another ID, and a new tile where its old one was.
    const ids = new Set(streams.map((stream) => stream.id));
    const place = this.shownTiles().findIndex((tile) => tile === document.activeElement);
    for (const [id, tile] of this.tiles) {
      if (!ids.has(id)) {
        this.previews.unregister(tile.video);
        tile.element.remove();
        this.tiles.delete(id);
      }
    }
    const moving = streams.filter(
      (stream) => (this.tiles.get(stream.id)?.enabled ?? stream.enabled) !== stream.enabled,
    );
    const before = moving.length === 0 ? undefined : this.places();
    // The tiles that change groups leave the page first. The others are then in order already, and
    // stay in it: a tile that is moved drops its focus.
    let focused: string | undefined;
    for (const { id } of moving) {
      const element = this.tiles.get(id)?.element;
      if (element === document.activeElement) {
        focused = id;
      }
      element?.remove();
    }

    const { enabled, disabled } = groupStreams(streams);
    this.heading.hidden = disabled.length === 0;
    placeInOrder(this.container, [
      ...enabled.map((stream) => this.renderTile(stream, snapshot, time)),
      this.heading,
      ...disabled.map((stream) => this.renderTile(stream, snapshot, time)),
    ]);

    if (focused !== undefined) {
      // The stream was disabled or enabled elsewhere, as from another device. The remote's focus
      // stays where it is on the screen, instead of going with the tile, which may leave the screen.
      this.tiles.get(placeTaker(streams, focused))?.element.focus({ preventScroll: true });
    } else if (place !== -1 && !this.container.contains(document.activeElement)) {
      // The focus was on a tile that went: on to the one in its place.
      const tiles = this.shownTiles();
      tiles[Math.min(place, tiles.length - 1)]?.focus();
    }
    if (before !== undefined) {
      this.slideFrom(before);
    }
  }

  /** The tiles, in the order the page shows them. */
  private shownTiles(): HTMLElement[] {
    return [...this.container.querySelectorAll<HTMLElement>(".tile")];
  }

  private renderTile(stream: StreamView, snapshot: Snapshot, time: PageTime): HTMLElement {
    let tile = this.tiles.get(stream.id);
    if (tile === undefined) {
      tile = new Tile(stream, this.onOpen);
      this.tiles.set(stream.id, tile);
      this.previews.register(tile.video, stream.hls.preview);
    }
    tile.update(stream, snapshot, time);
    this.previews.setWanted(tile.video, stream.enabled && PREVIEW_STATES.has(stream.state));
    return tile.element;
  }

  /** Where the tiles and the heading are in the grid, whatever is drawn scaled or still sliding. */
  private places(): Map<HTMLElement, { left: number; top: number }> {
    const shown = [...this.container.children].filter(
      (child): child is HTMLElement => child instanceof HTMLElement && !child.hidden,
    );
    return new Map(shown.map((element) => [element, { left: element.offsetLeft, top: element.offsetTop }]));
  }

  /** Slides what is somewhere else than it was `before`, so that the eye can follow a tile to its new place. */
  private slideFrom(before: ReadonlyMap<HTMLElement, { left: number; top: number }>): void {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      return;
    }
    for (const [element, { left, top }] of this.places()) {
      const from = before.get(element);
      if (from !== undefined && (from.left !== left || from.top !== top)) {
        element.animate(
          [
            { transform: `translate(${String(from.left - left)}px, ${String(from.top - top)}px)` },
            { transform: "none" },
          ],
          { duration: SLIDE_MS, easing: "ease" },
        );
      }
    }
  }
}
