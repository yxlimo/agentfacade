import { useState } from 'react'
import { create } from '@bufbuild/protobuf'
import { afterEach, describe, expect, it } from 'vitest'
import { Code, ConnectError } from '@connectrpc/connect'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  AccountSchema,
  PlatformKindSchema,
  UpstreamSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import type { Upstream } from '@/gen/agentfacade/admin/v1/admin_pb'
import { setLang } from '@/lib/i18n'
import { PlatformDialog } from '@/features/open-platforms/platform-dialog'
import {
  platformKindValue,
  type PlatformKindList,
} from '@/features/open-platforms/platform-kinds'

/**
 * 弹窗交上去的那一单。
 *
 * 新增与修改是两种单子：改平台只有用户真的改了方言才带 kind，所以没改时那一单
 * 里也没有它 —— 不是「带上但 hook 会挑掉」。这里直接看弹窗交出去的东西，
 * 发到线上的请求看不出来（hook 只挑它认识的字段）。
 */

/** 服务端登记的两种方言。 */
const kinds: PlatformKindList = {
  status: 'ready',
  kinds: [
    create(PlatformKindSchema, {
      kind: 'api',
      label: 'API 开放平台',
      category: 'open',
      defaultBaseUrl: '',
    }),
  ],
}

/**
 * 服务端现在给的那一屏：先两族方言，再五条预置的模拟客户端（顺序照服务端）。
 *
 * 两个 Qoder、两个 WorkBuddy 的 kind 都跟同族的另一条重了 —— 这就是为什么面板
 * 拿 presetId 认它们，不是拿 kind。
 */
const allKinds: PlatformKindList = {
  status: 'ready',
  kinds: [
    create(PlatformKindSchema, {
      kind: 'api',
      label: 'API 开放平台',
      category: 'open',
    }),
    create(PlatformKindSchema, {
      kind: 'minimax',
      label: 'MiniMax Code',
      category: 'plugin',
    }),
    create(PlatformKindSchema, {
      kind: 'qoder',
      label: 'Qoder（全球区）',
      category: 'plugin',
    }),
    create(PlatformKindSchema, {
      kind: 'qoder-cn',
      label: 'Qoder（中国区）',
      category: 'plugin',
    }),
    create(PlatformKindSchema, {
      kind: 'workbuddy-cn',
      label: 'WorkBuddy（中国区）',
      category: 'plugin',
    }),
    create(PlatformKindSchema, {
      kind: 'workbuddy-global',
      label: 'WorkBuddy（国际区）',
      category: 'plugin',
    }),
  ],
}

/**
 * 表里的一个插件注册平台。
 *
 * 播种出来的那一行：挂着 dialect 插件（plugin_ids 非空）—— 地址与额度插件归代码，
 * 面板不摆也不往上送。
 */
const simulatedPlatform = create(UpstreamSchema, {
  id: 'minimax',
  kind: 'minimax',
  label: 'MiniMax Code',
  baseUrl: '',
  models: ['MiniMax-M2'],
  pluginIds: ['minimax'],
  pluginRegistered: true,
  accounts: [],
})

/**
/**
/**
 * 服务端给的形状里没有 `plugin_ids` 这一格（老形状的行）。
 *
 * repeated 字段在 wire 上缺失就是空数组：缺格按空数组处理（用户自建行，
 * 走方言那套摆）。新口径下老服务端单值形状不再被前端兼容——合并时 proto
 * 已改，后端恒发数组。
 */
function platformWithoutOpenFlag(): Upstream {
  const message = create(UpstreamSchema, {
    id: 'minimax',
    kind: 'minimax',
    label: 'MiniMax Code',
    models: ['MiniMax-M2'],
    accounts: [],
  })
  delete (message as { pluginIds?: string[] }).pluginIds
  return message
}

/** 在新增弹窗里挑一条类型。 */
async function pickKind(user: ReturnType<typeof userEvent.setup>, label: string) {
  await user.click(screen.getByRole('combobox', { name: '类型' }))
  await user.click(await screen.findByRole('option', { name: label }))
}

/**
 * 下拉里每一条的身份两两不同。
 *
 * 下拉的 option 的 value 就是 `platformKindValue`：服务端给出两条同值的，
 * 下拉里就有两个同 value 的 option，选中永远命中第一条（后面那条选不上）。
 * 所以拿 Set 比长度，不是逐条看「现在这批长什么样」。
 */
function expectDistinctValues(list: PlatformKindList) {
  expect(list.status).toBe('ready')
  if (list.status !== 'ready') return
  const values = list.kinds.map(platformKindValue)
  expect(new Set(values).size).toBe(values.length)
}

/** 表里的一个开放平台。 */
const platform = create(UpstreamSchema, {
  id: 'my-gateway',
  primaryId: 7n,
  kind: 'api',
  label: '我的中转站',
  baseUrl: 'https://api.example.com/v1',
  bases: { responses: 'https://api.example.com/v1' },
  defaultProtocol: 'responses',
  platformEnabled: true,
  models: ['gpt-4o', 'claude-3'],
  pluginIds: [],
  accounts: [],
})

