// Builds the extension package: only the files the browser loads, nothing from the repo around them.
//
//   node dev/scripts/package.js                  → dist/an1me-tracker/          (Chrome: load it unpacked)
//   node dev/scripts/package.js --target safari  → dist/an1me-tracker-safari/   (input for Safari's packager)
//   node dev/scripts/package.js --target firefox → dist/an1me-tracker-firefox/  (Firefox: load temporary or zip)
//   add --zip                                → also dist/<folder>-<version>.zip
//
// Screenshots, tests, docs and agent notes live next to the extension in the repo but are never read
// at runtime. The package is an allowlist of runtime entries, and every file the manifest, popup.html
// and background.js point at is checked to exist in it, so a missing file fails here, not in the browser.
//
// Target packages reuse the same source extension with browser-specific manifest transforms;
// the runtime code feature-detects those APIs, so there is no second manifest to keep in step.
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.join(__dirname, "../..");
const DIST = path.join(ROOT, "dist");
const targetIndex = process.argv.indexOf("--target");
const TARGET = targetIndex > -1 ? process.argv[targetIndex + 1] : "chrome";
if (!["chrome", "safari", "firefox"].includes(TARGET)) {
  throw new Error(`Unknown --target ${TARGET} (chrome, safari, or firefox)`);
}
const NAME = TARGET === "chrome" ? "an1me-tracker" : `an1me-tracker-${TARGET}`;
const OUT = path.join(DIST, NAME);
const RUNTIME_ENTRIES = ["manifest.json", "background.js", "popup.html", "src"];

const FIREFOX_GECKO_ID = "an1me-tracker@thomasthanos.github.io";
const UNSUPPORTED_FIREFOX_PERMISSIONS = Object.freeze(["sidePanel"]);

// Safari has no identity (Google / AniList OAuth), notifications or side panel APIs, and its host set is
// decided by ios-permissions.js rather than by whatever the desktop manifest happens to require: the two
// builds answer to different questions, and the iOS list is the one the native app also shows the user.
const { toSafariManifest } = require("./ios-permissions");

function copyEntry(relPath) {
  const from = path.join(ROOT, relPath);
  if (!fs.existsSync(from)) throw new Error(`Runtime entry missing: ${relPath}`);
  // Native host artwork is consumed by setup-ios-icons/UI from the repository,
  // not by the extension. Keep several MB of previews and Composer sources out of its bundle.
  const nativeIcons = path.join(ROOT, "src/icons/ios");
  fs.cpSync(from, path.join(OUT, relPath), {
    recursive: true,
    filter: source => source !== nativeIcons && !source.startsWith(nativeIcons + path.sep),
  });
}

function manifestReferences(manifest) {
  const refs = new Set();
  const add = (value) => value && refs.add(value);
  Object.values(manifest.icons || {}).forEach(add);
  Object.values(manifest.action?.default_icon || {}).forEach(add);
  add(manifest.action?.default_popup);
  add(manifest.side_panel?.default_path);
  add(manifest.sidebar_action?.default_panel);
  Object.values(manifest.sidebar_action?.default_icon || {}).forEach(add);
  add(manifest.background?.service_worker);
  for (const bgScript of manifest.background?.scripts || []) add(bgScript);
  for (const script of manifest.content_scripts || []) {
    (script.js || []).forEach(add);
    (script.css || []).forEach(add);
  }
  for (const entry of manifest.web_accessible_resources || []) (entry.resources || []).forEach(add);
  for (const rules of manifest.declarative_net_request?.rule_resources || []) add(rules.path);
  return refs;
}

// Paths are returned relative to the package root, so a page in a subfolder can use "../" references.
function htmlReferences(htmlPath) {
  const html = fs.readFileSync(htmlPath, "utf8");
  const base = path.posix.dirname(path.relative(OUT, htmlPath).split(path.sep).join("/"));
  const refs = new Set();
  for (const match of html.matchAll(/<(?:script|link|img)\b[^>]*\b(?:src|href)="([^"]+)"/g)) {
    if (!/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(match[1])) refs.add(path.posix.join(base, match[1]));
  }
  return refs;
}

function importScriptsReferences(jsPath) {
  const js = fs.readFileSync(jsPath, "utf8");
  const refs = new Set();
  for (const call of js.matchAll(/importScripts\(([^)]*)\)/g)) {
    for (const arg of call[1].matchAll(/"([^"]+)"/g)) refs.add(arg[1]);
  }
  return refs;
}

function zipPackage(version) {
  const zipPath = path.join(DIST, `${NAME}-${version}.zip`);
  fs.rmSync(zipPath, { force: true });
  const entries = fs.readdirSync(OUT);
  if (process.platform === "win32") {
    try {
      execFileSync("tar", ["-a", "-c", "-f", zipPath, ...entries], { cwd: OUT });
    } catch {
      const escapedOut = OUT.replace(/'/g, "''");
      const escapedZip = zipPath.replace(/'/g, "''");
      execFileSync("powershell", [
        "-NoProfile",
        "-Command",
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('${escapedOut}', '${escapedZip}')`
      ]);
    }
  } else {
    execFileSync("zip", ["-qr", zipPath, ...entries], { cwd: OUT });
  }
  return zipPath;
}

function toFirefoxManifest(manifest, bgScripts) {
  const firefox = {
    ...manifest,
    permissions: (manifest.permissions || []).filter((p) => !UNSUPPORTED_FIREFOX_PERMISSIONS.includes(p)),
  };
  const sidebarPanel = manifest.side_panel?.default_path || manifest.action?.default_popup || "popup.html";
  delete firefox.side_panel;
  firefox.sidebar_action = {
    default_panel: sidebarPanel,
    default_title: manifest.name || "An1me.to Tracker",
    ...(manifest.action?.default_icon ? { default_icon: manifest.action.default_icon } : {}),
  };
  const entry = manifest.background?.service_worker || "background.js";
  firefox.background = {
    scripts: [...bgScripts, entry],
  };
  firefox.browser_specific_settings = {
    gecko: {
      id: FIREFOX_GECKO_ID,
      strict_min_version: "140.0",
    },
  };
  return firefox;
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
RUNTIME_ENTRIES.forEach(copyEntry);

const manifestPath = path.join(OUT, "manifest.json");
let manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const bgImports = importScriptsReferences(path.join(OUT, "background.js"));
if (TARGET === "safari") {
  manifest = toSafariManifest(manifest);
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
} else if (TARGET === "firefox") {
  manifest = toFirefoxManifest(manifest, bgImports);
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}
const references = new Set([
  ...manifestReferences(manifest),
  ...htmlReferences(path.join(OUT, "popup.html")),
  ...bgImports,
]);
const missing = [...references].filter((ref) => !fs.existsSync(path.join(OUT, ref)));
if (missing.length > 0) {
  console.error(`Package references files that are not in it:\n  ${missing.join("\n  ")}`);
  process.exit(1);
}

console.log(`Packaged ${manifest.version} → ${path.relative(ROOT, OUT)} (${references.size} referenced files verified)`);
if (process.argv.includes("--zip")) console.log(`Zipped → ${path.relative(ROOT, zipPackage(manifest.version))}`);
