import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as controller from "../../apps/controller/src/config.ts";
import * as netgw from "../../apps/netgw/src/config.ts";
import * as transcoder from "../../apps/transcoder/src/config.ts";

const root = path.join(import.meta.dirname, "../..");
const read = (file: string): string => readFileSync(path.join(root, file), "utf8");
const compose = read("compose.yaml");

const services = {
  controller: controller.loadConfig,
  transcoder: transcoder.loadConfig,
  netgw: netgw.loadConfig,
};

/** Settings for the E2E stack alone, which tests faster with them or places its peers by them. */
const forE2e: Partial<Record<string, string[]>> = {
  controller: ["TICK_MS", "RECOVERY_BASE_DELAY_SECONDS"],
  netgw: ["PROBE_INTERVAL_SECONDS", "PEERS_INTERVAL_SECONDS", "GEOIP_STATIC"],
};

/** What a compose file sets in a service's environment, as written there. */
function environmentOf(file: string, service: string): Record<string, string> {
  const body = new RegExp(String.raw`^  ${service}:\n((?:(?: {4}.*)?\n)*)`, "m").exec(file)?.[1] ?? "";
  const block = /^ {4}environment:\n((?: {6}.*\n)*)/m.exec(body)?.[1] ?? "";
  const pairs = block.matchAll(/^ {6}(\w+): (.*)$/gm);
  return Object.fromEntries(pairs.map(([, name = "", value = ""]) => [name, value]));
}

/** A value of compose.yaml with an empty `.env`: every `${NAME:-default}` is its default. */
function resolved(value: string): string {
  const inner = /\$\{\w+:-([^${}]*)\}/;
  return inner.test(value) ? resolved(value.replace(inner, "$1")) : value;
}

describe("settings", () => {
  it.each(Object.entries(services))("the %s's defaults are those of compose.yaml", (service, loadConfig) => {
    const environment = Object.entries(environmentOf(compose, service));
    expect(environment.length).toBeGreaterThan(3);
    const passed = Object.fromEntries(environment.map(([name, value]) => [name, resolved(value)]));
    // Its version's image, which the controller works out by itself outside Compose.
    const engineImage = passed["ENGINE_IMAGE"];
    expect(loadConfig(passed)).toEqual(loadConfig({ ENGINE_IMAGE: engineImage }));
  });

  it.each(Object.entries(services))("compose.yaml passes every setting of the %s", (service, loadConfig) => {
    const passed = new Set(Object.keys(environmentOf(compose, service)));
    const notPassed = Object.keys(loadConfig({})).filter((name) => !passed.has(name));
    expect(new Set(notPassed)).toEqual(new Set(forE2e[service]));
  });

  it.each(Object.entries(services))("the %s reads every setting compose.yaml passes it", (service, loadConfig) => {
    const read = new Set([...Object.keys(loadConfig({})), "LOG_LEVEL"]);
    expect(Object.keys(environmentOf(compose, service)).filter((name) => !read.has(name))).toEqual([]);
  });

  it.each(Object.keys(services))("each setting of the %s comes from the variable of its name", (service) => {
    const others = Object.entries(environmentOf(compose, service))
      .map(([name, value]) => ({ name, variable: /^\$\{(\w+)/.exec(value)?.[1] ?? name }))
      .filter(({ name, variable }) => variable !== name && !variable.startsWith("ACESWARM_"));
    expect(others).toEqual([]);
  });

  it("compose.yaml passes the log level to every service of AceSwarm's own", () => {
    // Each service's logger reads it, rather than its config.
    for (const service of [...Object.keys(services), "cleanup"]) {
      expect(environmentOf(compose, service)["LOG_LEVEL"], service).toBe("${LOG_LEVEL:-info}");
    }
  });

  it.each(Object.entries(forE2e))("the E2E stack uses the settings of the %s that only it has", (service, names) => {
    const passed = Object.keys(environmentOf(read("e2e/compose.e2e.yaml"), service));
    expect(passed).toEqual(expect.arrayContaining(names ?? []));
  });

  it("has every setting of compose.yaml in .env.example", () => {
    const names = new Set(compose.matchAll(/\$\{(\w+)/g).map(([, name = ""]) => name));
    const example = read(".env.example");
    expect(names.size).toBeGreaterThan(50);
    expect(
      names
        .values()
        .filter((name) => !new RegExp(`^#?${name}=`, "m").test(example))
        .toArray(),
    ).toEqual([]);
  });
});
