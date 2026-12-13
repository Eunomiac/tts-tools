import { connectGateway, type GatewaySession } from "@tts-tools/gateway-client";
import { TTSObject as SaveFileObject, bundleObject, unbundleObject } from "@tts-tools/savefile";
import { forceClaimEditorPort } from "@tts-tools/tts-gateway";
import { Position, Range, Uri, window, workspace } from "vscode";

import { command } from "./command";
import configuration from "./configuration";
import { didStartOwnedHelper, ensureGatewayHelper } from "./gateway/ensureHelper";
import { stopOwnedGatewayHelper } from "./gateway/stopHelper";
import { selectObject } from "./interaction/selectObject";
import {
  bundleLua,
  bundleXml,
  DEFAULT_GLOBAL_XML_STUB,
  findNearestBundle,
  getRootName,
  isBundled,
  isLuabundleSource,
  looksLikeXmlIncludeStub,
  resolveModule,
  unbundleLua,
  unbundleRootModule,
  unbundleXml,
} from "./io/bundle";
import { getOutputFileUri, getOutputPath, OutputType, readFile, readOutputFile, writeOutputFile } from "./io/files";
import { isJsonObject, mergeLiveWithDataFileEdits } from "./io/mergeObjectUpdate";
import { ImportMutex } from "./io/importMutex";
import { expandScriptStatesFromContainers } from "./io/expandContainedScripts";
import { requireLiveTableObject } from "./io/liveTableObject";
import { patchNestedContainerScripts } from "./io/nestedContainerScripts";
import {
  clearOutputFolders,
  formatObjectSyncFailure,
  isObjectSyncReadyForSaveAndPlay,
  looksLikeLuaRequireStub,
  ObjectReadMode,
  ObjectSyncSummary,
  reconcileObjectsFromState,
  removeOrphanedObjectFiles,
} from "./io/objectSync";
import { isContainedObject } from "./model/objectData";
import {
  EditorMessage,
  MessageFormat,
  RequestEditorMessage,
  RequestObjectMessage,
  WriteContentMessage,
} from "./message";
import { LoadedObject } from "./model/objectData";
import { Plugin } from "./plugin";
import { ErrorLocation, isExecutedSnippet, parseErrorLocation, reanchorLine } from "./tts/errorLocation";
import { luaLongString } from "./tts/luaString";
import {
  CustomMessage,
  ErrorMessage,
  LoadingANewGame,
  ObjectCreated,
  OutgoingJsonObject,
  PrintDebugMessage,
  PushingNewObject,
} from "./tts/externalEditorApi";

const polyFills = ["object", "write"];
const ROUTE_TAG = "TTSTOOLS";
const CLIENT_ID = "ttstools-extension";

