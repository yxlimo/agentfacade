import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  RouteAddressField,
  routeAddressPreview,
} from '@/components/route-address-field'

describe('RouteAddressField', () => {
  it('只有一个标签，完整地址预览随输入更新', async () => {
    const user = userEvent.setup({ delay: null })
    const onChange = vi.fn()
    const { rerender } = render(
      <RouteAddressField
        id='route'
        label='路由地址'
        value=''
        template='{origin}/{route}/v1'
        onChange={onChange}
      />
    )
    expect(screen.getAllByText('路由地址')).toHaveLength(1)
    expect(screen.getByText(`${window.location.origin}/{route}/v1`)).toBeInTheDocument()

    // 受控组件由父组件回写新值，预览跟着新值走。
    await user.type(screen.getByLabelText('路由地址'), 'my-gateway')
    expect(onChange).toHaveBeenCalled()
    rerender(
      <RouteAddressField
        id='route'
        label='路由地址'
        value='my-gateway'
        template='{origin}/{route}/v1'
        onChange={onChange}
      />
    )
    expect(
      screen.getByText(`${window.location.origin}/my-gateway/v1`)
    ).toBeInTheDocument()
    expect(
      screen.queryByText(`${window.location.origin}/{route}/v1`)
    ).not.toBeInTheDocument()
  })

  it('模板替换：origin 用当前源、route 用当前输入', () => {
    expect(routeAddressPreview('{origin}/mcp/{route}', 'github')).toBe(
      `${window.location.origin}/mcp/github`
    )
    expect(routeAddressPreview('{origin}/mcp/{route}', '  ')).toBe(
      `${window.location.origin}/mcp/{route}`
    )
  })

  it('错误、禁用与 editHint 都摆出来，输入框指着错误', () => {
    render(
      <RouteAddressField
        id='route'
        label='路由地址'
        value='bad'
        template='{origin}/{route}/v1'
        disabled
        invalid
        error='这个路由地址已经被占用'
        editHint='请求的地址，修改后旧地址失效。'
        onChange={() => {}}
      />
    )
    const input = screen.getByLabelText('路由地址')
    expect(input).toBeDisabled()
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input.getAttribute('aria-describedby')).toContain('route-error')
    expect(screen.getByText('这个路由地址已经被占用')).toBeInTheDocument()
    expect(screen.getByText('请求的地址，修改后旧地址失效。')).toBeInTheDocument()
  })
})
