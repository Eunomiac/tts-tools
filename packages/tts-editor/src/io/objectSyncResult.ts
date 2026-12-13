/**
 * - `echo`: our own Save & Play reload — only refresh what we just sent.
 * - `incremental`: write scripts from the payload; fetch `getJSON` only for objects without a `data.json`.
 * - `full`: fetch `getJSON` for every object (what the original extension always did).
 */
export type ObjectReadMode = "echo" | "incremental" | "full";

/** Result of one reconcileObjectsFromState / Get Objects pass. */
export interface ObjectSyncSummary {
  mode: ObjectReadMode;
  /** Entries in the TTS scriptStates payload (including Global). */
  scriptStates: number;
  /** Objects registered in the editor after sync (including Global). */
  loaded: number;
  /** loaded minus Global, when Global is present. */
  nonGlobalLoaded: number;
  /** Per-object failures: `guid: message`. */
  failures: string[];
  /**
   * True when this was a complete inventory sync and the editor registered fewer
   * objects than TTS listed (or non-Global count is zero while TTS listed more).
   */
  incomplete: boolean;
}

export const buildObjectSyncSummary = (
  mode: ObjectReadMode,
  scriptStates: number,
  loaded: number,
  nonGlobalLoaded: number,
  failures: string[]
): ObjectSyncSummary => {
  // Failures are warned separately; incomplete means we did not register every TTS entry
  // (or registered nothing but Global while TTS listed more).
  const incomplete =
    mode !== "echo" && (loaded < scriptStates || (nonGlobalLoaded < 1 && scriptStates > 1));
  return {
    mode,
    scriptStates,
    loaded,
    nonGlobalLoaded,
    failures,
    incomplete,
  };
};

/** Whether Save & Play may proceed after a prerequisite object sync. */
export const isObjectSyncReadyForSaveAndPlay = (summary: ObjectSyncSummary): boolean => {
  if (summary.mode === "echo") {
    return true;
  }
  if (summary.incomplete) {
    return false;
  }
  if (summary.nonGlobalLoaded < 1 && summary.scriptStates > 1) {
    return false;
  }
  return true;
};

export const formatObjectSyncFailure = (summary: ObjectSyncSummary): string => {
  const parts = [
    `Object sync incomplete for Save & Play (loaded ${summary.loaded} of ${summary.scriptStates} from TTS`,
    `${summary.nonGlobalLoaded} non-Global`,
  ];
  if (summary.failures.length > 0) {
    const shown = summary.failures.slice(0, 5).join("; ");
    const more = summary.failures.length > 5 ? ` (+${summary.failures.length - 5} more)` : "";
    parts.push(`failures: ${shown}${more}`);
  }
  return `${parts.join("; ")}). Fix the sync errors or run Get Objects again.`;
};
