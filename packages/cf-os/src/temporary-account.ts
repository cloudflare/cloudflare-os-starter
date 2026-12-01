// `--temporary`: a Cloudflare temporary preview account, for running cf-os with no Cloudflare
// credentials at all (a workshop, a first try). Wrangler creates the account (its hidden
// `--temporary` and `--event-code` flags) and caches it, token included, in
// `wrangler-temporary-account.toml` in its global config directory. Its token and ID are then
// exported as `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, which every `cf` and `wrangler`
// call cf-os makes inherits. The account expires unless claimed at the URL printed.
//
// Wrangler only creates one when it finds no other credentials, so a set `CLOUDFLARE_API_TOKEN`, or
// a `wrangler login`, makes the creation fail with wrangler's own message.

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { localBin } from "./local-bin.ts";
import { defaultSpawn, succeeded, type SpawnTool } from "./tools.ts";

export interface TemporaryAccount {
  id: string;
  name: string;
  apiToken: string;
  /** When the account is deleted unless claimed. */
  expiresAt: string;
  /** Where to claim it, which keeps it. */
  claimUrl: string;
  claimExpiresAt: string;
}

export interface TemporaryAccountDeps {
  env: NodeJS.ProcessEnv;
  home: string;
  platform: NodeJS.Platform;
  spawn: SpawnTool;
  read(path: string): string | undefined;
  isDirectory(path: string): boolean;
  now(): number;
}

const defaults = (): TemporaryAccountDeps => ({
  env: process.env,
  home: homedir(),
  platform: process.platform,
  spawn: defaultSpawn(),
  read: (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  },
  isDirectory: (path) => statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false,
  now: Date.now,
});

/**
 * Wrangler's global config directory, as its `getGlobalConfigPath` finds it: `~/.wrangler` when that
 * exists, else the platform's config directory for `.wrangler` (xdg-app-paths).
 */
export function wranglerConfigDir(deps: Pick<TemporaryAccountDeps, "env" | "home" | "platform" | "isDirectory">): string {
  const legacy = join(deps.home, ".wrangler");
  if (deps.isDirectory(legacy)) return legacy;
  if (deps.platform === "darwin") return join(deps.home, "Library", "Preferences", ".wrangler");
  if (deps.platform === "win32") {
    return join(deps.env.APPDATA ?? join(deps.home, "AppData", "Roaming"), ".wrangler", "Config");
  }
  return join(deps.env.XDG_CONFIG_HOME || join(deps.home, ".config"), ".wrangler");
}

/**
 * The account in wrangler's cache file, or undefined when there is none, it is incomplete, or it or
 * its claim has expired (wrangler then creates a new one). The file is the flat TOML wrangler writes:
 * `[account]` and `[claim]` tables of string keys.
 */
export function parseTemporaryAccount(toml: string, now: number): TemporaryAccount | undefined {
  const tables: Record<string, Record<string, string>> = {};
  let table: Record<string, string> | undefined;
  for (const line of toml.split(/\r?\n/)) {
    const header = /^\s*\[([\w-]+)\]\s*$/.exec(line);
    if (header) {
      table = tables[header[1]] = {};
      continue;
    }
    const pair = /^\s*([\w-]+)\s*=\s*(".*")\s*$/.exec(line);
    if (pair && table) {
      try {
        table[pair[1]] = JSON.parse(pair[2]);
      } catch {
        // A value this reader cannot take is left out, and the account then reads as incomplete.
      }
    }
  }
  const { account = {}, claim = {} } = tables;
  const future = (at: string | undefined) => at !== undefined && Date.parse(at) > now;
  if (!account.id || !account.apiToken || !account.name || !claim.url) return undefined;
  if (!future(account.expiresAt) || !future(claim.expiresAt)) return undefined;
  return {
    id: account.id,
    name: account.name,
    apiToken: account.apiToken,
    expiresAt: account.expiresAt,
    claimUrl: claim.url,
    claimExpiresAt: claim.expiresAt,
  };
}

/** The cache file for the API environment wrangler targets, as its `getTemporaryAccountConfigFile` names it. */
function cacheFile(deps: Pick<TemporaryAccountDeps, "env" | "home" | "platform" | "isDirectory">): string {
  const environment = deps.env.WRANGLER_API_ENVIRONMENT ?? "production";
  const name = environment === "production" ? "wrangler-temporary-account.toml" : `wrangler-temporary-account.${environment}.toml`;
  return join(wranglerConfigDir(deps), name);
}

/**
 * The temporary account to run against: wrangler's cached one, else one wrangler creates now, for
 * `eventCode`'s event when given (an event code only applies to a new account). Throws when there
 * are other credentials, or wrangler fails or leaves no account behind.
 */
export async function temporaryAccount(
  root: string,
  eventCode: string | undefined,
  overrides: Partial<TemporaryAccountDeps> = {},
): Promise<{ account: TemporaryAccount; created: boolean }> {
  const deps = { ...defaults(), ...overrides };
  if (deps.env.CLOUDFLARE_API_TOKEN) {
    throw new Error("--temporary is for running without Cloudflare credentials, and CLOUDFLARE_API_TOKEN is set. Unset it, or drop --temporary.");
  }
  const file = cacheFile(deps);
  const cached = () => {
    const text = deps.read(file);
    return text === undefined ? undefined : parseTemporaryAccount(text, deps.now());
  };
  const existing = cached();
  if (existing) return { account: existing, created: false };

  // Any wrangler command taking `--temporary` creates the account; this one only lists, in it.
  const args = ["kv", "namespace", "list", "--temporary", ...eventCode ? ["--event-code", eventCode] : []];
  const [command, argv] = await localBin(root, "wrangler", args);
  // An ambient account ID would point the listing at an account the new one cannot read.
  const { CLOUDFLARE_ACCOUNT_ID: _ambient, ...env } = deps.env;
  const result = deps.spawn(command, argv, { cwd: root, capture: false, env });
  if (!succeeded(result)) {
    throw new Error(
      `wrangler could not create a temporary account${result.error ? `: ${result.error.message}` : " (its output is above)"}. ` +
      "If you are signed in to wrangler, `pnpm exec wrangler logout` first, or drop --temporary.");
  }
  const created = cached();
  if (!created) throw new Error(`wrangler reported success, but left no temporary account in ${file}.`);
  return { account: created, created: true };
}
