import type { TTSObject } from "@tts-tools/savefile";

import type { IncomingJsonObject } from "../tts/externalEditorApi";

/** Lua: return GUIDs of objects that support getObjects() (bags / decks / etc.). */
export const buildListContainerGuidsScript = (): string => `
local parents = {}
local all = getObjects()
for i = 1, #all do
  local o = all[i]
  local ok, contained = pcall(function()
    return o.getObjects()
  end)
  if ok and type(contained) == "table" and #contained > 0 then
    parents[#parents + 1] = o.getGUID()
  end
end
return JSON.encode(parents)
`;

const displayName = (object: TTSObject): string => {
  if (typeof object.Nickname === "string" && object.Nickname.length > 0) {
    return object.Nickname;
  }
  if (typeof object.Name === "string" && object.Name.length > 0) {
    return object.Name;
  }
  return object.GUID ?? "Object";
};

/**
 * Collect ContainedObjects / ChildObjects / States that carry Lua or XML into flat scriptStates.
 * Mutates nothing on `root`; skips GUIDs already in `seen`.
 */
export const collectContainedScriptStates = (
  root: TTSObject,
  seen: Set<string>,
  into: IncomingJsonObject[]
): void => {
  const visit = (object: TTSObject | undefined) => {
    if (!object || typeof object.GUID !== "string" || object.GUID.length === 0) {
      return;
    }
    if (!seen.has(object.GUID)) {
      const script = typeof object.LuaScript === "string" ? object.LuaScript : "";
      const ui = typeof object.XmlUI === "string" ? object.XmlUI : "";
      if (script.length > 0 || ui.length > 0) {
        seen.add(object.GUID);
        into.push({
          guid: object.GUID,
          name: displayName(object),
          script,
          ui,
        });
      }
    }
    if (object.ContainedObjects) {
      for (const child of object.ContainedObjects) {
        visit(child);
      }
    }
    if (object.ChildObjects) {
      for (const child of object.ChildObjects) {
        visit(child);
      }
    }
    if (object.States) {
      for (const child of Object.values(object.States)) {
        visit(child);
      }
    }
  };

  if (root.ContainedObjects) {
    for (const child of root.ContainedObjects) {
      visit(child);
    }
  }
  if (root.ChildObjects) {
    for (const child of root.ChildObjects) {
      visit(child);
    }
  }
  if (root.States) {
    for (const child of Object.values(root.States)) {
      visit(child);
    }
  }
};

export type ExpandContainedDeps = {
  executeCode: <T = void>(script: string) => Promise<T>;
  getObjectData: (guid: string) => Promise<TTSObject | undefined>;
  setStatus?: (message: string) => void;
  debug?: (message: string) => void;
};

/**
 * TTS getLuaScripts omits bag contents. Expand a complete inventory by getJSON on live
 * containers and appending nested scripted objects.
 */
export const expandScriptStatesFromContainers = async (
  scriptStates: IncomingJsonObject[],
  deps: ExpandContainedDeps
): Promise<{ scriptStates: IncomingJsonObject[]; added: number; containersScanned: number }> => {
  const seen = new Set(scriptStates.map((entry) => entry.guid));
  const added: IncomingJsonObject[] = [];

  let containerGuids: string[] = [];
  try {
    const raw = await deps.executeCode<string>(buildListContainerGuidsScript());
    if (typeof raw === "string" && raw.length > 0) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        containerGuids = parsed.filter((g): g is string => typeof g === "string");
      }
    }
  } catch (error) {
    deps.debug?.(`expandContained: container scan failed: ${error}`);
    return { scriptStates, added: 0, containersScanned: 0 };
  }

  if (containerGuids.length === 0) {
    return { scriptStates, added: 0, containersScanned: 0 };
  }

  deps.setStatus?.(`Reading ${containerGuids.length} container(s) for bagged scripts…`);

  for (const bagGuid of containerGuids) {
    const data = await deps.getObjectData(bagGuid);
    if (!data) {
      deps.debug?.(`expandContained: no getJSON for ${bagGuid}`);
      continue;
    }
    const before = added.length;
    collectContainedScriptStates(data, seen, added);
    if (added.length > before) {
      deps.debug?.(
        `expandContained: ${bagGuid} contributed ${added.length - before} nested scripted object(s)`
      );
    }
  }

  if (added.length === 0) {
    return { scriptStates, added: 0, containersScanned: containerGuids.length };
  }

  return {
    scriptStates: [...scriptStates, ...added],
    added: added.length,
    containersScanned: containerGuids.length,
  };
};