describe('平台弹窗交出去的那一单', () => {
  it('改平台没改方言：提交里没有 kind（整单逐字段对）', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: unknown[] = []

    render(
      <PlatformDialog
        open
        platform={platform}
        existing={[]}
        kinds={kinds}
        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )

    await user.click(screen.getByRole('button', { name: '保存' }))

    expect(submitted).toHaveLength(1)
    // 逐字段对：整单就这几格。
    expect(submitted[0]).toEqual({
      primaryId: 7n,
      label: '我的中转站',
      modelsUrl: '',
      headers: [],
    })
    // 多一格都不行：没改 kind 就不带 kind（optional presence），
    // 没动 bases 就整组不带（没给 = 别动这一格），没动平台开关也不带 enabled。
    expect(submitted[0]).not.toHaveProperty('kind')
    expect(submitted[0]).not.toHaveProperty('bases')
    expect(submitted[0]).not.toHaveProperty('defaultProtocol')
    expect(submitted[0]).not.toHaveProperty('enabled')
    // 模型目录不由用户管：这一单里没有目录那几格（逐键对，不靠名字猜）。
    expect(Object.keys(submitted[0] as object).sort()).toEqual([
      'headers',
      'label',
      'modelsUrl',
      'primaryId',
    ])
  })


  it('改开放平台：kind 下拉禁用显示当前 kind，提交不带 kind', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: unknown[] = []
    render(
      <PlatformDialog
        open
        platform={platform}
        existing={[]}
        kinds={kinds}
        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )

    const kind = screen.getByRole('combobox', { name: '类型' })
    expect(kind).toHaveTextContent('API 开放平台')
    // 改平台时 kind 不可改：下拉禁用，点不开选项。
    expect(kind).toBeDisabled()
    await user.click(screen.getByRole('button', { name: '保存' }))

    expect(submitted).toHaveLength(1)
    expect(submitted[0]).not.toHaveProperty('kind')
  })

  it('改开放平台：当前 kind 不在清单里时以下拉当前值兜底，不空着', () => {
    const legacy = create(UpstreamSchema, {
      id: 'legacy-gateway',
      kind: 'legacy',
      label: '旧方言平台',
      baseUrl: 'https://api.example.com/v1',
      models: [],
      pluginIds: [],
      accounts: [],
    })
    render(
      <PlatformDialog
        open
        platform={legacy}
        existing={[]}
        kinds={kinds}
        pending={false}
        onSubmit={() => {}}
        onOpenChange={() => {}}
      />
    )

    expect(screen.getByRole('combobox', { name: '类型' })).toHaveTextContent(
      'legacy'
    )
  })

  it('切到另一个平台编辑：bases 草稿重置成新平台的值，不串上一个的值', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: unknown[] = []
    const other = create(UpstreamSchema, {
      id: 'other-gateway',
      kind: 'api',
      label: '另一个中转站',
      baseUrl: 'https://other.example.com/v1',
      bases: { responses: 'https://other.example.com/v1' },
      defaultProtocol: 'responses',
      platformEnabled: true,
      models: [],
      pluginIds: [],
      accounts: [],
    })
    const dialog = (target: Upstream) => (
      <PlatformDialog
        open
        platform={target}
        existing={[]}
        kinds={kinds}
        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )
    const { rerender } = render(dialog(platform))
    const responses = screen.getByLabelText('OpenAI 兼容地址（responses）')
    await user.clear(responses)
    await user.type(responses, 'https://changed.example.com/v1')
    expect(responses).toHaveValue('https://changed.example.com/v1')

    rerender(dialog(other))
    expect(screen.getByLabelText('OpenAI 兼容地址（responses）')).toHaveValue(
      'https://other.example.com/v1'
    )
    await user.click(screen.getByRole('button', { name: '保存' }))
    expect(submitted[0]).not.toHaveProperty('bases')
  })
  it('编辑平台改路由地址：payload 的 primaryId 不变，routeAddress 是新值', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: unknown[] = []

    render(
      <PlatformDialog
        open
        platform={platform}
        existing={[]}
        kinds={kinds}
        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )

    expect(screen.getByText('请求的地址，修改后旧地址失效。')).toBeInTheDocument()
    expect(screen.getAllByText('路由地址')).toHaveLength(1)
    expect(
      screen.getByText(`${window.location.origin}/my-gateway/v1`)
    ).toBeInTheDocument()
    const routing = screen.getByLabelText('路由地址')
    await user.clear(routing)
    await user.type(routing, 'renamed-gateway')
    expect(
      screen.getByText(`${window.location.origin}/renamed-gateway/v1`)
    ).toBeInTheDocument()
    expect(
      screen.queryByText(`${window.location.origin}/my-gateway/v1`)
    ).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '保存' }))

    expect(submitted).toEqual([
      {
        primaryId: 7n,
        routeAddress: 'renamed-gateway',
        label: '我的中转站',

        modelsUrl: '',
        headers: [],
      },
    ])
  })

  it('编辑平台不改路由地址：不带 routeAddress', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: unknown[] = []

    render(
      <PlatformDialog
        open
        platform={platform}
        existing={[]}
        kinds={kinds}
        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )

    await user.click(screen.getByRole('button', { name: '保存' }))

    expect(submitted).toHaveLength(1)
    expect(submitted[0]).not.toHaveProperty('routeAddress')
    expect(submitted[0]).toMatchObject({ primaryId: 7n })
  })

  it('新增平台：带 kind，别的格不带', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: unknown[] = []

    render(
      <PlatformDialog
        open
        existing={[]}
        kinds={kinds}
        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )

    await user.type(screen.getByLabelText('名字'), '我的中转站')
    // 地址是必填的一格：空着保存按钮是灰的，请求不发（这是提交前的拦截）。
    await user.type(screen.getByLabelText('OpenAI 兼容地址（responses）'), 'https://api.example.com/v1')
    await user.click(screen.getByRole('button', { name: '加上' }))

    expect(submitted).toEqual([
      {
        id: 'api-example',
        label: '我的中转站',
        // 清单到手后默认选第一条。
        kind: 'api',
        baseUrl: 'https://api.example.com/v1',
        bases: { responses: 'https://api.example.com/v1' },
        defaultProtocol: 'responses',
        modelsUrl: '',
        headers: [],
      },
    ])
  })
})

describe('新增平台：类型只来方言', () => {
  /** 新增弹窗（清单是两族都在的那一份）。 */
  function renderAdd(submitted: unknown[] = []) {
    render(
      <PlatformDialog
        open
        existing={[]}
        kinds={allKinds}

        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )
    return submitted
  }
  it('类型下拉照清单渲染：API 开放平台与插件平台 kind 都在', async () => {
    const user = userEvent.setup({ delay: null })
    renderAdd()

    await user.click(screen.getByRole('combobox', { name: '类型' }))

    expect(
      await screen.findByRole('option', { name: 'API 开放平台' })
    ).toBeInTheDocument()
    // 下拉照服务端清单：API 开放平台 + 每个插件平台的一项，顺序照服务端。
    expect(screen.getAllByRole('option').map((item) => item.textContent)).toEqual([
      'API 开放平台',
      'MiniMax Code',
      'Qoder（全球区）',
      'Qoder（中国区）',
      'WorkBuddy（中国区）',
      'WorkBuddy（国际区）',
    ])
    // kind 清单里没有 region 这一格：选项文本里不按区域分组（kind 本身区分）。
    expect(screen.queryByRole('option', { name: /区域|地区/ })).not.toBeInTheDocument()
  })

  it('选到 API 开放平台：两个协议地址都在、模板列表照旧，id 那一格不摆', async () => {
    const user = userEvent.setup({ delay: null })
    renderAdd()

    await pickKind(user, 'API 开放平台')

    // id 由地址生成，界面上没有这一格。
    expect(screen.queryByLabelText('路由地址')).not.toBeInTheDocument()
    expect(screen.getByLabelText('OpenAI 兼容地址（responses）')).toBeInTheDocument()
    expect(screen.getByLabelText('Anthropic 兼容地址（messages）')).toBeInTheDocument()
    // 搜模板框为空时不摆候选；输入关键字才列出来。
    expect(
      screen.queryByRole('group', { name: '模板列表' })
    ).not.toBeInTheDocument()
    await user.type(screen.getByLabelText('搜模板'), 'opencode')
    expect(
      screen.getByRole('group', { name: '模板列表' })
    ).toBeInTheDocument()
  })
})

