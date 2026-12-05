// lib/kinds/index.ts — the gate in front of the kind registry.
//
// Whoever imports this file gets every platform registered. Which platforms
// those are, and in what order, is the composition root's business
// (lib/runtime/platform-modules.ts): the platform modules are declarations, and
// importing them registers nothing.
//
// This file exists because the tree already imports it for "make the registry
// real" (lib/platform/platforms.ts and the panels behind it), and because it
// re-exports the plan view that two platforms share.

import "../runtime/platform-modules.ts";

export { tokenPlanView } from "./shared.ts";
