import { create } from '@bufbuild/protobuf'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  ConfigItemSchema,
  ConfigKind,
  GenerateGatewayAPIKeyResponseSchema,
  GetGatewayAPIKeyResponseSchema,
  ListConfigResponseSchema,
  SetConfigResponseSchema,
  SetGatewayAPIKeyResponseSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { ConfigPage } from '@/features/config/index'
import { mockAdminClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'

const { toastSuccess, toastError } = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), {
    error: toastError,
    success: toastSuccess,
  }),
  Toaster: () => null,
}))

const API_KEY = 'oc-1234567890abcdef9f3a'
const GENERATED_KEY = 'oc-fedcba09876543211234'
const SECOND_KEY = 'oc-abcdef0123456789abcd'
// Get 在 api_key 字段返回的值（真实后端恒空串）：面板不许把它显示或复制出去，
// 状态只看 configured。用一个与保存值不同的固定串，界面只要出现它就是回显复发。
const SERVER_RETURNED_KEY = 'oc-00000000000000000000ffff'

function requireApiKeyItem(value = 'false') {
  return create(ConfigItemSchema, {
    key: 'REQUIRE_API_KEY',
    label: '是否开启 API KEY 验证',
    value,
    source: 'default',
    fallback: 'false',
    group: 'gateway',
    kind: ConfigKind.BOOLEAN,
    description: '开启后，调用网关的 agent 必须带 API KEY',
  })
}

function apiKeyRow(): HTMLElement {
  const row = screen
    .getAllByRole('row')
    .find((candidate) => candidate.textContent?.includes('调用方放在'))
  if (!row) throw new Error('界面上没有 API KEY 这一行')
  return row
}

const writeText = vi.fn().mockResolvedValue(undefined)

beforeEach(() => {
  writeText.mockClear()
  toastSuccess.mockClear()
  toastError.mockClear()
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  })
})

function makeServer({
  configValue = 'false',
  configured = false,
  generateKey = GENERATED_KEY,
  failSetGatewayKey = false,
  failSetConfig = false,
}: {
  configValue?: string
  configured?: boolean
  generateKey?: string
  failSetGatewayKey?: boolean
  failSetConfig?: boolean
} = {}) {
  const state = { configValue, configured }
  const sentConfig: { key?: string; value?: string; clear?: boolean }[] = []
  const sentKeys: string[] = []
  const events: string[] = []
  let generateCalls = 0
  let getCalls = 0

  const client = mockAdminClient({
    ListConfig: () =>
      create(ListConfigResponseSchema, {
        items: [requireApiKeyItem(state.configValue)],
      }),
    GetGatewayAPIKey: () => {
      getCalls++
      return create(GetGatewayAPIKeyResponseSchema, {
        apiKey: SERVER_RETURNED_KEY,
        configured: state.configured,
      })
    },
    SetGatewayAPIKey: (input) => {
      events.push('setApiKey')
      sentKeys.push(input.apiKey ?? '')
      if (failSetGatewayKey) {
        return create(SetGatewayAPIKeyResponseSchema, { ok: false })
      }
      state.configured = true
      return create(SetGatewayAPIKeyResponseSchema, { ok: true })
    },
    GenerateGatewayAPIKey: () => {
      generateCalls++
      return create(GenerateGatewayAPIKeyResponseSchema, {
        apiKey: generateKey,
      })
    },
    SetConfig: (input) => {
      events.push('setConfig')
      sentConfig.push({
        key: input.key,
        value: input.value,
        clear: input.clear,
      })
      if (failSetConfig) {
        return create(SetConfigResponseSchema, { ok: false })
      }
      if (input.key === 'REQUIRE_API_KEY') state.configValue = input.value ?? ''
      return create(SetConfigResponseSchema, { ok: true })
    },
  })

  return {
    client,
    state,
    sentConfig,
    sentKeys,
    events,
    generateCalls: () => generateCalls,
    getCalls: () => getCalls,
  }
}

