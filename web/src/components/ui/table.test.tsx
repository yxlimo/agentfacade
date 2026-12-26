import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { Button } from '@/components/ui/button'
import {
  Table,
  TableBody,
  TableCell,
  TableExpandedRow,
  TableHead,
  TableHeader,
  TableRow,
  TableStickyCell,
  TableActionCell,
  TableActionHead,
  TableStickyHead,
} from '@/components/ui/table'
import {
  Card,
  CardContent,
  CardHeader,
} from '@/components/ui/card'
import { Main } from '@/components/layout/main'
import { PageHeader } from '@/components/page-header'

/**
 * 表格表面规则：行底色、悬浮、展开选中与 sticky 操作列共用一份定义。
 * jsdom 不算样式，这里断言渲染出的类就是那套共享规则（而不是某张表的快照）。
 */
describe('表格表面与 sticky 操作列', () => {
  function Demo() {
    return (
      <Table>
        <TableHeader>
          <TableRow data-testid='head-row'>
            <TableHead>名称</TableHead>
            <TableStickyHead data-testid='sticky-head'>操作</TableStickyHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow data-testid='normal-row'>
            <TableCell>普通行</TableCell>
            <TableStickyCell data-testid='normal-sticky-cell'>
              <Button variant='ghost' data-testid='action-button'>
                编辑
              </Button>
            </TableStickyCell>
          </TableRow>
          <TableRow data-testid='selected-row' data-state='selected'>
            <TableCell>展开行</TableCell>
            <TableStickyCell data-testid='selected-sticky-cell'>
              <Button variant='ghost' data-testid='selected-action-button'>
                编辑
              </Button>
            </TableStickyCell>
          </TableRow>
          <TableExpandedRow data-testid='expanded-row'>
            <TableCell colSpan={2}>展开明细</TableCell>
          </TableExpandedRow>
        </TableBody>
      </Table>
    )
  }

  it('行表面只定义一次：底色不透明，悬浮与展开选中由同一份类驱动', () => {
    render(<Demo />)

    const row = screen.getByTestId('normal-row')
    expect(row.className).toContain('bg-card')
    expect(row.className).toContain(
      'hover:bg-[color-mix(in_oklab,var(--muted)_50%,var(--card))]'
    )
    expect(row.className).toContain('data-[state=selected]:bg-muted')
    expect(row.className).not.toContain('bg-muted/50')
    expect(row.className).not.toContain('has-aria-expanded')

    const selectedRow = screen.getByTestId('selected-row')
    expect(selectedRow).toHaveAttribute('data-state', 'selected')
    expect(selectedRow.className).toContain('data-[state=selected]:bg-muted')
    expect(selectedRow.className).toContain(
      'data-[state=selected]:[&_button:hover]:bg-foreground/10'
    )
  })

  it('sticky 表头与单元格继承行底色：不透明遮住下层、三种状态与整行同色、不硬编码背景', () => {
    render(<Demo />)

    for (const element of [
      screen.getByTestId('sticky-head'),
      screen.getByTestId('normal-sticky-cell'),
      screen.getByTestId('selected-sticky-cell'),
    ]) {
      expect(element.className).toContain('sticky')
      expect(element.className).toContain('right-0')
      expect(element.className).toContain('bg-inherit')
      expect(element.className).not.toContain('bg-background')
      expect(element.className).not.toContain('group-hover')
      expect(element.className).not.toContain('data-[state=selected]')
    }
  })

  it('展开态下操作列按钮 hover 用前景色叠层，在 muted 选中底色上仍可见', () => {
    render(<Demo />)

    const selectedCell = screen.getByTestId('selected-sticky-cell')
    expect(selectedCell.className).toContain('[&_button:hover]:bg-foreground/10')
    expect(selectedCell.className).toContain('bg-inherit')
  })

  it('展开明细行用同族的不透明浅一档底色，不用半透明 bg-muted/30', () => {
    render(<Demo />)

    const expanded = screen.getByTestId('expanded-row')
    expect(expanded.className).toContain(
      'bg-[color-mix(in_oklab,var(--muted)_30%,var(--card))]'
    )
    expect(expanded.className).not.toContain('bg-muted/30')
  })
  it('共享操作列组件与 sticky 操作列都居中：表头和单元格同一套基础原语，不再右对齐', () => {
    render(
      <Table>
        <TableHeader>
          <TableRow>
            <TableActionHead data-testid='action-head'>操作</TableActionHead>
            <TableStickyHead data-testid='sticky-action-head'>操作</TableStickyHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow>
            <TableActionCell data-testid='action-cell'>
              <div className='flex items-center justify-center gap-2'>编辑</div>
            </TableActionCell>
            <TableStickyCell data-testid='sticky-action-cell'>
              <div className='flex items-center justify-center gap-2'>编辑</div>
            </TableStickyCell>
          </TableRow>
        </TableBody>
      </Table>
    )

    for (const element of [
      screen.getByTestId('action-head'),
      screen.getByTestId('sticky-action-head'),
    ]) {
      expect(element.className).toContain('text-center')
      expect(element.className).not.toContain('text-right')
      expect(element.className).not.toContain('text-left')
      expect(element).toHaveAttribute('data-slot', 'table-action-head')
    }
    for (const element of [
      screen.getByTestId('action-cell'),
      screen.getByTestId('sticky-action-cell'),
    ]) {
      expect(element.className).toContain('text-center')
      expect(element.className).not.toContain('text-right')
      expect(element.className).not.toContain('text-left')
      expect(element).toHaveAttribute('data-slot', 'table-action-cell')
      const container = element.querySelector(':scope > div')
      expect(container?.className).toContain('justify-center')
      expect(container?.className).not.toContain('justify-end')
    }
    expect(screen.getByTestId('sticky-action-head').className).toContain('sticky')
    expect(screen.getByTestId('sticky-action-head').className).toContain('right-0')
    expect(screen.getByTestId('sticky-action-head').className).toContain('bg-inherit')
    expect(screen.getByTestId('sticky-action-cell').className).toContain('sticky')
    expect(screen.getByTestId('sticky-action-cell').className).toContain('right-0')
    expect(screen.getByTestId('sticky-action-cell').className).toContain('bg-inherit')
  })
})

