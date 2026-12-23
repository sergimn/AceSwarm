import { expect, it } from "vitest";
import { setupProblemTitle } from "../src/setup-problem.ts";

it("names the runtime the engines network setting doesn't suit", () => {
  expect(setupProblemTitle({ runtime: "podman", internal: false, problem: "…" })).toBe(
    "The engines network setting doesn't suit Podman",
  );
  expect(setupProblemTitle({ runtime: "docker", internal: true, problem: "…" })).toBe(
    "The engines network setting doesn't suit Docker",
  );
  // The controller finds no problem without knowing the runtime, but the title still reads well.
  expect(setupProblemTitle({ runtime: null, internal: false, problem: "…" })).toBe(
    "The engines network setting is wrong",
  );
});

it("has no title while nothing is wrong", () => {
  expect(setupProblemTitle({ runtime: "docker", internal: false, problem: null })).toBe("");
  expect(setupProblemTitle({ runtime: null, internal: false, problem: null })).toBe("");
});
