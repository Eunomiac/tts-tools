import { TTSObject as SaveFileObject, unbundleObject } from "@tts-tools/savefile";
import { FileType, Uri, window, workspace } from "vscode";

import {
  looksLikeXmlIncludeStub,
  resolveGlobalObjectLua,
  resolveGlobalObjectXml,
  unbundleRootModule,
  unbundleXml,
} from "./bundle";
import { getOutputFileUri, getOutputPath, hasOutputFile, readOutputFile, writeOutputFile } from "./files";
import { Plugin } from "../plugin";
import { IncomingJsonObject, OutgoingJsonObject } from "../tts/externalEditorApi";
import {
  buildObjectSyncSummary,
  ObjectReadMode,
  ObjectSyncSummary,
} from "./objectSyncResult";

export type { ObjectReadMode, ObjectSyncSummary } from "./objectSyncResult";
export {
  buildObjectSyncSummary,
  formatObjectSyncFailure,
  isObjectSyncReadyForSaveAndPlay,
} from "./objectSyncResult";
export { looksLikeXmlIncludeStub, resolveGlobalObjectXml, DEFAULT_GLOBAL_XML_STUB } from "./bundle";

export interface ObjectSyncDeps {
  plugin: Plugin;
  getObjectData: (guid: string) => Promise<SaveFileObject | undefined>;
  debug?: (message: string) => void;
}

export interface ObjectSyncRequest {
  mode: ObjectReadMode;
  scriptStates: IncomingJsonObject[];
  /** Scripts we just sent on Save & Play (echo path may prefer these for bundled refresh). */
  sentScripts?: OutgoingJsonObject[];
  openFiles?: boolean;
  /**
   * When true, drop loaded objects (and their `.tts` files) whose GUIDs are absent from
   * `scriptStates`. Only safe when `scriptStates` is a complete inventory (Get Objects /
   * load / full resync). Single-object paths (Update Object, push object) must leave this false.
   */
  pruneMissing?: boolean;
  /** Keep hand-written require/Include stubs in `objects/Global.*` instead of overwriting them with TTS's copy. */
  preserveGlobalStubs?: boolean;
  /** When false, nothing under `.tts` is deleted (renamed or vanished objects keep their old files). */
  deleteStaleFiles?: boolean;
  /** Nested GUID → live container GUID (from bag expand). Marks tree items as contained. */
  containedByGuid?: Map<string, string>;
}

