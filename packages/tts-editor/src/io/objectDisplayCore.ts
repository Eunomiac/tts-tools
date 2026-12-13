/** Strip TTS rich-text / tooltip markup from a Nickname for a readable default label. */
export const stripTtsMarkup = (raw: string): string => {
  let text = raw;
  // Color / style tags: [FFDD00], [b], [/b], [-], [i], [/i], [u], [/u], [sup], etc.
  text = text.replace(/\[[^\]]*]/g, "");
  // Collapse leftover whitespace / bullets noise
  text = text.replace(/\s+/g, " ").trim();
  // Trim leading/trailing punctuation left by markup removal
  text = text.replace(/^[\s•·|]+|[\s•·|]+$/g, "").trim();
  return text;
};

/** Suggested default label from Nickname / Name / GUID (markup stripped). */
export const defaultDisplayLabel = (
  nickname: string | undefined,
  name: string | undefined,
  guid: string
): string => {
  const fromNick = nickname ? stripTtsMarkup(nickname) : "";
  if (fromNick.length > 0) {
    return fromNick;
  }
  const fromName = name ? stripTtsMarkup(name) : "";
  if (fromName.length > 0) {
    return fromName;
  }
  return guid;
};

/**
 * Map basic Latin letters to Mathematical Italic so contained rows can look italic
 * (TreeItem has no fontStyle API).
 */
export const toItalicLabel = (text: string): string => {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (code >= 0x41 && code <= 0x5a) {
      out += String.fromCodePoint(0x1d434 + (code - 0x41));
    } else if (code >= 0x61 && code <= 0x7a) {
      if (ch === "h") {
        out += "ℎ";
      } else {
        out += String.fromCodePoint(0x1d44e + (code - 0x61));
      }
    } else {
      out += ch;
    }
  }
  return out;
};

/** Theme colors offered in the Customize wizard. */
export const DISPLAY_COLOR_CHOICES: Array<{ id: string; label: string }> = [
  { id: "", label: "Default (no color override)" },
  { id: "charts.red", label: "Red" },
  { id: "charts.orange", label: "Orange" },
  { id: "charts.yellow", label: "Yellow" },
  { id: "charts.green", label: "Green" },
  { id: "charts.blue", label: "Blue" },
  { id: "charts.purple", label: "Purple" },
  { id: "terminal.ansiBrightCyan", label: "Cyan" },
  { id: "terminal.ansiBrightMagenta", label: "Magenta" },
  { id: "descriptionForeground", label: "Muted" },
  { id: "errorForeground", label: "Error red" },
  { id: "charts.foreground", label: "Foreground" },
];
