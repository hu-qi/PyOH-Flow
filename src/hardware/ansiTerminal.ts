/**
 * Issue #4：串口终端的数据层（ANSI 解析 / 日志分级 / 环形缓冲 / 过滤）。
 *
 * 与 React 组件分离，便于在 Node 环境下单测：
 * - `parseAnsi` 只处理 SGR（颜色/加粗/暗淡）与 reset，其余控制序列丢弃；
 * - `TerminalBuffer` 用固定上限的环形缓冲，>1000 行不会无限增长；
 * - `classifyLevel` 依据常见日志前缀判断级别，供级别过滤使用。
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

export interface AnsiSegment {
  text: string;
  /** CSS 颜色值；undefined 表示使用终端默认前景色。 */
  color?: string;
  bold?: boolean;
  dim?: boolean;
}

export interface LogLine {
  /** 单调递增序号，用作 React key。 */
  id: number;
  /** 毫秒时间戳。 */
  ts: number;
  /** 原始文本（含 ANSI 序列，用于复制/搜索）。 */
  raw: string;
  level: LogLevel;
  segments: AnsiSegment[];
}

/** 标准 SGR 前景色（30-37）与亮色（90-97）。 */
export const ANSI_COLORS: Readonly<Record<number, string>> = {
  30: '#0f2741',
  31: '#ff6b6b',
  32: '#4ade80',
  33: '#fbbf24',
  34: '#60a5fa',
  35: '#c084fc',
  36: '#22d3ee',
  37: '#e5e7eb',
  90: '#64748b',
  91: '#f87171',
  92: '#86efac',
  93: '#fcd34d',
  94: '#93c5fd',
  95: '#d8b4fe',
  96: '#67e8f9',
  97: '#f8fafc',
};

const SGR_PATTERN = /\u001b\[([0-9;]*)m/g;

/**
 * 解析一行文本中的 ANSI SGR 序列，返回可渲染的分段。
 * 不支持的颜色序列（如 38;5;n / 38;2;r;g;b）按默认色处理，避免丢字符。
 */
export function parseAnsi(text: string): AnsiSegment[] {
  const segments: AnsiSegment[] = [];
  let cursor = 0;
  let color: string | undefined;
  let bold = false;
  let dim = false;

  const push = (chunk: string) => {
    if (!chunk) return;
    const last = segments[segments.length - 1];
    if (last && last.color === color && last.bold === bold && last.dim === dim) {
      last.text += chunk;
      return;
    }
    segments.push({ text: chunk, color, bold, dim });
  };

  SGR_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SGR_PATTERN.exec(text)) !== null) {
    push(text.slice(cursor, match.index));
    cursor = match.index + match[0].length;
    const codes = match[1] === '' ? [0] : match[1].split(';').map((n) => Number.parseInt(n, 10));
    for (const code of codes) {
      if (Number.isNaN(code)) continue;
      if (code === 0) {
        color = undefined;
        bold = false;
        dim = false;
      } else if (code === 1) bold = true;
      else if (code === 2) dim = true;
      else if (code === 22) {
        bold = false;
        dim = false;
      } else if (code === 39) color = undefined;
      else if (ANSI_COLORS[code]) color = ANSI_COLORS[code];
      // 其它码（背景色/下划线/38;5;n 等）忽略，不影响文本完整性
    }
  }
  push(text.slice(cursor));
  if (segments.length === 0) segments.push({ text: '', color, bold, dim });
  return segments;
}

const ERROR_HINTS = [/\berror\b/i, /traceback/i, /\bfatal\b/i, /exception/i, /❌/u, /\[ERR(OR)?\]/i];
const WARN_HINTS = [/\bwarn(ing)?\b/i, /\[WARN(ING)?\]/i, /⚠/u, /\bdeprecated\b/i];
const DEBUG_HINTS = [/\bdebug\b/i, /\btrace\b/i, /\[DEBUG\]/i, /-v\b/];

/** 去掉 ANSI 转义序列，得到纯文本（分级与搜索都应在纯文本上做）。 */
export function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

/** 依据文本内容判定日志级别（MicroPython REPL / 常见日志前缀）。 */
export function classifyLevel(raw: string): LogLevel {
  // 先剥掉 ANSI 序列：`\u001b[31mERROR` 里的 "m" 会破坏 \b 边界，导致漏判。
  const text = stripAnsi(raw);
  if (ERROR_HINTS.some((re) => re.test(text))) return 'error';
  if (WARN_HINTS.some((re) => re.test(text))) return 'warn';
  if (DEBUG_HINTS.some((re) => re.test(text))) return 'debug';
  return 'info';
}

