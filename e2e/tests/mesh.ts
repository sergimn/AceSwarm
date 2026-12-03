import { execFileSync } from "node:child_process";
import { expect, type APIRequestContext } from "@playwright/test";
import { serviceNetworkIp } from "./helpers.ts";

/**
 * The other runners, as this runner reaches them through the mesh (e2e/mesh.sh). Each one
 * shares files on port 18999; the broadcast runner also runs the tracker on port 7700.
 */
export const MESH = {
  self: process.env["MESH_SELF_IP"] ?? "192.0.2.3",
  wg: process.env["MESH_WG_IP"] ?? "192.0.2.1",
  source: process.env["MESH_SOURCE_IP"] ?? "192.0.2.2",
};

/** Every address of the mesh (e2e/mesh.sh): all that the stack reaches on the other runners. */
const MESH_RANGE = "192.0.2.0/24";

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) {
    throw new Error(`${url}: HTTP ${String(response.status)}`);
  }
  return await response.text();
}

/** This runner's mesh role: `stack`, `stack-podman` on the rootless Podman runner, or `stack-arm64` on the arm64 runner. */
const ROLE = process.env["MESH_ROLE"] ?? "stack";

/** The client profile the WireGuard server on the other runner generated for this runner. */
export async function remoteWireguardProfile(): Promise<string> {
  return await fetchText(`http://${MESH.wg}:18999/client-${ROLE}.conf`);
}

export interface Broadcast {
  /** The source's name on the broadcast runner (bc1, bc2, ...). */
  name: string;
  infohash: string;
  /** What acestream:// links carry. Players resolve it through Acestream's lookup service. */
  contentId: string;
}

/** The dummy broadcasts on the broadcast runner (e2e/broadcast.sh), at least `count` of them. */
export async function broadcasts(count: number): Promise<Broadcast[]> {
  const all = JSON.parse(await fetchText(`http://${MESH.source}:18999/broadcasts.json`)) as Broadcast[];
  // Each stack runner plays its own broadcasts (E2E_BROADCASTS, like "bc4,bc5,bc6"), so the
  // tracker's announces for them come from this runner's engines only.
  const mine = process.env["E2E_BROADCASTS"]?.split(",");
  const list = mine === undefined ? all : all.filter((broadcast) => mine.includes(broadcast.name));
  expect(list.length).toBeGreaterThanOrEqual(count);
  for (const broadcast of list) {
    expect(broadcast.infohash).toMatch(/^[0-9a-f]{40}$/);
    expect(broadcast.contentId).toMatch(/^[0-9a-f]{40}$/);
  }
  return list;
}

export interface Announce {
  ip: string;
  port: number;
  firstSeen: string;
  lastSeen: string;
}

/** Every address that announced the infohash to the broadcast runner's tracker. */
export async function announces(infohash: string): Promise<Announce[]> {
  const stats = JSON.parse(await fetchText(`http://${MESH.source}:7700/stats`)) as Record<string, Announce[]>;
  return stats[infohash] ?? [];
}

/**
 * The tracker's time of the latest announce from an address, or "" if it never announced. Tests
 * compare two of these instead of using this runner's clock, which may differ from the tracker's.
 */
export async function lastAnnounce(infohash: string, ip: string): Promise<string> {
  const times = (await announces(infohash)).filter((announce) => announce.ip === ip).map(({ lastSeen }) => lastSeen);
  // ISO 8601 times in UTC sort as strings.
  return times.toSorted((a, b) => a.localeCompare(b, "en")).at(-1) ?? "";
}

const PODMAN = process.env["E2E_RUNTIME"] === "podman";

/**
 * iptables where this runner's container traffic is forwarded: the host's DOCKER-USER chain with
 * Docker, the FORWARD chain of rootless Podman's network namespace with Podman (e2e/podman.sh).
 * Either one sees the containers' traffic only, not the runner's own.
 */
function iptables(args: string[], options: { stdio?: "ignore" } = {}): void {
  execFileSync(PODMAN ? "e2e/podman.sh" : "sudo", ["iptables", ...args], options);
}

