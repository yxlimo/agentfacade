import { describe, expect, it } from 'vitest'

import { platformIdFromBaseUrl } from './platform-form'

describe('platformIdFromBaseUrl：自动生成路由地址', () => {
  it.each([
    ['https://api.example.com/v1', 'api-example'],
    ['https://api.deepseek.com/v1', 'api-deepseek'],
    ['https://api.my-deepseek.com/v1', 'api-my-deepseek'],
    ['https://opencode.ai', 'opencode'],
    ['https://api.moonshot.cn/v1', 'api-moonshot'],
    ['https://api.example.net/v1', 'api-example'],
    ['https://api.example.org/v1', 'api-example'],
    ['https://api.example.io/v1', 'api-example'],
    ['https://example.co.uk/v1', 'example'],
    ['https://api.example.co.uk/v1', 'api-example'],
    ['https://example.com.cn/v1', 'example'],
    ['https://api.example.com.cn/v1', 'api-example'],
    ['https://www.example.com/v1', 'example'],
    ['https://www.api.deepseek.com/v1', 'api-deepseek'],
    ['https://www.opencode.ai', 'opencode'],
    ['http://127.0.0.1:8080/v1', '127-0-0-1'],
    ['http://8.8.8.8:3000/v1', '8-8-8-8'],
    ['http://localhost:8080/v1', 'localhost'],
    ['http://localhost/v1', 'localhost'],
    ['https://my-gateway', 'my-gateway'],
    ['https://my-gateway.internal/v1', 'my-gateway'],
    ['https://api.example.vip/v1', 'api-example'],
    ['https://api.example.chat/v1', 'api-example'],
    ['not a url', 'platform'],
    ['', 'platform'],
  ])('%s -> %s', (input, expected) => {
    expect(platformIdFromBaseUrl(input)).toBe(expected)
  })

  it('冲突时加数字后缀，账号名也算冲突', () => {
    expect(
      platformIdFromBaseUrl('https://api.example.com/v1', ['api-example'])
    ).toBe('api-example-2')
    expect(
      platformIdFromBaseUrl('https://api.example.com/v1', [], ['api-example'])
    ).toBe('api-example-2')
    expect(
      platformIdFromBaseUrl('https://api.example.com/v1', [
        'api-example',
        'api-example-2',
      ])
    ).toBe('api-example-3')
  })

  it('保留字跳过', () => {
    expect(platformIdFromBaseUrl('https://v1.example.com')).toBe('v1-example')
    // 主机名本身就是保留字时加后缀
    expect(platformIdFromBaseUrl('https://admin')).toBe('admin-2')
  })
})