describe('改一个模拟客户端', () => {
  /** 改一个模拟客户端的弹窗。 */
  function renderEdit(platformMessage: Upstream, submitted: unknown[] = []) {
    render(
      <PlatformDialog
        open
        platform={platformMessage}
        existing={[]}
        kinds={allKinds}

        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )
    return submitted
  }

  it('类型说预置名，地址与额度插件两格不摆', () => {
    renderEdit(simulatedPlatform)

    // 两族 kind 会重名：这一行说的是预置名，不是 raw kind。
    expect(screen.getByText('类型：MiniMax Code')).toBeInTheDocument()
    // 这两格的值都是空串：摆出来只会让人以为要填。
    expect(screen.queryByLabelText('OpenAI 兼容地址（responses）')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('额度插件')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('模型接口 URL')).not.toBeInTheDocument()
    // 插件注册平台的方言固定，没有可改的 Select。
    expect(
      screen.queryByRole('combobox', { name: '类型' })
    ).not.toBeInTheDocument()
  })

  it('只改名字：交上去的那一单里没有 baseUrl、也没有 quotaPlugin', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted = renderEdit(simulatedPlatform)

    const label = screen.getByLabelText('名字')
    await user.clear(label)
    await user.type(label, '我的 MiniMax')
    await user.click(screen.getByRole('button', { name: '保存' }))

    expect(submitted).toHaveLength(1)
    // 判据是「整格不出现」：带一个空串就是「清空那一格」，库里原来那份就没了。
    expect(submitted[0]).not.toHaveProperty('baseUrl')
    expect(submitted[0]).not.toHaveProperty('quotaPlugin')
    expect(submitted[0]).not.toHaveProperty('modelsUrl')
    expect(submitted[0]).toEqual({
      primaryId: 0n,
      label: '我的 MiniMax',
    })
  })

  it('名字是这一行的值：不动名字格直接保存，交上去的不是预置名', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: unknown[] = []

    // 名字跟预置名不一样（用户以前改过）：那是用户的值。
    const renamed = create(UpstreamSchema, {
      id: 'minimax',
      kind: 'minimax',
      label: '我的 MiniMax',
      models: ['MiniMax-M2'],
      pluginIds: ['minimax'],
      pluginRegistered: true,
      accounts: [],
    })

    const dialog = (list: PlatformKindList) => (
      <PlatformDialog
        open
        platform={renamed}
        existing={[]}
        kinds={list}

        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )

    // 清单还没到手：认不出是哪一条预置，只看这一行自己说不说得清（族的问题，
    // 与「表里有没有这一行」无关）。地址与额度插件那两格从一开始就不摆。
    const { rerender } = render(dialog({ status: 'pending' }))
    expect(screen.queryByLabelText('OpenAI 兼容地址（responses）')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('额度插件')).not.toBeInTheDocument()

    // 清单到手：类型那一行说得出来了，名字不许被目录里的预置名盖掉。
    rerender(dialog(allKinds))
    expect(screen.getByText('类型：MiniMax Code')).toBeInTheDocument()
    expect(screen.getByLabelText('名字')).toHaveValue('我的 MiniMax')

    await user.click(screen.getByRole('button', { name: '保存' }))

    // 整单对：多一格都不行（baseUrl / quotaPlugin 在模拟客户端这一族不出现）。
    expect(submitted).toEqual([
      {
        primaryId: 0n,
        label: '我的 MiniMax',
      },
    ])
  })

  it('开放平台改名字：没动 bases 整组不带，地址不单独带', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: unknown[] = []

    render(
      <PlatformDialog
        open
        platform={platform}
        existing={[]}
        kinds={allKinds}

        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )

    const label = screen.getByLabelText('名字')
    await user.clear(label)
    await user.type(label, '新的名字')
    await user.click(screen.getByRole('button', { name: '保存' }))

    // 开放平台的地址本来就摆在界面上：整单提交带的是现在的值。插件不是
    // 弹窗里的一格（按地址匹配）：任何族都没有这个控件。
    expect(submitted[0]).toEqual({
      primaryId: 7n,
      label: '新的名字',

      modelsUrl: '',
      headers: [],
    })
    expect(screen.queryByLabelText('额度插件')).not.toBeInTheDocument()
  })
})

