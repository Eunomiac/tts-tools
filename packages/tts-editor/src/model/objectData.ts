interface ObjectInfo {
  /** The name of the object */
  name: string;
  /** The GUID of the object */
  guid: string;
  /** Base file name created for this object (without extension). */
  fileName: string;
  hasUi: boolean;
}

export type LoadedObject = RegularLoadedObject | GlobalLoadedObject;

export interface RegularLoadedObject extends ObjectInfo {
  isGlobal: false;
  data: ObjectData;
  /**
   * When set, this object was imported from a bag/container's ContainedObjects (or States),
   * not as a live table object. Get/Locate/Update Object cannot target it until it is taken out.
   */
  containedInGuid?: string;
}
interface GlobalLoadedObject extends ObjectInfo {
  isGlobal: true;
  data: GlobalObjectData;
}

/** True when the object exists only inside a container in the current sync. */
export const isContainedObject = (
  object: LoadedObject
): object is RegularLoadedObject & { containedInGuid: string } =>
  !object.isGlobal && typeof object.containedInGuid === "string" && object.containedInGuid.length > 0;

export type SetLoadedObject = SetRegularLoadedObject | SetGlobalLoadedObject;

type SetRegularLoadedObject = Omit<RegularLoadedObject, "hasUi">;

type SetGlobalLoadedObject = Omit<GlobalLoadedObject, "guid" | "hasUi">;

interface GlobalObjectData {
  LuaScript: string;
  XmlUI?: string;
}

export interface ObjectFile extends ObjectInfo {
  /** The attached Lua script */
  script: ScriptData;
  ui?: ScriptData;
}

export interface ScriptData {
  bundled: string;
  content: string;
}
