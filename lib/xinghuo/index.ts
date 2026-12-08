// lib/xinghuo/index.ts — 讯飞星火, as one plugin.
//
// Nothing to declare yet: xinghuo is a platform row the user adds (kind `openai`) —
// its address, key and catalog are data, so the code brings no kind, no login
// chain and no quota plugin for it. The plugin stays so that "which platforms
// exist" is answered in one place rather than by this vendor's absence from it.

import type { PlatformPlugin } from "../upstream/platform-plugin.ts";

export const xinghuoPlugin: PlatformPlugin = {
  id: "xinghuo",
};