export class TTSAdapter {
  private session: GatewaySession | undefined;
  private plugin: Plugin;
  private lastError: Maybe<ErrorMessage> = undefined;
  private importMutex = new ImportMutex();
  /** True when the current session uses the gateway (owned or external). */
  private connectedViaHelper = false;
  /** True when this window started the gateway helper currently in use. */
  private ownsGatewayHelper = false;
  private hasWarnedAboutHelperFallback = false;
  /** Set before Save & Play so the following loadingANewGame uses the fast echo path. */
  private expectSaveAndPlayEcho = false;
  private forceFullResyncOnEcho = false;
  private pendingSentScripts: OutgoingJsonObject[] | undefined;
  /**
   * When Get Objects / Save & Play prerequisite sync is waiting for TTS's loadingANewGame
   * + reconcile to finish. Completed in onLoadGame (including echo, which resolves waiters
   * that should not be armed during Save & Play send).
   */
  private objectSyncWaiter:
    | {
        resolve: (summary: ObjectSyncSummary) => void;
        reject: (error: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    | undefined;
  private objectSyncInFlight: Promise<ObjectSyncSummary> | undefined;

  public constructor(plugin: Plugin) {
    this.plugin = plugin;
    void this.connectOnActivate();
  }

  /** Connect to TTS using the configured connection mode (the status bar's "Claim"). */
  public claimEditorPort = async (): Promise<void> => {
    try {
      const detail = await this.plugin.progress("Connecting to Tabletop Simulator", async () =>
        this.describeSession(await this.connectSession())
      );
      this.plugin.info(detail);
      window.showInformationMessage(detail);
    } catch (e) {
      const message = `${e}`;
      this.plugin.setPortStatus("error", message);
      this.plugin.error(message);
      window.showErrorMessage(message);
    }
  };

  /**
   * Disconnect this window. Stops the gateway helper only when this window started it.
   * An external gateway is left running.
   */
  public releaseEditorPort = async (): Promise<void> => {
    try {
      const stoppedOwned = await this.disconnectSession({ stopOwnedHelper: true });
      const detail = stoppedOwned
        ? "Released the TTS editor port and stopped the gateway this window started."
        : "Disconnected from TTS. An external gateway (if any) was left running.";
      this.plugin.setPortStatus("released", detail);
      this.plugin.info(detail);
      window.showInformationMessage(detail);
    } catch (e) {
      const message = `Could not release editor port: ${e}`;
      this.plugin.setPortStatus("error", message);
      this.plugin.error(message);
      window.showErrorMessage(message);
    }
  };

  /** Reclaim port 39998 even if another local tool holds it, then reconnect through a new gateway. */
  public forceClaimEditorPort = async (): Promise<void> => {
    try {
      await this.disconnectSession({ stopOwnedHelper: true });
      await this.plugin.progress("Force-claiming TTS editor port", async () => {
        const result = await forceClaimEditorPort({ log: this.plugin.info });
        if (result.remaining.length > 0) {
          const heldBy = result.remaining.map((l) => `${l.name} (pid ${l.pid})`).join(", ");
          throw new Error(`Could not free editor port 39998; still held by ${heldBy}`);
        }
      });
      const detail = await this.plugin.progress("Connecting to Tabletop Simulator", async () =>
        this.describeSession(await this.connectSession())
      );
      this.plugin.info(detail);
      window.showInformationMessage(`Force-claimed TTS port. ${detail}`);
    } catch (e) {
      const message = `Force claim failed: ${e}`;
      this.plugin.setPortStatus("error", message);
      this.plugin.error(message);
      window.showErrorMessage(message);
    }
  };

  /** Reconnect after a connection setting changed. */
  public reconnect = async (): Promise<void> => {
    await this.disconnectSession({ stopOwnedHelper: configuration.gatewayStopOnExit() });
    await this.claimEditorPort();
  };

  public isHoldingEditorPort = (): boolean => this.session !== undefined;

  /** Called from extension deactivate. */
  public dispose = async (): Promise<void> => {
    try {
      await this.disconnectSession({ stopOwnedHelper: configuration.gatewayStopOnExit() });
    } catch (e) {
      this.plugin.error(`dispose: ${e}`);
    }
    this.plugin.setPortStatus("released", "Extension deactivated.");
  };

  private connectOnActivate = async () => {
    try {
      this.plugin.info(this.describeSession(await this.connectSession()));
    } catch (e) {
      const message = `Could not connect to TTS (${e}). Use “Claim TTS Editor Port” to retry.`;
      this.plugin.setPortStatus("error", message);
      this.plugin.error(message);
    }
  };

  private connectSession = async (): Promise<GatewaySession> => {
    if (this.session) {
      return this.session;
    }
    const session =
      configuration.connectionMode() === "gateway"
        ? await this.connectThroughGatewayHelper()
        : await this.connectDirectly();
    this.bindSession(session);
    this.session = session;
    const portState =
      session.mode === "gateway" ? (this.ownsGatewayHelper ? "gateway" : "gatewayExternal") : "holding";
    this.plugin.setPortStatus(portState, this.describeSession(session));
    return session;
  };

  /** Joins a gateway that another tool already runs; otherwise listens on the editor port itself. */
  private connectDirectly = async (): Promise<GatewaySession> =>
    connectGateway({ routeTag: ROUTE_TAG, clientId: CLIENT_ID, failover: true });

  private connectThroughGatewayHelper = async (): Promise<GatewaySession> => {
    try {
      const ensure = await ensureGatewayHelper(this.plugin.fileHandler.extensionPath, undefined, this.plugin.info);
      this.ownsGatewayHelper = ensure.owned || didStartOwnedHelper();
    } catch (error) {
      this.warnAboutHelperFallback(error);
      this.ownsGatewayHelper = false;
      return this.connectDirectly();
    }
    this.connectedViaHelper = true;
    // Never bind 39998 ourselves while a gateway (owned or external) is sharing it.
    return connectGateway({ routeTag: ROUTE_TAG, clientId: CLIENT_ID, failover: false });
  };

  private warnAboutHelperFallback = (error: unknown) => {
    this.plugin.error(`The TTS gateway helper could not start: ${error}`);
    if (this.hasWarnedAboutHelperFallback) {
      return;
    }
    this.hasWarnedAboutHelperFallback = true;
    void window
      .showWarningMessage(
        "TTS Tools could not start its gateway helper, so it connected to TTS directly. " +
          "Everything in the editor works, but other local tools (such as the MCP server for AI agents) " +
          "cannot share the connection. Details are in the TTS Editor output.",
        "Show Output"
      )
      .then((choice) => {
        if (choice === "Show Output") {
          this.plugin.showOutput();
        }
      });
  };

  private describeSession = (session: GatewaySession): string => {
    if (session.mode !== "gateway") {
      return "Connected to TTS directly on the editor port.";
    }
    return this.ownsGatewayHelper
      ? "Connected to TTS through a gateway this window started (other local tools can share the connection)."
      : "Connected to TTS through an external gateway (other local tools can share the connection).";
  };

  /**
   * @param stopOwnedHelper When true, shut down a gateway this window started. External gateways are never stopped.
   * @returns Whether an owned helper was stopped.
   */
  private disconnectSession = async (options: { stopOwnedHelper?: boolean } = {}): Promise<boolean> => {
    if (this.session) {
      try {
        await this.session.close();
      } catch {
        // Already closed.
      }
      this.session = undefined;
    }
    this.connectedViaHelper = false;
    let stopped = false;
    if (options.stopOwnedHelper && this.ownsGatewayHelper) {
      stopped = await stopOwnedGatewayHelper(undefined, this.plugin.info);
    }
    this.ownsGatewayHelper = false;
    return stopped;
  };

  private requireSession = (): GatewaySession => {
    if (!this.session) {
      throw new Error("Not connected to TTS gateway. Use Claim TTS Editor Port first.");
    }
    return this.session;
  };

  private bindSession = (session: GatewaySession) => {
    session.on("loadingANewGame", (payload) => {
      void this.onLoadGame(payload as unknown as LoadingANewGame);
    });
    session.on("pushingNewObject", (payload) => {
      void this.onPushObject(payload as unknown as PushingNewObject);
    });
    session.on("objectCreated", (payload) => {
      void this.onObjectCreated(payload as unknown as ObjectCreated);
    });
    session.on("print", (message) => {
      void this.onPrintDebugMessage({ messageID: 2, message } as PrintDebugMessage);
    });
    session.on("error", (payload) => {
      void this.onErrorMessage(payload as unknown as ErrorMessage);
    });
    session.on("customMessage", (payload) => {
      void this.onCustomMessage(payload as unknown as CustomMessage);
    });
    session.on("status", (status) => {
      if (status.mode === "disconnected") {
        this.session = undefined;
        this.plugin.setPortStatus("error", status.detail ?? "Gateway disconnected");
      } else if (status.mode === "gateway") {
        this.plugin.setPortStatus("gateway", status.detail ?? "Connected via gateway");
      } else if (status.mode === "direct") {
        this.plugin.setPortStatus("holding", status.detail ?? "Listening on the editor port directly");
      }
    });
  };

  /**
   * Retrieves scripts from the currently open game and waits until reconcile finishes.
   * Save & Play always runs this first so the in-memory object list cannot be empty/stale.
   */
  public getObjects = async (): Promise<ObjectSyncSummary> => {
    return this.plugin.progress("Syncing objects from TTS", async () => this.syncObjectsFromTts());
  };

  /**
   * Sends the bundled scripts to TTS.
   *
   * Always runs Get Objects (full inventory sync) first. By default the Save & Play echo
   * then uses a fast sync (no wipe, no N× getJSON). Pass `fullResync: true` or enable
   * `ttsEditor.resyncAfterSaveAndPlay` for a full getJSON rebuild on the echo.
   */
  public saveAndPlay = async (
    bundled: OutputType = "script",
    options: { fullResync?: boolean } = {}
  ) => {
    try {
      await saveAllFiles();

      const syncSummary = await this.plugin.progress("Syncing objects before Save & Play", async () =>
        this.syncObjectsFromTts()
      );
      this.plugin.setObjectsStatus(
        syncSummary.loaded,
        syncSummary.nonGlobalLoaded,
        syncSummary.incomplete
          ? `Incomplete sync: ${syncSummary.loaded}/${syncSummary.scriptStates}`
          : undefined
      );

      if (!isObjectSyncReadyForSaveAndPlay(syncSummary)) {
        const message = formatObjectSyncFailure(syncSummary);
        this.plugin.error(message);
        window.showErrorMessage(message);
        return;
      }

      // Bagged objects are outside TTS getLuaScripts / Save & Play. Treat only top-level
      // (+ Global) as "live" so nested ContainedObjects still get the bag patch path —
      // expand-for-editor must not steal them into the Save & Play payload.
      const liveGuids = new Set(
        this.plugin
          .getLoadedObjects()
          .filter((object) => object.isGlobal || !isContainedObject(object))
          .map((object) => object.guid)
      );
      let nestedUpdated = 0;
      try {
        const nested = await this.plugin.progress("Updating bagged object scripts", async () =>
          patchNestedContainerScripts(
            {
              executeCode: (script) => this.executeCode(script),
              getObjectData: this.getObjectData,
              setStatus: (message) => this.plugin.setStatus(message),
              info: (message) => this.plugin.info(message),
              warn: (message) => this.plugin.error(message),
            },
            liveGuids
          )
        );
        nestedUpdated = nested.updatedInBags;
        if (nested.updatedInBags > 0) {
          this.plugin.info(
            `Save & Play: updated ${nested.updatedInBags} bagged object script(s) in ${nested.bagsPatched} container(s).`
          );
        }
      } catch (nestedError) {
        // Bag patch / Bundle Into Save fallback must not abort the top-level Save & Play send.
        this.plugin.error(
          `Bagged script update failed (${nestedError instanceof Error ? nestedError.message : nestedError}). Continuing with top-level Save & Play.`
        );
      }

      const { scripts, errors } = await this.plugin.progress("Bundling scripts", async () =>
        this.createScripts(bundled)
      );

      if (errors.size === 0) {
        this.expectSaveAndPlayEcho = true;
        this.forceFullResyncOnEcho = options.fullResync === true || configuration.resyncAfterSaveAndPlay();
        this.pendingSentScripts = scripts;
        await this.plugin.progress("Sending scripts to TTS", async () =>
          this.requireSession().saveAndPlay(scripts)
        );
        if (nestedUpdated > 0) {
          this.plugin.info(`Save & Play sent ${scripts.length} top-level script(s) after bag patch.`);
        }
      } else {
        [...errors].forEach((message) => window.showErrorMessage(message));
      }
    } catch (e) {
      this.plugin.error(`${e}`);
      window.showErrorMessage(`${e}`);
    }
  };

  /** Save & Play then force a full getJSON resync on the reload echo. */
  public saveAndPlayFullResync = async (bundled: OutputType = "script") => {
    return this.saveAndPlay(bundled, { fullResync: true });
  };

  /**
   * Executes the given Lua script in TTS.
   *
   * @param script the Lua script to execute
   */
  public executeCode = async <T = void>(script: string, parameters: Record<string, string> = {}) => {
    let completeScript = "";
    let hasPolyFill = false;

    const getPolyFill = async (name: string) => this.plugin.fileHandler.readExtensionFile(`polyFill/${name}.lua`);

    for (const polyFill of polyFills) {
      if (script.includes(`__${polyFill}__`)) {
        hasPolyFill = true;
        let content = await getPolyFill(polyFill);
        for (const [name, value] of Object.entries(parameters)) {
          content = content.replace(`$\{${name}}`, value);
        }
        completeScript += content + "\n\n";
      }
    }

    if (hasPolyFill) {
      completeScript = (await getPolyFill("messageBridge")) + "\n\n" + completeScript;
    }

    completeScript += script;

    return this.requireSession().executeLua(completeScript) as Promise<T>;
  };

  public executeMacro = async (name: string, object?: LoadedObject) => {
    if (
      object &&
      (name === "locateObject" || name === "getObjectState" || name === "getRuntimeUi") &&
      !requireLiveTableObject(object, name === "locateObject" ? "Locate Object" : name)
    ) {
      return;
    }

    const command = await this.plugin.fileHandler.readExtensionFile(`macro/${name}.lua`);
    const parameters: Record<string, string> = {};

    if (object) {
      parameters.guid = object.guid;
    }

    this.executeCode(command, parameters);
  };

  /**
   * Sends a custom structured object.
   *
   * @param object - Table to be sent to game
   */
  public async customMessage(object: EditorMessage) {
    return this.requireSession().customMessage(object);
  }

  /**
   * Refresh one object's `.tts` files from the **live** table (not the save file on disk).
   * Uses `getObjectFromGUID` + `getJSON` in the running game; does not prune other loaded objects.
   */
  public async getObject(object: LoadedObject) {
    if (object.isGlobal) {
      window.showWarningMessage("Get Object is for table objects. Use Get Objects to refresh Global.");
      return;
    }
    if (!requireLiveTableObject(object, "Get Object")) {
      return;
    }
    try {
      await this.plugin.progress(`Reading ${object.name}`, async () => {
        await this.readObject(object.guid, false);
      });
      this.plugin.setStatus(`Updated ${object.name} (${object.guid}) from live TTS.`);
      command.refreshView();
    } catch (e) {
      window.showErrorMessage(`Error while getting object ${object.guid}:\n${e}`);
    }
  }

  /**
   * Respawn an object with its local script, UI and state.
   * Other fields come from the live table, with `data.json` edits applied on top, unless
   * `ttsEditor.updateObject.source` is `dataFile` (the file replaces the live object).
   */
  public async updateObject(object: LoadedObject) {
    if (!requireLiveTableObject(object, "Update Object")) {
      return;
    }

    const readObjectFile = async (extension: string) => {
      try {
        return await this.plugin.fileHandler.readOutputFile(object, extension, "script");
      } catch (_) {
        return undefined;
      }
    };

    try {
      // Read the editor buffer, not the last copy on disk. Otherwise a data.json edit that
      // has not been saved is ignored, and the read-back below puts the old JSON back in the editor.
      await saveAllFiles();
      const data = await this.loadObjectDataForUpdate(object, readObjectFile);
      if (!data) {
        return;
      }
      data.LuaScript = await readObjectFile("lua");
      data.XmlUI = await readObjectFile("xml");

      const state = await readObjectFile("state.txt");
      if (state) {
        data.LuaScriptState = state;
      }

      const bundled = bundleObject(data, {
        includePath: configuration.xmlIncludePaths(),
      });

      const script = `
local obj = getObjectFromGUID("${object.guid}")
obj.destruct()

spawnObjectJSON({
  json = ${luaLongString(JSON.stringify(bundled))}
})
`;

      await this.executeCode(script);

      await this.readObject(bundled.GUID);
    } catch (e) {
      window.showErrorMessage(`Error while updating object ${object.guid}:\n${e}`);
      return;
    }

    command.refreshView();
  }

  private loadObjectDataForUpdate = async (
    object: LoadedObject,
    readObjectFile: (extension: string) => Promise<string | undefined>
  ): Promise<SaveFileObject | undefined> => {
    if (configuration.updateObjectSource() === "liveTable") {
      const liveData = await this.getObjectData(object.guid);
      if (!liveData) {
        window.showErrorMessage(`Object ${object.guid} is no longer on the table.`);
        return undefined;
      }
      // Unbundled, so nested objects' scripts get re-bundled from the current include files.
      const live = unbundleObject(liveData);
      const dataFile = await readObjectFile("data.json");
      if (!dataFile) {
        return live;
      }
      let fileData: unknown;
      try {
        fileData = JSON.parse(dataFile);
      } catch (error) {
        window.showErrorMessage(`Can not update object ${object.guid}: its data file is not valid JSON.\n${error}`);
        return undefined;
      }
      if (!isJsonObject(fileData)) {
        window.showErrorMessage(`Can not update object ${object.guid}: its data file is not a JSON object.`);
        return undefined;
      }
      const baseline = this.plugin.getTableSnapshot(object.guid) ?? object.data;
      return mergeLiveWithDataFileEdits(live, fileData, baseline);
    }

    const dataFile = await readObjectFile("data.json");
    if (!dataFile) {
      window.showErrorMessage(`Can not find data file for object ${object.guid}`);
      return undefined;
    }
    return JSON.parse(dataFile) as SaveFileObject;
  };

  public goToLastError = () => {
    if (this.lastError) {
      this.goToError(this.lastError);
    } else {
      window.showWarningMessage("There was no previous error");
    }
  };

  public unbundleLibrary = async () => {
    await this.clearLibraryPath();
    for (const obj of this.plugin.getLoadedObjects()) {
      this.unbundleLuaLibrary(obj);
      this.unbundleXmlLibrary(obj);
    }
  };

  private unbundleLuaLibrary = async (obj: LoadedObject) => {
    const fileName = `${obj.fileName}.lua`;
    const source = await readOutputFile(fileName, "bundle");
    if (source && isBundled(source)) {
      const moduleInfo = unbundleLua(source);
      for (const [name, module] of Object.entries(moduleInfo.modules)) {
        if (name !== moduleInfo.metadata.rootModuleName) {
          const modulePath = module.name.replace(/\./g, "/");
          writeOutputFile(`${modulePath}.lua`, module.content, "library");
        }
      }
    }
  };

  private unbundleXmlLibrary = async (obj: LoadedObject) => {
    const fileName = `${obj.fileName}.xml`;
    const source = await readOutputFile(fileName, "bundle");
    if (source) {
      const moduleInfo = unbundleXml(source);
      for (const [_, module] of Object.entries(moduleInfo.bundles)) {
        const modulePath = module.name.replace(/\./g, "/");
        writeOutputFile(`${modulePath}.xml`, module.content, "library");
      }
    }
  };

  /**
   * Ask TTS for the current script inventory and wait until reconcile finishes.
   * Shares one in-flight promise when Get Objects and Save & Play overlap.
   */
  private syncObjectsFromTts = async (): Promise<ObjectSyncSummary> => {
    if (this.objectSyncInFlight) {
      return this.objectSyncInFlight;
    }

    const pending = new Promise<ObjectSyncSummary>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.objectSyncWaiter) {
          this.objectSyncWaiter = undefined;
          reject(
            new Error(
              "Object sync timed out waiting for TTS (5 minutes). Is a game loaded and the gateway connected?"
            )
          );
        }
      }, 300_000);
      this.objectSyncWaiter = { resolve, reject, timer };
    });

    this.objectSyncInFlight = pending.finally(() => {
      this.objectSyncInFlight = undefined;
    });

    try {
      await this.requireSession().getLuaScripts();
    } catch (error) {
      this.failObjectSyncWaiter(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }

    return pending;
  };

  private completeObjectSyncWaiter = (summary: ObjectSyncSummary) => {
    const waiter = this.objectSyncWaiter;
    if (!waiter) {
      return;
    }
    this.objectSyncWaiter = undefined;
    clearTimeout(waiter.timer);
    waiter.resolve(summary);
  };

  private failObjectSyncWaiter = (error: Error) => {
    const waiter = this.objectSyncWaiter;
    if (!waiter) {
      return;
    }
    this.objectSyncWaiter = undefined;
    clearTimeout(waiter.timer);
    waiter.reject(error);
  };

  private onLoadGame = async (message: LoadingANewGame) => {
    this.plugin.debug("recieved onLoadGame");
    this.lastError = undefined;

    const isEcho = this.expectSaveAndPlayEcho;
    const forceFull = this.forceFullResyncOnEcho;
    const sentScripts = this.pendingSentScripts;
    this.expectSaveAndPlayEcho = false;
    this.forceFullResyncOnEcho = false;
    this.pendingSentScripts = undefined;

    let mode: ObjectReadMode;
    if (configuration.syncMode() === "classic" || (isEcho && forceFull)) {
      mode = "full";
    } else if (isEcho) {
      mode = "echo";
    } else {
      mode = "incremental";
    }

    // loadingANewGame lists live scripted objects only — bag contents are missing.
    // Complete inventories expand ContainedObjects via getJSON so prune cannot wipe those stubs.
    const isCompleteInventory = mode !== "echo";
    const cleanUp = configuration.cleanUpOnLoad();

    const title = mode === "echo" ? "Updating scripts" : mode === "full" ? "Reading objects (full)" : "Syncing objects";
    let summary: ObjectSyncSummary | undefined;
    try {
      await this.importMutex.runExclusive(async () => {
        await this.plugin.progress(title, async () => {
          if (isCompleteInventory && cleanUp === "everything") {
            await clearOutputFolders();
            this.plugin.resetLoadedObjects();
          }

          let scriptStates = message.scriptStates;
          let containedByGuid: Map<string, string> | undefined;
          if (isCompleteInventory) {
            const expanded = await expandScriptStatesFromContainers(scriptStates, {
              executeCode: (script) => this.executeCode(script),
              getObjectData: this.getObjectData,
              setStatus: (text) => this.plugin.setStatus(text),
              debug: (text) => this.plugin.debug(text),
            });
            scriptStates = expanded.scriptStates;
            containedByGuid = expanded.containedByGuid;
            if (expanded.added > 0) {
              this.plugin.info(
                `Get Objects: added ${expanded.added} bagged/nested script(s) from ${expanded.containersScanned} container(s).`
              );
            }
          }

          summary = await reconcileObjectsFromState(this.objectSyncDeps(), {
            mode,
            scriptStates,
            sentScripts,
            openFiles: false,
            pruneMissing: isCompleteInventory,
            preserveGlobalStubs: configuration.preserveGlobalStubs(),
            deleteStaleFiles: cleanUp !== "nothing",
            containedByGuid,
          });

          if (isCompleteInventory && cleanUp === "removedObjects") {
            await removeOrphanedObjectFiles(this.plugin, this.plugin.info);
          }
        });
      });

      if (summary) {
        this.plugin.setObjectsStatus(
          summary.loaded,
          summary.nonGlobalLoaded,
          summary.incomplete
            ? `Incomplete: ${summary.loaded}/${summary.scriptStates} — click to Get Objects`
            : undefined
        );
        this.completeObjectSyncWaiter(summary);
      }
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.failObjectSyncWaiter(err);
      throw error;
    }
  };

  private onPushObject = async (message: PushingNewObject) => {
    this.plugin.debug(`recieved onPushObject ${message.messageID}`);
    await this.importMutex.runExclusive(async () => {
      await this.plugin.progress("Reading object", async () =>
        reconcileObjectsFromState(this.objectSyncDeps(), {
          mode: configuration.syncMode() === "classic" ? "full" : "incremental",
          scriptStates: message.scriptStates,
          openFiles: true,
          preserveGlobalStubs: configuration.preserveGlobalStubs(),
          deleteStaleFiles: configuration.cleanUpOnLoad() !== "nothing",
        })
      );
    });
  };

  private objectSyncDeps = () => ({
    plugin: this.plugin,
    getObjectData: this.getObjectData,
    debug: this.plugin.debug,
  });

  private onObjectCreated = async (message: ObjectCreated) => {
    this.plugin.debug(`recieved onObjectCreated ${message.guid}`);
  };

  private onPrintDebugMessage = async (message: PrintDebugMessage) => {
    this.plugin.info(message.message);
  };

  private onErrorMessage = async (message: ErrorMessage) => {
    this.lastError = message;
    this.plugin.info(`${message.guid} ${message.errorMessagePrefix}`);

    const location = this.errorLocation(message);
    if (!location || isExecutedSnippet(location)) {
      window.showErrorMessage(message.errorMessagePrefix);
      return;
    }

    const action = await window.showErrorMessage(message.errorMessagePrefix, "Go To Error");
    if (action === "Go To Error") {
      this.goToError(message);
    }
  };

  private errorLocation = (message: ErrorMessage): ErrorLocation | undefined =>
    parseErrorLocation(message.errorMessagePrefix) ?? parseErrorLocation(message.error);

  private goToError = async (message: ErrorMessage) => {
    try {
      await this.showErrorLocation(message);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      window.showErrorMessage(`Could not open the error location: ${reason}`);
    }
  };

  private showErrorLocation = async (message: ErrorMessage) => {
    const location = this.errorLocation(message);
    if (!location) {
      window.showWarningMessage("This error does not say which line it came from, so there is nothing to open.");
      return;
    }
    if (isExecutedSnippet(location)) {
      window.showWarningMessage(
        "This error came from code run with Execute Lua (for example by an AI agent), which is not saved in any file."
      );
      return;
    }

    const object = this.plugin.getLoadedObject(message.guid);
    if (!object) {
      window.showWarningMessage(
        `No scripts are currently loaded for object ${message.guid}. Try using command 'Get Objects' first.`
      );
      return;
    }

    const fileName = `${object.fileName}.lua`;
    const bundledFile = getOutputFileUri(fileName, "bundle");
    const source = await readOutputFile(fileName, "bundle");
    if (!source) {
      window.showWarningMessage(`Can not find the script file for object ${object.guid}`);
      return;
    }

    let fileToShow = getOutputFileUri(fileName);
    let moduleStart = 0;

    if (isBundled(source)) {
      const bundleInfo = await findNearestBundle(source, location.startLine);
      if (!bundleInfo) {
        // The error is in luabundle's own loader code at the top of the bundled script.
        await this.revealLocation(bundledFile, location, 0);
        return;
      }
      moduleStart = bundleInfo.offset;
      if (getRootName(source) !== bundleInfo.name) {
        const moduleFile = this.findBundleFile(bundleInfo.name);
        if (!moduleFile) {
          window.showWarningMessage(
            `Could not find the file for module '${bundleInfo.name}' in the include paths. Opening the bundled script instead.`
          );
          await this.revealLocation(bundledFile, location, 0);
          return;
        }
        fileToShow = moduleFile;
      }
    }

    const fileText = await readFile(fileToShow).catch(() => undefined);
    const line =
      fileText === undefined
        ? undefined
        : reanchorLine(source.split("\n"), location.startLine, fileText.split("\n"), location.startLine - moduleStart);
    if (line === undefined) {
      window.showWarningMessage(
        `The failing line is no longer in ${workspace.asRelativePath(fileToShow)} (edited since the last Save & Play?). ` +
          "Opening the bundled script TTS ran instead."
      );
      await this.revealLocation(bundledFile, location, 0);
      return;
    }

    await this.revealLocation(fileToShow, location, location.startLine - line);
  };

  /** Opens `file` with the error selected, `lineShift` lines above where TTS reported it. */
  private revealLocation = async (file: Uri, location: ErrorLocation, lineShift: number) => {
    const start = new Position(Math.max(location.startLine - lineShift - 1, 0), location.startColumn);
    const end = new Position(Math.max(location.endLine - lineShift - 1, 0), location.endColumn);
    await window.showTextDocument(file, { selection: new Range(start, end) });
  };

  /** Finds the source file of a bundled module, resolving `require` names the same way bundling does. */
  private findBundleFile = (name: string): Maybe<Uri> => {
    const filePath = resolveModule(name, configuration.luaIncludePaths());
    return filePath ? Uri.file(filePath) : undefined;
  };

  private onCustomMessage = async (customMessage: CustomMessage) => {
    if (!configuration.messagesEnabled()) {
      return;
    }

    const message = (customMessage.customMessage ?? customMessage) as RequestEditorMessage;

    this.plugin.debug(`recieved onCustomMessage ${JSON.stringify(message, null, 2)}`);

    switch (message.type) {
      case "object":
        this.handleObjectMessage(message);
        break;
      case "write":
        this.handleWriteMessage(message);
        break;
    }
  };

  private handleObjectMessage = async (message: RequestObjectMessage) => {
    const object = await selectObject(this.plugin, {
      title: message.title,
      placeholder: message.placeholder,
      includeGlobal: message.withGlobal,
    });
    if (object) {
      this.customMessage({
        type: "object",
        guid: object.guid,
      });
    }
  };

  private handleWriteMessage = async (message: WriteContentMessage) => {
    const content = this.formatContent(message.content, message.format);
    if (message.name) {
      let fileName = message.name;
      if (message.object) {
        const object = this.plugin.getLoadedObject(message.object);
        if (!object) {
          window.showErrorMessage(`Requested to write file for object ${message.object}, but it wasn't loaded.`);
          return;
        }
        fileName = `${object.fileName}.${fileName}`;
      }

      const file = await this.plugin.fileHandler.writeOutputFile(fileName, content, "output");
      window.showTextDocument(file);
    } else {
      workspace.openTextDocument({ content: content });
    }
  };

  private formatContent = (message: string, format: MessageFormat = "auto"): string => {
    if (format === "none") {
      return message;
    }

    try {
      const parsed = JSON.parse(message);
      return JSON.stringify(parsed, null, 2);
    } catch (_) {
      return message;
    }
  };

  private clearLibraryPath = async () => {
    await workspace.fs.delete(getOutputPath("library"), { recursive: true });
  };

  private getObjectData = async (guid: string): Promise<SaveFileObject | undefined> => {
    const command = `
local obj = getObjectFromGUID("${guid}")
if obj and not obj.isDestroyed() then
  return obj.getJSON()
end

return nil
`;

    const data = await this.executeCode<string>(command);

    if (!data) {
      return undefined;
    }

    return JSON.parse(data) as SaveFileObject;
  };

  private readObject = async (guid: string, openFiles: boolean = false) => {
    await this.importMutex.runExclusive(async () => {
      await reconcileObjectsFromState(this.objectSyncDeps(), {
        // Refresh this GUID only — never prune the rest of the TTS Objects list.
        mode: "full",
        scriptStates: [{ guid, name: guid, script: "" }],
        openFiles,
        pruneMissing: false,
        deleteStaleFiles: configuration.cleanUpOnLoad() !== "nothing",
      });
    });
  };

  private createScripts = async (bundled: OutputType) => {
    const scripts = new Map<string, OutgoingJsonObject>();

    const includePathsLua = configuration.luaIncludePaths();
    const includePathXml = configuration.xmlIncludePaths();
    this.plugin.debug(`Using Lua include paths ${includePathsLua}`);
    this.plugin.debug(`Using XML include path ${includePathXml}`);

    const errors = new Set<string>();
    const preserveGlobalStubs = configuration.preserveGlobalStubs();

    for (const object of this.plugin.getLoadedObjects()) {
      // ContainedObjects are not in TTS Save & Play's flat script list — bag patch owns them.
      if (isContainedObject(object)) {
        continue;
      }
      try {
        this.plugin.debug(`Reading object files ${object.fileName}`);
        const fromBundledLua = await readOutputFile(`${object.fileName}.lua`, "bundle");
        const fromBundledXml = await readOutputFile(`${object.fileName}.xml`, "bundle");
        let fromObjectsLua = await readOutputFile(`${object.fileName}.lua`, "script");
        let fromObjectsXml = await readOutputFile(`${object.fileName}.xml`, "script");

        let lua = "";
        let xml = "";

        // A bundled objects/Global.lua must not be bundled again. Reverse it to its root.
        // With stub preservation, that root is only usable when it is still a require() stub.
        // Re-bundling the raw payload freezes the extension host and drops the gateway.
        if (object.isGlobal && fromObjectsLua && isLuabundleSource(fromObjectsLua)) {
          try {
            const root = unbundleRootModule(fromObjectsLua);
            if (preserveGlobalStubs && !looksLikeLuaRequireStub(root)) {
              errors.add(
                "objects/Global.lua is a bundled script, and reversing it does not produce a require() stub. " +
                  "Restore the stub and try again. Save & Play will not rebundle this payload."
              );
              continue;
            }
            const healed = root.endsWith("\n") ? root : `${root}\n`;
            fromObjectsLua = healed;
            await writeOutputFile(`${object.fileName}.lua`, healed, "script");
            this.plugin.info(
              "Healed objects/Global.lua: replaced a luabundle payload with its root module before Save & Play."
            );
          } catch (healError) {
            errors.add(
              `objects/Global.lua looks like a luabundle and could not be healed (${healError}). ` +
                "Restore it to require(\"core.global_script\") (or your Global stub) and try again."
            );
            continue;
          }
        }

        // Expanded objects/Global.xml freezes ui/ panel edits. With stub preservation, heal to Include.
        if (object.isGlobal && preserveGlobalStubs) {
          if (fromObjectsXml === undefined || !looksLikeXmlIncludeStub(fromObjectsXml)) {
            fromObjectsXml = DEFAULT_GLOBAL_XML_STUB;
            await writeOutputFile(`${object.fileName}.xml`, fromObjectsXml, "script");
            this.plugin.info(
              "Healed objects/Global.xml to an Include stub before Save & Play so ui/Global.xml is rebundled."
            );
          }
        }

        // Preserved Global stubs are always rebundled from their include files, even for
        // "Save and Play (Bundled)", because the bundled copy would not contain edits to those files.
        const isGlobalStub = (content: string | undefined, looksLikeStub: (content: string) => boolean) =>
          preserveGlobalStubs && object.isGlobal && content !== undefined && looksLikeStub(content);
        const rebundleGlobalLua = isGlobalStub(fromObjectsLua, looksLikeLuaRequireStub);
        const rebundleGlobalXml = isGlobalStub(fromObjectsXml, looksLikeXmlIncludeStub);

        if (rebundleGlobalLua || (bundled === "script" && fromObjectsLua)) {
          try {
            lua = await bundleLua(fromObjectsLua ?? "", includePathsLua);
          } catch (bundleError) {
            const message = bundleError instanceof Error ? bundleError.message : String(bundleError);
            if (fromBundledLua) {
              lua = fromBundledLua;
              this.plugin.error(
                `${object.fileName}.lua: could not rebundle (${message}). Using last bundled copy.`
              );
            } else if (object.isGlobal) {
              errors.add(`Global.lua: ${message}`);
              continue;
            } else {
              this.plugin.error(`${object.fileName}.lua: ${message} (skipped; no bundled fallback)`);
              continue;
            }
          }
        } else {
          lua = (bundled === "bundle" ? fromBundledLua : fromObjectsLua) ?? fromBundledLua ?? "";
        }

        if (rebundleGlobalXml || (bundled === "script" && fromObjectsXml)) {
          try {
            xml = await bundleXml(fromObjectsXml ?? "", includePathXml);
          } catch (bundleError) {
            const message = bundleError instanceof Error ? bundleError.message : String(bundleError);
            if (fromBundledXml) {
              xml = fromBundledXml;
              this.plugin.error(
                `${object.fileName}.xml: could not rebundle (${message}). Using last bundled copy.`
              );
            } else if (object.isGlobal) {
              errors.add(`Global.xml: ${message}`);
              continue;
            } else {
              // Retired Includes (e.g. removed ui/shared/complications_board.xml) must not abort Save & Play.
              xml = "";
              try {
                await writeOutputFile(`${object.fileName}.xml`, "", "script");
              } catch {
                // Best-effort heal of the stub on disk.
              }
              this.plugin.info(
                `${object.fileName}.xml: ${message}. Cleared UI for this object and continuing Save & Play.`
              );
            }
          }
        } else {
          xml = (bundled === "bundle" ? fromBundledXml : fromObjectsXml) ?? fromBundledXml ?? "";
        }

        scripts.set(object.guid, {
          guid: object.guid,
          script: lua,
          ui: xml,
        });
      } catch (error) {
        console.error(error instanceof Error ? error.stack : error);
        const message = error instanceof Error ? error.message : String(error);
        if (message) {
          if (object.isGlobal) {
            errors.add(message);
          } else {
            this.plugin.error(`${object.fileName}: ${message} (object skipped)`);
          }
        }
      }
    }

    return {
      scripts: Array.from(scripts.values()),
      errors: errors,
    };
  };
}

const saveAllFiles = async () => {
  try {
    await workspace.saveAll(false);
  } catch (reason) {
    throw new Error(`Unable to save opened files.\nDetail: ${reason}`);
  }
};