const sanitizeBaseName = (name: string | undefined): string => {
  const safe = name && name.length > 0 ? name : "Object";
  return safe.replace(/([":<>/\\|?*\r\n])/g, "");
};

const getUnbundledLua = (script: string): string => {
  // Throws when the payload is a bundle that cannot be reversed. Callers must not
  // catch that and write `script` itself into objects/.
  return unbundleRootModule(script);
};

const writeIfChanged = async (fileName: string, content: string, type: "script" | "bundle"): Promise<boolean> => {
  const existing = await readOutputFile(fileName, type);
  if (existing === content) {
    return false;
  }
  await writeOutputFile(fileName, content, type);
  return true;
};

const listFilesForGuid = async (guid: string): Promise<Uri[]> => {
  const found: Uri[] = [];
  const needle = `.${guid}.`;
  for (const type of ["script", "bundle"] as const) {
    const dir = getOutputPath(type);
    let entries: [string, FileType][];
    try {
      entries = await workspace.fs.readDirectory(dir);
    } catch {
      continue;
    }
    for (const [name, fileType] of entries) {
      if (fileType === FileType.File && name.includes(needle)) {
        found.push(Uri.joinPath(dir, name));
      }
    }
  }
  return found;
};

const deleteFilesForGuid = async (guid: string): Promise<void> => {
  const files = await listFilesForGuid(guid);
  await Promise.all(files.map((file) => workspace.fs.delete(file)));
};

const resolveFileName = (
  guid: string,
  displayName: string | undefined,
  plugin: Plugin
): { fileName: string; objectName: string } => {
  const existing = plugin.getLoadedObject(guid);
  if (existing && !existing.isGlobal) {
    return { fileName: existing.fileName, objectName: existing.name };
  }
  const objectName = displayName && displayName.length > 0 ? displayName : guid;
  return { fileName: `${sanitizeBaseName(objectName)}.${guid}`, objectName };
};

const writeScriptUiFromStates = async (
  fileName: string,
  script: string | undefined,
  ui: string | undefined,
  openFiles: boolean
): Promise<{ lua?: string; xml?: string; bundledLua?: string; bundledXml?: string }> => {
  const result: { lua?: string; xml?: string; bundledLua?: string; bundledXml?: string } = {};

  if (script !== undefined) {
    const unbundled = getUnbundledLua(script);
    result.lua = unbundled;
    result.bundledLua = script;
    await writeIfChanged(`${fileName}.lua`, unbundled, "script");
    await writeIfChanged(`${fileName}.lua`, script, "bundle");
    if (openFiles) {
      window.showTextDocument(getOutputFileUri(`${fileName}.lua`));
    }
  }

  if (ui !== undefined) {
    const unbundled = unbundleXml(ui).root;
    result.xml = unbundled;
    result.bundledXml = ui;
    await writeIfChanged(`${fileName}.xml`, unbundled, "script");
    await writeIfChanged(`${fileName}.xml`, ui, "bundle");
  }

  return result;
};

export { looksLikeLuaRequireStub } from "./bundle";

const ensureLoadedFromFailure = (
  plugin: Plugin,
  guid: string,
  objectName: string,
  fileName: string,
  script: string | undefined,
  ui: string | undefined,
  containedInGuid?: string
) => {
  if (plugin.getLoadedObject(guid)) {
    return;
  }
  plugin.setLoadedObject({
    isGlobal: false,
    name: objectName,
    guid,
    fileName,
    containedInGuid,
    data: {
      Name: objectName,
      LuaScript: script ?? "",
      XmlUI: ui,
    } as ObjectData,
  });
};

/**
 * Reconcile `.tts` object files from a TTS scriptStates payload without a blind wipe.
 * One object's failure does not abort the rest of the inventory.
 */
export const reconcileObjectsFromState = async (
  deps: ObjectSyncDeps,
  request: ObjectSyncRequest
): Promise<ObjectSyncSummary> => {
  const { plugin, getObjectData, debug } = deps;
  const {
    mode,
    scriptStates,
    sentScripts,
    openFiles = false,
    pruneMissing = false,
    preserveGlobalStubs = false,
    deleteStaleFiles = true,
    containedByGuid,
  } = request;
  const log = debug ?? (() => undefined);
  const failures: string[] = [];
  const containedIn = (guid: string): string | undefined => containedByGuid?.get(guid);

  plugin.setStatus(`Syncing ${scriptStates.length} scripts (${mode})`);
  log(`objectSync mode=${mode} count=${scriptStates.length}`);

  const sentByGuid = new Map<string, OutgoingJsonObject>();
  for (const sent of sentScripts ?? []) {
    sentByGuid.set(sent.guid, sent);
  }

  const summarize = (): ObjectSyncSummary => {
    const loadedObjects = plugin.getLoadedObjects();
    const loaded = loadedObjects.length;
    const nonGlobalLoaded = loadedObjects.filter((object) => !object.isGlobal).length;
    const expected =
      mode === "echo" && sentScripts && sentScripts.length > 0 ? sentScripts.length : scriptStates.length;
    return buildObjectSyncSummary(mode, expected, loaded, nonGlobalLoaded, failures);
  };

  const writeGlobalFiles = async (script: string | undefined, ui: string | undefined) => {
    const fileName = "Global";
    if (script !== undefined) {
      await writeIfChanged(`${fileName}.lua`, script, "bundle");
      if (mode !== "echo") {
        const existing = await readOutputFile(`${fileName}.lua`, "script");
        const decision = resolveGlobalObjectLua(existing, script, preserveGlobalStubs);
        if (decision.action === "write") {
          await writeIfChanged(`${fileName}.lua`, decision.content, "script");
        } else if (decision.action === "refuse") {
          log(`objectSync: ${decision.message}`);
          void window.showWarningMessage(decision.message);
        }
      }
    }
    if (ui !== undefined) {
      // Expanded XmlUI always lands in .tts/bundled/. objects/Global.xml stays an Include stub
      // when Preserve Global Stubs is on (create or heal — never write the live dump there).
      await writeIfChanged(`${fileName}.xml`, ui, "bundle");
      if (mode !== "echo") {
        const existing = await readOutputFile(`${fileName}.xml`, "script");
        const decision = resolveGlobalObjectXml(existing, unbundleXml(ui).root, preserveGlobalStubs);
        if (decision.action === "write") {
          await writeIfChanged(`${fileName}.xml`, decision.content, "script");
          if (preserveGlobalStubs && decision.kind === "stub") {
            const healedDump = existing !== undefined && !looksLikeXmlIncludeStub(existing);
            const message = healedDump
              ? "Restored objects/Global.xml to an Include stub (Preserve Global Stubs). The expanded HUD stays in .tts/bundled/Global.xml so ui/ panel edits keep reaching Save & Play."
              : "Wrote objects/Global.xml Include stub (Preserve Global Stubs). Expanded XmlUI is only written under .tts/bundled/.";
            log(`objectSync: ${message}`);
            if (healedDump) {
              void window.showWarningMessage(message);
            }
          }
        }
      }
    }
    plugin.setLoadedObject({
      name: "Global",
      fileName,
      isGlobal: true,
      data: {
        LuaScript: script ?? "",
        XmlUI: ui,
      },
    });
  };

  if (mode === "echo" && sentScripts && sentScripts.length > 0) {
    for (const sent of sentScripts) {
      try {
        if (sent.guid === "-1") {
          await writeGlobalFiles(sent.script, sent.ui);
          continue;
        }
        const incoming = scriptStates.find((s) => s.guid === sent.guid);
        const { fileName } = resolveFileName(sent.guid, incoming?.name, plugin);
        await writeScriptUiFromStates(fileName, sent.script, sent.ui, false);
        const existing = plugin.getLoadedObject(sent.guid);
        plugin.setLoadedObject({
          isGlobal: false,
          name: existing?.name ?? incoming?.name ?? sent.guid,
          guid: sent.guid,
          fileName,
          containedInGuid: containedIn(sent.guid) ?? (!existing?.isGlobal ? existing?.containedInGuid : undefined),
          data: {
            ...(existing?.data ?? {}),
            Name: (existing?.data as ObjectData | undefined)?.Name ?? incoming?.name ?? sent.guid,
            LuaScript: sent.script ?? (existing?.data as ObjectData | undefined)?.LuaScript ?? "",
            XmlUI: sent.ui ?? (existing?.data as ObjectData | undefined)?.XmlUI,
          } as ObjectData,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failures.push(`${sent.guid}: ${message}`);
        log(`objectSync echo failed for ${sent.guid}: ${message}`);
        if (sent.guid !== "-1") {
          const incoming = scriptStates.find((s) => s.guid === sent.guid);
          const { fileName, objectName } = resolveFileName(sent.guid, incoming?.name, plugin);
          ensureLoadedFromFailure(
            plugin,
            sent.guid,
            objectName,
            fileName,
            sent.script,
            sent.ui,
            containedIn(sent.guid)
          );
        }
      }
    }
    log(`objectSync echo flushed ${sentScripts.length} sent scripts to disk`);
    const summary = summarize();
    if (failures.length > 0) {
      void window.showWarningMessage(
        `Object sync had ${failures.length} failure(s). See TTS Editor output for details.`
      );
    }
    return summary;
  }

  const seenGuids = new Set<string>();

  for (const incoming of scriptStates) {
    const guid = incoming.guid;
    seenGuids.add(guid);
    const { fileName, objectName } = resolveFileName(guid, incoming.name, plugin);

    try {
      if (guid === "-1") {
        const script = sentByGuid.get("-1")?.script ?? incoming.script;
        const ui = sentByGuid.get("-1")?.ui ?? incoming.ui;
        await writeGlobalFiles(script, ui);
        continue;
      }

      const sent = sentByGuid.get(guid);
      const script = mode === "echo" ? (sent?.script ?? incoming.script) : incoming.script;
      const ui = mode === "echo" ? (sent?.ui ?? incoming.ui) : incoming.ui;

      if (mode === "full") {
        const bundledData = await getObjectData(guid);
        if (!bundledData) {
          log(`objectSync full: object ${guid} missing in TTS`);
          ensureLoadedFromFailure(plugin, guid, objectName, fileName, script, ui, containedIn(guid));
          failures.push(`${guid}: missing in TTS during full sync`);
          continue;
        }
        const unbundledData = unbundleObject(bundledData);
        const jsonName = bundledData.Nickname?.length > 0 ? bundledData.Nickname : bundledData.Name ?? "Object";
        const fullFileName = `${sanitizeBaseName(jsonName)}.${guid}`;

        if (fullFileName !== fileName && deleteStaleFiles) {
          await deleteFilesForGuid(guid);
        }

        await writeOutputFile(`${fullFileName}.data.json`, JSON.stringify(unbundledData, null, 2));
        plugin.rememberTableSnapshot(guid, unbundledData);
        if (unbundledData.LuaScript !== undefined) {
          const scriptFile = await writeOutputFile(`${fullFileName}.lua`, unbundledData.LuaScript);
          if (openFiles) {
            window.showTextDocument(scriptFile);
          }
          if (bundledData.LuaScript !== undefined) {
            await writeOutputFile(`${fullFileName}.lua`, bundledData.LuaScript, "bundle");
          }
        }
        if (unbundledData.XmlUI !== undefined) {
          await writeOutputFile(`${fullFileName}.xml`, unbundledData.XmlUI);
          if (bundledData.XmlUI !== undefined) {
            await writeOutputFile(`${fullFileName}.xml`, bundledData.XmlUI, "bundle");
          }
        }

        plugin.setLoadedObject({
          isGlobal: false,
          name: jsonName,
          guid,
          fileName: fullFileName,
          containedInGuid: containedIn(guid),
          data: unbundledData as unknown as ObjectData,
        });
        continue;
      }

      try {
        await writeScriptUiFromStates(fileName, script, ui, openFiles);
      } catch (scriptError) {
        const message = scriptError instanceof Error ? scriptError.message : String(scriptError);
        failures.push(`${guid}: ${message}`);
        log(`objectSync: script/ui write failed for ${guid}: ${message}`);
      }

      if (mode === "incremental") {
        const dataFile = `${fileName}.data.json`;
        if (await hasOutputFile(dataFile)) {
          const raw = await readOutputFile(dataFile);
          if (raw) {
            try {
              const data = JSON.parse(raw) as ObjectData;
              plugin.rememberTableSnapshot(guid, data, true);
              if (script !== undefined) {
                data.LuaScript = script;
              }
              if (ui !== undefined) {
                data.XmlUI = ui;
              }
              const diskName =
                (typeof data.Nickname === "string" && data.Nickname.length > 0 && data.Nickname) ||
                (typeof data.Name === "string" && data.Name) ||
                objectName;
              plugin.setLoadedObject({
                isGlobal: false,
                name: diskName,
                guid,
                fileName,
                containedInGuid: containedIn(guid),
                data,
              });
              continue;
            } catch (e) {
              log(`objectSync: bad data.json for ${guid}: ${e}`);
            }
          }
        }

        const bundledData = await getObjectData(guid);
        if (bundledData) {
          const unbundledData = unbundleObject(bundledData);
          await writeOutputFile(dataFile, JSON.stringify(unbundledData, null, 2));
          plugin.rememberTableSnapshot(guid, unbundledData);
          const jsonName =
            bundledData.Nickname?.length > 0 ? bundledData.Nickname : bundledData.Name ?? objectName;
          plugin.setLoadedObject({
            isGlobal: false,
            name: jsonName,
            guid,
            fileName,
            containedInGuid: containedIn(guid),
            data: unbundledData as unknown as ObjectData,
          });
          continue;
        }
      }

      const existing = plugin.getLoadedObject(guid);
      const existingData = (existing?.data ?? {}) as Partial<ObjectData>;
      plugin.setLoadedObject({
        isGlobal: false,
        name: objectName,
        guid,
        fileName,
        containedInGuid: containedIn(guid),
        data: {
          ...existingData,
          Name: existingData.Name ?? objectName,
          LuaScript: script ?? existingData.LuaScript ?? "",
          XmlUI: ui ?? existingData.XmlUI,
        } as ObjectData,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${guid}: ${message}`);
      log(`objectSync failed for ${guid}: ${message}`);
      ensureLoadedFromFailure(plugin, guid, objectName, fileName, incoming.script, incoming.ui, containedIn(guid));
    }
  }

  if (mode !== "echo" && pruneMissing) {
    for (const loaded of plugin.getLoadedObjects()) {
      if (loaded.isGlobal) {
        continue;
      }
      if (!seenGuids.has(loaded.guid)) {
        log(`objectSync prune ${loaded.guid}`);
        if (deleteStaleFiles) {
          await deleteFilesForGuid(loaded.guid);
        }
        plugin.removeLoadedObject(loaded.guid);
      }
    }
  }

  const summary = summarize();
  if (failures.length > 0) {
    void window.showWarningMessage(
      `Object sync had ${failures.length} failure(s). See TTS Editor output for details.`
    );
    for (const failure of failures) {
      plugin.setStatus(`object sync failure: ${failure}`);
    }
  }
  if (summary.incomplete) {
    const message = `Object sync incomplete: loaded ${summary.loaded} of ${summary.scriptStates} from TTS (${summary.nonGlobalLoaded} non-Global).`;
    log(message);
    plugin.setStatus(message);
  } else {
    plugin.setStatus(
      `Synced ${summary.loaded} objects (${summary.nonGlobalLoaded} non-Global, ${summary.mode})`
    );
  }
  return summary;
};

const objectFileSuffixes = [".data.json", ".state.txt", ".lua", ".xml"];

/** `Name.abc123.data.json` → `Name.abc123`; undefined for files the extension does not write. */
const objectBaseName = (fileName: string): string | undefined => {
  const suffix = objectFileSuffixes.find((candidate) => fileName.endsWith(candidate));
  return suffix ? fileName.slice(0, -suffix.length) : undefined;
};

const endsWithGuid = (baseName: string): boolean => /\.[0-9a-f]{6}$/i.test(baseName);

/**
 * Delete object files left over from objects that are no longer loaded: objects removed from the
 * table, objects from a previously loaded game, and old copies of renamed objects.
 * Global files and anything the extension did not name `<name>.<guid>.<ext>` are left alone.
 * Call only after a complete inventory (a game load), never after a single-object refresh.
 */
export const removeOrphanedObjectFiles = async (plugin: Plugin, log: (message: string) => void): Promise<void> => {
  const loadedBaseNames = new Set(plugin.getLoadedObjects().map((object) => object.fileName));
  let removed = 0;

  for (const type of ["script", "bundle"] as const) {
    const directory = getOutputPath(type);
    let entries: [string, FileType][];
    try {
      entries = await workspace.fs.readDirectory(directory);
    } catch {
      continue;
    }

    for (const [name, fileType] of entries) {
      const baseName = fileType === FileType.File ? objectBaseName(name) : undefined;
      if (!baseName || loadedBaseNames.has(baseName) || !endsWithGuid(baseName)) {
        continue;
      }
      await workspace.fs.delete(Uri.joinPath(directory, name));
      removed += 1;
    }
  }

  if (removed > 0) {
    log(`Removed ${removed} file(s) for objects that are no longer in the game`);
  }
};

/** Delete everything the extension writes on load (`objects`, `bundled`, `output`), like the original extension. */
export const clearOutputFolders = async (): Promise<void> => {
  for (const type of ["bundle", "output", "script"] as const) {
    try {
      await workspace.fs.delete(getOutputPath(type), { recursive: true });
    } catch {
      // The folder does not exist yet.
    }
  }
};
