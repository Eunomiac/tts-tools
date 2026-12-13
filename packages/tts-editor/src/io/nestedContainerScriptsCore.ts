import { bundleScriptsFromObjectsDir, type ScriptPayload } from "@tts-tools/savefile";

/** GUIDs present as `.tts/objects` stubs but not in the live Save & Play inventory. */
export const listNestedOnlyStubGuids = (
  objectsDir: string,
  includePaths: string[],
  liveGuids: Set<string>
): { nestedOnly: string[]; scripts: Map<string, ScriptPayload> } => {
  const scripts = bundleScriptsFromObjectsDir({ objectsDir, includePaths });
  const nestedOnly: string[] = [];
  for (const guid of scripts.keys()) {
    if (guid === "-1") {
      continue;
    }
    if (!liveGuids.has(guid)) {
      nestedOnly.push(guid);
    }
  }
  return { nestedOnly, scripts };
};

/** Lua: find bag/container GUIDs whose contents include any of the target GUIDs. */
export const buildFindParentBagsScript = (nestedGuids: string[]): string => {
  const list = nestedGuids.map((g) => JSON.stringify(g)).join(",");
  return `
local want = {${list}}
local wantSet = {}
for _, g in ipairs(want) do
  wantSet[g] = true
end
local parents = {}
local all = getObjects()
for i = 1, #all do
  local o = all[i]
  local ok, contained = pcall(function()
    return o.getObjects()
  end)
  if ok and type(contained) == "table" then
    for _, c in ipairs(contained) do
      local cg = c.guid or c.GUID
      if type(cg) == "string" and wantSet[cg] then
        parents[#parents + 1] = o.getGUID()
        break
      end
    end
  end
end
return JSON.encode(parents)
`;
};
