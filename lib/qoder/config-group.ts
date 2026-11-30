// lib/qoder/config-group.ts — the panel grouping this upstream owns
//
// The grouping is declared here because the shared config layer must not carry
// a table of upstream names: a platform should be able to add or rename its
// section without first teaching generic code which prefix is whose

export const QODER_CONFIG_GROUPS = [{ prefix: "QODER_", group: "qoder" }] as const;
