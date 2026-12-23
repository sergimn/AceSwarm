import { envBool, envInt, envList, parseEnv } from "@aceswarm/shared/env";
import { z } from "zod";

// What the stack fixes: compose.yaml, the image and the controller rely on these.
export const PORT = 8082;
/** Directory with the WireGuard profiles (shared read-only with the controller). */
export const WIREGUARD_DIR = "/config/wireguard";
export const RUNTIME_DIR = "/run/aceswarm";
export const GEOIP_DB = "/var/lib/aceswarm/geoip/dbip-country-lite.mmdb";

/** Monthly DB-IP Lite country database (CC BY 4.0), downloaded when missing or outdated. */
export const GEOIP_URL_TEMPLATE = "https://download.db-ip.com/free/dbip-country-lite-{YYYY}-{MM}.mmdb.gz";
/** A tunnel without a handshake for this long is considered down. */
export const HANDSHAKE_MAX_AGE_SECONDS = 180;
/** Remote ports that are services rather than peers (DNS, HTTP, HTTPS). */
export const IGNORED_PEER_PORTS: readonly number[] = [53, 80, 443];

const schema = z.object({
  /** Subnet of the engines network; the interface holding an address in it faces the engines. */
  ENGINE_SUBNET: z.cidrv4().default("172.31.250.0/24"),
  PROBE_TARGETS: envList(["1.1.1.1", "9.9.9.9"]),
  /** How often every path is probed. Only the E2E stack sets it, to test faster. */
  PROBE_INTERVAL_SECONDS: envInt(15),
  /** How often the connection table is sampled. Only the E2E stack sets it, to test faster. */
  PEERS_INTERVAL_SECONDS: envInt(5),
  GEOIP_DOWNLOAD: envBool(true),
  /** Fixed countries for some addresses, as `ip=CC` items. Only the E2E stack sets it. */
  GEOIP_STATIC: envList([]),
  /** iptables flavour; use `iptables-legacy` on hosts whose kernel lacks nf_tables. */
  IPTABLES: z.enum(["iptables", "iptables-nft", "iptables-legacy"]).default("iptables"),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  return parseEnv(schema, env);
}
