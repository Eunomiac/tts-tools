/**
 * Build the object Update Object respawns.
 *
 * The live table wins for anything the data file still agrees with the last snapshot taken from
 * the table (so a move in TTS is kept). A value that changed in `data.json` since that snapshot
 * is an edit and replaces the live value. Root `LuaScript` and `XmlUI` are left alone; the caller
 * overlays the script and UI files.
 */

const rootScriptKeys = new Set(["LuaScript", "XmlUI"]);

export const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const cloneJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** A snapshot we can diff against. Echo stubs only have a name and script, so they do not count. */
const isCompleteSnapshot = (value: unknown): value is Record<string, unknown> =>
  isJsonObject(value) && ("GUID" in value || "Transform" in value);

const deepEqual = (left: unknown, right: unknown): boolean => {
  if (left === right) {
    return true;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => deepEqual(item, right[index]));
  }
  if (isJsonObject(left) && isJsonObject(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return leftKeys.length === rightKeys.length && leftKeys.every((key) => deepEqual(left[key], right[key]));
  }
  return false;
};

const applyEdits = (
  target: Record<string, unknown>,
  fileNode: Record<string, unknown>,
  baseNode: Record<string, unknown>,
  isRoot: boolean
) => {
  for (const key of Object.keys(fileNode)) {
    if (isRoot && rootScriptKeys.has(key)) {
      continue;
    }
    const fileValue = fileNode[key];
    const baseValue = baseNode[key];
    if (deepEqual(fileValue, baseValue)) {
      continue;
    }
    const liveValue = target[key];
    if (isJsonObject(fileValue) && isJsonObject(baseValue) && isJsonObject(liveValue)) {
      applyEdits(liveValue, fileValue, baseValue, false);
      continue;
    }
    target[key] = cloneJson(fileValue);
  }

  for (const key of Object.keys(baseNode)) {
    if (isRoot && rootScriptKeys.has(key)) {
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(fileNode, key)) {
      delete target[key];
    }
  }
};

export const mergeLiveWithDataFileEdits = <T>(live: T, fileData: unknown, baseline: unknown): T => {
  const result = cloneJson(live);
  if (!isJsonObject(result) || !isJsonObject(fileData) || !isCompleteSnapshot(baseline)) {
    return result;
  }
  applyEdits(result, fileData, baseline, true);
  return result;
};
