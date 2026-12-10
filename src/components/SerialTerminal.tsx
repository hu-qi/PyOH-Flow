/**
 * Issue #4：工具栏可视化串口终端。
 *
 * - ANSI 颜色渲染（数据层 `ansiTerminal.parseAnsi`）
 * - 级别过滤 / 关键词搜索 / 暂停 / 清空 / 自动滚动
 * - 只渲染视口窗口（默认 400 行），万行日志下 DOM 恒定
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play, Search, Trash2 } from 'lucide-react';
import {
  LOG_LEVELS,
  filterLines,
  formatTimestamp,
  visibleWindow,
  type LogLevel,
  type LogLine,
} from '../hardware/ansiTerminal';

type Props = {
  lines: readonly LogLine[];
  onClear: () => void;
  /** 关闭自动滚动时保持当前视图（暂停）。 */
  defaultPaused?: boolean;
};

const LEVEL_LABEL: Record<LogLevel | 'all', string> = {
  all: '全部',
  debug: 'DEBUG',
  info: 'INFO',
  warn: 'WARN',
  error: 'ERROR',
};

export default function SerialTerminal({ lines, onClear, defaultPaused = false }: Props) {
  const [query, setQuery] = useState('');
  const [level, setLevel] = useState<LogLevel | 'all'>('all');
  const [paused, setPaused] = useState(defaultPaused);
  const scrollRef = useRef<HTMLDivElement>(null);

  const filtered = useMemo(
    () => filterLines(lines, level === 'all' ? { query } : { query, onlyLevel: level }),
    [lines, query, level],
  );

  const window = useMemo(() => visibleWindow(filtered, 400), [filtered]);
  const hidden = filtered.length - window.length;

  useEffect(() => {
    if (paused) return;
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [window, paused]);

  return (
    <div className="serial-terminal">
      <div className="serial-toolbar">
        <label className="serial-search">
          <Search size={13} />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索日志"
            aria-label="搜索日志"
          />
        </label>
        <select
          value={level}
          onChange={(event) => setLevel(event.target.value as LogLevel | 'all')}
          aria-label="日志级别过滤"
        >
          <option value="all">{LEVEL_LABEL.all}</option>
          {LOG_LEVELS.map((item) => (
            <option key={item} value={item}>{LEVEL_LABEL[item]}</option>
          ))}
        </select>
        <button onClick={() => setPaused((value) => !value)} title={paused ? '继续自动滚动' : '暂停自动滚动'}>
          {paused ? <Play size={13} /> : <Pause size={13} />} {paused ? '继续' : '暂停'}
        </button>
        <button onClick={onClear} title="清空日志"><Trash2 size={13} /> 清空</button>
        <span className="serial-count">
          {filtered.length} / {lines.length} 行{hidden > 0 ? `（仅渲染最近 ${window.length} 行）` : ''}
        </span>
      </div>
      <div className="serial-body" ref={scrollRef} role="log" aria-live={paused ? 'off' : 'polite'}>
        {window.length === 0 && <div className="serial-empty">暂无日志</div>}
        {window.map((line) => (
          <div key={line.id} className={`serial-line level-${line.level}`}>
            <span className="serial-ts">{formatTimestamp(line.ts)}</span>
            <span className="serial-text">
              {line.segments.map((segment, index) => (
                <span
                  key={index}
                  style={{
                    color: segment.color,
                    fontWeight: segment.bold ? 700 : undefined,
                    opacity: segment.dim ? 0.65 : undefined,
                  }}
                >
                  {segment.text}
                </span>
              ))}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
