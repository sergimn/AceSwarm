import type { EnginesNetworkView } from "@aceswarm/shared/api-types";

/** The title of the warning above the streams for this engines network; empty while nothing is wrong. */
export function setupProblemTitle({ runtime, problem }: EnginesNetworkView): string {
  if (problem === null) {
    return "";
  }
  if (runtime === null) {
    return "The engines network setting is wrong";
  }
  return `The engines network setting doesn't suit ${runtime === "podman" ? "Podman" : "Docker"}`;
}
