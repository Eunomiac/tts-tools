import {
  CancellationToken,
  Event,
  EventEmitter,
  FileDecoration,
  FileDecorationProvider,
  ThemeColor,
  Uri,
  window,
} from "vscode";

/** Scheme used on TTS Objects tree rows that came from ContainedObjects. */
export const TTS_CONTAINED_SCHEME = "tts-contained";

export const containedObjectUri = (guid: string, containerGuid: string): Uri =>
  Uri.from({
    scheme: TTS_CONTAINED_SCHEME,
    path: `/${guid}`,
    query: `container=${encodeURIComponent(containerGuid)}`,
  });

/**
 * Muted/orange decoration for bagged objects in the TTS Objects list.
 * (VS Code tree items have no italic font API; color + badge stand in.)
 */
export class ContainedObjectDecorationProvider implements FileDecorationProvider {
  private readonly _onDidChange = new EventEmitter<undefined>();
  readonly onDidChangeFileDecorations: Event<undefined> = this._onDidChange.event;

  refresh(): void {
    this._onDidChange.fire(undefined);
  }

  provideFileDecoration(uri: Uri, _token: CancellationToken): FileDecoration | undefined {
    if (uri.scheme !== TTS_CONTAINED_SCHEME) {
      return undefined;
    }
    const container = new URLSearchParams(uri.query).get("container") ?? "?";
    return {
      color: new ThemeColor("charts.orange"),
      badge: "⊂",
      tooltip: `Inside container ${container}. Get Object / Locate Object / Update Object need it on the table.`,
      propagate: false,
    };
  }
}

export const registerContainedObjectDecorations = (): { dispose: () => void } => {
  const provider = new ContainedObjectDecorationProvider();
  const registration = window.registerFileDecorationProvider(provider);
  return {
    dispose: () => registration.dispose(),
  };
};