type Server = ReturnType<typeof makeServer>

async function renderPage(server: Server) {
  const rendered = renderWithClient({ client: server.client, children: <ConfigPage /> })
  const user = userEvent.setup({ delay: null })
  await user.click(await screen.findByRole('tab', { name: /网关/ }))
  await screen.findByText('是否开启 API KEY 验证')
  return { user, unmount: rendered.unmount, ...server }
}

describe('设置页的 API KEY', () => {
  it('未配置时当前值与来源都说未设置，操作是填写，且不回显服务端返回的 key', async () => {
    const page = await renderPage(makeServer())
    await screen.findAllByText('未设置')

    const row = apiKeyRow()
    expect(within(row).getAllByText('未设置')).toHaveLength(2)
    expect(within(row).getByRole('button', { name: '填写' })).toBeInTheDocument()
    expect(within(row).queryByRole('button', { name: '修改' })).toBeNull()
    expect(within(row).queryByRole('button', { name: '复制 API KEY' })).toBeNull()
    expect(screen.queryByText(SERVER_RETURNED_KEY)).toBeNull()
    expect(screen.queryByText(/尚未配置 API KEY/)).toBeNull()
    await waitFor(() => expect(page.getCalls()).toBeGreaterThan(0))
  })

  it('已配置（configured=true）时状态显示已配置，完整 KEY 不回显也没有复制入口', async () => {
    const { user } = await renderPage(makeServer({ configured: true }))
    await screen.findAllByText('已配置')

    const row = apiKeyRow()
    expect(within(row).getAllByText('已配置')).toHaveLength(1)
    expect(within(row).getByText('—')).toBeInTheDocument()
    expect(screen.queryByText(SERVER_RETURNED_KEY)).toBeNull()
    expect(within(row).queryByRole('button', { name: '复制 API KEY' })).toBeNull()
    expect(within(row).getByRole('button', { name: '修改' })).toBeInTheDocument()
    expect(screen.queryByText(/尚未配置 API KEY/)).toBeNull()

    await user.click(within(row).getByRole('button', { name: '修改' }))
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'API KEY' })).toHaveValue('')
  })

  it('已配置且开启验证时不给未配置警告', async () => {
    await renderPage(makeServer({ configValue: 'true', configured: true }))
    await waitFor(() => expect(screen.getAllByText('已配置').length).toBeGreaterThan(0))
    expect(screen.queryByText('尚未配置 API KEY，所有调用都会被拒绝')).toBeNull()
  })

  it('手动填写保存只发 SetGatewayAPIKey，保存后本会话显示一次并刷新状态，输入清空', async () => {
    const page = await renderPage(makeServer())
    const { user, sentKeys, sentConfig } = page
    await screen.findAllByText('未设置')
    const getCallsBeforeSave = page.getCalls()

    await user.click(screen.getByRole('button', { name: '填写' }))
    const input = screen.getByRole('textbox', { name: 'API KEY' }) as HTMLInputElement
    await user.type(input, API_KEY)
    expect(sentKeys).toEqual([])

    await user.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(sentKeys).toEqual([API_KEY]))
    expect(toastSuccess).toHaveBeenCalledWith('API KEY 已保存')
    expect(sentConfig).toEqual([])
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })

    // 保存后刷新了一次 Get，状态按服务端 configured 变成已配置
    await waitFor(() => expect(page.getCalls()).toBeGreaterThan(getCallsBeforeSave))
    const row = apiKeyRow()
    expect(within(row).getByText('已配置')).toBeInTheDocument()
    expect(within(row).getByRole('button', { name: '修改' })).toBeInTheDocument()
    // 完整新 KEY 只在本会话显示这一次，服务端返回字段的值不出现
    expect(await within(row).findByText(API_KEY)).toBeInTheDocument()
    expect(screen.queryByText(SERVER_RETURNED_KEY)).toBeNull()
    expect(within(row).getByRole('button', { name: '复制 API KEY' })).toBeInTheDocument()

    // 输入已清空：重开弹框是空的
    await user.click(within(row).getByRole('button', { name: '修改' }))
    expect(await screen.findByRole('textbox', { name: 'API KEY' })).toHaveValue('')
    await user.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('生成只把候选值填进输入框，保存后行内显示一次生成值', async () => {
    const page = await renderPage(makeServer())
    const { user, sentKeys } = page
    await screen.findAllByText('未设置')

    await user.click(screen.getByRole('button', { name: '填写' }))
    await user.click(screen.getByRole('button', { name: '生成' }))

    await waitFor(() => expect(page.generateCalls()).toBe(1))
    expect(screen.getByRole('textbox', { name: 'API KEY' })).toHaveValue(GENERATED_KEY)
    expect(sentKeys).toEqual([])

    await user.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(sentKeys).toEqual([GENERATED_KEY]))
    await within(apiKeyRow()).findByText(GENERATED_KEY)
    expect(screen.queryByText(SERVER_RETURNED_KEY)).toBeNull()
  })

  it('复制按钮复制的是本次保存显示的那把 KEY', async () => {
    const page = await renderPage(makeServer())
    const { user } = page
    await screen.findAllByText('未设置')

    await user.click(screen.getByRole('button', { name: '填写' }))
    await user.type(screen.getByRole('textbox', { name: 'API KEY' }), API_KEY)
    await user.click(screen.getByRole('button', { name: '保存' }))
    await within(apiKeyRow()).findByText(API_KEY)

    const copySpy = vi.spyOn(navigator.clipboard, 'writeText')
    await user.click(
      within(apiKeyRow()).getByRole('button', { name: '复制 API KEY' })
    )

    await waitFor(() => expect(copySpy).toHaveBeenCalledWith(API_KEY))
    expect(toastSuccess).toHaveBeenCalledWith('已复制 API KEY')
  })

  it('保存 API KEY 失败时弹框保留、草稿不丢、行内不显示新 KEY 也没有复制', async () => {
    const page = await renderPage(makeServer({ failSetGatewayKey: true }))
    const { user, sentKeys } = page
    await screen.findAllByText('未设置')

    await user.click(screen.getByRole('button', { name: '填写' }))
    await user.type(screen.getByRole('textbox', { name: 'API KEY' }), API_KEY)
    await user.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(sentKeys).toEqual([API_KEY]))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith('API KEY 保存失败')
    )
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'API KEY' })).toHaveValue(API_KEY)
    await user.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
    const row = apiKeyRow()
    expect(within(row).queryByText(API_KEY)).toBeNull()
    expect(within(row).queryByRole('button', { name: '复制 API KEY' })).toBeNull()
  })

  it('开启验证时写 REQUIRE_API_KEY 失败弹框保留、草稿不丢、行内不显示新 KEY', async () => {
    const page = await renderPage(makeServer({ failSetConfig: true }))
    const { user, sentKeys, sentConfig } = page
    await screen.findAllByText('未设置')

    await user.click(
      screen.getByRole('switch', { name: '是否开启 API KEY 验证' })
    )
    await user.type(await screen.findByRole('textbox', { name: 'API KEY' }), API_KEY)
    await user.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(sentKeys).toEqual([API_KEY]))
    await waitFor(() =>
      expect(sentConfig).toEqual([
        { key: 'REQUIRE_API_KEY', value: 'true', clear: false },
      ])
    )
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('保存失败'))
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'API KEY' })).toHaveValue(API_KEY)
    await user.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
    const row = apiKeyRow()
    expect(within(row).queryByText(API_KEY)).toBeNull()
    expect(within(row).queryByRole('button', { name: '复制 API KEY' })).toBeNull()
    expect(
      screen.getByRole('switch', { name: '是否开启 API KEY 验证' })
    ).toHaveAttribute('aria-checked', 'false')
  })

  it('复制失败时报错误 toast 不崩溃', async () => {
    const page = await renderPage(makeServer())
    const { user } = page
    await screen.findAllByText('未设置')

    await user.click(screen.getByRole('button', { name: '填写' }))
    await user.type(screen.getByRole('textbox', { name: 'API KEY' }), API_KEY)
    await user.click(screen.getByRole('button', { name: '保存' }))
    await within(apiKeyRow()).findByText(API_KEY)

    const copySpy = vi.spyOn(navigator.clipboard, 'writeText')
    copySpy.mockRejectedValueOnce(new Error('denied'))
    await user.click(
      within(apiKeyRow()).getByRole('button', { name: '复制 API KEY' })
    )

    await waitFor(() => expect(toastError).toHaveBeenCalledWith('复制失败'))
    expect(toastSuccess).not.toHaveBeenCalledWith('已复制 API KEY')
    expect(await within(apiKeyRow()).findByText(API_KEY)).toBeInTheDocument()
  })

  it('二次保存替换行内 KEY 与复制内容，不残留第一次的 KEY', async () => {
    const page = await renderPage(makeServer())
    const { user, sentKeys } = page
    await screen.findAllByText('未设置')

    await user.click(screen.getByRole('button', { name: '填写' }))
    await user.type(screen.getByRole('textbox', { name: 'API KEY' }), API_KEY)
    await user.click(screen.getByRole('button', { name: '保存' }))
    await within(apiKeyRow()).findByText(API_KEY)

    await user.click(
      within(apiKeyRow()).getByRole('button', { name: '修改' })
    )
    await user.type(screen.getByRole('textbox', { name: 'API KEY' }), SECOND_KEY)
    await user.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(sentKeys).toEqual([API_KEY, SECOND_KEY]))
    const row = apiKeyRow()
    expect(await within(row).findByText(SECOND_KEY)).toBeInTheDocument()
    expect(within(row).queryByText(API_KEY)).toBeNull()

    const copySpy = vi.spyOn(navigator.clipboard, 'writeText')
    await user.click(within(apiKeyRow()).getByRole('button', { name: '复制 API KEY' }))
    await waitFor(() => expect(copySpy).toHaveBeenCalledWith(SECOND_KEY))
    expect(copySpy).not.toHaveBeenCalledWith(API_KEY)
  })

  it('刷新后不再回显完整 KEY，但 configured=true 仍显示已配置', async () => {
    const server = makeServer()
    const first = await renderPage(server)
    await screen.findAllByText('未设置')

    await first.user.click(screen.getByRole('button', { name: '填写' }))
    await first.user.type(screen.getByRole('textbox', { name: 'API KEY' }), API_KEY)
    await first.user.click(screen.getByRole('button', { name: '保存' }))
    await within(apiKeyRow()).findByText(API_KEY)

    first.unmount()

    await renderPage(server)
    await screen.findAllByText('已配置')
    const row = apiKeyRow()
    expect(within(row).getAllByText('已配置')).toHaveLength(1)
    expect(within(row).getByText('—')).toBeInTheDocument()
    expect(screen.queryByText(API_KEY)).toBeNull()
    expect(screen.queryByText(SERVER_RETURNED_KEY)).toBeNull()
    expect(within(row).queryByRole('button', { name: '复制 API KEY' })).toBeNull()
    expect(within(row).getByRole('button', { name: '修改' })).toBeInTheDocument()
  })

  it('空值（或全空白）保存时显示红框和错误，不发请求', async () => {
    const page = await renderPage(makeServer())
    const { user, sentKeys } = page
    await screen.findAllByText('未设置')

    await user.click(screen.getByRole('button', { name: '填写' }))
    await user.click(screen.getByRole('button', { name: '保存' }))

    expect(await screen.findByText('API KEY 不能为空')).toBeInTheDocument()
    const input = screen.getByRole('textbox', { name: 'API KEY' })
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(sentKeys).toEqual([])

    await user.type(input, '   ')
    await user.click(screen.getByRole('button', { name: '保存' }))
    expect(screen.getByText('API KEY 不能为空')).toBeInTheDocument()
    expect(sentKeys).toEqual([])
  })

  it('没有 KEY 时打开 REQUIRE_API_KEY：先弹框，取消不开启', async () => {
    const page = await renderPage(makeServer())
    const { user, sentConfig, sentKeys } = page
    await screen.findAllByText('未设置')

    const toggle = screen.getByRole('switch', {
      name: '是否开启 API KEY 验证',
    })
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    await user.click(toggle)

    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(sentConfig).toEqual([])
    expect(sentKeys).toEqual([])

    await user.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
    expect(sentConfig).toEqual([])
    expect(sentKeys).toEqual([])
    expect(
      screen.getByRole('switch', { name: '是否开启 API KEY 验证' })
    ).toHaveAttribute('aria-checked', 'false')
  })

  it('没有 KEY 时打开 REQUIRE_API_KEY：保存 KEY 成功后再写 REQUIRE_API_KEY=true', async () => {
    const page = await renderPage(makeServer())
    const { user, sentConfig, sentKeys, events } = page
    await screen.findAllByText('未设置')

    await user.click(
      screen.getByRole('switch', { name: '是否开启 API KEY 验证' })
    )
    await user.type(await screen.findByRole('textbox', { name: 'API KEY' }), API_KEY)
    expect(sentConfig).toEqual([])

    await user.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(sentKeys).toEqual([API_KEY]))
    await waitFor(() =>
      expect(sentConfig).toEqual([
        { key: 'REQUIRE_API_KEY', value: 'true', clear: false },
      ])
    )
    expect(events).toEqual(['setApiKey', 'setConfig'])
    await waitFor(() => {
      expect(
        screen.getByRole('switch', { name: '是否开启 API KEY 验证' })
      ).toHaveAttribute('aria-checked', 'true')
    })
    await within(apiKeyRow()).findByText(API_KEY)
  })

  it('已有 KEY 时开关直接生效，不弹填写框', async () => {
    const page = await renderPage(makeServer({ configured: true }))
    const { user, sentConfig, sentKeys } = page
    await screen.findAllByText('已配置')

    await user.click(
      screen.getByRole('switch', { name: '是否开启 API KEY 验证' })
    )

    await waitFor(() =>
      expect(sentConfig).toEqual([
        { key: 'REQUIRE_API_KEY', value: 'true', clear: false },
      ])
    )
    expect(sentKeys).toEqual([])
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await waitFor(() => {
      expect(
        screen.getByRole('switch', { name: '是否开启 API KEY 验证' })
      ).toHaveAttribute('aria-checked', 'true')
    })
  })

  it('关闭开关直接写 false，不弹填写框', async () => {
    const page = await renderPage(
      makeServer({ configValue: 'true', configured: true })
    )
    const { user, sentConfig, sentKeys } = page
    await screen.findAllByText('已配置')

    const toggle = screen.getByRole('switch', {
      name: '是否开启 API KEY 验证',
    })
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    await user.click(toggle)

    await waitFor(() =>
      expect(sentConfig).toEqual([
        { key: 'REQUIRE_API_KEY', value: 'false', clear: false },
      ])
    )
    expect(sentKeys).toEqual([])
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('开启验证但没有 KEY 时在说明行给黄色警告', async () => {
    await renderPage(makeServer({ configValue: 'true', configured: false }))
    const warning = await screen.findByText(
      '尚未配置 API KEY，所有调用都会被拒绝'
    )
    expect(warning).toBeInTheDocument()
    expect(warning.className).toContain('text-amber-600')
  })
})
