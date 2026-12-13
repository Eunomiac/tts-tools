import { window } from "vscode";

import type { TTSAdapter } from "../ttsAdapter";

export default (adapter: TTSAdapter) => async () => {
  try {
    const summary = await adapter.getObjects();
    if (summary.incomplete) {
      window.showWarningMessage(
        `Object sync incomplete: loaded ${summary.loaded} of ${summary.scriptStates} from TTS.`
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    window.showErrorMessage(message);
  }
};
