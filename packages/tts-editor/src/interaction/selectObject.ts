import { QuickPickItem, window } from "vscode";
import { Plugin } from "../plugin";
import { isContainedObject, LoadedObject } from "../model/objectData";

interface ObjectPickItem extends QuickPickItem {
  object: LoadedObject;
}

interface Options {
  includeGlobal?: boolean;
  /** When false, include bagged/contained imports. Default true for Get/Locate/Update. */
  excludeContained?: boolean;
  placeholder?: string;
  title?: string;
}

export const performForSelectedObject = async (
  plugin: Plugin,
  handler: (object: LoadedObject) => unknown,
  options: Options = {}
) => {
  const selection = await selectObject(plugin, options);
  if (selection) {
    handler(selection);
  }
};

export const selectObject = async (plugin: Plugin, options: Options = {}) => {
  const excludeContained = options.excludeContained !== false;
  const objects: ObjectPickItem[] = Object.values(plugin.getLoadedObjects())
    .filter((o) => {
      if (!options.includeGlobal && o.isGlobal) {
        return false;
      }
      if (excludeContained && isContainedObject(o)) {
        return false;
      }
      return true;
    })
    .map((o) => ({
      label: o.name,
      description: isContainedObject(o) ? `contained · ${o.containedInGuid}` : o.guid,
      object: o,
    }));

  const selection = await window.showQuickPick(objects, {
    title: options.title,
    placeHolder: options.placeholder,
    matchOnDescription: true,
  });
  return selection ? selection.object : undefined;
};
