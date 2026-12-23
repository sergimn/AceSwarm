import type { EngineHandle } from "./engines.ts";
import type { EngineMove } from "./stream-engines.ts";

/**
 * The move ends on the engine the stream plays from, with the session it has there: the path's
 * shared engine is current again (it was replaced, and the stream came back to it). The stream's
 * session is on it already, and another of the same content would be a second one, which the stop
 * of either ends (the engine ends every session of a content when one of them stops). An engine
 * that came back on another address no longer has the session.
 */
export function staysOn(move: Pick<EngineMove, "from" | "session">, engine: EngineHandle): boolean {
  return (
    move.session !== undefined && engine.containerId === move.from.containerId && engine.baseUrl === move.from.baseUrl
  );
}
