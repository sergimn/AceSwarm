import type { VersionedService, VersionsView } from "@aceswarm/shared/api-types";
import { buildLabel, sameBuild, type BuildInfo } from "@aceswarm/shared/builds";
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
  /** The page is from an older controller than the one that runs now; none while it isn't. */
  readonly reload: string | undefined;
  /** The services that run another version than the controller, and what to do; none when all agree. */
  readonly services: string | undefined;
  /** The engines that still run another version; none when all agree. */
  readonly engines: string | undefined;
}

/** A part's build in words a user understands. */
function say(build: BuildInfo): string {
  return build.version === "unknown" ? "a version from before Ace Swarm showed versions" : buildLabel(build);
}

/** "a", "a and b", "a, b and c". */
function list(items: readonly string[]): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1] ?? ""}`;
}

/**
 * What the page says about the versions of the parts of AceSwarm. `page` is the build the page
 * itself came from (the controller's at its first answer): a page left open through an update
 * still runs it.
 */
export function describeVersions(view: VersionsView, page?: BuildInfo): VersionText {
  const controller: BuildInfo = { version: view.version, commit: view.commit };
  const others = view.services.filter(
    (entry) => entry.version !== null && !sameBuild(controller, { version: entry.version, commit: entry.commit }),
  );
  const engines = view.engines.filter((entry) => !sameBuild(controller, entry));
  const engineCount = engines.reduce((sum, entry) => sum + entry.count, 0);
  const one = engineCount === 1;
  return {
    version: `Ace Swarm ${buildLabel(controller)}`,
    reload:
      page === undefined || sameBuild(page, controller)
        ? undefined
        : `Ace Swarm was updated, and this page is still ${say(page)}: reload it.`,
    services:
      others.length === 0
        ? undefined
        : `${list(others.map((entry) => `the ${SERVICE_NAMES[entry.service]} runs ${say({ version: entry.version ?? "", commit: entry.commit })}`)).replace(/^t/, "T")}, while the controller runs ${buildLabel(controller)}. The parts of Ace Swarm only work with parts of the same version: update them all to one release (Updating, in the README).`,
    engines:
      engineCount === 0
        ? undefined
        : `${String(engineCount)} ${one ? "engine runs" : "engines run"} ${[...new Set(engines.map((entry) => say(entry)))].join(" or ")}: ${one ? "it moves" : "each moves"} to the current engine image when its stream restarts.`,
  };
}

/** The footer's line: the version, then what differs. */
export function footerText(text: VersionText): string {
  const notes = [text.reload, text.services, text.engines].filter(Boolean);
  return notes.length === 0 ? text.version : `${text.version}. ${notes.join(" ")}`;
}

/** The warning at the top of the page; empty while there is nothing to warn about. */
export function warningText(text: VersionText): string {
  if (text.reload !== undefined) {
    return "Ace Swarm was updated: reload this page";
  }
  return text.services === undefined ? "" : "Parts of Ace Swarm run other versions: see the bottom of the page";
}

/**
 * Shows the version in the page's footer, and warns at the top when the services run different
 * versions, or when the page is from before an update. Engines of an older version are expected for
 * a while after an update: only the footer says so.
 */
export class VersionNotice {
  private readonly footer: HTMLElement;
  private readonly warning: HTMLElement;
  /** The build the page came from: the controller's at its first answer. */
  private page: BuildInfo | undefined;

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
    this.page ??= { version: view.version, commit: view.commit };
    const text = describeVersions(view, this.page);
    setText(this.footer, footerText(text));
    this.footer.dataset["mismatch"] = String(text.services !== undefined || text.reload !== undefined);
    // The warning stays in the page, empty, so that screen readers announce it when it fills.
    setText(this.warning, warningText(text));
  }

  private async refresh(): Promise<void> {
    try {
      this.render(await api.versions());
    } catch {
      // A controller from before versions has no /api/versions; one that restarts answers later.
    }
  }
}
