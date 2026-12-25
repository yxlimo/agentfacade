import { create, type MessageInitShape } from '@bufbuild/protobuf'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  AddMcpServerRequestSchema,
  DeleteMcpServerRequestSchema,
  ListAccountsRequestSchema,
  ListMcpServersRequestSchema,
  UpdateMcpServerRequestSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { useAdminClient } from '@/features/auth/client-provider'
import { describeErrorText } from '@/lib/errors'
import { queryKeys } from '@/lib/query-keys'
import { invalidateServerData } from '@/lib/server-data'
import i18n from '@/lib/i18n'

export const mcpKeys = queryKeys.mcpServers

/**
 * Accounts attached to one MCP platform. ListAccounts returns every account;
 * the dialog filters by platform because the proxy only sees accounts whose
 * platform id is the server id.
 */
export function useMcpAccounts(enabled: boolean) {
  const client = useAdminClient()
  return useQuery({
    queryKey: queryKeys.accounts.all,
    queryFn: () =>
      client.listAccounts(create(ListAccountsRequestSchema)),
    enabled,
  })
}

/** Every registered MCP server row. */
export function useMcpServers() {
  const client = useAdminClient()
  return useQuery({
    queryKey: queryKeys.mcpServers.all,
    queryFn: () =>
      client.listMcpServers(create(ListMcpServersRequestSchema)),
  })
}

// Persisted default profile when a server configured none; the backend stores this same non-empty value
export const defaultOAuthClientProfile = 'default'

/** Built-in profile ids accepted by the backend; any other value falls back to default in the form. */
export const oauthClientProfiles = [
  defaultOAuthClientProfile,
  'opencode',
  'claude-code',
] as const

export function normalizeOAuthClientProfile(value: string | undefined): string {
  const trimmed = value?.trim() ?? ''
  return (oauthClientProfiles as readonly string[]).includes(trimmed)
    ? trimmed
    : defaultOAuthClientProfile
}

export type McpServerInput = {
  id: string
  label: string
  url: string
  authMode: string
  oauthClientProfile?: string
  /** 编辑时定位行用的数据库主键（McpServer.primaryId）；新增时不带。 */
  primaryId?: bigint
  /** 编辑时新的路由地址（服务器 id）；没给或与现值相同 = 不改。 */
  routeAddress?: string
}

/** Create one MCP server and refresh the list on the server's answer. */
export function useAddMcpServer() {
  const client = useAdminClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: McpServerInput) => {
      const init: MessageInitShape<typeof AddMcpServerRequestSchema> = {
        id: input.id,
        label: input.label,
        url: input.url,
        authMode: input.authMode,
        oauthClientProfile: normalizeOAuthClientProfile(input.oauthClientProfile),
      }
      return await client.addMcpServer(
        create(AddMcpServerRequestSchema, init)
      )
    },
    onSuccess: () => {
      toast.success(i18n.t('mcp.saved'))
    },
    onSettled: () => {
      // The table reads ListMcpServers, so that query is the one to refetch.
      invalidateServerData(queryClient, 'mcpServers')
    },
  })
}

/** Replace the editable fields of one MCP server. */
export function useUpdateMcpServer() {
  const client = useAdminClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: McpServerInput) => {
      const init: MessageInitShape<typeof UpdateMcpServerRequestSchema> = {
        label: input.label,
        url: input.url,
        authMode: input.authMode,
        oauthClientProfile: normalizeOAuthClientProfile(input.oauthClientProfile),
        primaryId: input.primaryId ?? 0n,
        ...(input.routeAddress ? { routeAddress: input.routeAddress } : {}),
      }
      return await client.updateMcpServer(
        create(UpdateMcpServerRequestSchema, init)
      )
    },
    onError: (error) => {
      toast.error(describeErrorText(error, i18n.t))
    },
    onSuccess: () => {
      toast.success(i18n.t('mcp.saved'))
    },
    onSettled: () => {
      invalidateServerData(queryClient, 'mcpServers')
    },
  })
}

/** Delete one MCP server; credentials under it are removed server-side. */
export function useDeleteMcpServer() {
  const client = useAdminClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: { id: string }) => {
      return await client.deleteMcpServer(
        create(DeleteMcpServerRequestSchema, { id: input.id })
      )
    },
    onError: (error) => {
      toast.error(describeErrorText(error, i18n.t))
    },
    onSuccess: () => {
      toast.success(i18n.t('mcp.deleted'))
    },
    onSettled: () => {
      invalidateServerData(queryClient, 'mcpServers')
    },
  })
}
