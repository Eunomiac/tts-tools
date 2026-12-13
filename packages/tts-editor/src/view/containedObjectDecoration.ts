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

/** Scheme for TTS Objects tree row decorations (custom color and/or contained badge). */
export const TTS_OBJECT_SCHEME = "tts-object";

export const customObjectUri = (
  guid: string,
  options: { color?: string; containedIn?: string } = {}
): Uri => {
  const params = new URLSearchParams();
  if (options.color) {
    params.set("color", options.color);
  }
  if (options.containedIn) {
    params.set("container", options.containedIn);
  }
  const query = params.toString();
  return Uri.from({
    scheme: TTS_OBJECT_SCHEME,
    path: `/${guid}`,
    ...(query ? { query } : {}),
  });
};

/** @deprecated use customObjectUri */
export const containedObjectUri = (guid: string, containerGuid: string): Uri =>
  customObjectUri(guid, { containedIn: containerGuid });

/**
 * Applies user-chosen ThemeColor overrides. Contained rows may show a ⊂ badge
 * without a forced color.
 */
export class ContainedObjectDecorationProvider implements FileDecorationProvider {
  private readonly _onDidChange = new EventEmitter<undefined>();
  readonly onDidChangeFileDecorations: Event<undefined> = this._onDidChange.event;

  refresh(): void {
    this._onDidChange.fire(undefined);
  }

  provideFileDecoration(uri: Uri, _token: CancellationToken): FileDecoration | undefined {
    if (uri.scheme !== TTS_OBJECT_SCHEME) {
      return undefined;
    }
    const params = new URLSearchParams(uri.query);
    const color = params.get("color");
    const container = params.get("container");
    if (!color && !container) {
      return undefined;
    }
    return {
      ...(color ? { color: new ThemeColor(color) } : {}),
      ...(container ? { badge: "⊂", tooltip: `Inside container ${container}` } : {}),
      propagate: false,
    };
  }
}

export const registerContainedObjectDecorations = (): {
  dispose: () => void;
  refresh: () => void;
} => {
  const provider = new ContainedObjectDecorationProvider();
  const registration = window.registerFileDecorationProvider(provider);
  return {
    dispose: () => registration.dispose(),
    refresh: () => provider.refresh(),
  };
};
