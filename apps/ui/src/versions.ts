import type { VersionedService, VersionsView } from "@aceswarm/shared/api-types";
import { api } from "./api.ts";
import { setText } from "./dom.ts";

/** How often the page asks for the parts' versions: they change only with an update. */
const POLL_MS = 60_000;

const SERVICE_NAMES: Record<VersionedService, string> = {
  controller: "controller",
  transcoder: "transcoder",
  netgw: "network gateway",
};

export interface VersionText {
  /** "Ace Swarm 1.2.0", with the commit for a build that is no release. */
  readonly version: string;
  /** The services that run another version than the controller, and what to do; none when all agree. */
  readonly services: string | undefined;
  /** The engines that still run another version; none when all agree. */
  readonly engines: string | undefined;
}

/** What the page says about the versions of the parts of AceSwarm. */
export function describeVersions(view: VersionsView): VersionText {
  const release = /^\d+\.\d+\.\d+/.test(view.version);
  // A release's version says it all; another build's commit says which one it is.
  const commit = release || view.commit === "" ? "" : ` (${view.commit.slice(0, 7)})`;
  const others = view.services.filter((entry) => entry.version !== null && entry.version !== view.version);
  const engines = view.engines.filter((entry) => entry.version !== view.version);
  const engineCount = engines.reduce((sum, entry) => sum + entry.count, 0);
  return {
    version: `Ace Swarm ${view.version}${commit}`,
    services:
      others.length === 0
        ? undefined
        : `The ${others.map((entry) => `${SERVICE_NAMES[entry.service]} runs ${entry.version ?? ""}`).join(", the ")}, where this page is ${view.version}. The parts of Ace Swarm only work with parts of the same version: update them all to one release (Updating, in the README).`,
    engines:
      engineCount === 0
        ? undefined
        : `${String(engineCount)} ${engineCount === 1 ? "engine runs" : "engines run"} ${engines.map((entry) => entry.version).join(" or ")}. ${engineCount === 1 ? "It moves" : "Each moves"} to ${view.version} when its stream restarts.`,
  };
}

/** The footer's line: the version, then what differs. */
export function footerText(text: VersionText): string {
  const notes = [text.services, text.engines].filter(Boolean);
  return notes.length === 0 ? text.version : `${text.version}. ${notes.join(" ")}`;
}

/**
 * Shows the version in the page's footer, and warns at the top when the services run different
 * versions. Engines of an older version are expected for a while after an update: only the
 * footer says so.
 */
export class VersionNotice {
  private readonly footer: HTMLElement;
  private readonly warning: HTMLElement;

  constructor(footer: HTMLElement, warning: HTMLElement) {
    this.footer = footer;
    this.warning = warning;
  }

  start(): void {
    void this.refresh();
    setInterval(() => {
      void this.refresh();
    }, POLL_MS);
  }

  render(view: VersionsView): void {
    const text = describeVersions(view);
    setText(this.footer, footerText(text));
    this.footer.dataset["mismatch"] = String(text.services !== undefined);
    this.warning.hidden = text.services === undefined;
  }

  private async refresh(): Promise<void> {
    try {
      this.render(await api.versions());
    } catch {
      // A controller from before versions has no /api/versions; one that restarts answers later.
    }
  }
}
