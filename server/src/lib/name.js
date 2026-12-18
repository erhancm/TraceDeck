// Project/folder display-name normalization, shared by the v1 (projects.js) and v2 (v2.js)
// routes so a name goes through the same rules whichever endpoint stored it.
//
// A name is a string that trims to something, contains no control or format
// characters (C0/C1 controls, DEL, zero-width/bidi overrides, line/paragraph
// separators, BOM and interlinear annotation anchors — they forge lines in
// logs/exports, break filenames and headers, and spoof displayed names), and fits
// in 200 code points. The cap counts code points, not UTF-16 units: `substring(0, 200)`
// cut an emoji at the boundary into a lone surrogate stored and later rendered as U+FFFD.

export const NAME_MAX_POINTS = 200;

// Control and format characters that must never appear in a display name.
export const NAME_FORBIDDEN_CHAR = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/;

export function cleanName(raw) {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed || NAME_FORBIDDEN_CHAR.test(trimmed)) return null;
    return Array.from(trimmed).slice(0, NAME_MAX_POINTS).join("");
}

// The app sends `x-project-name` percent-encoded (it may carry spaces or non-ASCII).
// Returns undefined when the header is absent/empty so the caller can apply its own
// default, and null when the header is malformed or not a valid name (caller answers
// 400 `invalid x-project-name header`).
export function nameFromHeader(raw) {
    if (raw === null || raw === undefined || raw === "") return undefined;
    let decoded;
    try {
        decoded = decodeURIComponent(raw);
    } catch (e) {
        return null;
    }
    return cleanName(decoded);
}
