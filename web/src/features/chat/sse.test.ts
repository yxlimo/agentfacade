import { describe, expect, it } from 'vitest'
import { SseParser } from './sse'

/** SSE 分帧：半帧、跨 chunk、多 event、多 data、注释与错误事件。 */
describe('SSE 分帧', () => {
  it('一帧在两个 chunk 里拼起来', () => {
    const parser = new SseParser()
    expect(
      parser.push('event: text_delta\ndata: {"delta":"你')
    ).toEqual([])
    const frames = parser.push('好"}\n\n')
    expect(frames).toEqual([
      { event: 'text_delta', data: '{"delta":"你好"}' },
    ])
  })

  it('一次 chunk 里多帧按顺序出来', () => {
    const parser = new SseParser()
    const frames = parser.push(
      'event: start\ndata: {"runId":"r1","model":"m"}\n\n' +
        'event: text_delta\ndata: {"delta":"a"}\n\n' +
        'event: finish\ndata: {"reason":"stop"}\n\n'
    )
    expect(frames.map((frame) => frame.event)).toEqual([
      'start',
      'text_delta',
      'finish',
    ])
    expect(JSON.parse(frames[0].data)).toEqual({ runId: 'r1', model: 'm' })
  })

  it('CRLF 与注释行都认', () => {
    const parser = new SseParser()
    const frames = parser.push(
      ': heartbeat\r\n\r\n' +
        'event: error\r\ndata: {"type":"bad","message":"坏了"}\r\n\r\n'
    )
    expect(frames).toEqual([
      { event: 'error', data: '{"type":"bad","message":"坏了"}' },
    ])
  })

  it('多行 data 用换行拼回一条', () => {
    const parser = new SseParser()
    const frames = parser.push(
      'event: text_delta\ndata: {"delta":\ndata: "x"}\n\n'
    )
    expect(frames).toEqual([
      { event: 'text_delta', data: '{"delta":\n"x"}' },
    ])
  })

  it('流结束时没有空行也冲掉未结束的帧', () => {
    const parser = new SseParser()
    expect(parser.push('event: text_delta\ndata: {"delta":"尾"}')).toEqual([])
    expect(parser.flush()).toEqual([
      { event: 'text_delta', data: '{"delta":"尾"}' },
    ])
  })
})
