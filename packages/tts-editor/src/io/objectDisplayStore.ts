import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { RelativePattern, workspace } from "vscode";

import { getWorkspaceRoot } from "./files";
import { DISPLAY_COLOR_CHOICES, defaultDisplayLabel, stripTtsMarkup } from "./objectDisplayCore";

export type ObjectDisplayOverride = {
  /** Tree label (plain text; no TTS rich markup). */
  label: string;
  /** VS Code ThemeColor id, e.g. `charts.orange`. Omit for default. */
  color?: string;
  /**
   * Icon key: an ObjectType name (`bag`, `tile`, …) or a codicon id (`symbol-misc`).
   * Omit for type-inferred default.
   */
  icon?: string;
};

export type ObjectDisplayFile = Record<string, ObjectDisplayOverride>;

export { DISPLAY_COLOR_CHOICES, defaultDisplayLabel, stripTtsMarkup };

const DISPLAY_FILE = "object-display.json";

export const objectDisplayFilePath = (): string | undefined => {
  try {
    const root = getWorkspaceRoot().fsPath;
    return join(root, ".tts", DISPLAY_FILE);
  } catch {
    return undefined;
  }
};

let cache: ObjectDisplayFile | undefined;
let cachePath: string | undefined;

export const invalidateObjectDisplayCache = (): void => {
  cache = undefined;
  cachePath = undefined;
};

export const loadObjectDisplayFile = (): ObjectDisplayFile => {
  const path = objectDisplayFilePath();
  if (!path) {
    return {};
  }
  if (cache && cachePath === path) {
    return cache;
  }
  if (!existsSync(path)) {
    cache = {};
    cachePath = path;
    return cache;
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      cache = parsed as ObjectDisplayFile;
    } else {
      cache = {};
    }
  } catch {
    cache = {};
  }
  cachePath = path;
  return cache;
};

export const getObjectDisplayOverride = (guid: string): ObjectDisplayOverride | undefined => {
  const entry = loadObjectDisplayFile()[guid];
  if (!entry || typeof entry.label !== "string" || entry.label.trim() === "") {
    return undefined;
  }
  return entry;
};

export const setObjectDisplayOverride = (guid: string, override: ObjectDisplayOverride): void => {
  const path = objectDisplayFilePath();
  if (!path) {
    throw new Error("No workspace selected — cannot save object display overrides.");
  }
  const dir = dirname(path);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const all = { ...loadObjectDisplayFile() };
  all[guid] = {
    label: override.label.trim(),
    ...(override.color ? { color: override.color } : {}),
    ...(override.icon ? { icon: override.icon } : {}),
  };
  writeFileSync(path, `${JSON.stringify(all, null, 2)}\n`, "utf8");
  invalidateObjectDisplayCache();
};

export const clearObjectDisplayOverride = (guid: string): void => {
  const path = objectDisplayFilePath();
  if (!path) {
    return;
  }
  const all = { ...loadObjectDisplayFile() };
  if (!(guid in all)) {
    return;
  }
  delete all[guid];
  if (!existsSync(dirname(path))) {
    mkdirSync(dirname(path), { recursive: true });
  }
  writeFileSync(path, `${JSON.stringify(all, null, 2)}\n`, "utf8");
  invalidateObjectDisplayCache();
};

/** Watch the display file so the tree refreshes when edited outside the wizard. */
export const watchObjectDisplayFile = (onChange: () => void): { dispose: () => void } => {
  const folder = workspace.workspaceFolders?.[0];
  if (!folder) {
    return { dispose: () => undefined };
  }
  const watcher = workspace.createFileSystemWatcher(new RelativePattern(folder, `.tts/${DISPLAY_FILE}`));
  const fire = () => {
    invalidateObjectDisplayCache();
    onChange();
  };
  watcher.onDidChange(fire);
  watcher.onDidCreate(fire);
  watcher.onDidDelete(fire);
  return watcher;
};
