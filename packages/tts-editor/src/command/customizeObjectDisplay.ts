import { QuickPickItem, ThemeIcon, window } from "vscode";

import { command } from "../command";
import { selectObject } from "../interaction/selectObject";
import {
  clearObjectDisplayOverride,
  defaultDisplayLabel,
  DISPLAY_COLOR_CHOICES,
  getObjectDisplayOverride,
  setObjectDisplayOverride,
} from "../io/objectDisplayStore";
import { LoadedObject } from "../model/objectData";
import { Plugin } from "../plugin";
import { ObjectType, getObjectType } from "../tts/objectType";
import { resolveBaseLabel } from "../view/objectDisplayResolve";
import { TTSObjectItem } from "../view/ttsObjectTreeProvider";

type ColorPick = QuickPickItem & { colorId: string };
type IconPick = QuickPickItem & { iconId: string };

const OBJECT_TYPE_ICONS: Array<{ id: string; label: string }> = Object.values(ObjectType).map((id) => ({
  id,
  label: id.charAt(0).toUpperCase() + id.slice(1),
}));

const EXTRA_CODICONS = [
  "symbol-misc",
  "package",
  "archive",
  "flame",
  "lightbulb",
  "heart",
  "star",
  "bell",
  "book",
  "person",
  "home",
  "map",
  "music",
  "remote",
];

const nicknameOf = (object: LoadedObject): string | undefined => {
  if (object.isGlobal) {
    return undefined;
  }
  const data = object.data as { Nickname?: string };
  return typeof data.Nickname === "string" ? data.Nickname : undefined;
};

const nameOf = (object: LoadedObject): string | undefined => {
  if (object.isGlobal) {
    return "Global";
  }
  const data = object.data as { Name?: string };
  return typeof data.Name === "string" ? data.Name : object.name;
};

export default (plugin: Plugin) => async (arg?: TTSObjectItem) => {
  let object: LoadedObject | undefined = arg?.object;
  if (!object) {
    object = await selectObject(plugin, {
      includeGlobal: true,
      excludeContained: false,
      placeholder: "Select an object to customize in the TTS Objects list",
    });
  }
  if (!object) {
    return;
  }

  const existing = getObjectDisplayOverride(object.guid);
  if (existing) {
    const action = await window.showQuickPick(
      [
        { label: "Edit customization", id: "edit" },
        { label: "Clear customization (use stripped Nickname)", id: "clear" },
      ],
      { title: `Customize: ${resolveBaseLabel(object)}`, placeHolder: "Choose an action" }
    );
    if (!action) {
      return;
    }
    if (action.id === "clear") {
      clearObjectDisplayOverride(object.guid);
      command.refreshView();
      plugin.info(`Cleared display override for ${object.guid}`);
      return;
    }
  }

  const suggested = existing?.label ?? defaultDisplayLabel(nicknameOf(object), nameOf(object), object.guid);
  const label = await window.showInputBox({
    title: "Customize Object Display — Name",
    prompt: "Name shown in the TTS Objects list (does not change the in-game Nickname/tooltip)",
    value: suggested,
    ignoreFocusOut: true,
  });
  if (label === undefined) {
    return;
  }
  if (label.trim() === "") {
    window.showWarningMessage("Display name cannot be empty.");
    return;
  }

  const colorItems: ColorPick[] = DISPLAY_COLOR_CHOICES.map((c) => ({
    label: c.label,
    description: c.id || undefined,
    colorId: c.id,
    picked: (existing?.color ?? "") === c.id,
  }));
  const colorPick = await window.showQuickPick(colorItems, {
    title: "Customize Object Display — Color",
    placeHolder: "Theme color for the tree row (VS Code does not support free hex on tree items)",
    ignoreFocusOut: true,
  });
  if (!colorPick) {
    return;
  }

  const inferred = object.isGlobal ? "globe" : getObjectType(object.data);
  const iconItems: IconPick[] = [
    {
      label: "Default (from object type)",
      description: String(inferred),
      iconId: "",
      iconPath: new ThemeIcon("symbol-color"),
    },
    ...OBJECT_TYPE_ICONS.map((entry) => ({
      label: entry.label,
      description: `type:${entry.id}`,
      iconId: entry.id,
      iconPath: new ThemeIcon("file"),
    })),
    ...EXTRA_CODICONS.map((id) => ({
      label: id,
      description: "codicon",
      iconId: id,
      iconPath: new ThemeIcon(id),
    })),
  ];
  const iconPick = await window.showQuickPick(iconItems, {
    title: "Customize Object Display — Icon",
    placeHolder: "Icon for the TTS Objects list",
    ignoreFocusOut: true,
  });
  if (!iconPick) {
    return;
  }

  setObjectDisplayOverride(object.guid, {
    label: label.trim(),
    ...(colorPick.colorId ? { color: colorPick.colorId } : {}),
    ...(iconPick.iconId ? { icon: iconPick.iconId } : {}),
  });
  command.refreshView();
  plugin.info(`Saved display override for ${object.guid}: ${label.trim()}`);
};
