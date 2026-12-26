"use client"

import * as React from "react"
import { cn } from "cn"

function Table({ className, ...props }: React.ComponentProps<"table">) {
  return (
    <div
      data-slot="table-container"
      className="relative w-full overflow-x-auto"
    >
      <table
        data-slot="table"
        className={cn("w-full caption-bottom text-base", className)}
        {...props}
      />
    </div>
  )
}

function TableHeader({ className, ...props }: React.ComponentProps<"thead">) {
  return (
    <thead
      data-slot="table-header"
      className={cn("[&_tr]:border-b", className)}
      {...props}
    />
  )
}

function TableBody({ className, ...props }: React.ComponentProps<"tbody">) {
  return (
    <tbody
      data-slot="table-body"
      className={cn("[&_tr:last-child]:border-0", className)}
      {...props}
    />
  )
}

function TableFooter({ className, ...props }: React.ComponentProps<"tfoot">) {
  return (
    <tfoot
      data-slot="table-footer"
      className={cn(
        "border-t bg-muted/50 font-medium [&>tr]:last:border-b-0",
        className
      )}
      {...props}
    />
  )
}

/**
 * 表格行的表面状态只在这里定义一次：普通、悬浮、展开选中。
 * sticky 列用 bg-inherit 继承行的计算后底色，因此横向滚动时既不透明地遮住
 * 下层列，又在三种状态下与整行同色（浅色与深色都由同一组 token 派生）。
 * 悬浮色用 color-mix 混成不透明的一档，半透明会在滚动时透出背后的列。
 */
const TABLE_ROW_SURFACE =
  "bg-card hover:bg-[color-mix(in_oklab,var(--muted)_50%,var(--card))] data-[state=selected]:bg-muted data-[state=selected]:[&_button:hover]:bg-foreground/10"

/** 展开明细行：与选中行同一族表面，浅一档，同样不透明。 */
const TABLE_EXPANDED_ROW_SURFACE =
  "bg-[color-mix(in_oklab,var(--muted)_30%,var(--card))]"

function TableRow({ className, ...props }: React.ComponentProps<"tr">) {
  return (
    <tr
      data-slot="table-row"
      className={cn("border-b transition-colors", TABLE_ROW_SURFACE, className)}
      {...props}
    />
  )
}

function TableExpandedRow({ className, ...props }: React.ComponentProps<"tr">) {
  return (
    <tr
      data-slot="table-expanded-row"
      className={cn(
        "border-b transition-colors",
        TABLE_EXPANDED_ROW_SURFACE,
        className
      )}
      {...props}
    />
  )
}

function TableHead({ className, ...props }: React.ComponentProps<"th">) {
  return (
    <th
      data-slot="table-head"
      className={cn(
        "h-8 px-2 text-center align-middle font-medium whitespace-nowrap text-foreground [&:has([role=checkbox])]:pr-0 [&>[role=checkbox]]:translate-y-[2px]",
        className
      )}
      {...props}
    />
  )
}

function TableCell({ className, ...props }: React.ComponentProps<"td">) {
  return (
    <td
      data-slot="table-cell"
      className={cn(
        "px-2 py-1 align-middle whitespace-nowrap [&:has([role=checkbox])]:pr-0 [&>[role=checkbox]]:translate-y-[2px]",
        className
      )}
      {...props}
    />
  )
}
/**
 * 操作列的表头与单元格：与左侧列同一套 TableHead/TableCell 基础原语，
 * 只把对齐统一成居中。各表的操作列都用这一对，不再各自写 text-right 或默认左对齐。
 */
function TableActionHead({ className, ...props }: React.ComponentProps<"th">) {
  return (
    <TableHead
      data-slot="table-action-head"
      className={cn("text-center", className)}
      {...props}
    />
  )
}

function TableActionCell({ className, ...props }: React.ComponentProps<"td">) {
  return (
    <TableCell
      data-slot="table-action-cell"
      className={cn("text-center", className)}
      {...props}
    />
  )
}

/**
 * sticky 操作列：在共享操作列之上统一位置、层级与底色，同样居中。
 * 底色继承所在行的表面，所以表头、行悬浮与展开选中自动跟随 TableRow 的同一份规则；
 * 操作列按钮在选中/悬浮的 muted 底色上也能看见 hover（用前景色叠一层对比）。
 */
function TableStickyHead({ className, ...props }: React.ComponentProps<"th">) {
  return (
    <TableActionHead
      className={cn(
        "sticky right-0 z-20 bg-inherit whitespace-nowrap",
        className
      )}
      {...props}
    />
  )
}

function TableStickyCell({ className, ...props }: React.ComponentProps<"td">) {
  return (
    <TableActionCell
      className={cn(
        "sticky right-0 z-10 bg-inherit whitespace-nowrap [&_button:hover]:bg-foreground/10",
        className
      )}
      {...props}
    />
  )
}

function TableCaption({
  className,
  ...props
}: React.ComponentProps<"caption">) {
  return (
    <caption
      data-slot="table-caption"
      className={cn("mt-4 text-sm text-muted-foreground", className)}
      {...props}
    />
  )
}

export {
  Table,
  TableHeader,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  TableExpandedRow,
  TableActionHead,
  TableActionCell,
  TableStickyHead,
  TableStickyCell,
  TableCell,
  TableCaption,
}
