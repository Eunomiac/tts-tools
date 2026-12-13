/**
 * Smoke checks for small pure helpers (no vscode import, no TTS needed).
 * Run from packages/tts-editor after `npm run compile` (and the gateway build):
 *   node scripts/smoke-units.js
 */
/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { luaLongString } = require("../out/tts/luaString");
const { mergeLiveWithDataFileEdits } = require("../out/io/mergeObjectUpdate");
const { isExecutedSnippet, parseErrorLocation, reanchorLine } = require("../out/tts/errorLocation");
const { bundleString } = require("luabundle");
const {
  bundleLua,
  DEFAULT_GLOBAL_XML_STUB,
  findNearestBundle,
  getRootName,
  isLuabundleSource,
  looksLikeLuabundlePayload,
  looksLikeXmlIncludeStub,
  resolveGlobalObjectLua,
  resolveGlobalObjectXml,
  resolveModule,
  unbundleRootModule,
} = require("../out/io/bundle");
const {
  buildObjectSyncSummary,
  formatObjectSyncFailure,
  isObjectSyncReadyForSaveAndPlay,
} = require("../out/io/objectSyncResult");
const { parseNetstatListeningPids } = require("../../tts-gateway/dist/ports/editorPort");

const assertEq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    throw new Error(`${label}: expected ${e}, got ${a}`);
  }
};

