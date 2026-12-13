import { ExtensionContext, commands, window, workspace } from "vscode";

import { bundleIntoSave } from "./command/bundleIntoSave";
import { claimEditorPort, forceClaimEditorPort, releaseEditorPort } from "./command/claimEditorPort";
import createUi from "./command/createUi";
import customizeObjectDisplay from "./command/customizeObjectDisplay";
import executeScript from "./command/executeScript";
import getObject from "./command/getObject";
import getScripts from "./command/getScripts";
import goToLastError from "./command/goToLastError";
import openBundledScript from "./command/openBundledScript";
import unbundleLibrary from "./command/unbundleLibrary";
import { watchObjectDisplayFile } from "./io/objectDisplayStore";
import {
  saveAndPlay,
  saveAndPlayBundled,
  saveAndPlayBundledFullResync,
  saveAndPlayFullResync,
} from "./command/saveAndPlay";
import showOutput from "./command/showOutput";
import showView from "./command/showView";
import updateObject from "./command/updateObject";
import updateObjectState from "./command/updateObjectState";
import { connectionSettings } from "./configuration";
import { FileHandler } from "./io/files";
import { registerMcpServer } from "./mcp/register";
import { Plugin } from "./plugin";
import { registerContainedObjectDecorations } from "./view/containedObjectDecoration";
import { TTSObjectItem, TTSObjectTreeProvider } from "./view/ttsObjectTreeProvider";

export const extensionName = "ttsEditor";

let activeAdapter: { dispose: () => Promise<void> } | undefined;
let activePlugin: Plugin | undefined;

export function activate(context: ExtensionContext) {
  const fileHandler = new FileHandler(context.extension);
  const plugin = new Plugin(fileHandler);
  activePlugin = plugin;
  context.subscriptions.push({ dispose: () => plugin.dispose() });

  const registerCommand = (name: string, handler: Parameters<typeof commands.registerCommand>[1]) => {
    context.subscriptions.push(commands.registerCommand(`${extensionName}.${name}`, handler));
  };

  try {
    // Load adapter after Plugin so a gateway/client require failure still leaves the status bar visible.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { TTSAdapter } = require("./ttsAdapter") as typeof import("./ttsAdapter");
    const viewProvider = new TTSObjectTreeProvider(plugin);
    const view = window.createTreeView("ttsEditor.objectView", {
      treeDataProvider: viewProvider,
    });
    context.subscriptions.push(view);
    const decorations = registerContainedObjectDecorations();
    context.subscriptions.push(decorations);
    context.subscriptions.push(
      watchObjectDisplayFile(() => {
        viewProvider.refresh();
        decorations.refresh();
      })
    );

    const adapter = new TTSAdapter(plugin);
    activeAdapter = adapter;

    const registerMacro = (name: string) => {
      registerCommand(name, (arg?: TTSObjectItem) => adapter.executeMacro(name, arg?.object));
    };

    registerCommand("getObjects", getScripts(adapter));
    registerCommand("getObject", getObject(plugin, adapter));
    registerCommand("saveAndPlay", saveAndPlay(adapter));
    registerCommand("saveAndPlayBundled", saveAndPlayBundled(adapter));
    registerCommand("saveAndPlayFullResync", saveAndPlayFullResync(adapter));
    registerCommand("saveAndPlayBundledFullResync", saveAndPlayBundledFullResync(adapter));
    registerCommand("claimEditorPort", claimEditorPort(adapter));
    registerCommand("releaseEditorPort", releaseEditorPort(adapter));
    registerCommand("forceClaimEditorPort", forceClaimEditorPort(adapter));
    registerCommand("bundleIntoSave", bundleIntoSave(plugin));
    registerCommand("executeCode", executeScript(adapter));
    registerCommand("showOutput", showOutput(plugin));
    registerCommand("goToLastError", goToLastError(adapter));
    registerCommand("showView", showView);
    registerCommand("updateView", () => viewProvider.refresh());
    registerCommand("openBundledScript", openBundledScript);
    registerCommand("createUi", createUi(plugin));
    registerCommand("updateObject", updateObject(plugin, adapter));
    registerCommand("updateObjectState", updateObjectState(plugin, adapter));
    registerCommand("unbundleLibrary", unbundleLibrary(adapter));
    registerCommand("customizeObjectDisplay", customizeObjectDisplay(plugin));

    registerMacro("getObjectState");
    registerMacro("getRuntimeUi");
    registerMacro("locateObject");

    window.registerTreeDataProvider("ttsEditor.objectView", viewProvider);

    context.subscriptions.push(
      workspace.onDidChangeConfiguration((event) => {
        if (connectionSettings.some((setting) => event.affectsConfiguration(setting))) {
          void adapter.reconnect();
        }
      })
    );

    try {
      registerMcpServer(context, plugin.info);
    } catch (error) {
      plugin.info(`MCP server registration failed: ${error}`);
    }

    console.log("tts-tools-vscode activated");
  } catch (error) {
    const message = `TTS Tools failed to finish activating: ${error}`;
    console.error(message, error);
    plugin.setPortStatus("error", message);
    void window.showErrorMessage(message);

    const report = () => {
      void window.showErrorMessage(message);
      plugin.showOutput();
    };
    // Register stubs so toolbar / palette commands are not "not found"
    for (const name of [
      "getObjects",
      "getObject",
      "saveAndPlay",
      "saveAndPlayBundled",
      "saveAndPlayFullResync",
      "saveAndPlayBundledFullResync",
      "claimEditorPort",
      "releaseEditorPort",
      "forceClaimEditorPort",
      "bundleIntoSave",
      "executeCode",
      "showOutput",
      "goToLastError",
      "showView",
      "updateView",
      "openBundledScript",
      "createUi",
      "customizeObjectDisplay",
      "updateObject",
      "updateObjectState",
      "unbundleLibrary",
      "getObjectState",
      "getRuntimeUi",
      "locateObject",
    ]) {
      registerCommand(name, report);
    }
  }
}

export async function deactivate() {
  console.log(`${extensionName} deactivating — disconnecting from TTS`);
  try {
    await activeAdapter?.dispose();
  } catch (e) {
    console.error(e);
  }
  activePlugin?.dispose();
  activeAdapter = undefined;
  activePlugin = undefined;
}