describe('改平台时怎么判是不是模拟客户端', () => {
  /** 清单取不到那一档：认不出预置，只看平台那一行自己说不说得清。 */
  const noKinds: PlatformKindList = {
    status: 'error',
    message: '类型清单取不到',
  }

  function renderEdit(platformMessage: Upstream) {
    const submitted: unknown[] = []
    render(
      <PlatformDialog
        open
        platform={platformMessage}
        existing={[]}
        kinds={noKinds}

        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )
    return submitted
  }

  it('清单取不到：服务端说是开放平台的那一个，地址照样摆出来', () => {
    renderEdit(platform)

    // 控制组：开放平台的地址格不能被误判成模拟客户端藏起来；插件没有
    // 控件（按地址匹配，不是能选的一格）。
    expect(screen.getByLabelText('OpenAI 兼容地址（responses）')).toHaveValue(
      'https://api.example.com/v1'
    )
    expect(screen.queryByLabelText('额度插件')).not.toBeInTheDocument()
  })

  it('清单取不到：模拟客户端（挂着 dialect 插件）不摆地址', () => {
    renderEdit(simulatedPlatform)

    expect(screen.queryByLabelText('OpenAI 兼容地址（responses）')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('额度插件')).not.toBeInTheDocument()
  })

  it('清单取不到：plugin_ids 缺失按空数组（开放行，摆地址）', () => {
    // repeated 字段 wire 缺失即空：老形状行按开放行摆地址（有意偏离旧「缺格当播种」）。
    renderEdit(platformWithoutOpenFlag())

    expect(screen.getByLabelText('OpenAI 兼容地址（responses）')).toBeInTheDocument()
    expect(screen.queryByLabelText('额度插件')).not.toBeInTheDocument()
  })

  it('模拟客户端：目录归代码，只留一句说明，没有开关也没有文本域', () => {
    renderEdit(simulatedPlatform)

    expect(
      screen.queryByRole('switch', { name: '自动拉模型目录' })
    ).not.toBeInTheDocument()
    expect(screen.queryByLabelText('模型目录')).not.toBeInTheDocument()
    // 说清这一格为什么没有。
    expect(
      screen.getByText('模型目录由代码提供。')
    ).toBeInTheDocument()
  })

  it('开放平台：目录不由用户管，只留一句说明，没有开关也没有文本域', () => {
    renderEdit(platform)

    // 开放平台的目录一律从上游拉：开关与文本域都不摆（用户改不了目录）。
    expect(
      screen.queryByRole('switch', { name: '自动拉模型目录' })
    ).not.toBeInTheDocument()
    expect(screen.queryByLabelText('模型目录')).not.toBeInTheDocument()
    expect(
      screen.getByText('模型目录由平台提供，用刷新按钮重新拉取。')
    ).toBeInTheDocument()
    expect(
      screen.queryByText('模型目录由代码提供。')
    ).not.toBeInTheDocument()
  })
})

describe('换一条类型：草稿里那几格跟着走', () => {
  /** 新增弹窗（清单是两族都在的那一份）。 */
  function renderAdd(submitted: unknown[] = []) {
    render(
      <PlatformDialog
        open
        existing={[]}
        kinds={allKinds}

        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )
    return submitted
  }

  it('下拉值两两不同：两条同 presetId 的话，后面那条永远选不上', () => {
    // 服务端现在给的那一屏：五个预置 + 两种方言。
    expectDistinctValues(allKinds)

    // 判别力自检：真的塞一条与 Qoder（中国区）同 presetId 的进去，这条断言得红。
    // 只断言「当前这批」是看不出这件事的 —— 面板拿 presetId 当 option 的 value，
    // 一旦服务端给出重复值，下拉里就有两个同 value 的 option。
    expect(() =>
      expectDistinctValues({
        status: 'ready',
        kinds: [
          ...allKinds.kinds,
          create(PlatformKindSchema, {
            kind: 'qoder-cn',
            label: 'Qoder（中国区）副本',
            category: 'plugin',
          }),
        ],
      })
    ).toThrow()
  })

  it('换一条类型：用户敲过的名字留着', async () => {
    const user = userEvent.setup({ delay: null })
    renderAdd()

    await pickKind(user, 'API 开放平台')
    await user.type(screen.getByLabelText('名字'), '我的中转站')

    await pickKind(user, 'MiniMax Code')

    // 用户敲过的名字是用户的值：换一条类型不许盖掉。
    expect(screen.getByLabelText('名字')).toHaveValue('我的中转站')
  })

  it('清单晚一步到手：模拟客户端那两格从头就不摆，提交体也不带', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: unknown[] = []

    /** 同一个弹窗，清单换一档（模拟「清单晚一步到手」）。 */
    const dialog = (kinds: PlatformKindList) => (
      <PlatformDialog
        open
        platform={simulatedPlatform}
        existing={[]}
        kinds={kinds}

        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )

    // 清单还没到手：认不出是哪一条预置，但平台那一行自己说得清楚（表里有行、
    // 不是开放平台）。不靠清单说话，模拟客户端的两格从头就不摆。
    const { rerender } = render(dialog({ status: 'pending' }))
    expect(screen.queryByLabelText('OpenAI 兼容地址（responses）')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('额度插件')).not.toBeInTheDocument()

    // 清单到手：还是那样，两格不会忽然冒出来。
    rerender(dialog(allKinds))
    expect(screen.queryByLabelText('OpenAI 兼容地址（responses）')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('额度插件')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '保存' }))

    expect(submitted[0]).not.toHaveProperty('baseUrl')
    expect(submitted[0]).not.toHaveProperty('quotaPlugin')
  })
})

