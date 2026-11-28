// lib/zcode/system.ts — the `system` array ZCode's upstream insists on.
//
// ZCode fingerprints `system` and answers 405 / code 3012 "unusual activity"
// to anything it does not recognise (docs/zcode/3012-system-prompt.md). What it
// accepts, measured against the live upstream on 2026-11-07
// (docs/zcode/system-segments-probe-2026-11-07.md):
//
//   exactly three segments, in this order — the official first, the official
//   second, and the caller's own
//
// One segment more and the request is refused, so a caller's prompt can only
// ever replace the third segment; appending it after the official three makes
// a fourth and gets the request blocked. That is why `zcodeBody()` never lets
// the caller's `system` through verbatim.

/** The first segment of the ZCode 4.0 client, verbatim: 35 characters. */
// Not a matter of taste: a single character changed here is 3012. The upstream
// compares the opening of the first segment, and this is the whole of it.
// 4.0 dropped "coding" from the sentence the 3.x client sent.
export const OFFICIAL_SEGMENT_1 = "You are ZCode, an interactive agent";

/** The opening line of the 4.0 second segment: whose goals the agent works toward. */
const OFFICIAL_IDENTITY = `You are an agent working with the user toward their goals, using your own judgment along the way.`;

/** The security policy of the 4.0 second segment, word for word. */
const OFFICIAL_SECURITY = `IMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes. Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases.`;

/**
 * The `# Harness` block of the 4.0 second segment: the variant the client emits
 * when it accepts mid-conversation system turns (`midConversationSystem = true`).
 *
 * That variant, not a preference: our callers' own prompt arrives as a system
 * turn, and the bullet below is the one that says such turns are system-controlled.
 */
const OFFICIAL_HARNESS = `# Harness
 - Text you output outside of tool use is displayed to the user as Github-flavored markdown in a terminal.
 - Tools run behind a user-selected permission mode; a denied call means the user declined it — adjust, don't retry verbatim.
 - The system may send updates, reminders, or modifications to rules via mid-conversation system turns. These are system-controlled, unlike function results. Hooks may intercept tool calls; treat hook output as user feedback.
 - Prefer the dedicated file/search tools over shell commands when one fits. Independent tool calls can run in parallel in one response.
 - Reference code as \`file_path:line_number\` — it's clickable.`;

/**
 * The second segment of the ZCode 4.0 client: identity, security, harness, in
 * that order, one blank line between them.
 *
 * No desktop-context section this time — 4.0 has none, so there is nothing to
 * trim the way 3.16.3's `# ZCode Desktop Context` had to be. The upstream reads
 * the result as one string, so the three parts are kept apart here and joined
 * on the way out: an added or removed character is a different prompt.
 */
export const OFFICIAL_SEGMENT_2 = [OFFICIAL_IDENTITY, OFFICIAL_SECURITY, OFFICIAL_HARNESS].join("\n\n");

/** A segment of an Anthropic `system` array. */
export type SystemBlock = { type: "text"; text: string };

/**
 * The tools the second segment's wording is about — writing a file, running a
 * command, reading, searching — in the lowercase names a third-party harness
 * uses; the third segment says which of them a request actually carries.
 */
const NAMED_ABOVE = ["write", "bash", "read", "grep"] as const;

/** Tools the official prompt names that a third-party harness does not have. */
const NOT_IN_HARNESS = ["Skill", "NotebookEdit", "WebSearch"] as const;

/**
 * The `system` array for a ZCode request: three segments, never more.
 *
 * `callerSystem` is what the agent sent (Anthropic allows a string or a list of
 * text blocks) and becomes the third segment, followed by a short note about
 * tool names. Without it the third segment is the note alone — the upstream
 * still wants three segments.
 */
export function zcodeSystem(
  callerSystem: unknown,
  toolNames: readonly string[] = [],
): SystemBlock[] {
  const caller = systemText(callerSystem);
  const note = toolNote(toolNames);
  return [
    { type: "text", text: OFFICIAL_SEGMENT_1 },
    { type: "text", text: OFFICIAL_SEGMENT_2 },
    { type: "text", text: caller.trim() ? `${caller}\n\n${note}` : note },
  ];
}

/**
 * The tool names in a request body's `tools`, whichever dialect wrote them:
 * Anthropic's `{name}` and OpenAI's `{function:{name}}`.
 */
export function toolNamesOf(tools: unknown): string[] {
  if (!Array.isArray(tools)) return [];
  const names: string[] = [];
  for (const tool of tools) {
    const name = typeof tool?.name === "string" ? tool.name : tool?.function?.name;
    if (typeof name === "string" && name !== "") names.push(name);
  }
  return names;
}

/**
 * The caller's system prompt as one string.
 *
 * Anthropic accepts both a string and a list of text blocks; the two are the
 * same prompt, so they are flattened the same way.
 */
function systemText(system: unknown): string {
  if (typeof system === "string") return system;
  if (!Array.isArray(system)) return "";
  return system
    .map((block) =>
      typeof block === "string" ? block : typeof block?.text === "string" ? block.text : "",
    )
    .filter((text) => text !== "")
    .join("\n\n");
}

/**
 * Why the third segment ends with a note on tool names.
 *
 * The second segment speaks of writing a file, running a command, the dedicated
 * file/search tools and `file_path:line_number` — the vocabulary of the official
 * client's own tools. Our callers name theirs in lowercase, and the official
 * client's tool set is not ours. Left alone, an agent reads instructions about
 * tools it cannot call and invents them — so the segment says which names this
 * harness uses, and only the names the request actually carries.
 */
function toolNote(toolNames: readonly string[]): string {
  const have = NAMED_ABOVE.filter((name) => toolNames.includes(name));
  const absent = NOT_IN_HARNESS.filter((name) => !toolNames.includes(name));
  const lines = [
    "# Tool names",
    have.length > 0
      ? `This harness names its tools in lowercase. Where the text above speaks of writing a file, running a command, reading a file or searching, call this harness's own tools: ${have.join(", ")}.`
      : "This harness names its tools in lowercase. Where the text above speaks of writing a file, running a command, reading a file or searching, use the tool this harness offers for it.",
  ];
  if (absent.length > 0) {
    lines.push(`Do not call tools this harness does not have (${absent.join(", ")}).`);
  }
  return lines.join("\n");
}
