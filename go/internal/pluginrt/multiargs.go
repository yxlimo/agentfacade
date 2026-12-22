package pluginrt

import (
	"context"
	"encoding/json"
	"time"

	"github.com/MoeForge/moejs"
)

// MultiArgs carries positional arguments for plugin hooks whose JS signature
// takes more than one argument (e.g. loginFlow.poll(host, ctx, ticket),
// loginFlow.submit(host, ctx, input), loginFlow.commit(host, ctx, session)).
// Host.Call keeps its single-argument value contract; CallMulti spreads a
// positional list into the JS function.
type MultiArgs []any

// HostArg is a positional argument sentinel that expands to the runtime's
// bound host object. Hooks whose documented signature is (host, ctx) read
// host.config/http directly, while legacy hooks keep their nil placeholder
// and resolve the host through __bindHost or the global.
type HostArg struct{}

// CallMulti dispatches hook on pluginID with args spread as positional JS
// arguments and accountID bound to host.store/config, like CallForAccount.
func (h *Host) CallMulti(ctx context.Context, pluginID, accountID, hook string, args ...any) (json.RawMessage, error) {
	return h.call(ctx, pluginID, accountID, hook, MultiArgs(args), 0)
}

// CallMultiWithTimeout is CallMulti with a per-call deadline replacing the
// host default when timeout is positive. The search bridge uses it so the
// configured search timeout, not the generic hook timeout, bounds one
// webSearch.search call.
func (h *Host) CallMultiWithTimeout(ctx context.Context, pluginID, accountID, hook string, timeout time.Duration, args ...any) (json.RawMessage, error) {
	return h.call(ctx, pluginID, accountID, hook, MultiArgs(args), timeout)
}

// multiArgValues converts positional Go values to JS values for rt.Call.
// A nil entry becomes JS null so hooks that resolve the bound host from a null
// first argument (hostArg) still work; HostArg expands to the host object.
func (pr *pooledRuntime) multiArgValues(args MultiArgs) ([]moejs.Value, error) {
	vals := make([]moejs.Value, 0, len(args))
	for _, item := range args {
		if _, isHost := item.(HostArg); isHost {
			hv, err := pr.rt.FromGo(pr.holder.host.hostObject(pr.holder))
			if err != nil {
				return nil, err
			}
			vals = append(vals, hv)
			continue
		}
		if item == nil {
			vals = append(vals, moejs.Null())
			continue
		}
		b, err := json.Marshal(item)
		if err != nil {
			return nil, err
		}
		v, err := pr.rt.ParseJSON(b)
		if err != nil {
			return nil, err
		}
		vals = append(vals, v)
	}
	return vals, nil
}
