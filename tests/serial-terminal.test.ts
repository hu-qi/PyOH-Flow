/**
 * Issue #4：串口终端数据层测试（ANSI 解析 / 分级 / 环形缓冲 / 过滤 / 视口切片）。
 */
import { describe, expect, it } from 'vitest';
import {
  ANSI_COLORS,
  stripAnsi,
  TerminalBuffer,
  classifyLevel,
  filterLines,
  formatTimestamp,
  levelAtLeast,
  parseAnsi,
  visibleWindow,
  type LogLine,
} from '../src/hardware/ansiTerminal';

describe('parseAnsi：颜色与样式', () => {
  it('无 ANSI 时返回单段默认样式', () => {
    const segments = parseAnsi('hello');
    expect(segments).toEqual([{ text: 'hello', color: undefined, bold: false, dim: false }]);
  });

  it('解析标准前景色并在 reset 后恢复', () => {
    const segments = parseAnsi('\u001b[31mERR\u001b[0m ok');
    expect(segments[0].text).toBe('ERR');
    expect(segments[0].color).toBe(ANSI_COLORS[31]);
    expect(segments[1].text).toBe(' ok');
    expect(segments[1].color).toBeUndefined();
  });

  it('解析亮色（90-97）', () => {
    expect(parseAnsi('\u001b[92mok\u001b[0m')[0].color).toBe(ANSI_COLORS[92]);
  });

  it('支持加粗与暗淡，22 同时复位', () => {
    const segments = parseAnsi('\u001b[1mbold\u001b[22m normal');
    expect(segments[0]).toMatchObject({ text: 'bold', bold: true });
    expect(segments[1]).toMatchObject({ text: ' normal', bold: false });
    expect(parseAnsi('\u001b[2mdim\u001b[0m')[0].dim).toBe(true);
  });

  it('组合序列（颜色+加粗）在同一段生效', () => {
    const segments = parseAnsi('\u001b[1;33mWARN\u001b[0m');
    expect(segments[0]).toMatchObject({ text: 'WARN', bold: true, color: ANSI_COLORS[33] });
  });

  it('未知序列不丢文本（如 38;5;n 扩展色）', () => {
    const segments = parseAnsi('\u001b[38;5;208mhi\u001b[0m');
    expect(segments.map((s) => s.text).join('')).toBe('hi');
  });

  it('相邻同样式片段会合并，减少渲染节点', () => {
    const segments = parseAnsi('\u001b[32ma\u001b[32mb');
    expect(segments).toHaveLength(1);
    expect(segments[0].text).toBe('ab');
  });

  it('空字符串也能返回一段（避免渲染 undefined）', () => {
    expect(parseAnsi('')).toEqual([{ text: '', color: undefined, bold: false, dim: false }]);
  });
});

describe('classifyLevel：日志分级', () => {
  it.each([
    ['Traceback (most recent call last):', 'error'],
    ['ERROR: sensor timeout', 'error'],
    ['[ERROR] gpio 16 busy', 'error'],
    ['WARNING: adc saturated', 'warn'],
    ['[WARN] retry', 'warn'],
    ['⚠ 引脚提示', 'warn'],
    ['DEBUG pin map', 'debug'],
    ['hello world', 'info'],
    ['>>> print(1)', 'info'],
  ] as const)('%s → %s', (text, level) => {
    expect(classifyLevel(text)).toBe(level);
  });

  it('error 优先级高于 warn', () => {
    expect(classifyLevel('WARN then ERROR')).toBe('error');
  });

  it('先剥离 ANSI 再分级（避免 \\u001b[31m 的 m 破坏单词边界）', () => {
    expect(classifyLevel('\u001b[31mERROR\u001b[0m boom')).toBe('error');
    expect(stripAnsi('\u001b[1;32mok\u001b[0m')).toBe('ok');
  });

  it('levelAtLeast 按严重度比较', () => {
    expect(levelAtLeast('error', 'warn')).toBe(true);
    expect(levelAtLeast('info', 'warn')).toBe(false);
    expect(levelAtLeast('warn', 'warn')).toBe(true);
  });
});

