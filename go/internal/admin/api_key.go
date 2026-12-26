package admin

// api_key.go — 网关前门 API KEY 的管理面：GetGatewayAPIKey /
// SetGatewayAPIKey / GenerateGatewayAPIKey。
//
// 存储改为单向 HMAC（任务 03）：id = "keys:clients"、kind = "gateway_key"、
// data = {"keys":{"default":"hmac-sha256:v1:<hex>"}}，由 store 层用
// secretcrypto 的 gateway_key 子密钥哈希后落库。Get 不再回传明文（库里也
// 没有明文可回），需要回显的 show-once 界面由面板任务另行处理。
// Generate 只出候选值（oc- + 20 字节随机数的 40 位小写 hex），不落库。

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"strings"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
)

const (
	gatewayKeysSecretID = "keys:clients"
	gatewayKeyKind      = "gateway_key"
	gatewayKeyPrefix    = "oc-"
	gatewayKeyRandBytes = 20
)

// gatewayKeyStore is the store face this file needs, satisfied by
// *store.Store; keeping it narrow means the admin service never depends on
// how the store encrypts or hashes the values behind it
type gatewayKeyStore interface {
	SetGatewayAPIKey(ctx context.Context, key string) error
	VerifyGatewayAPIKey(ctx context.Context, candidate string) (bool, error)
	GatewayAPIKeyHashes(ctx context.Context) ([]string, error)
}

func (s *service) gatewayKeyStoreOf() gatewayKeyStore {
	st, ok := s.deps.Providers.(gatewayKeyStore)
	if !ok {
		return nil
	}
	return st
}

// GatewayKeyVerifier is the store read face VerifyGatewayAPIKey uses
// (satisfied by *store.Store); cmd/server wires it into the front-door
// gate so a presented bearer token is checked against the stored hash
// without the plaintext ever leaving the store
type GatewayKeyVerifier interface {
	VerifyGatewayAPIKey(ctx context.Context, candidate string) (bool, error)
}

// VerifyGatewayAPIKey reports whether token matches a stored gateway key,
// returning false for a nil verifier, an empty token, or a store error
// because an unverifiable token must never pass the front-door gate
func VerifyGatewayAPIKey(ctx context.Context, v GatewayKeyVerifier, token string) bool {
	if v == nil || token == "" {
		return false
	}
	ok, err := v.VerifyGatewayAPIKey(ctx, token)
	return err == nil && ok
}

func (s *service) GetGatewayAPIKey(
	ctx context.Context,
	_ *connect.Request[adminv1.GetGatewayAPIKeyRequest],
) (*connect.Response[adminv1.GetGatewayAPIKeyResponse], error) {
	st := s.gatewayKeyStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: gateway api key face not wired"))
	}
	// Only a one-way hash is stored, so there is no plaintext to hand back;
	// api_key stays empty and configured reports whether a key has been saved
	hashes, err := st.GatewayAPIKeyHashes(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&adminv1.GetGatewayAPIKeyResponse{
		ApiKey:     "",
		Configured: len(hashes) > 0,
	}), nil
}
func (s *service) SetGatewayAPIKey(
	ctx context.Context,
	req *connect.Request[adminv1.SetGatewayAPIKeyRequest],
) (*connect.Response[adminv1.SetGatewayAPIKeyResponse], error) {
	key := strings.TrimSpace(req.Msg.GetApiKey())
	if key == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("API KEY 不能为空"))
	}
	st := s.gatewayKeyStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: gateway api key face not wired"))
	}
	if err := st.SetGatewayAPIKey(ctx, key); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&adminv1.SetGatewayAPIKeyResponse{Ok: true}), nil
}

func (s *service) GenerateGatewayAPIKey(
	_ context.Context,
	_ *connect.Request[adminv1.GenerateGatewayAPIKeyRequest],
) (*connect.Response[adminv1.GenerateGatewayAPIKeyResponse], error) {
	buf := make([]byte, gatewayKeyRandBytes)
	if _, err := rand.Read(buf); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&adminv1.GenerateGatewayAPIKeyResponse{
		ApiKey: gatewayKeyPrefix + hex.EncodeToString(buf),
	}), nil
}
