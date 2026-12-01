import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { parseTemporaryAccount, temporaryAccount, wranglerConfigDir, type TemporaryAccountDeps } from "./temporary-account.ts";

const NOW = Date.parse("2026-12-01T00:00:00Z");
const TOML = `[account]
id = "0123456789abcdef0123456789abcdef"
name = "Temporary Account"
apiToken = "tok-\\"quoted\\""
expiresAt = "2026-12-04T00:00:00Z"

[claim]
url = "https://dash.cloudflare.com/claim/abc"
expiresAt = "2026-12-04T00:00:00Z"
`;

test("parseTemporaryAccount reads wrangler's cache file", () => {
  assert.deepEqual(parseTemporaryAccount(TOML, NOW), {
    id: "0123456789abcdef0123456789abcdef",
    name: "Temporary Account",
    apiToken: 'tok-"quoted"',
    expiresAt: "2026-12-04T00:00:00Z",
    claimUrl: "https://dash.cloudflare.com/claim/abc",
    claimExpiresAt: "2026-12-04T00:00:00Z",
  });
});

test("parseTemporaryAccount drops an expired or incomplete account", () => {
  assert.equal(parseTemporaryAccount(TOML, Date.parse("2026-12-05T00:00:00Z")), undefined);
  assert.equal(parseTemporaryAccount(TOML.replace(/apiToken.*\n/, ""), NOW), undefined);
  assert.equal(parseTemporaryAccount("", NOW), undefined);
});

test("wranglerConfigDir prefers ~/.wrangler, else the platform's config directory", () => {
  const base = { env: {}, home: "/h" };
  assert.equal(wranglerConfigDir({ ...base, platform: "darwin", isDirectory: (p) => p === join("/h", ".wrangler") }), join("/h", ".wrangler"));
  assert.equal(wranglerConfigDir({ ...base, platform: "darwin", isDirectory: () => false }), join("/h", "Library", "Preferences", ".wrangler"));
  assert.equal(wranglerConfigDir({ ...base, platform: "linux", isDirectory: () => false }), join("/h", ".config", ".wrangler"));
  assert.equal(wranglerConfigDir({ env: { XDG_CONFIG_HOME: "/x" }, home: "/h", platform: "linux", isDirectory: () => false }), join("/x", ".wrangler"));
});

function deps(files: Map<string, string>, calls: string[][], create?: () => void): Partial<TemporaryAccountDeps> {
  return {
    env: { CLOUDFLARE_ACCOUNT_ID: "ambient" },
    home: "/h",
    platform: "linux",
    isDirectory: (p) => p === join("/h", ".wrangler"),
    read: (p) => files.get(p),
    now: () => NOW,
    spawn: (command, args, options) => {
      calls.push([command, ...args]);
      assert.equal(options.env?.CLOUDFLARE_ACCOUNT_ID, undefined);
      create?.();
      return { status: 0, stdout: "" };
    },
  };
}

const FILE = join("/h", ".wrangler", "wrangler-temporary-account.toml");

test("temporaryAccount reuses the cached account without running wrangler", async () => {
  const calls: string[][] = [];
  const { account, created } = await temporaryAccount("/p", "EVT", deps(new Map([[FILE, TOML]]), calls));
  assert.equal(created, false);
  assert.equal(account.id, "0123456789abcdef0123456789abcdef");
  assert.deepEqual(calls, []);
});

test("temporaryAccount has wrangler create one, for the event code", async () => {
  const files = new Map<string, string>();
  const calls: string[][] = [];
  const { created } = await temporaryAccount("/p", "EVT", deps(files, calls, () => files.set(FILE, TOML)));
  assert.equal(created, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(-6), ["kv", "namespace", "list", "--temporary", "--event-code", "EVT"]);
});

test("temporaryAccount refuses alongside CLOUDFLARE_API_TOKEN", async () => {
  await assert.rejects(temporaryAccount("/p", undefined, { ...deps(new Map(), []), env: { CLOUDFLARE_API_TOKEN: "t" } }),
    /CLOUDFLARE_API_TOKEN is set/);
});

test("temporaryAccount fails when wrangler leaves no account", async () => {
  await assert.rejects(temporaryAccount("/p", undefined, deps(new Map(), [])), /left no temporary account/);
});
