import {
  Event,
  EventEmitter,
  MarkdownString,
  ProviderResult,
  ThemeColor,
  ThemeIcon,
  TreeDataProvider,
  TreeItem,
  TreeItemCollapsibleState,
  window,
} from "vscode";

import { getOutputFileUri } from "../io/files";
import { isContainedObject, LoadedObject } from "../model/objectData";
import { Plugin } from "../plugin";
import { getObjectType } from "../tts/objectType";
import { objectTypeIcon } from "../tts/objectIcon";
import { containedObjectUri } from "./containedObjectDecoration";

export class TTSObjectTreeProvider implements TreeDataProvider<TTSItem> {
  private plugin: Plugin;

  constructor(plugin: Plugin) {
    this.plugin = plugin;
  }

  private _onDidChangeTreeData: EventEmitter<TTSItem | undefined | null | void> = new EventEmitter<
    TTSItem | undefined | null | void
  >();

  readonly onDidChangeTreeData?: Event<void | TTSItem | TTSItem[] | null | undefined> | undefined =
    this._onDidChangeTreeData.event;

  getTreeItem(element: TTSItem): TreeItem | Thenable<TreeItem> {
    return element;
  }

  getChildren(element?: TTSItem | undefined): ProviderResult<TTSItem[]> {
    if (element) {
      if (element instanceof TTSObjectItem) {
        return Promise.resolve(this.getObjectContent(element));
      }
      return Promise.resolve([]);
    } else {
      return Promise.resolve(this.getLoadedObjects());
    }
  }

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  private getLoadedObjects() {
    const elements = this.plugin.getLoadedObjects().map((o) => new TTSObjectItem(o));
    elements.sort((a, b) => {
      const nameA = a.object.name;
      const nameB = b.object.name;
      if (nameA === "Global") {
        return -1;
      }
      if (nameB === "Global") {
        return 1;
      }

      // Contained objects after on-table objects, then by name.
      const aContained = isContainedObject(a.object) ? 1 : 0;
      const bContained = isContainedObject(b.object) ? 1 : 0;
      if (aContained !== bContained) {
        return aContained - bContained;
      }

      const nameCompare = a.object.name.localeCompare(b.object.name);
      if (nameCompare === 0) {
        return a.object.guid.localeCompare(b.object.guid);
      }

      return nameCompare;
    });

    return elements;
  }

  private getObjectContent(element: TTSObjectItem) {
    const elements = [];

    if (!element.object.isGlobal) {
      elements.push(new TTSFileItem(element.object, "Data", "data.json"));
    }

    elements.push(new TTSScriptItem(element.object, "Script", "lua"));
    if (element.object.hasUi) {
      elements.push(new TTSScriptItem(element.object, "UI", "xml"));
    }

    return elements;
  }
}

export type TTSItem = TTSObjectItem | TTSScriptItem | TTSFileItem;

export class TTSObjectItem extends TreeItem {
  public readonly object: LoadedObject;

  constructor(object: LoadedObject) {
    const contained = isContainedObject(object);
    // TreeItem has no fontStyle API; use italic-looking description + orange decoration/icon.
    super(object.name, TreeItemCollapsibleState.Collapsed);

    this.object = object;
    this.iconPath = this.getIcon();
    if (object.isGlobal) {
      this.contextValue = "global";
    } else if (contained) {
      this.contextValue = "object.contained";
      this.description = `⊂ ${object.containedInGuid}`;
      this.resourceUri = containedObjectUri(object.guid, object.containedInGuid!);
      const tip = new MarkdownString();
      tip.appendMarkdown(
        `*Contained* in \`${object.containedInGuid}\`  \nGUID \`${object.guid}\`  \n\n` +
          `Get Object, Locate Object, and Update Object need this object on the table.`
      );
      this.tooltip = tip;
    } else {
      this.contextValue = "object";
      this.description = object.guid;
    }

    if (object.hasUi) {
      this.contextValue += ".ui";
    }
  }

  private getIcon = () => {
    if (this.object.isGlobal) {
      return new ThemeIcon("globe");
    }
    if (isContainedObject(this.object)) {
      return new ThemeIcon("archive", new ThemeColor("charts.orange"));
    }

    return objectTypeIcon(getObjectType(this.object.data));
  };
};

export class TTSFileItem extends TreeItem {
  public readonly object: LoadedObject;
  private extension: string;

  constructor(object: LoadedObject, name: string, extension: string) {
    super(name);
    this.object = object;
    this.extension = extension;
    this.contextValue = "file";
    this.iconPath = ThemeIcon.File;
    this.resourceUri = getOutputFileUri(this.fileName());

    this.command = {
      title: "Open file",
      command: "vscode.open",
      arguments: [getOutputFileUri(this.fileName())],
    };
  }

  protected fileName = () => `${this.object.fileName}.${this.extension}`;
}

export class TTSScriptItem extends TTSFileItem {
  constructor(object: LoadedObject, name: string, extension: string) {
    super(object, name, extension);
    this.contextValue = "script";
  }

  openBundledScript = () => {
    window.showTextDocument(getOutputFileUri(this.fileName(), "bundle"));
  };
};
