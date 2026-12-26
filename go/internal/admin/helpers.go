package admin

import (
	"context"
	"slices"

	"agentfacade/internal/store"
)

func (s *service) credentialKindOf(row store.ProviderRow) string {
	return s.kindOfMergedRow(row.Platform, row.Kind)
}

func appendUniqueModel(list []string, v string) []string {
	if slices.Contains(list, v) {
		return list
	}
	return append(list, v)
}

type configRowsReader interface {
	ListConfigRows(ctx context.Context) ([]store.ConfigRow, error)
}

func configOverridesOf(ctx context.Context, st any) map[string]string {
	out, _ := configOverridesOfErr(ctx, st)
	return out
}

func configOverridesOfErr(ctx context.Context, st any) (map[string]string, error) {
	out := map[string]string{}
	r, ok := st.(configRowsReader)
	if !ok {
		return out, nil
	}
	rows, err := r.ListConfigRows(ctx)
	if err != nil {
		return out, err
	}
	for _, row := range rows {
		out[row.Key] = row.Value
	}
	return out, nil
}