describe('正常操作点不出的错：提交前就拦住', () => {
  /** 表里现有的两个平台：一个开放平台，一个名下有账号的预置。 */
  const existing: Upstream[] = [
    platform,
    create(UpstreamSchema, {
      id: 'qoder',
      kind: 'qoder',
      label: 'Qoder',
      pluginIds: ['qoder'],
      accounts: [
        create(AccountSchema, { id: 'qoder-2', platform: 'qoder' }),
      ],
    }),
  ]

  /** 新增弹窗，表里现有的平台照上面那一份。 */
  function renderAdd(submitted: unknown[] = []) {
    render(
      <PlatformDialog
        open
        existing={existing}
        kinds={kinds}
        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )
    return submitted
  }

  /** 编辑弹窗：id 那一格在这一单里是可改的。 */
  function renderEdit(submitted: unknown[] = []) {
    render(
      <PlatformDialog
        open
        platform={platform}
        existing={existing}
        kinds={kinds}
        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )
    return submitted
  }

  /** 把三格填成能过的那一份。 */
  async function fillValid(user: ReturnType<typeof userEvent.setup>) {
    await user.type(screen.getByLabelText('名字'), '另一个中转站')
    await user.type(
      screen.getByLabelText('OpenAI 兼容地址（responses）'),
      'https://api.example.com/v1'
    )
  }

  it('编辑时 id 已经被别的平台占了：保存灰着、行内说清，一个请求都不发', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted = renderEdit()

    const id = screen.getByLabelText('路由地址')
    await user.clear(id)
    await user.type(id, 'qoder')

    expect(screen.getByText('这个路由地址已经被占用')).toBeInTheDocument()
    // 那一格自己指着这句话：红边框之外还说得出来。
    expect(id).toHaveAttribute('aria-invalid', 'true')
    const button = screen.getByRole('button', { name: '保存' })
    expect(button).toBeDisabled()

    // 判别力所在：点下去也不会有东西交出去。
    await user.click(button)
    expect(submitted).toEqual([])

    // 换回自己的 id：自己不跟自己重，提示没了，按钮回来。
    await user.clear(id)
    await user.type(id, 'my-gateway')
    expect(
      screen.queryByText('这个路由地址已经被占用')
    ).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '保存' })).toBeEnabled()
  })

  it('编辑时 id 格式不对：保存灰着、行内说清，一个请求都不发', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted = renderEdit()

    const id = screen.getByLabelText('路由地址')
    await user.clear(id)
    await user.type(id, 'My_Gateway')

    expect(
      screen.getByText('路由地址只能用小写字母、数字和连字符')
    ).toBeInTheDocument()
    const button = screen.getByRole('button', { name: '保存' })
    expect(button).toBeDisabled()
    await user.click(button)
    expect(submitted).toEqual([])
  })

  it('地址不是完整的网址：保存灰着、行内说清', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted = renderAdd()

    await user.type(screen.getByLabelText('名字'), '少了协议')
    await user.type(screen.getByLabelText('OpenAI 兼容地址（responses）'), 'api.example.com/v1')

    expect(
      screen.getByText('地址不是以 http:// 或 https:// 开头的完整网址')
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '加上' })).toBeDisabled()
    expect(submitted).toEqual([])

    // 补上协议就是完整网址：拦不住了。
    await user.type(screen.getByLabelText('OpenAI 兼容地址（responses）'), 'X')
    await user.clear(screen.getByLabelText('OpenAI 兼容地址（responses）'))
    await user.type(
      screen.getByLabelText('OpenAI 兼容地址（responses）'),
      'https://api.example.com/v1'
    )
    expect(screen.getByRole('button', { name: '加上' })).toBeEnabled()
  })

  it('编辑时 id 是某个账号的名字：两边的命名空间是同一个，先拦下', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted = renderEdit()

    const id = screen.getByLabelText('路由地址')
    await user.clear(id)
    await user.type(id, 'qoder-2')

    expect(screen.getByText('这个路由地址已经是账号名')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
    expect(submitted).toEqual([])
  })

  it('名字与地址填对了：按钮亮着，交出去的就是这份', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted = renderAdd()

    await fillValid(user)
    await user.click(screen.getByRole('button', { name: '加上' }))

    expect(submitted).toEqual([
      {
        id: 'api-example',
        label: '另一个中转站',
        baseUrl: 'https://api.example.com/v1',
        modelsUrl: '',
        headers: [],
        kind: 'api',
        bases: { responses: 'https://api.example.com/v1' },
        defaultProtocol: 'responses',
      },
    ])
  })

  it('新开的空表单：按钮灰着，必填格子标红，不摆缺失文字', async () => {
    const user = userEvent.setup({ delay: null })
    renderAdd()

    // 不再有页脚汇总，也没有「没填」的文字报错：必填格子自己标红。
    expect(screen.queryByText(/还差/)).not.toBeInTheDocument()
    expect(screen.queryByText('平台名没有填')).not.toBeInTheDocument()
    expect(screen.queryByText('地址没有填')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '加上' })).toBeDisabled()
    // 新增不摆 id 输入框：它由地址生成。
    expect(screen.queryByLabelText('路由地址')).not.toBeInTheDocument()
    expect(screen.getByLabelText('名字')).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByLabelText('OpenAI 兼容地址（responses）')).toHaveAttribute('aria-invalid', 'true')

    // 填满一格，那一格的红框就消失。
    await user.type(
      screen.getByLabelText('OpenAI 兼容地址（responses）'),
      'https://api.example.com/v1'
    )
    expect(screen.getByLabelText('OpenAI 兼容地址（responses）')).not.toHaveAttribute('aria-invalid')
    expect(screen.getByLabelText('名字')).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('button', { name: '加上' })).toBeDisabled()
  })
})

describe('自动填充模型参数', () => {
  /** 改一个平台的弹窗。 */
  function renderEdit(platformMessage: Upstream, submitted: unknown[] = []) {
    render(
      <PlatformDialog
        open
        platform={platformMessage}
        existing={[]}
        kinds={allKinds}

        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )
    return submitted
  }

  /** 开关：判据是它的名字，不看位置。 */
  const toggle = () =>
    screen.getByRole('switch', { name: '自动填充模型参数' })

  it('编辑开放平台：开关摆着、默认关，没动过就不带这一格', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted = renderEdit(platform)

    expect(toggle()).not.toBeChecked()
    expect(
      screen.getByText('接口未获取的参数从共性表获取')
    ).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '保存' }))

    expect(submitted).toHaveLength(1)
    // 没动过就不带：后端「没给 = 别动这一格」，带一个当前值是替用户写一遍。
    expect(submitted[0]).not.toHaveProperty('traitsFromCommon')
  })

  it('打开开关再保存：带 true，别的格照旧（不多带一格）', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted = renderEdit(platform)

    await user.click(toggle())
    expect(toggle()).toBeChecked()
    await user.click(screen.getByRole('button', { name: '保存' }))

    expect(submitted[0]).toEqual({
      primaryId: 7n,
      label: '我的中转站',

      modelsUrl: '',
      headers: [],
      traitsFromCommon: true,
    })
    expect(submitted[0]).not.toHaveProperty('kind')
  })

  it('关掉开关再保存：带 false（明确关掉与「没给」不是一回事）', async () => {
    const user = userEvent.setup({ delay: null })
    // 服务端说这个平台开着这一格：开关得照着它显示。
    const submitted = renderEdit(
      create(UpstreamSchema, {
        id: 'my-gateway',
        kind: 'openai',
        label: '我的中转站',
        baseUrl: 'https://api.example.com/v1',
        models: [],
        pluginIds: [],
        traitsFromCommon: true,
        accounts: [],
      })
    )

    expect(toggle()).toBeChecked()
    await user.click(toggle())
    await user.click(screen.getByRole('button', { name: '保存' }))

    expect(submitted[0]).toHaveProperty('traitsFromCommon', false)
  })

  it('模拟客户端的编辑弹窗：没有这个开关', () => {
    renderEdit(simulatedPlatform)

    // 那一族的参数归代码，摆一个改了也不算数的开关只会让人以为要选。
    expect(
      screen.queryByRole('switch', { name: '自动填充模型参数' })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByText('接口未获取的参数从共性表获取')
    ).not.toBeInTheDocument()
  })

  it('服务端没报这一格：按关显示，不报错，提交也不带', async () => {
    const user = userEvent.setup({ delay: null })
    const message = create(UpstreamSchema, {
      id: 'my-gateway',
      kind: 'openai',
      label: '我的中转站',
      baseUrl: 'https://api.example.com/v1',
      models: [],
      pluginIds: [],
      accounts: [],
    })
    delete (message as { traitsFromCommon?: boolean }).traitsFromCommon

    const submitted = renderEdit(message)

    // 老服务端不报这一格：按关显示，不摆「还在加载」这类话。
    expect(toggle()).not.toBeChecked()
    expect(screen.queryByText(/还在加载/)).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '保存' }))
    expect(submitted[0]).not.toHaveProperty('traitsFromCommon')
  })
})

