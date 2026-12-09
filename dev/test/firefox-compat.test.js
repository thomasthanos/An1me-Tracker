// Pins what keeps the extension loadable and functional in Firefox MV3.
//
//   node dev/test/firefox-compat.test.js
//
// Firefox MV3 runs background scripts in an event page (`window` and `document` defined, no
// `importScripts`), replaces `sidePanel` / `side_panel` with `sidebar_action`, uses `moz-extension:`
// URLs, and rejects Chromium-only `notifications.create` fields (`buttons`, `requireInteraction`).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { execFileSync } = require("node:child_process");

const REPO = path.join(__dirname, "../..");

let failures = 0;
function check(label, actual, expected) {
  try {
    assert.deepStrictEqual(actual === undefined ? actual : JSON.parse(JSON.stringify(actual)), expected);
    console.log(`  PASS  ${label}`);
  } catch {
    failures++;
    console.log(`  FAIL  ${label}`);
    console.log(`        expected ${JSON.stringify(expected)}`);
    console.log(`        actual   ${JSON.stringify(actual)}`);
  }
}

(async () => {
  execFileSync(process.execPath, [path.join(REPO, "dev/scripts/package.js"), "--target", "firefox", "--zip"], {
    stdio: "pipe",
  });

  const source = JSON.parse(fs.readFileSync(path.join(REPO, "manifest.json"), "utf8"));
  const outDir = path.join(REPO, "dist/an1me-tracker-firefox");
  const packaged = JSON.parse(fs.readFileSync(path.join(outDir, "manifest.json"), "utf8"));
  const zipPath = path.join(REPO, `dist/an1me-tracker-firefox-${source.version}.zip`);

  check("Firefox zip exists", fs.existsSync(zipPath), true);
  check(
    "Firefox manifest drops sidePanel permission and side_panel key",
    [packaged.permissions.includes("sidePanel"), "side_panel" in packaged],
    [false, false],
  );
  check("Firefox manifest keeps every other permission", packaged.permissions, source.permissions.filter((p) => p !== "sidePanel"));
  check("Firefox manifest configures sidebar_action", packaged.sidebar_action?.default_panel, "popup.html");
  check("Firefox manifest drops service_worker in favor of background.scripts", "service_worker" in (packaged.background || {}), false);
  check("Firefox manifest ends background.scripts with background.js", packaged.background?.scripts?.at(-1), "background.js");
  check(
    "Firefox manifest sets gecko id and strict_min_version",
    [typeof packaged.browser_specific_settings?.gecko?.id, !!packaged.browser_specific_settings?.gecko?.strict_min_version],
    ["string", true],
  );
  check("Firefox package excludes native iOS icon sources", fs.existsSync(path.join(outDir, "src/icons/ios")), false);
  check("Firefox package includes runtime icons", fs.existsSync(path.join(outDir, "src/icons/icon128.png")), true);

  // Verify every script listed in background.scripts executes cleanly in a Firefox event-page environment
  // (window + document defined, moz-extension: protocol, no importScripts).
  const event = () => ({ addListener() {}, removeListener() {} });
  const errors = [];
  const createdNotifications = [];
  const chromeMock = {
    action: { openPopup: async () => {} },
    alarms: { onAlarm: event(), get: async () => null, clear: async () => true, create: async () => {} },
    declarativeNetRequest: { getEnabledRulesets: async () => ["an1me_headers"] },
    identity: { getRedirectURL: () => "https://test.extensions.allizom.org/" },
    notifications: {
      create: (id, opts, cb) => {
        createdNotifications.push({ id, opts });
        cb?.(id);
      },
      clear: (_id, cb) => cb?.(true),
      getAll: (cb) => cb?.({}),
      onClicked: event(),
      onButtonClicked: event(),
    },
    permissions: { contains: (_d, cb) => cb?.(true), onAdded: event(), onRemoved: event() },
    runtime: {
      getManifest: () => packaged,
      getPlatformInfo: (cb) => cb?.({ os: "win" }),
      getURL: (p) => `moz-extension://test-uuid/${p}`,
      onConnect: event(),
      onInstalled: event(),
      onMessage: event(),
      onStartup: event(),
      sendMessage: (_m, cb) => cb?.({}),
    },
    storage: {
      local: {
        get: (_keys, cb) => cb?.({}),
        set: (_items, cb) => cb?.(),
        remove: (_keys, cb) => cb?.(),
      },
      onChanged: event(),
    },
    tabs: { create: async () => ({ id: 1 }), get: async () => null, onRemoved: event(), onUpdated: event(), query: async () => [] },
  };
  const sandbox = {
    chrome: chromeMock,
    console: { ...console, error: (...args) => errors.push(args.join(" ")) },
    document: { documentElement: { classList: { add() {} } }, visibilityState: "visible" },
    location: new URL("moz-extension://test-uuid/_generated_background_page.html"),
    URL,
    URLSearchParams,
    AbortController,
    Response,
    Headers,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: async () => new Response("{}"),
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  for (const rel of packaged.background.scripts) {
    new vm.Script(fs.readFileSync(path.join(outDir, rel), "utf8"), { filename: rel }).runInContext(sandbox);
  }
  check("Firefox event page loads all background.scripts without boot-check or runtime errors", errors, []);

  await sandbox.AnimeTrackerNotificationCoordinator.notifyEpisodes([
    { slug: "naruto", episode: 1, title: "Naruto", behind: 1 },
  ]);
  check("Firefox notifications strip unsupported requireInteraction and buttons", [
    createdNotifications.length,
    "requireInteraction" in (createdNotifications[0]?.opts || {}),
    "buttons" in (createdNotifications[0]?.opts || {}),
  ], [1, false, false]);

  // Verify popup boot-check accepts moz-extension: without flagging missing content modules.
  const popupErrors = [];
  const popupSandbox = {
    console: { ...console, error: (...args) => popupErrors.push(args.join(" ")) },
    location: new URL("moz-extension://test-uuid/popup.html"),
    window: {
      AnimeTracker: {
        CONFIG: {},
        SETTING_KEYS: {},
        AuthEnv: {},
        Storage: {},
        LibraryMutations: {},
        LibraryLoadController: {},
        SyncStatusController: {},
        AnimeResolver: {},
        StatsEngine: {},
        BadgeEngine: {},
        GoalEngine: {},
        ProgressInsights: {},
        GoalsView: {},
        UIHelpers: {},
        AnimeCardRenderer: {},
      },
    },
  };
  popupSandbox.self = popupSandbox.window;
  popupSandbox.globalThis = popupSandbox;
  vm.createContext(popupSandbox);
  new vm.Script(fs.readFileSync(path.join(outDir, "src/common/boot-check.js"), "utf8"), {
    filename: "src/common/boot-check.js",
  }).runInContext(popupSandbox);
  check("popup boot-check recognizes moz-extension:", popupErrors, []);

  console.log(failures === 0 ? "\nPASS" : `\nFAIL (${failures})`);
  process.exit(failures === 0 ? 0 : 1);
})();
