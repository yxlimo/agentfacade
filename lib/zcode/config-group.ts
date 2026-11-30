// lib/zcode/config-group.ts — the panel grouping this upstream owns
//
// ZCode's settings used to land in the general section because the shared
// layer had no entry for this prefix. The declaration belongs here so fixing
// that does not put another upstream name into generic config code

export const ZCODE_CONFIG_GROUPS = [{ prefix: "ZCODE_", group: "zcode" }] as const;
