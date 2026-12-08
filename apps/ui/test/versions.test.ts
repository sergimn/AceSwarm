import type { VersionsView } from "@aceswarm/shared/api-types";
import { describe, expect, it } from "vitest";
import { describeVersions, footerText } from "../src/versions.ts";

function view(overrides: Partial<VersionsView> = {}): VersionsView {
  return {
    version: "1.2.0",
    commit: "0123456789abcdef",
    services: [
      { service: "controller", version: "1.2.0" },
      { service: "transcoder", version: "1.2.0" },
      { service: "netgw", version: "1.2.0" },
    ],
    engines: [{ version: "1.2.0", count: 3 }],
    ...overrides,
  };
}

describe("describeVersions", () => {
  it("names a release's version alone, and the commit of any other build", () => {
    expect(describeVersions(view())).toEqual({ version: "Ace Swarm 1.2.0", services: undefined, engines: undefined });
    expect(describeVersions(view({ version: "edge" })).version).toBe("Ace Swarm edge (0123456)");
    expect(describeVersions(view({ version: "dev", commit: "" })).version).toBe("Ace Swarm dev");
  });

  it("says which services run another version, and leaves out the ones that didn't answer yet", () => {
    const text = describeVersions(
      view({
        services: [
          { service: "controller", version: "1.2.0" },
          { service: "transcoder", version: "1.1.0" },
          { service: "netgw", version: "unknown" },
        ],
      }),
    );
    expect(text.services).toBe(
      "The transcoder runs 1.1.0, the network gateway runs unknown, where this page is 1.2.0. The parts of Ace Swarm only work with parts of the same version: update them all to one release (Updating, in the README).",
    );
    const waiting = view({ services: [{ service: "transcoder", version: null }] });
    expect(describeVersions(waiting).services).toBeUndefined();
  });

  it("counts the engines that still run another version", () => {
    const one = describeVersions(view({ engines: [{ version: "1.1.0", count: 1 }] }));
    expect(one.engines).toBe("1 engine runs 1.1.0. It moves to 1.2.0 when its stream restarts.");
    const several = describeVersions(
      view({
        engines: [
          { version: "1.1.0", count: 2 },
          { version: "1.2.0", count: 4 },
          { version: "unknown", count: 1 },
        ],
      }),
    );
    expect(several.engines).toBe("3 engines run 1.1.0 or unknown. Each moves to 1.2.0 when its stream restarts.");
  });
});

describe("footerText", () => {
  it("is the version alone while every part agrees, and the version then what differs otherwise", () => {
    const agree = describeVersions(view());
    expect(footerText(agree)).toBe("Ace Swarm 1.2.0");
    const differs = describeVersions(
      view({
        services: [
          { service: "controller", version: "1.2.0" },
          { service: "transcoder", version: "1.2.0" },
          { service: "netgw", version: "1.1.0" },
        ],
        engines: [{ version: "1.1.0", count: 1 }],
      }),
    );
    expect(footerText(differs)).toBe(`Ace Swarm 1.2.0. ${differs.services ?? ""} ${differs.engines ?? ""}`);
  });
});
