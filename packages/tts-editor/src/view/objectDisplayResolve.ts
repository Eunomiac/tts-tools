import { ThemeColor, ThemeIcon } from "vscode";

import { defaultDisplayLabel, toItalicLabel } from "../io/objectDisplayCore";
import { getObjectDisplayOverride, type ObjectDisplayOverride } from "../io/objectDisplayStore";
import { isContainedObject, LoadedObject } from "../model/objectData";
import { iconPath } from "../io/files";
import { ObjectType, getObjectType } from "../tts/objectType";
import { objectTypeIcon } from "../tts/objectIcon";

export { toItalicLabel };

const PNG_OBJECT_TYPES = new Set<string>([
  ObjectType.bag,
  ObjectType.block,
  ObjectType.board,
  ObjectType.card,
  ObjectType.deck,
  ObjectType.die,
  ObjectType.figure,
  ObjectType.tile,
  ObjectType.token,
]);

export const resolveBaseLabel = (object: LoadedObject): string => {
  const override = getObjectDisplayOverride(object.guid);
  if (override?.label) {
    return override.label;
  }
  if (object.isGlobal) {
    return "Global";
  }
  const data = object.data as { Nickname?: string; Name?: string };
  return defaultDisplayLabel(data.Nickname, data.Name ?? object.name, object.guid);
};

/** Label shown in the tree (▶ + italic when contained). */
export const resolveTreeLabel = (object: LoadedObject): string => {
  const base = resolveBaseLabel(object);
  if (isContainedObject(object)) {
    return `▶ ${toItalicLabel(base)}`;
  }
  return base;
};

export const resolveIconPath = (
  object: LoadedObject
): ThemeIcon | { light: ReturnType<typeof iconPath>["light"]; dark: ReturnType<typeof iconPath>["dark"] } => {
  if (object.isGlobal) {
    return new ThemeIcon("globe");
  }

  const override = getObjectDisplayOverride(object.guid);
  // Contained rows never take a color override (plan).
  const colorId = isContainedObject(object) ? undefined : override?.color;
  const themeColor = colorId ? new ThemeColor(colorId) : undefined;

  if (override?.icon) {
    if (PNG_OBJECT_TYPES.has(override.icon)) {
      // PNG icons cannot take a ThemeColor; color still applies via file decoration.
      return iconPath(override.icon);
    }
    return themeColor ? new ThemeIcon(override.icon, themeColor) : new ThemeIcon(override.icon);
  }

  const typeIcon = objectTypeIcon(getObjectType(object.data));
  if (typeIcon instanceof ThemeIcon && themeColor) {
    return new ThemeIcon(typeIcon.id, themeColor);
  }
  return typeIcon;
};

export const resolveDisplayColorId = (object: LoadedObject): string | undefined => {
  if (isContainedObject(object)) {
    // Contained rows do not get a special/override color (plan).
    return undefined;
  }
  return getObjectDisplayOverride(object.guid)?.color;
};

export const getOverrideForObject = (object: LoadedObject): ObjectDisplayOverride | undefined =>
  getObjectDisplayOverride(object.guid);
