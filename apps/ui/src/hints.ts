import type { ActivityMode, HotStandbyView } from "@aceswarm/shared/api-types";
import type { FavouriteOption } from "./paths.ts";

/**
 * What the "Hyperactive mode" setting says. It doesn't say that Hyperactive ends by itself, which
 * only matters to whoever runs the server (HIPERACTIVE_TIMEOUT).
 */
export function hyperactiveHint(mode: ActivityMode | undefined, standby: HotStandbyView | undefined): string {
  const paths =
    standby === undefined || standby.maxPaths === 0
      ? "every other network path"
      : `up to ${String(standby.maxPaths)} other network paths`;
  if (mode === "hyperactive") {
    return [
      `On: every stream has an engine of its own, and a hot standby on ${paths} that already pulls its video,`,
      "so it moves there within seconds when its engine or path fails. It needs much more memory and download.",
    ].join(" ");
  }
  return [
    `Off: a stream someone watches has an engine of its own and a hot standby on ${paths}.`,
    "The others share one engine per network path, with no standby, which needs much less memory and download.",
  ].join(" ");
}

export interface FavouritePathHint {
  text: string;
  /** Nothing moves to the favourite as things are: the hint shows as a warning. */
  caution: boolean;
}

/**
 * What the "Favourite path" setting says: what the chosen path does, or why no stream moves to it
 * now. `stableSeconds` is how long a stream's standby there has to be hot first.
 */
export function favouritePathHint(
  chosen: Pick<FavouriteOption, "id" | "label" | "unavailable"> | undefined,
  stableSeconds: number,
  mode: ActivityMode,
): FavouritePathHint {
  if (chosen === undefined || chosen.id === null) {
    return { text: "None: a stream stays on its path until that fails.", caution: false };
  }
  const { label, unavailable } = chosen;
  // Only a stream with hot standbys moves to it: in Normal, the ones someone watches.
  const movers = mode === "hyperactive" ? "they move" : "the ones someone watches move";
  if (unavailable !== null) {
    const texts = {
      off: [`${label} is off while WireGuard only is on: streams stay where they are`, ""],
      down: [`${label} is down: streams stay where they are`, `, and ${movers} to it once it is back`],
      unknown: [`The network gateway doesn't report ${label}: streams stay where they are`, " until it does"],
    } as const;
    const [stays, until] = texts[unavailable];
    return { text: `${stays}${until}.`, caution: true };
  }
  const moves = `once its standby there was hot for ${String(stableSeconds)} s without a break, and keeps its picture while it moves`;
  const text =
    mode === "hyperactive"
      ? `${label}: a stream on another path moves to it ${moves}. New streams start on it.`
      : `${label}: a stream someone watches moves to it ${moves}. New streams start on it, and the others stay where they are.`;
  return { text, caution: false };
}
