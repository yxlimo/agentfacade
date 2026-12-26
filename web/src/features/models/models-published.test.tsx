import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { screen, within } from '@testing-library/react'
import {
  ListPublishedModelsResponseSchema,
  ModelMetadataSchema,
  PublishedModelSchema,
  UnpublishedReason,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { PublishedModelsPage } from '@/features/models/index'
import { mockAdminClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'

/**
 * 根路由现在公布了几个模型。
 *
 * 库里有几个不等于公布了几个：上游全关着、或者目标模型的上游没了，
 * 根路由就接不了。契约里 PublishedModel.published 说的是这个。
 */
describe('主路由模型的公布数', () => {
  it('按 published 数，不按列表长度', async () => {
    const client = mockAdminClient({
      ListPublishedModels: () =>
        create(ListPublishedModelsResponseSchema, {
          models: [
            create(PublishedModelSchema, {
              id: 'a-published',
              displayName: 'A',
              enabled: true,
              published: true,
            }),
            create(PublishedModelSchema, {
              id: 'b-not-published',
              displayName: 'B',
              enabled: true,
              published: false,
            }),
            create(PublishedModelSchema, {
              id: 'c-not-published',
              displayName: 'C',
              enabled: false,
              published: false,
            }),
          ],
        }),
    })

    renderWithClient({ client, children: <PublishedModelsPage /> })

    // 三个模型，只公布一个。
    expect(
      await screen.findByText('主路由当前公布 1 个（共 3 个）。')
    ).toBeInTheDocument()

    // 没公布的要标出来，还带原因。
    expect(screen.getAllByText(/未公布/)).toHaveLength(2)
    expect(screen.queryByText('已公布')).not.toBeInTheDocument()
  })

  it('没公布的时候说清楚为什么', async () => {
    const client = mockAdminClient({
      ListPublishedModels: () =>
        create(ListPublishedModelsResponseSchema, {
          models: [
            create(PublishedModelSchema, {
              id: 'a',
              displayName: 'A',
              enabled: true,
              published: false,
              unpublishedReason: UnpublishedReason.UPSTREAM_DISABLED,
            }),
            create(PublishedModelSchema, {
              id: 'b',
              displayName: 'B',
              enabled: true,
              published: false,
              unpublishedReason: UnpublishedReason.MODEL_GONE,
            }),
            create(PublishedModelSchema, {
              id: 'c',
              displayName: 'C',
              enabled: true,
              published: false,
              unpublishedReason: UnpublishedReason.NO_TARGET,
            }),
          ],
        }),
    })

    renderWithClient({ client, children: <PublishedModelsPage /> })

    expect(
      await screen.findByText('未公布：目标的平台关着')
    ).toBeInTheDocument()
    expect(
      screen.getByText('未公布：目标的平台不列这个模型了')
    ).toBeInTheDocument()
    expect(
      screen.getByText('未公布：没有能用的目标')
    ).toBeInTheDocument()
  })

  it('公布了就没有那个徽章', async () => {
    const client = mockAdminClient({
      ListPublishedModels: () =>
        create(ListPublishedModelsResponseSchema, {
          models: [
            create(PublishedModelSchema, {
              id: 'a',
              displayName: 'A',
              enabled: true,
              published: true,
              // 公布了的时候 reason 是 0（JSON 里会被省掉）。
              unpublishedReason: UnpublishedReason.UNSPECIFIED,
            }),
          ],
        }),
    })

    renderWithClient({ client, children: <PublishedModelsPage /> })

    await screen.findByText('主路由当前公布 1 个（共 1 个）。')
    expect(screen.queryByText(/未公布/)).not.toBeInTheDocument()
  })

  it('全都公布的时候说公布了几个', async () => {
    const client = mockAdminClient({
      ListPublishedModels: () =>
        create(ListPublishedModelsResponseSchema, {
          models: [
            create(PublishedModelSchema, {
              id: 'a',
              displayName: 'A',
              enabled: true,
              published: true,
            }),
            create(PublishedModelSchema, {
              id: 'b',
              displayName: 'B',
              enabled: true,
              published: true,
            }),
          ],
        }),
    })

    renderWithClient({ client, children: <PublishedModelsPage /> })

    expect(
      await screen.findByText('主路由当前公布 2 个（共 2 个）。')
    ).toBeInTheDocument()
    expect(screen.queryByText('未公布')).not.toBeInTheDocument()
  })

  it('上下文与输出 token 按 K / M 换算，没有值显示 0 而不是继承', async () => {
    const client = mockAdminClient({
      ListPublishedModels: () =>
        create(ListPublishedModelsResponseSchema, {
          models: [
            create(PublishedModelSchema, {
              id: 'with-meta',
              displayName: 'With Meta',
              enabled: true,
              published: true,
              strategy: 'single',
              effective: create(ModelMetadataSchema, {
                contextWindow: 200000,
                maxOutputTokens: 50000,
              }),
            }),
            create(PublishedModelSchema, {
              id: 'no-meta',
              displayName: 'No Meta',
              enabled: true,
              published: true,
              strategy: 'single',
            }),
          ],
        }),
    })

    renderWithClient({ client, children: <PublishedModelsPage /> })

    expect(await screen.findByText('200K / 50K')).toBeInTheDocument()
    expect(screen.getByText('0 / 0')).toBeInTheDocument()
    expect(screen.queryByText(/继承/)).not.toBeInTheDocument()
  })
  it('操作列居中：表头、单元格与按钮容器都用共享操作列组件，请求数仍靠右', async () => {
    const client = mockAdminClient({
      ListPublishedModels: () =>
        create(ListPublishedModelsResponseSchema, {
          models: [
            create(PublishedModelSchema, {
              id: 'a-model',
              displayName: 'A',
              enabled: true,
              published: true,
            }),
          ],
        }),
    })

    renderWithClient({ client, children: <PublishedModelsPage /> })
    await screen.findByText('主路由当前公布 1 个（共 1 个）。')

    const actionHead = screen.getByRole('columnheader', { name: '操作' })
    expect(actionHead.className).toContain('text-center')
    expect(actionHead.className).not.toContain('text-right')
    expect(actionHead).toHaveAttribute('data-slot', 'table-action-head')
    expect(
      screen.getByRole('columnheader', { name: '请求' }).className
    ).toContain('text-right')

    const row = screen.getByText('a-model').closest('tr')!
    const actionCell = within(row).getAllByRole('cell').at(-1)!
    expect(actionCell.className).toContain('text-center')
    expect(actionCell.className).not.toContain('text-right')
    expect(actionCell).toHaveAttribute('data-slot', 'table-action-cell')
    const container = actionCell.querySelector(':scope > div')
    expect(container?.className).toContain('justify-center')
    expect(container?.className).not.toContain('justify-end')
  })
  it('操作区新增按钮固定宽度，与刷新按钮同排且靠右对齐', async () => {
    const client = mockAdminClient({
      ListPublishedModels: () =>
        create(ListPublishedModelsResponseSchema, { models: [] }),
    })

    renderWithClient({ client, children: <PublishedModelsPage /> })
    await screen.findByText('主路由当前公布 0 个（共 0 个）。')

    const add = screen.getByRole('button', { name: '新增' })
    const row = add.parentElement!
    const refresh = within(row).getByRole('button', { name: '刷新' })

    expect(add.className).toContain('w-28')
    expect(row.className).toContain('flex')
    expect(row.className).toContain('items-center')
    expect(row).toContainElement(refresh)
    expect(refresh.className).toContain('size-9')
    expect(add.className).not.toContain('size-9')
    // 两个按钮同排右对齐，刷新在新增右侧。
    expect(add.compareDocumentPosition(refresh) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

})
