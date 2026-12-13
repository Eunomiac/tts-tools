import {
  applyScriptsToObjectTree,
  bundleIntoSaveFiles,
  type ScriptPayload,
  type TTSObject,
} from "@tts-tools/savefile";
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { window, workspace } from "vscode";

import configuration from "../configuration";
import { luaLongString } from "../tts/luaString";
import { getOutputPath } from "./files";
import { buildFindParentBagsScript, listNestedOnlyStubGuids } from "./nestedContainerScriptsCore";

export { buildFindParentBagsScript, listNestedOnlyStubGuids } from "./nestedContainerScriptsCore";

export type NestedContainerPatchResult = {
  nestedOnlyGuids: string[];
  parentBags: string[];
  updatedInBags: number;
  bagsPatched: number;
  unresolvedGuids: string[];
  bundleIntoSaveUpdated?: number;
  bundleIntoSaveNote?: string;
};

const resolveTargetPath = (configured: string): string => {
  if (isAbsolute(configured)) {
    return configured;
  }
  const folder = workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!folder) {
    throw new Error("Open a workspace folder to use relative Bundle Into Save paths.");
  }
  return join(folder, configured);
};

export type NestedContainerDeps = {
  executeCode: <T = void>(script: string) => Promise<T>;
  getObjectData: (guid: string) => Promise<TTSObject | undefined>;
  setStatus?: (message: string) => void;
  info?: (message: string) => void;
  warn?: (message: string) => void;
};

/**
 * Patch live bags whose ContainedObjects match disk stubs that are not in the live inventory.
 * Unresolved GUIDs fall back to configured Bundle Into Save targets.
 */
export const patchNestedContainerScripts = async (
  deps: NestedContainerDeps,
  liveGuids: Set<string>
): Promise<NestedContainerPatchResult> => {
  const objectsDir = getOutputPath("script").fsPath;
  const includePaths = configuration.xmlIncludePaths();
  const includes = includePaths.length > 0 ? includePaths : ["."];

  const { nestedOnly, scripts } = listNestedOnlyStubGuids(objectsDir, includes, liveGuids);
  if (nestedOnly.length === 0) {
    return {
      nestedOnlyGuids: [],
      parentBags: [],
      updatedInBags: 0,
      bagsPatched: 0,
      unresolvedGuids: [],
    };
  }

  deps.setStatus?.(`Updating bagged scripts (${nestedOnly.length} stub(s))…`);

  const remaining = new Map<string, ScriptPayload>();
  for (const guid of nestedOnly) {
    const payload = scripts.get(guid);
    if (payload) {
      remaining.set(guid, payload);
    }
  }

  let parentBags: string[] = [];
  try {
    const raw = await deps.executeCode<string>(buildFindParentBagsScript(nestedOnly));
    if (typeof raw === "string" && raw.length > 0) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        parentBags = parsed.filter((g): g is string => typeof g === "string");
      }
    }
  } catch (error) {
    deps.warn?.(`Could not scan containers for bagged scripts: ${error}`);
  }

  let updatedInBags = 0;
  let bagsPatched = 0;

  for (const bagGuid of parentBags) {
    if (remaining.size === 0) {
      break;
    }
    const data = await deps.getObjectData(bagGuid);
    if (!data) {
      deps.warn?.(`Container ${bagGuid} vanished while patching bagged scripts.`);
      continue;
    }

    const before = remaining.size;
    const stats = applyScriptsToObjectTree(data, remaining);
    if (stats.updated < 1) {
      continue;
    }

    updatedInBags += stats.updated;
    const script = `
local obj = getObjectFromGUID(${JSON.stringify(bagGuid)})
if obj == nil or obj.isDestroyed() then
  return false
end
obj.destruct()
spawnObjectJSON({
  json = ${luaLongString(JSON.stringify(data))}
})
return true
`;
    try {
      await deps.executeCode(script);
      bagsPatched += 1;
      deps.info?.(
        `Patched container ${bagGuid}: ${before - remaining.size} bagged object script(s) from disk stubs.`
      );
    } catch (error) {
      deps.warn?.(`Failed to respawn container ${bagGuid} after nested script patch: ${error}`);
    }
  }

  const unresolvedGuids = [...remaining.keys()];
  const result: NestedContainerPatchResult = {
    nestedOnlyGuids: nestedOnly,
    parentBags,
    updatedInBags,
    bagsPatched,
    unresolvedGuids,
  };

  if (unresolvedGuids.length === 0) {
    return result;
  }

  const configured = configuration.bundleIntoSaveTargets();
  if (configured.length === 0) {
    result.bundleIntoSaveNote =
      `${unresolvedGuids.length} bagged stub(s) were not found in a live container. ` +
      `Configure ttsEditor.bundleIntoSave.targets (or run Bundle Into Save) then File → Load.`;
    deps.warn?.(result.bundleIntoSaveNote);
    return result;
  }

  const targets = configured.map((entry) => ({
    path: resolveTargetPath(entry.path),
    preserveGlobal: entry.preserveGlobal === true,
    backup: true as const,
  }));
  for (const target of targets) {
    if (!existsSync(target.path)) {
      throw new Error(
        `Bundle Into Save fallback: save file not found: ${target.path} ` +
          `(still need scripts for ${unresolvedGuids.join(", ")})`
      );
    }
  }

  deps.setStatus?.(`Writing ${unresolvedGuids.length} bagged stub(s) into save file(s)…`);

  // Re-bundle full objects dir via bundleIntoSaveFiles so ContainedObjects in the save match stubs.
  const fileResult = bundleIntoSaveFiles({
    objectsDir,
    includePaths: includes,
    targets,
  });
  result.bundleIntoSaveUpdated = fileResult.files.reduce((n, f) => n + f.stats.updated, 0);
  result.bundleIntoSaveNote =
    `Wrote bagged scripts into ${fileResult.files.length} save(s). File → Load to apply leftover GUID(s): ` +
    unresolvedGuids.join(", ");
  deps.info?.(result.bundleIntoSaveNote);
  window.showWarningMessage(result.bundleIntoSaveNote);
  return result;
};
