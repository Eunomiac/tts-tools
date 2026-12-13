import { OutputChannel, ProgressLocation, StatusBarAlignment, StatusBarItem, ThemeColor, window } from "vscode";

import { command } from "./command";
import { FileHandler, hasOutputFile, writeOutputFile } from "./io/files";
import { cloneJson } from "./io/mergeObjectUpdate";
import { PortHoldState } from "./io/portHoldState";
import { LoadedObject, SetLoadedObject } from "./model/objectData";

export class Plugin {
  public readonly fileHandler: FileHandler;
  private output: OutputChannel;
  private portStatus: StatusBarItem;
  private objectsStatus: StatusBarItem;
  private loadedObjects: Map<string, LoadedObject> = new Map();
  /**
   * Last object JSON known to match the table. Later `data.json` edits are whatever differs from this.
   * Replaced when TTS is read, and kept when a sync only re-reads a file that may have been edited by hand.
   */
  private tableSnapshots = new Map<string, unknown>();

  public constructor(fileHandler: FileHandler) {
    this.fileHandler = fileHandler;
    this.output = window.createOutputChannel("TTS Editor");
    this.portStatus = window.createStatusBarItem("tts.portStatus", StatusBarAlignment.Left, -1);
    this.portStatus.command = "ttsEditor.forceClaimEditorPort";
    this.objectsStatus = window.createStatusBarItem("tts.objectsStatus", StatusBarAlignment.Left, -2);
    this.objectsStatus.command = "ttsEditor.getObjects";

    this.setPortStatus("released");
    this.setObjectsStatus(0, 0);
  }

  resetLoadedObjects = () => {
    this.loadedObjects.clear();
    this.tableSnapshots.clear();
    this.setObjectsStatus(0, 0);

    command.refreshView();
  };

  rememberTableSnapshot = (guid: string, data: unknown, onlyIfAbsent = false) => {
    if (onlyIfAbsent && this.tableSnapshots.has(guid)) {
      return;
    }
    this.tableSnapshots.set(guid, cloneJson(data));
  };

  getTableSnapshot = (guid: string): unknown => {
    return this.tableSnapshots.get(guid);
  };

  createObjectFile = async (object: LoadedObject, extension: string, content: string) => {
    const file = `${object.fileName}.${extension}`;
    if (await hasOutputFile(file)) {
      window.showWarningMessage("UI file already exists.");
    } else {
      writeOutputFile(file, content);
    }

    command.refreshView();
  };

  setLoadedObject = (loaded: SetLoadedObject) => {
    const guid = loaded.isGlobal ? "-1" : loaded.guid;
    const loadedObject: LoadedObject = loaded.isGlobal
      ? {
          isGlobal: true,
          name: "Global",
          guid: "-1",
          fileName: loaded.fileName,
          data: loaded.data,
          hasUi: !!loaded.data.XmlUI,
        }
      : {
          isGlobal: false,
          name: loaded.name,
          guid: loaded.guid,
          fileName: loaded.fileName,
          data: loaded.data,
          hasUi: !!loaded.data.XmlUI,
          containedInGuid: loaded.containedInGuid,
        };

    this.loadedObjects.set(guid, loadedObject);
    this.refreshObjectsStatusFromLoaded();

    command.refreshView();
  };

  removeLoadedObject = (guid: string) => {
    this.loadedObjects.delete(guid);
    this.tableSnapshots.delete(guid);
    this.refreshObjectsStatusFromLoaded();

    command.refreshView();
  };

  /** Update the TTS Objects status chip (loaded count). Click runs Get Objects. */
  setObjectsStatus = (loaded: number, nonGlobalLoaded?: number, detail?: string) => {
    const nonGlobal = nonGlobalLoaded ?? Math.max(0, loaded - (this.loadedObjects.has("-1") ? 1 : 0));
    if (loaded <= 0) {
      this.objectsStatus.text = "$(symbol-object) TTS Objects: 0 — Get Objects";
      this.objectsStatus.tooltip =
        detail ??
        "No scripted objects are loaded in the editor. Click to Get Objects (required before Save & Play).";
      this.objectsStatus.backgroundColor = new ThemeColor("statusBarItem.warningBackground");
    } else {
      this.objectsStatus.text = `$(symbol-object) TTS Objects: ${loaded}`;
      this.objectsStatus.tooltip =
        detail ??
        `${loaded} objects loaded (${nonGlobal} non-Global). Click to refresh with Get Objects.`;
      this.objectsStatus.backgroundColor = undefined;
    }
    this.objectsStatus.show();
  };

