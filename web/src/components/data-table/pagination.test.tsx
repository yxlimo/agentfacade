import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import {
  getCoreRowModel,
  getPaginationRowModel,
  useReactTable,
} from '@tanstack/react-table'
import { DataTablePagination } from '@/components/data-table/pagination'
import '@/lib/i18n'

/** 25 页的表格：页码信息最长，验证共享分页不把「第 1 页，共 25 页」挤换行。 */
function Demo() {
  const table = useReactTable({
    data: Array.from({ length: 250 }, (_, index) => ({ id: index })),
    columns: [{ accessorKey: 'id', header: 'ID' }],
    initialState: { pagination: { pageIndex: 0, pageSize: 10 } },
    getCoreRowModel: getCoreRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
  })
  return <DataTablePagination table={table} />
}

describe('共享分页栏', () => {
  it('页码信息不换行，也不被固定宽度挤断', () => {
    render(<Demo />)

    const infos = screen.getAllByText('第 1 页，共 25 页')
    expect(infos.length).toBeGreaterThan(0)
    for (const info of infos) {
      expect(info.className).toContain('whitespace-nowrap')
      expect(info.className).toContain('shrink-0')
      expect(info.className).not.toContain('w-25')
    }
  })
})