/** Adds or removes a DROP rule for traffic this runner's containers forward. */
function setForwardDrop(match: string[], drop: boolean, target: string[] = ["DROP"]): void {
  const chain = PODMAN ? "FORWARD" : "DOCKER-USER";
  const rule = [chain, ...match, "-m", "comment", "--comment", "aceswarm-e2e", "-j", ...target];
  const present = (): boolean => {
    try {
      iptables(["-C", ...rule], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };
  if (drop && !present()) {
    iptables(["-I", ...rule]);
  }
  while (!drop && present()) {
    iptables(["-D", ...rule]);
  }
}

/**
 * Drops traffic from this runner's containers to the broadcast runner, like an ISP blocking the
 * swarm. It only affects forwarded traffic, so the gateway's direct path loses the broadcasts
 * while WireGuard (to the other runner) and the tests' own requests still work. The direct path
 * still answers the gateway's pings, which go to the WireGuard server's runner.
 */
export function setDirectPathBlocked(blocked: boolean): void {
  setForwardDrop(["-d", `${MESH.source}/32`], blocked);
}

/** The rule of `setDirectLookupBlocked` while it is in place, to remove it as it was added. */
const directLookup: { rule?: string[] | undefined } = {};

/**
 * Drops the TCP connections that leave the gateway's own network (the direct path) for anything
 * outside the mesh, like a connection that blocks Acestream's lookup servers and nothing else. On
 * these runners the lookup service is the only TCP service an engine needs outside the mesh: the
 * broadcasts, the tracker and the gateway's probe target are on it. So the direct path keeps its
 * peers and its probe score, and an engine on it still can't load a content it doesn't have yet.
 * A WireGuard path keeps everything: its packets go to the WireGuard server's runner, on the mesh,
 * and they are UDP. So is DNS, which still answers on the direct path.
 */
export function setDirectLookupBlocked(blocked: boolean): void {
  if (directLookup.rule === undefined) {
    // Only the gateway is on that network, so its address there stands for the whole direct path.
    const gateway = serviceNetworkIp("netgw", "egress");
    expect(gateway, "the gateway's address on its egress network").toMatch(/^\d{1,3}(\.\d{1,3}){3}$/);
    directLookup.rule = ["-s", `${gateway}/32`, "-p", "tcp", "!", "-d", MESH_RANGE];
  }
  setForwardDrop(directLookup.rule, blocked);
  if (!blocked) {
    directLookup.rule = undefined;
  }
}

/**
 * Experiment (never merged): like `setDirectLookupBlocked`, but each connection is refused with a
 * TCP reset instead of dropped, so the engine learns at once that the server cannot be reached.
 */
export function setDirectLookupRefused(refused: boolean): void {
  const gateway = serviceNetworkIp("netgw", "egress");
  expect(gateway, "the gateway's address on its egress network").toMatch(/^\d{1,3}(\.\d{1,3}){3}$/);
  setForwardDrop(["-s", `${gateway}/32`, "-p", "tcp", "!", "-d", MESH_RANGE], refused, [
    "REJECT",
    "--reject-with",
    "tcp-reset",
  ]);
}

/**
 * Drops traffic from this runner's containers to one broadcast's source engine (its P2P port,
 * 776(3+N) for bcN), like a swarm that dries up for that stream only. The other broadcasts, which
 * an engine shared by several streams also plays, keep working.
 */
export function setBroadcastBlocked(broadcast: Broadcast, blocked: boolean): void {
  const port = String(7763 + Number.parseInt(broadcast.name.replace(/^bc/, ""), 10));
  for (const protocol of ["tcp", "udp"]) {
    setForwardDrop(["-d", `${MESH.source}/32`, "-p", protocol, "--dport", port], blocked);
  }
}

/**
 * Stops or starts a broadcast's input on the broadcast runner (through its tracker): its source
 * engine then sends nothing new, while it keeps its peers and the old window it has, as a
 * broadcast that stops does. Playing engines keep their connections and their live edge stops.
 */
export async function setBroadcastInput(broadcast: Broadcast, on: boolean): Promise<void> {
  await controlInput(broadcast, on ? "start" : "stop");
}

/** What a broadcast's stream carries, and on which PIDs (see `start_input` in e2e/broadcast.sh). */
export type BroadcastLayout = "default" | "moved" | "hevc";

/**
 * Starts a broadcast's input again with another layout, on the broadcast runner (through its
 * tracker): H.264 video on PID 256 ("default"), the same on PID 211 ("moved"), or HEVC video on
 * PID 211 ("hevc"). Its source engine reads on from the new input, so playing engines keep their
 * session and get a stream whose video moves to another PID or codec in the middle, under program
 * tables whose version stays the same.
 */
export async function setBroadcastLayout(broadcast: Broadcast, layout: BroadcastLayout): Promise<void> {
  await controlInput(broadcast, `layout/${layout}`);
}

async function controlInput(broadcast: Broadcast, action: string): Promise<void> {
  const url = `http://${MESH.source}:7700/inputs/${broadcast.name}/${action}`;
  const response = await fetch(url, { method: "POST", signal: AbortSignal.timeout(40_000) });
  if (!response.ok) {
    throw new Error(`${url}: HTTP ${String(response.status)} ${await response.text()}`);
  }
}

/**
 * Drops the gateway's WireGuard packets to the WireGuard server, like a VPN provider that went
 * away: the tunnel stops working and its path goes down. The direct path keeps working.
 */
export function setVpnServerUnreachable(unreachable: boolean): void {
  setForwardDrop(["-d", `${MESH.wg}/32`, "-p", "udp", "--dport", "51820"], unreachable);
}

/** Fetches the stream's full-quality HLS playlist and its newest segment. */
export async function newestSegment(request: APIRequestContext, playlistUrl: string): Promise<Buffer> {
  const playlist = await (await request.get(playlistUrl)).text();
  const segments = playlist.split("\n").filter((line) => line.length > 0 && !line.startsWith("#"));
  const newest = segments.at(-1);
  expect(newest, playlist).toBeDefined();
  const response = await request.get(new URL(newest!, new URL(playlistUrl, "http://host")).pathname);
  expect(response.ok()).toBe(true);
  return await response.body();
}
