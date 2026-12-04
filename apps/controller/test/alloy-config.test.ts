import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

const CONFIG = readFileSync(new URL("../../../monitoring/alloy/config.alloy", import.meta.url), "utf8");

/** The top level blocks of the config, by kind and label: `discovery.relabel "stack" { ... }`. */
function blocks(): Map<string, string> {
  const found = new Map<string, string>();
  for (const [, kind, label, body = ""] of CONFIG.matchAll(/^([\w.]+) "([^"]+)" \{\n([\s\S]*?)\n\}$/gm)) {
    found.set(`${kind}.${label}`, body);
  }
  return found;
}

/** The component a block's attribute points at, such as `discovery.relabel.stack` in `discovery.relabel.stack.output`. */
function reference(body: string, attribute: string, export_: string): string | undefined {
  return new RegExp(String.raw`^\s*${attribute}\s*=\s*([\w.]+)\.${export_}\s*$`, "m").exec(body)?.[1];
}

test("Alloy reads only the containers that its relabel step keeps", () => {
  // loki.source.docker reads every target it is given. A `keep` among its relabel_rules only strips the
  // labels of the lines of the containers it drops, so those lines still reach Loki, without labels.
  const all = blocks();
  const source = all.get("loki.source.docker.containers");
  expect(source).toBeDefined();
  const filter = reference(source ?? "", "targets", "output");
  expect(filter).toBeDefined();
  const filterBody = all.get(filter ?? "");
  expect(filterBody).toMatch(/targets\s*=\s*discovery\.docker\.containers\.targets/);
  expect(filterBody).toMatch(/action\s*=\s*"keep"/);
});

test("Alloy's per line relabel rules only add labels", () => {
  const all = blocks();
  const labels = reference(all.get("loki.source.docker.containers") ?? "", "relabel_rules", "rules");
  expect(labels).toBeDefined();
  const body = all.get(labels ?? "");
  expect(body).toBeDefined();
  expect(body).not.toMatch(/action\s*=\s*"(?:keep|drop)"/);
});
