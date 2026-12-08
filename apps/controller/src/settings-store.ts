import { join } from "node:path";
import { ACTIVITY_MODES, type ActivityMode, type Settings } from "@aceswarm/shared/api-types";
import { describeError } from "@aceswarm/shared/http";
import { z } from "zod";
import { Mutex, readJsonFile, writeJsonFile } from "./json-file.ts";

/**
 * The file. One from before the modes has `sharedEngines` and `hotStandby` instead of `mode`: the
 * modes replaced both, so they are left out, and such a file starts in Normal.
 */
const fileSchema = z.object({
  version: z.literal(1),
  mode: z.enum(ACTIVITY_MODES).default("normal"),
  hyperactiveUntil: z.number().nullable().default(null),
  favouritePath: z.string().min(1).nullable().default(null),
});

/** The settings, and when Hyperactive goes back to Normal, which only the controller needs. */
export interface StoredSettings extends Settings {
  /**
   * While the mode is Hyperactive, when it goes back to Normal unless asked for again (epoch
   * milliseconds); null when it never does by itself (HIPERACTIVE_TIMEOUT=0), or in Normal.
   */
  hyperactiveUntil: number | null;
}

export const DEFAULT_SETTINGS: StoredSettings = { mode: "normal", hyperactiveUntil: null, favouritePath: null };

/** Keeps the settings changed from the UI in `<data>/settings.json`, written atomically. */
export class SettingsStore {
  private readonly path: string;
  private readonly mutex = new Mutex();
  private current: StoredSettings = { ...DEFAULT_SETTINGS };

  constructor(dataDir: string) {
    this.path = join(dataDir, "settings.json");
  }

  /** Reads the file. Returns why it could not be read or understood, in which case the defaults apply. */
  async load(): Promise<string | null> {
    try {
      const raw = await readJsonFile(this.path);
      const parsed = raw === undefined ? undefined : fileSchema.safeParse(raw);
      if (parsed?.success === false) {
        return "the settings file has an unknown format";
      }
      this.current =
        parsed === undefined
          ? { ...DEFAULT_SETTINGS }
          : {
              mode: parsed.data.mode,
              hyperactiveUntil: parsed.data.hyperactiveUntil,
              favouritePath: parsed.data.favouritePath,
            };
      return null;
    } catch (error) {
      return error instanceof SyntaxError
        ? "the settings file is not valid JSON"
        : `cannot read the settings: ${describeError(error)}`;
    }
  }

  /** The settings as the API shows them. */
  get(): Settings {
    const { mode, favouritePath } = this.current;
    return { mode, favouritePath };
  }

  /** The settings with what only the controller needs. */
  stored(): StoredSettings {
    return { ...this.current };
  }

  get mode(): ActivityMode {
    return this.current.mode;
  }

  async update(patch: Partial<StoredSettings>): Promise<Settings> {
    return this.mutex.run(async () => {
      const next: StoredSettings = { ...this.current, ...patch };
      await writeJsonFile(this.path, { version: 1, ...next });
      this.current = next;
      return this.get();
    });
  }
}