  refreshObjectsStatusFromLoaded = () => {
    const loaded = this.loadedObjects.size;
    const nonGlobal = [...this.loadedObjects.values()].filter((object) => !object.isGlobal).length;
    this.setObjectsStatus(loaded, nonGlobal);
  };

  getLoadedObject = (guid: string): LoadedObject | undefined => {
    return this.loadedObjects.get(guid);
  };

  getLoadedObjectByFileName = (fileName: string): LoadedObject | undefined => {
    for (const [_, object] of this.loadedObjects) {
      if (object.fileName.toLocaleLowerCase() === fileName.toLocaleLowerCase()) {
        return object;
      }
    }

    return undefined;
  };

  getLoadedObjects = (): LoadedObject[] => {
    const objects: LoadedObject[] = [];

    for (const [_, object] of this.loadedObjects) {
      objects.push(object);
    }

    return objects;
  };

  /** Brief sync notes go to the TTS Editor output channel (no extra status-bar chip). */
  setStatus = (result: string) => {
    this.info(result);
  };

  setPortStatus = (state: PortHoldState, detail?: string) => {
    switch (state) {
      case "gateway":
        this.portStatus.text = "$(plug) TTS Port: gateway (owned)";
        this.portStatus.tooltip = detail
          ? `${detail}\nClick to Release (stops the gateway this window started).`
          : "This window started the gateway helper on 39998. Click to Release and stop it.";
        this.portStatus.backgroundColor = undefined;
        this.portStatus.command = "ttsEditor.releaseEditorPort";
        break;
      case "gatewayExternal":
        this.portStatus.text = "$(plug) TTS Port: gateway (external)";
        this.portStatus.tooltip = detail
          ? `${detail}\nClick to Release (disconnects only; leaves the external gateway running).`
          : "Using an external gateway on 39998. Click to Release disconnects this window only.";
        this.portStatus.backgroundColor = undefined;
        this.portStatus.command = "ttsEditor.releaseEditorPort";
        break;
      case "holding":
        this.portStatus.text = "$(plug) TTS Port: 39998";
        this.portStatus.tooltip = detail
          ? `${detail}\nClick to Release the editor port.`
          : "Holding editor port 39998. Click to Release for another local tool.";
        this.portStatus.backgroundColor = undefined;
        this.portStatus.command = "ttsEditor.releaseEditorPort";
        break;
      case "released":
        this.portStatus.text = "$(debug-disconnect) TTS Port: released";
        this.portStatus.tooltip = detail
          ? `${detail}\nClick to Force Claim the editor port (terminates other holders immediately).`
          : "Not listening on 39998. Click to Force Claim (terminates other holders immediately).";
        this.portStatus.backgroundColor = undefined;
        this.portStatus.command = "ttsEditor.forceClaimEditorPort";
        break;
      case "error":
        this.portStatus.text = "$(error) TTS Port: error";
        this.portStatus.tooltip = `${detail ?? "Editor port error."}\nClick to Force Claim the editor port (terminates other holders immediately).`;
        this.portStatus.backgroundColor = new ThemeColor("statusBarItem.errorBackground");
        this.portStatus.command = "ttsEditor.forceClaimEditorPort";
        break;
    }
    this.portStatus.show();
  };

  showOutput = () => {
    this.output.show();
  };

  debug = (message: string) => {
    console.debug(message);
  };

  info = (message: string) => {
    console.log(message);
    this.output.appendLine(message);
  };

  error = (message: string) => {
    console.error(message);
    this.output.appendLine(message);
  };

  progress = <T>(title: string, handler: () => Promise<T>): Thenable<T> => {
    return window.withProgress(
      {
        location: ProgressLocation.Window,
        title: title,
      },
      handler
    );
  };

  dispose = () => {
    this.portStatus.dispose();
    this.objectsStatus.dispose();
    this.output.dispose();
  };
}
