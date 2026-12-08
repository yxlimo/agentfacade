// lib/router/upstreams/index.ts — the upstream adapters, one per kind.
//
// Each upstream has its own protocol and its own idea of what a model is
// called, but the way an answer is written back to the client is the same for
// all of them (see deliver.ts). So an adapter only has to do its own part:
// turn the request into what the upstream wants, call it, and hand the answer
// over.

export * from "../../upstream/forward/policy.ts";
// The four simulated-client adapters each moved into their own vendor directory
// (lib/<vendor>/deliver.ts) and register themselves through ctx.forward; only
// the two open-platform dialects stay here (see open-platform.ts).
export * from "./open-platform.ts";
