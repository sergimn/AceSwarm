import type { Settings, WireguardProfileView } from "@aceswarm/shared/api-types";
import type { Logger } from "@aceswarm/shared/logger";
import { DIRECT_PATH_ID, wireguardPathId, type NetworkPolicy } from "@aceswarm/shared/network-policy";
import { Mutex } from "./json-file.ts";
import type { NetworkPolicyStore } from "./network-policy-store.ts";
import type { SettingsStore } from "./settings-store.ts";
import type { WireguardStore } from "./wireguard-store.ts";

/** A change the network policy does not allow, such as WireGuard only without any profile. */
export class NetworkPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NetworkPolicyError";
  }
}

/** A favourite path that is neither the direct path nor a WireGuard profile's. */
export class UnknownPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnknownPathError";
  }
}

/** What changing the settings, the network policy and the WireGuard profiles needs. */
export interface NetworkChangesDeps {
  settingsStore: SettingsStore;
  wireguard: WireguardStore;
  policy: NetworkPolicyStore;
  logger: Logger;
  /** Has the gateway load the policy and profiles again, and asks it for its paths. */
  reloadGateway: () => Promise<void>;
}

/**
 * Changes to the settings, the network policy and the WireGuard profiles (see `Orchestrator`).
 * Those that depend on each other are made one at a time.
 */
export class NetworkChanges {
  private readonly deps: NetworkChangesDeps;
  private readonly logger: Logger;
  /** Serializes policy and profile changes, so "WireGuard only needs a profile" always holds. */
  private readonly networkChanges = new Mutex();

  constructor(deps: NetworkChangesDeps) {
    this.deps = deps;
    this.logger = deps.logger;
  }

  /**
   * Changes settings. Turning engine sharing on or off takes effect on every stream's next check:
   * each one moves to the kind of engine the setting asks for without losing its picture. Turning
   * hot standby on or off starts or removes every stream's standbys on its next check. A favourite
   * path has to be the direct path or a WireGuard profile's; it may be down, or off: streams move
   * to it once they may and it is stable (see `StreamFailover.moveToFavourite`).
   */
  async updateSettings(patch: Partial<Settings>): Promise<Settings> {
    const favourite = patch.favouritePath;
    if (favourite === undefined || favourite === null || favourite === DIRECT_PATH_ID) {
      return this.saveSettings(patch);
    }
    // With the profile changes: a profile removed meanwhile would leave its path the favourite.
    return this.networkChanges.run(async () => {
      const profiles = await this.deps.wireguard.list();
      if (profiles.every((profile) => wireguardPathId(profile.name) !== favourite)) {
        throw new UnknownPathError(`There is no network path "${favourite}".`);
      }
      return this.saveSettings(patch);
    });
  }

  private async saveSettings(patch: Partial<Settings>): Promise<Settings> {
    const before = this.deps.settingsStore.get();
    const after = await this.deps.settingsStore.update(patch);
    if (after.sharedEngines !== before.sharedEngines) {
      this.logger.info({ sharedEngines: after.sharedEngines }, "engine sharing changed");
    }
    if (after.hotStandby !== before.hotStandby) {
      this.logger.info({ hotStandby: after.hotStandby }, "hot standby changed");
    }
    if (after.favouritePath !== before.favouritePath) {
      this.logger.info({ favouritePath: after.favouritePath }, "favourite path changed");
    }
    return after;
  }

  /**
   * Turns WireGuard only on or off. Turning it on needs at least one profile. The gateway reloads
   * the policy right away and cuts engines off the direct path; their supervisors then move them.
   */
  async setNetworkPolicy(policy: NetworkPolicy): Promise<NetworkPolicy> {
    return this.networkChanges.run(async () => {
      const changed = policy.wireguardOnly !== this.deps.policy.get().wireguardOnly;
      // A file that could not be read is written again even with the same value, so the gateway
      // stops reporting it. Writing "on" always needs a profile.
      const save = changed || this.deps.policy.needsSave;
      if (save && policy.wireguardOnly) {
        const profiles = await this.deps.wireguard.list();
        if (profiles.length === 0) {
          throw new NetworkPolicyError("Add a WireGuard profile before turning on WireGuard only.");
        }
      }
      if (save) {
        await this.deps.policy.save(policy);
        this.logger.info({ wireguardOnly: policy.wireguardOnly }, "network policy saved");
      }
      // Also when nothing changed: saving the same value again retries a reload that failed.
      await this.deps.reloadGateway();
      return this.deps.policy.get();
    });
  }

  async saveProfile(name: string, text: string): Promise<WireguardProfileView> {
    return this.networkChanges.run(async () => {
      const profile = await this.deps.wireguard.save(name, text);
      await this.deps.reloadGateway();
      return profile;
    });
  }

  /** Removes a profile. While WireGuard only is on, the last one stays: streams would have no path. */
  async removeProfile(name: string): Promise<boolean> {
    return this.networkChanges.run(async () => {
      if (this.deps.policy.get().wireguardOnly) {
        const profiles = await this.deps.wireguard.list();
        if (profiles.length === 1 && profiles[0]?.name === name) {
          throw new NetworkPolicyError(
            "WireGuard only is on, so the last profile can't be removed. Turn WireGuard only off first.",
          );
        }
      }
      const removed = await this.deps.wireguard.remove(name);
      if (removed) {
        try {
          if (this.deps.settingsStore.get().favouritePath === wireguardPathId(name)) {
            // Its path is gone with it: a profile added under the same name later is another VPN.
            await this.saveSettings({ favouritePath: null });
          }
        } finally {
          // Also when the settings could not be saved: the gateway still runs the profile's tunnel.
          await this.deps.reloadGateway();
        }
      }
      return removed;
    });
  }
}
