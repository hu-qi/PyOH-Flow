/**
 * Issue #16：积木 ↔ 代码双向定位（codeMap 映射层 + 生成器集成）。
 */
import { describe, expect, it } from 'vitest';
import * as Blockly from 'blockly/core';
import 'blockly/blocks';
import {
  END_MARKER_PREFIX,
  MARKER_PREFIX,
  countLines,
  extractCodeMap,
  markerFor,
  rangeAtLine,
  wrapHandlersWithMarkers,
} from '../src/blockly/codeMap';
import { registerHardwareBlocks } from '../src/blockly/blocks';
import { generateCodeWithMap } from '../src/blockly/generator';

const nestedRaw = [
    `${MARKER_PREFIX}outer py_forever`,
    'while True:',
    `${MARKER_PREFIX}inner py_print`,
    '    print(1)',
    `${END_MARKER_PREFIX}inner`,
    '    time.sleep_ms(1)',
    `${END_MARKER_PREFIX}outer`,
  ].join('\n');

describe('extractCodeMap：标记 → 行区间', () => {
  it('剥离标记并记录单块行区间', () => {
    const raw = [`${MARKER_PREFIX}b1 py_print`, 'print(1)', ''].join('\n');
    const map = extractCodeMap(raw);
    expect(map.ranges).toHaveLength(1);
    expect(map.ranges[0]).toMatchObject({ blockId: 'b1', blockType: 'py_print', startLine: 1, endLine: 1 });
    expect(map.code).toBe('print(1)\n');
  });

  it('嵌套标记形成父子区间（父包含子、子更窄）', () => {
    const map = extractCodeMap(nestedRaw);
    const outer = map.byBlock.outer;
    const inner = map.byBlock.inner;
    expect(outer.startLine).toBe(1);
    expect(outer.endLine).toBe(3);
    expect(inner.startLine).toBe(2);
    expect(inner.endLine).toBe(2);
  });

  it('lineOffset 把区间平移到最终源码', () => {
    const raw = [`${MARKER_PREFIX}b1 py_print`, 'print(1)'].join('\n');
    const map = extractCodeMap(raw, 5);
    expect(map.ranges[0].startLine).toBe(6);
    expect(map.ranges[0].endLine).toBe(6);
  });

  it('没有任何标记时返回原样代码与空区间', () => {
    const map = extractCodeMap('print(1)\nprint(2)');
    expect(map.ranges).toEqual([]);
    expect(map.byBlock).toEqual({});
    expect(map.code).toBe('print(1)\nprint(2)');
  });

  it('标记不残留在输出代码中', () => {
    const map = extractCodeMap(`${MARKER_PREFIX}b1 py_print\nprint(1)\nprint(2)`);
    expect(map.code).not.toContain(MARKER_PREFIX);
    expect(map.code).not.toContain('pyoh-block');
  });

  it('markerFor 生成稳定格式', () => {
    expect(markerFor({ id: 'abc', type: 'py_print' })).toBe('# pyoh-block:abc py_print');
  });
});

describe('rangeAtLine：点击代码行定位积木', () => {
  const map = extractCodeMap(nestedRaw);

  it('命中嵌套行时取最内层积木', () => {
    expect(rangeAtLine(map, 2)?.blockId).toBe('inner');
  });

  it('只被父块覆盖的行返回父块', () => {
    expect(rangeAtLine(map, 1)?.blockId).toBe('outer');
    expect(rangeAtLine(map, 3)?.blockId).toBe('outer');
  });

  it('区间外的行返回 undefined', () => {
    expect(rangeAtLine(map, 99)).toBeUndefined();
  });
});

describe('countLines / wrapHandlersWithMarkers', () => {
  it('countLines 处理空串与多行', () => {
    expect(countLines('')).toBe(0);
    expect(countLines('a')).toBe(1);
    expect(countLines('a\nb\nc')).toBe(3);
  });

  it('包装后只给返回字符串（语句）的处理器加标记', () => {
    const handlers: Record<string, (b: { id: string; type: string }, ...rest: unknown[]) => unknown> = {
      stmt: () => 'x = 1\n',
      expr: () => ['1', 0],
      empty: () => '',
    };
    wrapHandlersWithMarkers(handlers as never);
    expect(String(handlers.stmt({ id: 'id1', type: 'stmt' }))).toBe(
      `${MARKER_PREFIX}id1 stmt\nx = 1\n${END_MARKER_PREFIX}id1\n`,
    );
    expect(handlers.expr({ id: 'id2', type: 'expr' })).toEqual(['1', 0]);
    expect(handlers.empty({ id: 'id3', type: 'empty' })).toBe('');
  });
});

