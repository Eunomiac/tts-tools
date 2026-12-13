import { bundleScriptsFromObjectsDir, type ScriptPayload } from "@tts-tools/savefile";

import { buildFindParentBagsScript } from "./containerScanLua";

export { buildFindParentBagsScript } from "./containerScanLua";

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
