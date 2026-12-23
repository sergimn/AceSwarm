import type { AcestreamClient } from "./acestream.ts";

/**
 * How often each engine is asked. Every ask makes the engine open a connection to a large website,
 * and log four lines when it can reach none, so not at every engine sample.
 */
export const CONNECTION_CHECK_MS = 60_000;

/** An engine to ask: its container's name, and its address on the engines network ("" when it has none). */
export interface ConnectionEngine {
  engine: string;
  ip: string;
}

/**
 * Asks each engine whether it is connected to the Internet (`get_network_connection_status`), for
 * the metrics only: nothing acts on the answer. The docs say no more than that it is "whether the
 * engine is connected to the Internet". In the engine's own code, the same in the x86 (3.2.11) and
 * the arm64 (3.2.17) build, each call tries a TCP connection to port 443 of www.google.com,
 * www.wikipedia.org, www.amazon.com and www.microsoft.com, in random order and for 2 s each, and the
 * engine is connected as soon as one opens. So the answer says whether the engine's path reaches
 * the web, not whether it reaches Acestream's lookup servers, and an engine that reaches none of
 * the four answers after about 8 s. The arm64 engine needs the name lookups of engine/arm64-shim.py
 * to look the four names up: its Android C library finds none (see "The arm64 shim" in docs/architecture/engines.md).
 */
export class EngineConnections {
  private readonly ace: Pick<AcestreamClient, "connected">;
  private readonly httpPort: number;
  /** What each engine said when it last answered, by container name. */
  private readonly said = new Map<string, boolean>();
  /** The engines being asked right now, by container name. */
  private readonly asking = new Set<string>();

  constructor(ace: Pick<AcestreamClient, "connected">, httpPort: number) {
    this.ace = ace;
    this.httpPort = httpPort;
  }

  /**
   * Asks each of these engines, all at once, and forgets the ones left out: they have to be all
   * the engines there are. One that has no address isn't asked, and one that is still being asked
   * from the last time isn't asked again. Engines are told apart by their container's name, which
   * a new engine of a stream changes. A canary engine's name is its path's, so a new canary that
   * starts within a minute of the last one shows that one's answer until it is asked: an answer of
   * the same path.
   */
  async sample(engines: readonly ConnectionEngine[]): Promise<void> {
    const names = new Set(engines.map(({ engine }) => engine));
    for (const engine of this.said.keys()) {
      if (!names.has(engine)) {
        this.said.delete(engine);
      }
    }
    const due = engines.filter(({ engine, ip }) => ip !== "" && !this.asking.has(engine));
    await Promise.all(due.map(async (engine) => this.ask(engine)));
  }

  /** What the engine said when it was last asked; undefined when it gave no answer, or was not asked yet. */
  of(engine: string): boolean | undefined {
    return this.said.get(engine);
  }

  private async ask({ engine, ip }: ConnectionEngine): Promise<void> {
    this.asking.add(engine);
    try {
      this.said.set(engine, await this.ace.connected(`http://${ip}:${String(this.httpPort)}`));
    } catch {
      // No answer, or one without the figure: what it said before is no longer known.
      this.said.delete(engine);
    } finally {
      this.asking.delete(engine);
    }
  }
}