describe('generateCodeWithMap：生成器集成', () => {
  function workspaceWithNested(): { ws: Blockly.Workspace; ids: { start: string; forever: string; wait: string; print: string } } {
    registerHardwareBlocks();
    const ws = new Blockly.Workspace();
    const start = ws.newBlock('py_start');
    const forever = ws.newBlock('py_forever');
    const wait = ws.newBlock('py_wait');
    wait.setFieldValue('0.5', 'SECONDS');
    const print = ws.newBlock('py_print');
    // py_print 的 TEXT 是 input_value，留空时生成器回退为 print('')

    start.getInput('DO')?.connection?.connect(forever.previousConnection!);
    forever.getInput('DO')?.connection?.connect(wait.previousConnection!);
    wait.nextConnection?.connect(print.previousConnection!);
    return { ws, ids: { start: start.id, forever: forever.id, wait: wait.id, print: print.id } };
  }

  it('每个语句积木都有行区间，且行内确实是它生成的代码', () => {
    const { ws, ids } = workspaceWithNested();
    try {
      const { code, map } = generateCodeWithMap(ws, 'pico');
      expect(code).not.toContain('pyoh-block');
      const lines = code.split('\n');
      const forever = map.byBlock[ids.forever];
      const wait = map.byBlock[ids.wait];
      const print = map.byBlock[ids.print];
      expect(forever).toBeDefined();
      expect(wait).toBeDefined();
      expect(print).toBeDefined();
      expect(lines[forever.startLine - 1]).toContain('while True:');
      expect(lines[print.startLine - 1]).toContain('print(');
      // 嵌套：forever 覆盖 wait / print
      expect(forever.startLine).toBeLessThanOrEqual(wait.startLine);
      expect(forever.endLine).toBeGreaterThanOrEqual(print.endLine);
    } finally {
      ws.dispose();
    }
  });

  it('文件头（含 import）不参与区间，但行号已含偏移', () => {
    const { ws, ids } = workspaceWithNested();
    try {
      const { code, map } = generateCodeWithMap(ws, 'pico');
      const lines = code.split('\n');
      expect(lines[0]).toContain('PyOH-Flow');
      const start = map.byBlock[ids.start];
      expect(start.startLine).toBeGreaterThan(1);
      expect(lines[start.startLine - 1]).toContain('程序启动');
    } finally {
      ws.dispose();
    }
  });

  it('100 个积木仍能建出对应数量的区间（性能与规模）', () => {
    registerHardwareBlocks();
    const ws = new Blockly.Workspace();
    try {
      const start = ws.newBlock('py_start');
      let previous: Blockly.Block | null = null;
      const ids: string[] = [];
      for (let i = 0; i < 100; i += 1) {
        const print = ws.newBlock('py_print');
        ids.push(print.id);
        if (previous) previous.nextConnection?.connect(print.previousConnection!);
        previous = print;
      }
      if (previous?.previousConnection) {
        start.getInput('DO')?.connection?.connect(previous.previousConnection);
      }
      const started = Date.now();
      const { map } = generateCodeWithMap(ws, 'pico');
      const elapsed = Date.now() - started;
      for (const id of ids) expect(map.byBlock[id]).toBeDefined();
      expect(elapsed).toBeLessThan(1000);
    } finally {
      ws.dispose();
    }
  });

  it('generateCode 仍返回纯源码（兼容旧调用）', () => {
    const { ws } = workspaceWithNested();
    try {
      const { code } = generateCodeWithMap(ws, 'pico');
      expect(typeof code).toBe('string');
      expect(code).toContain('while True:');
    } finally {
      ws.dispose();
    }
  });
});
