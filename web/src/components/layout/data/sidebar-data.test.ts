import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { sidebarData } from '@/components/layout/data/sidebar-data'

/** 面板的导航与路由：签到不再有自己的一页（它挪到了插件行里）。 */
describe('侧边栏与路由', () => {
  it('侧边栏里没有签到入口', () => {
    const urls = sidebarData.navGroups.flatMap((group) =>
      group.items.map((item) => item.url)
    )
    expect(urls).not.toContain('/checkin')
    const titles = sidebarData.navGroups.flatMap((group) =>
      group.items.map((item) => item.title)
    )
    expect(titles).not.toContain('shell.navCheckin')
  })

  it('签到页的路由文件已经删掉', () => {
    expect(existsSync('src/routes/_authenticated/checkin.tsx')).toBe(false)
  })

  it('聊天入口一直在侧边栏里', () => {
    const items = sidebarData.navGroups.flatMap((group) => group.items)
    expect(items).toContainEqual(
      expect.objectContaining({
        title: 'shell.navChat',
        url: '/chat',
      })
    )
    expect(existsSync('src/routes/_authenticated/chat.tsx')).toBe(true)
  })
})