describe('TerminalBuffer：环形缓冲与分片', () => {
  it('按行切分并保留半行等待下一次分片', () => {
    const buffer = new TerminalBuffer({ now: () => 1 });
    expect(buffer.push('line1\nline2')).toHaveLength(1);
    expect(buffer.lines[0].raw).toBe('line1');
    expect(buffer.push('-tail\n')).toHaveLength(1);
    expect(buffer.lines[1].raw).toBe('line2-tail');
  });

  it('CRLF 与单独 CR 都能正确切行', () => {
    const buffer = new TerminalBuffer({ now: () => 1 });
    buffer.push('a\r\nb\r\n');
    expect(buffer.lines.map((l) => l.raw)).toEqual(['a', 'b']);
  });

  it('超过上限时丢弃最旧的行（环形缓冲）', () => {
    const buffer = new TerminalBuffer({ maxLines: 100, now: () => 1 });
    for (let i = 0; i < 250; i += 1) buffer.push(`line-${i}\n`);
    expect(buffer.size).toBe(100);
    expect(buffer.lines[0].raw).toBe('line-150');
    expect(buffer.lines[99].raw).toBe('line-249');
  });

  it('flush 把未闭合半行落行', () => {
    const buffer = new TerminalBuffer({ now: () => 1 });
    buffer.push('partial');
    expect(buffer.size).toBe(0);
    expect(buffer.flush()).toHaveLength(1);
    expect(buffer.lines[0].raw).toBe('partial');
    expect(buffer.flush()).toHaveLength(0);
  });

  it('每行都带时间戳、级别与解析后的分段', () => {
    const buffer = new TerminalBuffer({ now: () => 1700000000000 });
    buffer.push('\u001b[31mERROR failed\u001b[0m\n');
    const line = buffer.lines[0];
    expect(line.ts).toBe(1700000000000);
    expect(line.level).toBe('error');
    expect(line.segments[0].color).toBe(ANSI_COLORS[31]);
    expect(line.id).toBe(1);
  });

  it('订阅者在追加与清空时收到通知', () => {
    const buffer = new TerminalBuffer({ now: () => 1 });
    const snapshots: number[] = [];
    const unsubscribe = buffer.subscribe((lines) => snapshots.push(lines.length));
    buffer.push('a\n');
    buffer.push('b\n');
    buffer.clear();
    unsubscribe();
    buffer.push('c\n');
    expect(snapshots).toEqual([1, 2, 0]);
  });

  it('load 重置并导入历史文本', () => {
    const buffer = new TerminalBuffer({ now: () => 1 });
    buffer.push('old\n');
    buffer.load('ready\n');
    expect(buffer.lines.map((l) => l.raw)).toEqual(['ready']);
  });

  it('5000 行仍在 500ms 内完成（大日志不卡的数据层保证）', () => {
    const buffer = new TerminalBuffer({ maxLines: 2000, now: () => 1 });
    const started = Date.now();
    for (let i = 0; i < 5000; i += 1) buffer.push(`\u001b[36mline ${i} with some payload\u001b[0m\n`);
    const elapsed = Date.now() - started;
    expect(buffer.size).toBe(2000);
    expect(elapsed).toBeLessThan(500);
  });
});

describe('filterLines：搜索与级别过滤', () => {
  const lines: LogLine[] = [
    { id: 1, ts: 0, raw: 'INFO start', level: 'info', segments: [] },
    { id: 2, ts: 0, raw: 'WARN low voltage', level: 'warn', segments: [] },
    { id: 3, ts: 0, raw: 'ERROR timeout', level: 'error', segments: [] },
    { id: 4, ts: 0, raw: 'DEBUG pins', level: 'debug', segments: [] },
  ];

  it('无过滤条件时原样返回', () => {
    expect(filterLines(lines)).toHaveLength(4);
  });

  it('关键词大小写不敏感', () => {
    expect(filterLines(lines, { query: 'TIMEOUT' }).map((l) => l.id)).toEqual([3]);
  });

  it('按级别精确过滤', () => {
    expect(filterLines(lines, { onlyLevel: 'warn' }).map((l) => l.id)).toEqual([2]);
  });

  it('按最低级别过滤（含）', () => {
    expect(filterLines(lines, { minLevel: 'warn' }).map((l) => l.id)).toEqual([2, 3]);
  });

  it('搜索与级别可叠加', () => {
    expect(filterLines(lines, { query: 'o', minLevel: 'error' }).map((l) => l.id)).toEqual([3]);
  });

  it('空查询串视为不过滤', () => {
    expect(filterLines(lines, { query: '   ' })).toHaveLength(4);
  });
});

describe('visibleWindow / formatTimestamp', () => {
  const lines: LogLine[] = Array.from({ length: 1000 }, (_, i) => ({
    id: i + 1, ts: 0, raw: `line ${i}`, level: 'info' as const, segments: [],
  }));

  it('只返回最后 capacity 行（DOM 节点数恒定）', () => {
    const window = visibleWindow(lines, 400);
    expect(window).toHaveLength(400);
    expect(window[0].raw).toBe('line 600');
    expect(window[399].raw).toBe('line 999');
  });

  it('不足容量时返回全部', () => {
    expect(visibleWindow(lines.slice(0, 10), 400)).toHaveLength(10);
  });

  it('offset 可查看历史（暂停时上滚）', () => {
    const window = visibleWindow(lines, 100, 800);
    expect(window[0].raw).toBe('line 100');
    expect(window[99].raw).toBe('line 199');
  });

  it('capacity<=0 返回空', () => {
    expect(visibleWindow(lines, 0)).toEqual([]);
  });

  it('时间戳格式为 HH:MM:SS.mmm', () => {
    const ts = new Date(2026, 0, 2, 3, 4, 5, 678).getTime();
    expect(formatTimestamp(ts)).toBe('03:04:05.678');
  });
});
