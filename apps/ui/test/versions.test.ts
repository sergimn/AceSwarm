import type { VersionsView } from "@aceswarm/shared/api-types";
import { describe, expect, it } from "vitest";
import { describeVersions, footerText, warningText } from "../src/versions.ts";

function view(overrides: Partial<VersionsView> = {}): VersionsView {
  return {
    version: "1.2.0",
    commit: "0123456789abcdef",
    services: [
      { service: "controller", version: "1.2.0", commit: "0123456789abcdef" },
      { service: "transcoder", version: "1.2.0", commit: "0123456789abcdef" },
      { service: "netgw", version: "1.2.0", commit: "0123456789abcdef" },
    ],
    engines: [{ version: "1.2.0", commit: "0123456789abcdef", count: 3 }],
    ...overrides,
  };
}

const RELEASE = { version: "1.2.0", commit: "0123456789abcdef" };

describe("describeVersions", () => {
  it("names a release's version alone, and the commit of any other build", () => {
    expect(describeVersions(view()).version).toBe("Ace Swarm 1.2.0");
    const edge = { version: "edge", commit: "0123456789abcdef" };
    expect(
      describeVersions(
        view({
          ...edge,
          services: [{ service: "controller", ...edge }],
          engines: [{ ...edge, count: 1 }],
        }),
      ).version,
    ).toBe("Ace Swarm edge (0123456)");
    expect(describeVersions(view({ version: "dev", commit: "", services: [], engines: [] })).version).toBe(
      "Ace Swarm dev",
    );
  });

  it("says nothing more while every part runs the controller's version", () => {
    const text = describeVersions(view(), RELEASE);
    expect([text.reload, text.services, text.engines]).toEqual([undefined, undefined, undefined]);
  });

  it("names the services that run another version, in plain words for one from before versions", () => {
    const text = describeVersions(
      view({
        services: [
          { service: "controller", version: "1.2.0", commit: "" },
          { service: "transcoder", version: "1.1.0", commit: "" },
          { service: "netgw", version: "unknown", commit: "" },
        ],
      }),
    );
    expect(text.services).toBe(
      "The transcoder runs 1.1.0 and the network gateway runs a version from before Ace Swarm showed versions, " +
        "while the controller runs 1.2.0. The parts of Ace Swarm only work with parts of the same version: " +
        "update them all to one release (Updating, in the README).",
    );
  });

  it("leaves out a service that hasn't answered yet", () => {
    const services = [
      { service: "controller" as const, version: "1.2.0", commit: "" },
      { service: "netgw" as const, version: null, commit: "" },
    ];
    expect(describeVersions(view({ services })).services).toBeUndefined();
  });

  it("tells two builds of main apart by their commit", () => {
    const text = describeVersions(
      view({
        version: "edge",
        commit: "aaaaaaaaaa",
        services: [{ service: "netgw", version: "edge", commit: "bbbbbbbbbb" }],
        engines: [],
      }),
    );
    expect(text.services).toMatch(
      /^The network gateway runs edge \(bbbbbbb\), while the controller runs edge \(aaaaaaa\)\./,
    );
  });

  it("counts the engines that still run another version", () => {
    const one = describeVersions(view({ engines: [{ version: "1.1.0", commit: "", count: 1 }] }));
    expect(one.engines).toBe("1 engine runs 1.1.0: it moves to the current engine image when its stream restarts.");
    const several = describeVersions(
      view({
        engines: [
          { version: "1.1.0", commit: "", count: 2 },
          { version: "1.2.0", commit: "", count: 4 },
          { version: "unknown", commit: "", count: 1 },
        ],
      }),
    );
    expect(several.engines).toBe(
      "3 engines run 1.1.0 or a version from before Ace Swarm showed versions: " +
        "each moves to the current engine image when its stream restarts.",
    );
  });

  it("asks for a reload when the controller now runs another version than the page came from", () => {
    const updated = view({
      version: "1.3.0",
      commit: "fedcba9876543210",
      services: [{ service: "controller", version: "1.3.0", commit: "fedcba9876543210" }],
      engines: [],
    });
    const text = describeVersions(updated, RELEASE);
    expect(text.version).toBe("Ace Swarm 1.3.0");
    expect(text.reload).toBe("Ace Swarm was updated, and this page is still 1.2.0: reload it.");
    expect(warningText(text)).toBe("Ace Swarm was updated: reload this page");
  });
});

describe("footerText and warningText", () => {
  it("are the version alone and no warning while every part agrees", () => {
    const agree = describeVersions(view(), RELEASE);
    expect(footerText(agree)).toBe("Ace Swarm 1.2.0");
    expect(warningText(agree)).toBe("");
  });

  it("are the version then what differs, and a warning that points there, when services differ", () => {
    const differs = describeVersions(
      view({
        services: [
          { service: "controller", version: "1.2.0", commit: "" },
          { service: "netgw", version: "1.1.0", commit: "" },
        ],
        engines: [{ version: "1.1.0", commit: "", count: 1 }],
      }),
      RELEASE,
    );
    expect(footerText(differs)).toBe(`Ace Swarm 1.2.0. ${differs.services ?? ""} ${differs.engines ?? ""}`);
    expect(warningText(differs)).toBe("Parts of Ace Swarm run other versions: see the bottom of the page");
  });

  it("give engines of another version a line in the footer, and no warning", () => {
    const engines = describeVersions(view({ engines: [{ version: "1.1.0", commit: "", count: 2 }] }), RELEASE);
    expect(footerText(engines)).toBe(`Ace Swarm 1.2.0. ${engines.engines ?? ""}`);
    expect(warningText(engines)).toBe("");
  });
});