/** Minimal Lua long-string reader: enough to prove the quoting round-trips. */
const readLuaLongString = (literal) => {
  const open = literal.match(/^\[(=*)\[/);
  if (!open) {
    throw new Error(`not a long string: ${literal}`);
  }
  const close = `]${open[1]}]`;
  let body = literal.slice(open[0].length);
  if (!body.endsWith(close) || body.slice(0, -close.length).includes(close)) {
    throw new Error(`long string closes early or not at all: ${literal}`);
  }
  body = body.slice(0, -close.length);
  return body.startsWith("\r\n") ? body.slice(2) : body.startsWith("\n") ? body.slice(1) : body;
};

for (const text of ["plain", "a]]b", "x]=]y]]z", "\nleading newline", "", "]", "ends with ]"]) {
  assertEq(readLuaLongString(luaLongString(text)), text, `luaLongString(${JSON.stringify(text)})`);
}

const netstat = [
  "  Proto  Local Address          Foreign Address        State           PID",
  "  TCP    127.0.0.1:39998        0.0.0.0:0              LISTENING       4242",
  "  TCP    0.0.0.0:39998          0.0.0.0:0              LISTENING       4242",
  "  TCP    [::1]:39998            [::]:0                 LISTENING       5151",
  "  TCP    127.0.0.1:39997        0.0.0.0:0              LISTENING       7777",
  "  TCP    127.0.0.1:51000        127.0.0.1:39998        ESTABLISHED     8888",
  "  TCP    0.0.0.0:39998          0.0.0.0:0              LISTENING       4",
].join("\r\n");
assertEq(parseNetstatListeningPids(netstat, 39998), [4242, 5151], "parseNetstatListeningPids");

// Error messages as TTS reports them.
const locationCases = [
  ["Lua Error <onObjectDrop>: Global:(17423,4-40): attempt to call a nil value at Gameboard.x", ["Global", 17423, 4, 17423, 40]],
  ["Lua Error: Global:(25012,9-25022,5): rotational-seat-layout: could not resolve", ["Global", 25012, 9, 25022, 5]],
  ["Lua Error: CSHEET_PAGE_3_PINK - 5166e7:(4423,4-4427,5): Attempt to perform", ["CSHEET_PAGE_3_PINK - 5166e7", 4423, 4, 4427, 5]],
  ["Error in Script (Global) function <onLoad>: chunk_0:(36,4):", ["chunk_0", 36, 4, 36, 4]],
  ["[Global] Lua Error <executeScript>: [Global] executeScript:(2,5-4,1): probe\n    at error", ["executeScript", 2, 5, 4, 1]],
];
for (const [text, [chunk, startLine, startColumn, endLine, endColumn]] of locationCases) {
  assertEq(parseErrorLocation(text), { chunk, startLine, startColumn, endLine, endColumn }, `parseErrorLocation(${text})`);
}
assertEq(parseErrorLocation("Lua Error <startLuaCoroutine/X>: Object reference not set"), undefined, "no location");
assertEq(isExecutedSnippet(parseErrorLocation(locationCases[4][0])), true, "isExecutedSnippet");
assertEq(isExecutedSnippet(parseErrorLocation(locationCases[0][0])), false, "not isExecutedSnippet");

// The bundled module starts at line 11 of the script TTS ran (module line 1 = ran line 11).
const ran = [...Array(10).fill("-- loader"), "local function a()", "  return 1", "end", "local function b()", "  error('boom')", "end", "return a\r"];
const file = ran.slice(10);
assertEq(reanchorLine(ran, 15, file, 5), 5, "reanchorLine unchanged");
assertEq(reanchorLine(ran, 15, ["-- new", "-- lines", ...file], 5), 7, "reanchorLine moved down");
assertEq(reanchorLine(ran, 15, file.map((l) => `  ${l}`), 5), 5, "reanchorLine reindented");
assertEq(reanchorLine(ran, 17, file, 7), 7, "reanchorLine CRLF");
assertEq(reanchorLine(ran, 15, file.filter((l) => !l.includes("boom")), 5), undefined, "reanchorLine missing");
assertEq(reanchorLine(ran, 16, ["-- new", ...file], 6), 7, "reanchorLine generic line found by context");
const shuffled = ["end", "x = 1", "end", "end", "y = 2", "end"];
assertEq(reanchorLine(ran, 16, shuffled, 2), undefined, "reanchorLine generic line without context is ambiguous");
assertEq(reanchorLine(ran, 16, shuffled, 4), 4, "reanchorLine generic line kept where expected");
assertEq(reanchorLine([...ran.slice(0, 11), ""], 12, file, 2), undefined, "reanchorLine blank");

// Update Object: data.json edits land on the live object; untouched fields stay live.
const liveObject = {
  GUID: "c81772",
  Name: "Custom_Assetbundle",
  Transform: { posX: 10, posY: 2, posZ: 3, rotY: 90, scaleX: 1, scaleY: 1, scaleZ: 1 },
  Nickname: "Signal Candle (Red)",
  Description: "",
  GMNotes: "SIGNAL_CANDLE_RED",
  Tags: ["RedObject"],
  CustomAssetbundle: { AssetbundleURL: "https://example/live", MaterialIndex: 0, TypeIndex: 0 },
  LuaScript: "live script",
  XmlUI: "<live/>",
  FogOfWar: true,
};
const baselineObject = {
  GUID: "c81772",
  Name: "Custom_Assetbundle",
  Transform: { posX: 1, posY: 2, posZ: 3, rotY: 90, scaleX: 1, scaleY: 1, scaleZ: 1 },
  Nickname: "Signal Candle (Red)",
  Description: "old",
  GMNotes: "SIGNAL_CANDLE_RED",
  Tags: ["RedObject"],
  CustomAssetbundle: { AssetbundleURL: "https://example/old", MaterialIndex: 0, TypeIndex: 0 },
  LuaScript: "file script",
  XmlUI: "<file/>",
};
const editedFile = {
  ...baselineObject,
  Description: undefined,
  Transform: { ...baselineObject.Transform, scaleY: 5 },
  CustomAssetbundle: { ...baselineObject.CustomAssetbundle, MaterialIndex: 2 },
  Tags: ["RedObject", "Lit"],
  LuaScript: "edited script that must not win",
  XmlUI: "<edited/>",
};
delete editedFile.Description;
const merged = mergeLiveWithDataFileEdits(liveObject, editedFile, baselineObject);
assertEq(merged.Transform.posX, 10, "merge keeps a live move");
assertEq(merged.Transform.scaleY, 5, "merge applies a data.json scale edit");
assertEq(merged.CustomAssetbundle.AssetbundleURL, "https://example/live", "merge keeps a live url");
assertEq(merged.CustomAssetbundle.MaterialIndex, 2, "merge applies a nested data.json edit");
assertEq(merged.Tags, ["RedObject", "Lit"], "merge applies an edited array");
assertEq(merged.LuaScript, "live script", "merge leaves the root script for the lua file");
assertEq(merged.XmlUI, "<live/>", "merge leaves the root UI for the xml file");
assertEq(merged.FogOfWar, true, "merge keeps a live-only field");
assertEq(Object.prototype.hasOwnProperty.call(merged, "Description"), false, "merge removes a key deleted from data.json");
assertEq(mergeLiveWithDataFileEdits(liveObject, baselineObject, baselineObject), liveObject, "merge with no edits keeps the live object");
assertEq(
  mergeLiveWithDataFileEdits(liveObject, editedFile, { Name: "stub", LuaScript: "x" }),
  liveObject,
  "merge ignores an incomplete snapshot"
);
assertEq(liveObject.Transform.scaleY, 1, "merge does not mutate the live object");
assertEq(baselineObject.Description, "old", "merge does not mutate the snapshot");

// Module line numbers: bundle a module and map a bundled line back to the module file.
const main = async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-tools-smoke-"));
  try {
    fs.mkdirSync(path.join(dir, "lib", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(dir, "lib", "thing.lua"), "local M = {}\n\nfunction M.fail()\n  error('THING_MARKER')\nend\n\nreturn M\n");
    fs.writeFileSync(path.join(dir, "lib", "pkg", "index.lua"), "return { 'PKG_MARKER' }\n");
    const includePaths = [path.join(dir, "?.lua")];
    const bundled = await bundleLua("local thing = require('lib.thing')\nlocal pkg = require('lib.pkg')\n", includePaths);
    const bundledLines = bundled.split("\n");

    const thingLine = bundledLines.findIndex((l) => l.includes("THING_MARKER")) + 1;
    const thing = await findNearestBundle(bundled, thingLine);
    assertEq(thing.name, "lib.thing", "findNearestBundle name");
    assertEq(thingLine - thing.offset, 4, "findNearestBundle module line");
    assertEq(getRootName(bundled), "__root", "getRootName");
    assertEq(resolveModule("lib.thing", includePaths), path.join(dir, "lib", "thing.lua"), "resolveModule file");
    assertEq(resolveModule("lib.pkg", includePaths), path.join(dir, "lib", "pkg", "index.lua"), "resolveModule index");

    assertEq(looksLikeLuabundlePayload(bundled), true, "looksLikeLuabundlePayload bundled");
    assertEq(looksLikeLuabundlePayload('require("core.global_script")\n'), false, "looksLikeLuabundlePayload stub");
    const root = unbundleRootModule(bundled);
    assertEq(looksLikeLuabundlePayload(root), false, "unbundleRootModule not still bundled");
    if (!root.includes("require('lib.thing')") && !root.includes('require("lib.thing")')) {
      throw new Error(`unbundleRootModule root missing require: ${JSON.stringify(root)}`);
    }

    const headerless = bundleString('require("lib.thing")\n', { metadata: false, paths: includePaths });
    assertEq(headerless.startsWith("-- Bundled by luabundle"), false, "headerless bundle omits metadata");
    assertEq(isLuabundleSource(headerless), true, "headerless bundle is still a bundle");
    const headerlessRoot = unbundleRootModule(headerless);
    assertEq(headerlessRoot.includes("require("), true, "headerless root recovered");
    assertEq(isLuabundleSource(headerlessRoot), false, "headerless root is source");

    const embedded =
      'do\nlocal s = "-- Bundled by luabundle {}\\nlocal __bundle_require"\nend\nrequire("lib.thing")\n';
    assertEq(looksLikeLuabundlePayload(embedded), false, "bundle text inside a string is not a bundle");
    const sessionBundle = bundleString(embedded, { metadata: false, paths: includePaths });
    assertEq(isLuabundleSource(unbundleRootModule(sessionBundle)), false, "session root is source");
    assertEq(
      resolveGlobalObjectLua('require("core.global_script")\n', sessionBundle, true).action,
      "keep",
      "preserve an existing require stub"
    );
    assertEq(
      resolveGlobalObjectLua(sessionBundle, sessionBundle, true).action,
      "refuse",
      "do not replace Global with a generated root"
    );
    const healed = resolveGlobalObjectLua(headerless, headerless, true);
    assertEq(healed.action, "write", "heal a bundle whose root is a require stub");
    if (healed.action === "write" && !healed.content.includes("require(")) {
      throw new Error(`heal wrote unexpected content: ${JSON.stringify(healed.content)}`);
    }

    const expandedHud = `${"<!-- huge expanded Global XmlUI -->\n".repeat(200)}<Panel id="HUD"/>\n`;
    assertEq(looksLikeXmlIncludeStub(DEFAULT_GLOBAL_XML_STUB), true, "default Global.xml stub is recognized");
    assertEq(looksLikeXmlIncludeStub(expandedHud), false, "expanded Global.xml dump is not a stub");
    assertEq(
      resolveGlobalObjectXml(DEFAULT_GLOBAL_XML_STUB, expandedHud, true).action,
      "keep",
      "preserve an existing Global.xml Include stub"
    );
    const healMissing = resolveGlobalObjectXml(undefined, expandedHud, true);
    assertEq(healMissing.action, "write", "create Global.xml stub when missing");
    assertEq(healMissing.kind, "stub", "missing file writes stub kind");
    assertEq(healMissing.content, DEFAULT_GLOBAL_XML_STUB, "missing file gets default Include stub");
    const healDump = resolveGlobalObjectXml(expandedHud, expandedHud, true);
    assertEq(healDump.action, "write", "heal expanded Global.xml dump back to stub");
    assertEq(healDump.kind, "stub", "dump heal writes stub kind");
    assertEq(healDump.content, DEFAULT_GLOBAL_XML_STUB, "dump heal restores default Include stub");
    const noPreserve = resolveGlobalObjectXml(DEFAULT_GLOBAL_XML_STUB, expandedHud, false);
    assertEq(noPreserve.action, "write", "without preserve, write expanded XmlUI");
    assertEq(noPreserve.kind, "expanded", "without preserve, kind is expanded");
    assertEq(noPreserve.content.includes("<Panel id=\"HUD\"/>"), true, "without preserve, content is the dump");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const ready = buildObjectSyncSummary("incremental", 40, 40, 39, []);
  assertEq(ready.incomplete, false, "complete sync is not incomplete");
  assertEq(isObjectSyncReadyForSaveAndPlay(ready), true, "complete sync is ready for Save & Play");

  const empty = buildObjectSyncSummary("incremental", 40, 1, 0, []);
  assertEq(empty.incomplete, true, "Global-only sync is incomplete");
  assertEq(isObjectSyncReadyForSaveAndPlay(empty), false, "Global-only sync blocks Save & Play");
  if (!formatObjectSyncFailure(empty).includes("incomplete")) {
    throw new Error("formatObjectSyncFailure should mention incomplete");
  }

  const short = buildObjectSyncSummary("incremental", 40, 10, 9, ["abc123: boom"]);
  assertEq(short.incomplete, true, "short count is incomplete");
  assertEq(isObjectSyncReadyForSaveAndPlay(short), false, "short count blocks Save & Play");

  const echo = buildObjectSyncSummary("echo", 5, 5, 4, []);
  assertEq(isObjectSyncReadyForSaveAndPlay(echo), true, "echo path does not block Save & Play");

  const { applyScriptsToObjectTree } = require("@tts-tools/savefile");
  const {
    listNestedOnlyStubGuids,
    buildFindParentBagsScript,
  } = require("../out/io/nestedContainerScriptsCore");
  const { collectContainedScriptStates, buildListContainerGuidsScript } = require("../out/io/expandContainedScripts");
  const { stripTtsMarkup, defaultDisplayLabel, toItalicLabel } = require("../out/io/objectDisplayCore");

  const bagTree = {
    GUID: "bag1",
    Name: "Bag",
    Nickname: "",
    Description: "",
    GMNotes: "",
    Transform: {},
    LuaScript: "bag",
    ContainedObjects: [
      {
        GUID: "nest1",
        Name: "Tile",
        Nickname: "",
        Description: "",
        GMNotes: "",
        Transform: {},
        LuaScript: "old",
      },
    ],
  };
  const nestScripts = new Map([["nest1", { script: "new-nested" }], ["other", { script: "x" }]]);
  const nestStats = applyScriptsToObjectTree(bagTree, nestScripts);
  assertEq(nestStats.updated, 1, "object-tree apply updates nested GUID");
  assertEq(bagTree.ContainedObjects[0].LuaScript, "new-nested", "nested LuaScript replaced");
  assertEq(nestScripts.has("nest1"), false, "applied GUID removed from map");
  assertEq(nestScripts.has("other"), true, "unrelated GUID remains");

  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "nested-stubs-"));
  try {
    fs.writeFileSync(path.join(stubDir, "Global.lua"), 'print("global")\n');
    fs.writeFileSync(path.join(stubDir, "Page.d405a8.lua"), 'print("page")\n');
    fs.writeFileSync(path.join(stubDir, "Live.aaaaaa.lua"), 'print("live")\n');
    const live = new Set(["aaaaaa", "-1"]);
    const { nestedOnly } = listNestedOnlyStubGuids(stubDir, [stubDir], live);
    assertEq(nestedOnly.includes("d405a8"), true, "missing live GUID is nested-only");
    assertEq(nestedOnly.includes("aaaaaa"), false, "live GUID is not nested-only");
    assertEq(nestedOnly.includes("-1"), false, "Global is never nested-only");
  } finally {
    fs.rmSync(stubDir, { recursive: true, force: true });
  }

  const findScript = buildFindParentBagsScript(["d405a8", "5166e7"]);
  if (!findScript.includes('"d405a8"') || !findScript.includes("getObjects()")) {
    throw new Error("buildFindParentBagsScript should embed GUIDs and scan containers");
  }

  const expandSeen = new Set(["live1"]);
  const expandInto = [];
  const containedByGuid = new Map();
  collectContainedScriptStates(
    {
      GUID: "bag1",
      Name: "Bag",
      ContainedObjects: [
        { GUID: "nest1", Nickname: "Lord Lucien - p.3", LuaScript: "print(1)", XmlUI: "" },
        { GUID: "live1", Nickname: "already live", LuaScript: "print(2)" },
        { GUID: "empty1", Nickname: "no script" },
      ],
    },
    expandSeen,
    expandInto,
    containedByGuid,
    "bag1"
  );
  assertEq(expandInto.length, 1, "expand collects only new scripted nested objects");
  assertEq(expandInto[0].guid, "nest1", "expand picks nested GUID");
  assertEq(expandInto[0].name, "Lord Lucien - p.3", "expand uses Nickname");
  assertEq(containedByGuid.get("nest1"), "bag1", "nested GUID maps to container");
  const listContainers = buildListContainerGuidsScript();
  if (!listContainers.includes("isContainerObject") || !listContainers.includes("getObjects()")) {
    throw new Error("buildListContainerGuidsScript should filter tags before getObjects");
  }
  const findParents = buildFindParentBagsScript(["d405a8"]);
  if (!findParents.includes("isContainerObject") || !findParents.includes('"d405a8"')) {
    throw new Error("buildFindParentBagsScript should filter tags and embed GUIDs");
  }

  assertEq(
    stripTtsMarkup("[FFDD00][b]BLOOD SURGE[/b][-]\n• LEFT-Click"),
    "BLOOD SURGE • LEFT-Click",
    "stripTtsMarkup removes color/bold tags"
  );
  assertEq(
    defaultDisplayLabel("[9E39FF][b]ROUSE[/b][-]", "Custom_Model_Bag", "abc"),
    "ROUSE",
    "defaultDisplayLabel prefers stripped nickname"
  );
  const italicBag = toItalicLabel("Bag");
  if (italicBag === "Bag" || italicBag.length < 3) {
    throw new Error(`toItalicLabel should remap letters, got ${JSON.stringify(italicBag)}`);
  }
  const containedLabel = `▶ ${toItalicLabel(defaultDisplayLabel("[b]Page[/b]", "Custom_Tile", "g1"))}`;
  if (!containedLabel.startsWith("▶ ")) {
    throw new Error(`contained label should start with ▶, got ${JSON.stringify(containedLabel)}`);
  }

  console.log("smoke-units: OK");
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