/**
 * 新建平台时按类型预填的一格：地址。
 *
 * 取自服务端给的类型清单（`default_base_url`）。额度插件不预填也不可选：
 * 它按平台地址自动匹配，与类型清单无关。
 */
const vendorKinds: PlatformKindList = {
  status: 'ready',
  kinds: [
    create(PlatformKindSchema, {
      kind: 'openai',
      label: 'OpenAI 兼容',
      category: 'open',
      defaultBaseUrl: '',
    }),
    create(PlatformKindSchema, {
      kind: 'qiniu',
      label: '七牛云',
      category: 'open',
      defaultBaseUrl: 'https://api.qnaigc.com/v1',
    }),
    create(PlatformKindSchema, {
      kind: 'xinghuo',
      label: '讯飞星火',
      category: 'open',
      defaultBaseUrl: 'https://maas-api.cn-huabei-1.xf-yun.com/v2',
    }),
  ],
}

describe('新建平台：按类型预填地址', () => {
  /** 新建弹窗（清单里有那三家）。 */
  function renderAdd(submitted: unknown[] = []) {
    render(
      <PlatformDialog
        open
        existing={[]}
        kinds={vendorKinds}
        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )
    return submitted
  }

  it('选七牛云：不预填地址，自己填 responses 后自动默认', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted = renderAdd()

    await pickKind(user, '七牛云')

    // 类型不再替用户填地址：两个协议格都是空的。
    expect(screen.getByLabelText('OpenAI 兼容地址（responses）')).toHaveValue('')
    expect(screen.getByLabelText('Anthropic 兼容地址（messages）')).toHaveValue('')
    // 插件按地址自动匹配：弹窗里没有选插件的控件。
    expect(screen.queryByLabelText('额度插件')).not.toBeInTheDocument()

    await user.type(screen.getByLabelText('名字'), '我的七牛')
    await user.type(
      screen.getByLabelText('OpenAI 兼容地址（responses）'),
      'https://api.qnaigc.com/v1'
    )
    await user.click(screen.getByRole('button', { name: '加上' }))

    expect(submitted).toEqual([
      {
        id: 'api-qnaigc',
        label: '我的七牛',
        kind: 'qiniu',
        baseUrl: 'https://api.qnaigc.com/v1',
        bases: { responses: 'https://api.qnaigc.com/v1' },
        defaultProtocol: 'responses',
        modelsUrl: '',
        headers: [],
      },
    ])
  })

  it('选讯飞星火：地址空着，不按类型预填', async () => {
    const user = userEvent.setup({ delay: null })
    renderAdd()

    await pickKind(user, '讯飞星火')

    expect(screen.getByLabelText('OpenAI 兼容地址（responses）')).toHaveValue(
      ''
    )
    expect(screen.queryByLabelText('额度插件')).not.toBeInTheDocument()
  })

  it('选 OpenAI 兼容：地址空着', async () => {
    const user = userEvent.setup({ delay: null })
    renderAdd()

    await pickKind(user, 'OpenAI 兼容')

    expect(screen.getByLabelText('OpenAI 兼容地址（responses）')).toHaveValue('')
    expect(screen.queryByLabelText('额度插件')).not.toBeInTheDocument()
  })
})

/** 一段带机器码的失败：机器码在响应头上，面板该翻人话。 */
function headerError(): ConnectError {
  return new ConnectError('头名不合法', Code.InvalidArgument, {
    'buddy-error': 'PLATFORM_HEADERS_NAME_INVALID',
  })
}