/** 级别是否达到显示的阈值（过滤用）。 */
export function levelAtLeast(level: LogLevel, min: LogLevel): boolean {
  return LOG_LEVELS.indexOf(level) >= LOG_LEVELS.indexOf(min);
}

export interface TerminalBufferOptions {
  /** 最大保留行数（环形缓冲上限，默认 2000）。 */
  maxLines?: number;
  /** 注入时钟，便于测试。 */
  now?: () => number;
}

/**
 * 环形缓冲：把连续到达的串口分片切成行并按上限保留。
 * 末尾未闭合的半行会留在 pending 里，等下一个分片拼上（避免把一帧日志切碎）。
 */
export class TerminalBuffer {
  private readonly maxLines: number;
  private readonly now: () => number;
  private pending = '';
  private seq = 0;
  private items: LogLine[] = [];
  private readonly listeners = new Set<(lines: LogLine[]) => void>();

  constructor(options: TerminalBufferOptions = {}) {
    this.maxLines = Math.max(50, options.maxLines ?? 2000);
    this.now = options.now ?? (() => Date.now());
  }

  get lines(): LogLine[] {
    return this.items;
  }

  get size(): number {
    return this.items.length;
  }

  subscribe(listener: (lines: LogLine[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) listener(this.items);
  }

  private pushLine(raw: string): void {
    this.seq += 1;
    this.items.push({
      id: this.seq,
      ts: this.now(),
      raw,
      level: classifyLevel(raw),
      segments: parseAnsi(raw),
    });
    if (this.items.length > this.maxLines) {
      this.items = this.items.slice(this.items.length - this.maxLines);
    }
  }

  /** 追加一个串口分片，返回本次新增的完整行。 */
  push(chunk: string): LogLine[] {
    if (!chunk) return [];
    const before = this.items.length;
    const combined = this.pending + chunk;
    const parts = combined.split(/\r?\n/);
    this.pending = parts.pop() ?? '';
    for (const part of parts) this.pushLine(part);
    if (this.items.length !== before) this.notify();
    return this.items.slice(before);
  }

  /** 把 pending 里未闭合的半行立刻落成一行（用户点“清空/暂停”时用）。 */
  flush(): LogLine[] {
    if (!this.pending) return [];
    const before = this.items.length;
    this.pushLine(this.pending);
    this.pending = '';
    this.notify();
    return this.items.slice(before);
  }

  clear(): void {
    this.items = [];
    this.pending = '';
    this.notify();
  }

  /** 一次性导入历史文本（例如初始化提示）。 */
  load(text: string): void {
    this.clear();
    this.push(text.endsWith('\n') ? text : `${text}\n`);
  }
}

export interface TerminalFilter {
  /** 关键词（大小写不敏感，匹配原始文本）。 */
  query?: string;
  /** 最低显示级别（含）。 */
  minLevel?: LogLevel;
  /** 仅显示指定级别（优先于 minLevel）。 */
  onlyLevel?: LogLevel;
}

/** 过滤日志行；空查询/未指定级别时原样返回。 */
export function filterLines(lines: readonly LogLine[], filter: TerminalFilter = {}): LogLine[] {
  const query = filter.query?.trim().toLowerCase() ?? '';
  return lines.filter((line) => {
    if (filter.onlyLevel && line.level !== filter.onlyLevel) return false;
    if (filter.minLevel && !levelAtLeast(line.level, filter.minLevel)) return false;
    if (query && !line.raw.toLowerCase().includes(query)) return false;
    return true;
  });
}

/** 把毫秒时间戳格式化为 HH:MM:SS.mmm（终端左侧时间列）。 */
export function formatTimestamp(ts: number): string {
  const date = new Date(ts);
  const pad = (value: number, size = 2) => String(value).padStart(size, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

/**
 * 视口切片：只渲染最后 `capacity` 行，保证上万行时 DOM 节点数恒定（验收：>1000 行不卡）。
 * `paused` 时返回固定快照，避免滚动跳变。
 */
export function visibleWindow(lines: readonly LogLine[], capacity = 400, offset = 0): LogLine[] {
  if (capacity <= 0) return [];
  const end = Math.max(0, lines.length - offset);
  const start = Math.max(0, end - capacity);
  return lines.slice(start, end);
}
