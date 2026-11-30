// lib/tokenrhythm/config-group.ts
//
// The platform owns the mapping from its settings to panel groups. The generic
// config layer must not learn platform names, otherwise every new platform
// needs a change outside its own module.
//
// The rules are plain literals; the shared shape lives in the config layer so
// it is declared once instead of once per platform.

export const TOKENRHYTHM_CONFIG_GROUPS = [
  { prefix: "TOKENRHYTHM_", group: "tokenrhythm" },
  { prefix: "TOKEN_RHYTHM_", group: "tokenrhythm" },
  { key: "TOKENRHYTHM", group: "tokenrhythm" },
] as const;
