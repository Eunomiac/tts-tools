import { window } from "vscode";

import { isContainedObject, LoadedObject } from "../model/objectData";

/**
 * Get / Locate / Update Object need a live table GUID. Bagged imports cannot use those APIs.
 * Returns false after showing a warning when the object is contained-only.
 */
export const requireLiveTableObject = (object: LoadedObject, action: string): boolean => {
  if (!isContainedObject(object)) {
    return true;
  }
  void window.showWarningMessage(
    `${action} needs the object on the table. "${object.name}" (${object.guid}) is inside container ${object.containedInGuid}. Take it out first, or use Save & Play / Bundle Into Save for bagged scripts.`
  );
  return false;
};