describe('注入头', () => {
  afterEach(async () => {
    await setLang('zh')
    localStorage.removeItem('agentfacade.lang')
  })

  /** 带两条注入头的开放平台：编辑弹窗要从这里回填。 */
  function platformWithHeaders(): Upstream {
    return create(UpstreamSchema, {
      id: 'my-gateway',
      kind: 'openai',
      label: '我的中转站',
      baseUrl: 'https://api.example.com/v1',
      models: [],
      pluginIds: [],
      accounts: [],
      headers: [
        { name: 'x-first', value: 'one' },
        { name: 'x-second', value: '{session-id}' },
      ],
    })
  }

  it('新增平台带两条头：提交的列表顺序与内容都对', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: unknown[] = []
    render(
      <PlatformDialog
        open
        existing={[]}
        kinds={kinds}
        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )
    await user.type(screen.getByLabelText('名字'), '我的中转站')
    await user.type(screen.getByLabelText('OpenAI 兼容地址（responses）'), 'https://api.example.com/v1')

    await user.click(screen.getByRole('button', { name: '增加' }))
    await user.type(screen.getByLabelText('头名 1'), 'x-first')
    await user.type(screen.getByLabelText('头值 1'), 'one')
    await user.click(screen.getByRole('button', { name: '增加' }))
    await user.type(screen.getByLabelText('头名 2'), 'x-second')
    // 花括号在 user-event 里是按键描述符，用 paste 原样塞进输入框。
    await user.click(screen.getByLabelText('头值 2'))
    await user.paste('{session-id}')

    await user.click(screen.getByRole('button', { name: '加上' }))

    expect(submitted).toHaveLength(1)
    expect(submitted[0]).toHaveProperty('headers', [
      { name: 'x-first', value: 'one' },
      { name: 'x-second', value: '{session-id}' },
    ])
  })
  it('重开编辑弹窗（先开新建再关）：名字与两条注入头原样回填', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: unknown[] = []
    const dialog = (open: boolean, target?: Upstream) => (
      <PlatformDialog
        open={open}
        platform={target}
        existing={[]}
        kinds={kinds}
        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )
    // 真实使用路径：弹窗组件先以「新建」挂载并关掉，再以编辑行重开。
    const { rerender } = render(dialog(true))
    await user.click(screen.getByRole('button', { name: '取消' }))
    rerender(dialog(false))
    rerender(dialog(true, platformWithHeaders()))
    expect(screen.getByLabelText('名字')).toHaveValue('我的中转站')
    expect(screen.getByLabelText('头名 1')).toHaveValue('x-first')
    expect(screen.getByLabelText('头值 1')).toHaveValue('one')
    expect(screen.getByLabelText('头名 2')).toHaveValue('x-second')
    expect(screen.getByLabelText('头值 2')).toHaveValue('{session-id}')
  })

  it('关窗动画期 platform 先被清（open 仍 true）：重开编辑不丢', async () => {
    const submitted: unknown[] = []
    const dialog = (open: boolean, target?: Upstream) => (
      <PlatformDialog
        open={open}
        platform={target}
        existing={[]}
        kinds={kinds}
        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )
    const { rerender } = render(dialog(true, platformWithHeaders()))
    expect(screen.getByLabelText('名字')).toHaveValue('我的中转站')
    // 父组件在 Radix 关窗回调里先把 editingPlatform 清掉（open 变 false 同批）。
    rerender(dialog(true, undefined))
    expect(screen.getByRole('heading', { name: '改平台 我的中转站' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: '新增平台' })).toBeNull()
    rerender(dialog(false, undefined))
    // 立刻重开同一行编辑（真实链路：点列表行「编辑」）。
    rerender(dialog(true, platformWithHeaders()))
    expect(screen.getByLabelText('名字')).toHaveValue('我的中转站')
    expect(screen.getByLabelText('头名 1')).toHaveValue('x-first')
    expect(screen.getByLabelText('头值 2')).toHaveValue('{session-id}')
  })

  it('父组件同批切换（editingPlatform 置位即开窗）：回填不丢', async () => {
    const user = userEvent.setup({ delay: null })
    function Harness() {
      const [target, setTarget] = useState<Upstream | null>(null)
      return (
        <>
          <button type='button' onClick={() => setTarget(platformWithHeaders())}>
            点我编辑
          </button>
          <PlatformDialog
            open={target !== null}
            platform={target ?? undefined}
            existing={[]}
            kinds={kinds}
            pending={false}
            onSubmit={() => {}}
            onOpenChange={(open) => {
              if (!open) setTarget(null)
            }}
          />
        </>
      )
    }
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: '点我编辑' }))
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(screen.getByLabelText('名字')).toHaveValue('我的中转站')
    expect(screen.getByLabelText('头名 1')).toHaveValue('x-first')
    expect(screen.getByLabelText('头值 2')).toHaveValue('{session-id}')
  })

  it('编辑时把已有的头回填到输入框', async () => {
    render(
      <PlatformDialog
        open
        platform={platformWithHeaders()}
        existing={[]}
        kinds={kinds}
        pending={false}
        onSubmit={() => {}}
        onOpenChange={() => {}}
      />
    )
    expect(screen.getByLabelText('头名 1')).toHaveValue('x-first')
    expect(screen.getByLabelText('头值 1')).toHaveValue('one')
    expect(screen.getByLabelText('头名 2')).toHaveValue('x-second')
    expect(screen.getByLabelText('头值 2')).toHaveValue('{session-id}')
  })

  it('删光所有行再保存：发空列表（清空），不是不发这一格', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: unknown[] = []
    render(
      <PlatformDialog
        open
        platform={platformWithHeaders()}
        existing={[]}
        kinds={kinds}
        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )
    // 两条都删掉：删的是第二条再第一条（每次都按当前下标）。
    await user.click(screen.getByRole('button', { name: '删掉第 2 条' }))
    await user.click(screen.getByRole('button', { name: '删掉第 1 条' }))
    expect(screen.queryByLabelText('头名 1')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '保存' }))
    expect(submitted).toHaveLength(1)
    expect(submitted[0]).toHaveProperty('headers', [])
  })

  it('选中 opencode-go 模板：注入头一起预填，用户改得动', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: unknown[] = []
    render(
      <PlatformDialog
        open
        existing={[]}
        kinds={kinds}
        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )
    await user.type(screen.getByLabelText('搜模板'), 'opencode-go')
    await user.click(
      await screen.findByRole('button', { name: /OpenCode Go/ })
    )
    expect(screen.getByLabelText('头名 1')).toHaveValue('x-opencode-session')
    expect(screen.getByLabelText('头值 1')).toHaveValue('{session-id}')

    // 模板只是起点：改一格再保存，交出去的是改过的值。
    await user.clear(screen.getByLabelText('头值 1'))
    await user.click(screen.getByLabelText('头值 1'))
    await user.paste('literal-value')
    await user.click(screen.getByRole('button', { name: '加上' }))
    expect(submitted[0]).toHaveProperty('headers', [
      { name: 'x-opencode-session', value: 'literal-value' },
    ])
  })

  it('服务端拒绝的机器码翻成人话，切英文跟着变', async () => {
    render(
      <PlatformDialog
        open
        platform={platform}
        existing={[]}
        kinds={kinds}
        pending={false}
        error={headerError()}
        onSubmit={() => {}}
        onOpenChange={() => {}}
      />
    )
    expect(screen.getByRole('alert')).toHaveTextContent(
      '注入头名字含不允许的字符'
    )
    expect(screen.getByRole('alert')).not.toHaveTextContent(
      'PLATFORM_HEADERS_NAME_INVALID'
    )

    await setLang('en')
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'An injected header name contains unsupported characters'
    )
  })
})

