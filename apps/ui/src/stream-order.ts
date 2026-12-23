import type { StreamView } from "@aceswarm/shared/api-types";

type Listed = Pick<StreamView, "id" | "enabled">;

/**
 * The streams in the two groups the page shows them in: the enabled ones, and the disabled ones at
 * the end, under a heading. Each group keeps the order of the list itself, so a stream that is
 * enabled again is back where it was, and nothing has to remember where that is.
 */
export function groupStreams<T extends Pick<Listed, "enabled">>(
  streams: readonly T[],
): { enabled: T[]; disabled: T[] } {
  return {
    enabled: streams.filter((stream) => stream.enabled),
    disabled: streams.filter((stream) => !stream.enabled),
  };
}

/**
 * The stream that takes the place of one that just went to the other group: the next one of the
 * group it left, or the last one when it was at the end. The stream itself when that group is empty.
 */
export function placeTaker(streams: readonly Listed[], id: string): string {
  const at = streams.findIndex((stream) => stream.id === id);
  const left = streams.filter((stream) => stream.id !== id && stream.enabled !== streams[at]?.enabled);
  const next = left.find((stream) => streams.indexOf(stream) > at) ?? left[left.length - 1];
  return next?.id ?? id;
}
