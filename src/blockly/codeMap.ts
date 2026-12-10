/**
 * Issue #16：积木 ↔ 代码双向定位的映射层。
 *
 * 思路：生成时给「产生语句」的积木插一行唯一标记（Python 注释，随后被剥离），
 * 生成完再按标记切分，得到每个积木在**最终源码**里占据的行区间。
 *
 * - 语句积木（返回 string）才有标记；表达式积木（返回 [code, order]）归属其所在语句，
 *   这是符合直觉的：点表达式积木会高亮包含它的那几行。
 * - 行号统一用 1-based 闭区间，且指最终源码（含文件头与 import 头）。
 */
import type * as Blockly from 'blockly/core';

export const MARKER_PREFIX = '# pyoh-block:';
/** 语句结束标记：用于精确算出「子树」区间（父块包含其子块的行）。 */
export const END_MARKER_PREFIX = '# pyoh-block-end:';

export interface CodeRange {
  blockId: string;
  blockType: string;
  /** 1-based，含。 */
  startLine: number;
  /** 1-based，含。 */
  endLine: number;
}

export interface CodeMap {
  /** 剥离标记后的源码。 */
  code: string;
  ranges: CodeRange[];
  byBlock: Record<string, CodeRange>;
}

/** 构造标记行（生成期用）。 */
export function markerFor(block: { id: string; type: string }): string {
  return `${MARKER_PREFIX}${block.id} ${block.type}`;
}

/** 构造结束标记行。 */
export function endMarkerFor(block: { id: string; type: string }): string {
  return `${END_MARKER_PREFIX}${block.id}`;
}

/**
 * 从带标记的源码里提取「源码 + 行区间」。
 * `lineOffset` 用于把区间平移到最终源码（前面还有文件头/import 行）。
 */
export function extractCodeMap(raw: string, lineOffset = 0): CodeMap {
  const outLines: string[] = [];
  const spans = new Map<string, { blockType: string; start: number; end: number }>();
  // 用栈维护嵌套：内容行会延长栈上所有块的区间；end 标记出栈。
  const stack: string[] = [];

  for (const line of raw.split('\n')) {
    // 嵌套语句会被 Blockly 的 statementToCode 缩进，标记行前面可能有空格。
    const endMatch = /^\s*# pyoh-block-end:([^\s]+)\s*$/.exec(line);
    if (endMatch) {
      const index = stack.lastIndexOf(endMatch[1]);
      if (index !== -1) stack.splice(index, 1);
      continue;
    }
    const markerMatch = /^\s*# pyoh-block:(.*)$/.exec(line);
    if (markerMatch) {
      const rest = markerMatch[1];
      const space = rest.indexOf(' ');
      const id = space === -1 ? rest.trim() : rest.slice(0, space).trim();
      const type = space === -1 ? '' : rest.slice(space + 1).trim();
      if (id) {
        if (!spans.has(id)) spans.set(id, { blockType: type, start: outLines.length + 1, end: 0 });
        stack.push(id);
      }
      continue;
    }
    outLines.push(line);
    if (line.trim() !== '') {
      for (const id of stack) {
        const span = spans.get(id);
        if (span) span.end = outLines.length;
      }
    }
  }

  const ranges: CodeRange[] = [];
  for (const [blockId, span] of spans) {
    const endLine = span.end === 0 ? span.start : span.end;
    if (endLine < span.start) continue;
    ranges.push({
      blockId,
      blockType: span.blockType,
      startLine: span.start + lineOffset,
      endLine: endLine + lineOffset,
    });
  }
  const byBlock: Record<string, CodeRange> = {};
  for (const range of ranges) byBlock[range.blockId] = range;

  return { code: outLines.join('\n'), ranges, byBlock };
}

/** 统计行数（1-based 行号偏移用）。 */
export function countLines(text: string): number {
  if (!text) return 0;
  return text.split('\n').length;
}

/** 给定行号，返回覆盖它的最内层积木区间（同起点取较短者）。 */
export function rangeAtLine(map: CodeMap, line: number): CodeRange | undefined {
  let best: CodeRange | undefined;
  for (const range of map.ranges) {
    if (line < range.startLine || line > range.endLine) continue;
    if (!best) {
      best = range;
      continue;
    }
    const spanBest = best.endLine - best.startLine;
    const spanNew = range.endLine - range.startLine;
    if (spanNew <= spanBest) best = range;
  }
  return best;
}

/**
 * 包装生成器的语句处理器：在返回字符串（语句）前插入标记行。
 * 表达式处理器（返回 [code, order]）不处理。
 */
export function wrapHandlersWithMarkers(
  handlers: Record<string, ((block: Blockly.Block, ...rest: unknown[]) => unknown) | undefined>,
): void {
  for (const type of Object.keys(handlers)) {
    const original = handlers[type];
    if (typeof original !== 'function') continue;
    (handlers as Record<string, unknown>)[type] = (block: Blockly.Block, ...rest: unknown[]) => {
      const result = original(block, ...rest);
      if (typeof result === 'string' && result.trim().length > 0) {
        return `${markerFor(block)}\n${result}${endMarkerFor(block)}\n`;
      }
      return result;
    };
  }
}