describe('模型接口 URL', () => {
  const customModelsUrl = 'https://api.example.com/custom-models'

  it('新建填了模型接口 URL：整段带进提交单', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: unknown[] = []

    render(
      <PlatformDialog
        open
        existing={[]}
        kinds={kinds}
        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )

    await user.type(screen.getByLabelText('名字'), '我的中转站')
    await user.type(screen.getByLabelText('OpenAI 兼容地址（responses）'), 'https://api.example.com/v1')
    await user.type(screen.getByLabelText('模型接口 URL'), customModelsUrl)
    await user.click(screen.getByRole('button', { name: '加上' }))

    expect(submitted).toHaveLength(1)
    expect(submitted[0]).toHaveProperty('modelsUrl', customModelsUrl)
  })

  it('编辑：格子里的值是行上的模型接口 URL，保存原样带它', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: unknown[] = []
    const withModelsUrl = create(UpstreamSchema, {
      id: 'my-gateway',
      kind: 'openai',
      label: '我的中转站',
      baseUrl: 'https://api.example.com/v1',
      models: [],
      pluginIds: [],
      accounts: [],
    })
    // gen 尚未落在 modelsUrl（合并时 mise run proto 对齐）：按字段名注入，
    // 弹窗回填读同一格——这条断言验的就是「格子 = 行上值」。
    ;(withModelsUrl as { modelsUrl?: string }).modelsUrl = customModelsUrl

    render(
      <PlatformDialog
        open
        platform={withModelsUrl}
        existing={[]}
        kinds={kinds}
        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )

    expect(screen.getByLabelText('模型接口 URL')).toHaveValue(customModelsUrl)

    await user.click(screen.getByRole('button', { name: '保存' }))
    expect(submitted).toHaveLength(1)
    expect(submitted[0]).toHaveProperty('modelsUrl', customModelsUrl)
  })

  it('清空整格再保存：带空串（回落默认的语义），不是不带这一格', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: unknown[] = []
    const withModelsUrl = create(UpstreamSchema, {
      id: 'my-gateway',
      kind: 'openai',
      label: '我的中转站',
      baseUrl: 'https://api.example.com/v1',
      models: [],
      pluginIds: [],
      accounts: [],
    })
    ;(withModelsUrl as { modelsUrl?: string }).modelsUrl = customModelsUrl

    render(
      <PlatformDialog
        open
        platform={withModelsUrl}
        existing={[]}
        kinds={kinds}
        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )

    await user.clear(screen.getByLabelText('模型接口 URL'))
    await user.click(screen.getByRole('button', { name: '保存' }))

    expect(submitted).toHaveLength(1)
    expect(submitted[0]).toHaveProperty('modelsUrl', '')
  })

describe('协议 bases 与默认协议', () => {
  it('两个 base 都填：必须选默认协议才能保存，选了之后请求体带 bases 与 default_protocol', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: unknown[] = []
    render(
      <PlatformDialog
        open
        existing={[]}
        kinds={kinds}
        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )

    await user.type(screen.getByLabelText('名字'), '双协议平台')
    await user.type(
      screen.getByLabelText('OpenAI 兼容地址（responses）'),
      'https://api.example.com/v1'
    )
    await user.type(
      screen.getByLabelText('Anthropic 兼容地址（messages）'),
      'https://api.example.com/anthropic'
    )

    // 两个都填了还没选默认协议：明确说要选，保存按钮灰着。
    expect(screen.getByText('请选择默认协议')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '加上' })).toBeDisabled()

    await user.click(screen.getByRole('combobox', { name: '默认协议' }))
    await user.click(await screen.findByRole('option', { name: 'messages' }))
    expect(screen.getByRole('button', { name: '加上' })).toBeEnabled()
    await user.click(screen.getByRole('button', { name: '加上' }))

    expect(submitted).toHaveLength(1)
    expect(submitted[0]).toMatchObject({
      kind: 'api',
      bases: {
        responses: 'https://api.example.com/v1',
        messages: 'https://api.example.com/anthropic',
      },
      defaultProtocol: 'messages',
    })
  })

  it('只填一个 base：自动设为默认协议并显示，不用选', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: unknown[] = []
    render(
      <PlatformDialog
        open
        existing={[]}
        kinds={kinds}
        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )

    await user.type(screen.getByLabelText('名字'), '单协议平台')
    await user.type(
      screen.getByLabelText('Anthropic 兼容地址（messages）'),
      'https://api.example.com/anthropic'
    )

    expect(
      screen.getByText('只填了一个地址，自动设为默认协议：messages')
    ).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '加上' }))

    expect(submitted).toHaveLength(1)
    expect(submitted[0]).toMatchObject({
      bases: { messages: 'https://api.example.com/anthropic' },
      defaultProtocol: 'messages',
    })
    expect((submitted[0] as { bases: object }).bases).not.toHaveProperty('responses')
  })

  it('编辑改 bases 与平台开关：请求带展开的 bases、default_protocol 与 enabled', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: unknown[] = []
    render(
      <PlatformDialog
        open
        platform={platform}
        existing={[]}
        kinds={kinds}
        pending={false}
        onSubmit={(input) => submitted.push(input)}
        onOpenChange={() => {}}
      />
    )

    // 加上 messages 这一格、把 responses 改掉，并关掉平台开关。
    await user.clear(screen.getByLabelText('OpenAI 兼容地址（responses）'))
    await user.type(
      screen.getByLabelText('OpenAI 兼容地址（responses）'),
      'https://new.example.com/v1'
    )
    await user.type(
      screen.getByLabelText('Anthropic 兼容地址（messages）'),
      'https://new.example.com/anthropic'
    )
    await user.click(screen.getByRole('combobox', { name: '默认协议' }))
    await user.click(await screen.findByRole('option', { name: 'responses' }))
    await user.click(screen.getByRole('switch', { name: '启用这个平台' }))
    expect(screen.getByRole('switch', { name: '启用这个平台' })).not.toBeChecked()

    await user.click(screen.getByRole('button', { name: '保存' }))
    expect(submitted).toHaveLength(1)
    expect(submitted[0]).toMatchObject({
      primaryId: 7n,
      bases: {
        responses: 'https://new.example.com/v1',
        messages: 'https://new.example.com/anthropic',
      },
      defaultProtocol: 'responses',
      enabled: false,
    })
  })
})

})