/**
 * 共享表格密度：表头居中、字号大一档、行高与卡片上下留白收紧。
 * 这条规则在共享组件里，所有表一起生效，不给单页打补丁。
 */
describe('共享表格密度与表头居中', () => {
  it('表头居中、字号放大一号、行高与上下留白收紧', () => {
    render(
      <Main>
        <PageHeader title='标题' />
        <Card>
          <CardHeader>头部</CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead data-testid='head'>名称</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                <TableRow>
                  <TableCell data-testid='cell'>一行</TableCell>
                </TableRow>
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </Main>
    )

    const table = screen.getByRole('table')
    expect(table.className).toContain('text-base')
    expect(table.className).not.toContain('text-sm')

    const head = screen.getByTestId('head')
    expect(head.className).toContain('text-center')
    expect(head.className).not.toContain('text-left')
    expect(head.className).toContain('h-8')
    expect(head.className).not.toContain('h-10')

    const cell = screen.getByTestId('cell')
    expect(cell.className).toContain('py-1')
    expect(cell.className).not.toContain('p-2')
    expect(cell.className).not.toContain('py-2')

    const card = screen.getByText('头部').closest('[data-slot="card"]')
    expect(card).not.toBeNull()
    expect(card!.className).toContain('gap-4')
    expect(card!.className).toContain('py-4')
    expect(card!.className).not.toContain('gap-6')
    expect(card!.className).not.toContain('py-6')
    expect(screen.getByRole('main').className).toContain('py-4')
    expect(screen.getByRole('main').className).not.toContain('py-6')
  })
})
