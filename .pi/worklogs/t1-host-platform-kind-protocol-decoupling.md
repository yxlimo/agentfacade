# T1 host Go: multi-platform-row plugin + kind/protocol decoupling

- Base: 63c1aea (proto contract, forbidden to change proto/gen)
- Scope: go/internal/**, go/cmd/** only
- Status: started, inventorying

## Outcome (2026-12-24)

- Head: 3381657 on feat/mcp-agentchat-websearch (20 commits over 63c1aea), working tree clean.
- Gates: `FACADE_DATA_DIR=/tmp/t1data CGO_ENABLED=0 go vet ./...` clean; `go test -count=1 ./...` 21 packages ok, 0 FAIL. Gateway binary boots (testharness e2e boots the real binary on random ports; manual smoke reached listening on a temp data dir, port 6450 collision was the production instance, untouched).
- Baseline comparison: at 63c1aea testharness was fully green; mid-arc 14 testharness failures were all assertions pinning removed concepts (dialect kind labels, /health region key, kind-change round trip, old manifest shape) and were updated to the new semantics, not suppressed.
- Scope honored: only go/internal/** and go/cmd/** changed (plus this worklog). No proto/gen/web/plugins/e2e edits. No deploy, no push.

## Landmarks

- store: platform rows carry kind/plugin_id/enabled/bases/default_protocol; region gone; legacy dialect kind words normalize to api with the base recorded under that protocol; plugin_registered judged by plugin_id.
- pluginrt: manifests declare platforms[]/mcps[]/webProviders[]; entry kinds globally unique (scan-batch conflicts checked against already-loaded manifests via conflictFor, fixing a dead check found mid-arc); one CallContext (account + platform) per call; runtime pools bucketed by (pluginID, platformID); host.platform() exposes no region; host.http.fetch allowlist prefers the call platform context.
- pipeline/kinds: responses/messages are protocols, not kinds; dialectOfKind deleted; ResolvePlatformProtocol resolves per-model override, else platform default, base from bases[protocol]; disabled platform rows serve nothing.
- admin: AddPlatform/UpdatePlatform rewritten for bases/default_protocol validation; plugin rows require an enabled plugin entry match and forbid kind/plugin_id changes; ListPlatformKinds returns exactly the api entry plus one entry per enabled plugin platforms[] item; plugin-enable seeding deleted (rows are user-created only).
- quota/health matching is use-time (matchPlatformPlugins), api rows store no plugin attachment.

## Mutation verification (red then green)

- Disabled-platform gate removed in TargetsForProviders -> TestTargetsForProvidersSkipsDisabledPlatform red (off-platform account became a target); restored green. This pin test was added because no test covered the gate.
- models_url ignore guard for plugin rows removed -> TestSimulatedIgnoresModelsURL red; restored green.
- Scan-batch conflict check stubbed to "" -> TestScanRejectsDuplicatePlatformKindInOneBatch red (both plugins loaded, the original bug); restored green. Pin test added with the fix.

## Residual risks / notes

- testharness usage client labels now read the platform kind label (API 开放平台) for every protocol; tests updated accordingly. If product wants protocol-flavored labels back, that is a usage-recording change, not a test fix.
- api rows previously auto-attached quota plugins in plugin_ids at creation; now matched at use time. Panels reading stored plugin_ids see the use-time computation via ListUpstreams, which fills from the same matcher.
- Plugin module-level state no longer crosses pooled runtimes across platform buckets; the quota test fixture was changed to witness baseUrl via the probe reply instead of module state.
