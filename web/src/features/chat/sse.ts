/**
 * SSE 分帧。
 *
 * 一帧是 event: 与若干 data: 行，空行结束。网络给的是一段一段的字节，
 * 半帧、半行、注释、多行 data 都要在这里拼起来；上层只看完整帧。
 */

export type SseFrame = { event: string; data: string }

export class SseParser {
  private buffer = ''
  private eventName = ''
  private dataLines: string[] = []

  /** 吃一段文本，返回这段文本里已经凑齐的帧。 */
  push(chunk: string): SseFrame[] {
    this.buffer += chunk
    const frames: SseFrame[] = []
    let newline = this.buffer.indexOf('\n')
    while (newline >= 0) {
      const raw = this.buffer.slice(0, newline)
      this.buffer = this.buffer.slice(newline + 1)
      // CRLF 里的 CR 属于行尾分隔，不属于内容。
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      this.readLine(line, frames)
      newline = this.buffer.indexOf('\n')
    }
    return frames
  }

  /** 流结束时把最后没换行的一行补上，并冲掉尚未结束的帧。 */
  flush(): SseFrame[] {
    const frames: SseFrame[] = []
    if (this.buffer !== '') {
      const line = this.buffer.endsWith('\r')
        ? this.buffer.slice(0, -1)
        : this.buffer
      this.buffer = ''
      this.readLine(line, frames)
    }
    this.dispatch(frames)
    return frames
  }

  private readLine(line: string, frames: SseFrame[]): void {
    if (line === '') {
      this.dispatch(frames)
      return
    }
    if (line.startsWith(':')) {
      // 注释行（心跳之类）：不作为数据。
      return
    }
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    let value = colon < 0 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') {
      this.eventName = value
      return
    }
    if (field === 'data') {
      this.dataLines.push(value)
    }
    // id / retry 不在这一版的契约里，忽略。
  }

  private dispatch(frames: SseFrame[]): void {
    if (this.dataLines.length === 0 && this.eventName === '') return
    frames.push({
      event: this.eventName || 'message',
      data: this.dataLines.join('\n'),
    })
    this.eventName = ''
    this.dataLines = []
  }
}
