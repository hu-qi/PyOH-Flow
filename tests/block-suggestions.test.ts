/**
 * Issue #17：安全 AI 积木建议测试（本地规则 + AI 建议消毒 + 一键插入）。
 */
import { describe, expect, it } from 'vitest';
import * as Blockly from 'blockly/core';
import 'blockly/blocks';
import {
  isPinLegalForBoard,
  sanitizeAiSuggestions,
  suggestNextBlocks,
  suggestibleBlockTypes,
  type WorkspaceContext,
} from '../src/core/blockSuggestions';
import { registerHardwareBlocks } from '../src/blockly/blocks';
import { insertSuggestedBlock } from '../src/blockly/insertBlock';

function context(overrides: Partial<WorkspaceContext> = {}): WorkspaceContext {
  return {
    board: 'pico',
    blockTypes: [],
    pinUses: [],
    hasStartBlock: false,
    statementCount: 0,
    ...overrides,
  };
}

describe('suggestNextBlocks：本地规则', () => {
  it('空项目建议先放「当程序启动」，再打印验证链路', () => {
    const suggestions = suggestNextBlocks(context());
    const types = suggestions.map((s) => s.blockType);
    expect(types).toContain('py_start');
    expect(types).toContain('py_print');
    expect(suggestions.every((s) => s.source === 'rule')).toBe(true);
  });

  it('读取 GPIO 但没初始化时建议补 setup', () => {
    const suggestions = suggestNextBlocks(
      context({ hasStartBlock: true, statementCount: 2, blockTypes: ['py_start', 'py_gpio_read'] }),
    );
    const setup = suggestions.find((s) => s.blockType === 'py_gpio_setup');
    expect(setup).toBeDefined();
    expect(setup?.reason).toContain('初始化');
  });

  it('已经有 setup 时不再重复建议', () => {
    const suggestions = suggestNextBlocks(
      context({ hasStartBlock: true, statementCount: 3, blockTypes: ['py_start', 'py_gpio_read', 'py_gpio_setup'] }),
    );
    expect(suggestions.some((s) => s.blockType === 'py_gpio_setup')).toBe(false);
  });

  it('读取 ADC / 控制 LED 各自建议对应初始化', () => {
    const adc = suggestNextBlocks(context({ hasStartBlock: true, statementCount: 1, blockTypes: ['py_adc_read'] }));
    expect(adc.some((s) => s.blockType === 'py_adc_setup')).toBe(true);
    const led = suggestNextBlocks(context({ hasStartBlock: true, statementCount: 1, blockTypes: ['py_led_write'] }));
    expect(led.some((s) => s.blockType === 'py_led_setup')).toBe(true);
  });

  it('死循环里没有等待时建议加 py_wait', () => {
    const suggestions = suggestNextBlocks(
      context({ hasStartBlock: true, statementCount: 2, blockTypes: ['py_start', 'py_forever'] }),
    );
    const wait = suggestions.find((s) => s.blockType === 'py_wait');
    expect(wait?.reason).toContain('忙等');
  });

  it('WS63（C SDK）不产生 MicroPython 积木建议', () => {
    expect(suggestNextBlocks(context({ board: 'xiaohong-ws63' }))).toEqual([]);
  });

  it('建议不重复', () => {
    const suggestions = suggestNextBlocks(context({ statementCount: 0, blockTypes: ['py_gpio_read', 'py_led_write'] }));
    const types = suggestions.map((s) => s.blockType);
    expect(new Set(types).size).toBe(types.length);
  });
});

describe('sanitizeAiSuggestions：AI 建议消毒', () => {
  it('合法建议通过', () => {
    const { accepted, rejected } = sanitizeAiSuggestions(
      { suggestions: [{ type: 'py_gpio_setup', reason: '先初始化引脚', fields: { PIN: '5' } }] },
      context({ hasStartBlock: true }),
      { knownTypes: ['py_gpio_setup'] },
    );
    expect(rejected).toHaveLength(0);
    expect(accepted[0]).toMatchObject({ blockType: 'py_gpio_setup', source: 'ai', fields: { PIN: '5' } });
  });

  it('未知积木类型被拒绝', () => {
    const { accepted, rejected } = sanitizeAiSuggestions(
      [{ type: 'py_hack', reason: 'x' }],
      context(),
      { knownTypes: ['py_print'] },
    );
    expect(accepted).toHaveLength(0);
    expect(rejected[0].reason).toContain('已知积木');
  });

  it('固件不支持的积木被拒绝（WS63 下的 MicroPython 硬件块）', () => {
    const { accepted, rejected } = sanitizeAiSuggestions(
      [{ type: 'py_led_write', reason: '点亮 LED' }],
      context({ board: 'xiaohong-ws63' }),
    );
    expect(accepted).toHaveLength(0);
    expect(rejected[0].reason).toContain('不支持');
  });

  it('非法引脚被拒绝（ESP32 的保留引脚）', () => {
    const { accepted, rejected } = sanitizeAiSuggestions(
      [{ type: 'py_gpio_setup', reason: 'x', fields: { PIN: '9' } }],
      context({ board: 'esp32' }),
    );
    expect(accepted).toHaveLength(0);
    expect(rejected[0].reason).toContain('引脚不合法');
  });

  it('越界引脚被拒绝（Pico 只有 0-29）', () => {
    const { rejected } = sanitizeAiSuggestions(
      [{ type: 'py_gpio_setup', fields: { PIN: '99' } }],
      context({ board: 'pico' }),
    );
    expect(rejected[0].reason).toContain('引脚不合法');
  });

  it('重复建议被合并，缺 type 被拒绝', () => {
    const { accepted, rejected } = sanitizeAiSuggestions(
      [{ type: 'py_print', reason: 'a' }, { type: 'py_print', reason: 'b' }, { reason: 'c' }],
      context(),
    );
    expect(accepted).toHaveLength(1);
    expect(rejected.some((r) => r.reason.includes('重复'))).toBe(true);
    expect(rejected.some((r) => r.reason.includes('type'))).toBe(true);
  });

  it('容忍字符串数组/单对象等宽松输入', () => {
    expect(sanitizeAiSuggestions({ type: 'py_print' }, context()).accepted).toHaveLength(1);
    expect(sanitizeAiSuggestions(null, context()).accepted).toHaveLength(0);
  });

  it('非字符串/数字字段被忽略', () => {
    const { accepted } = sanitizeAiSuggestions(
      [{ type: 'py_print', fields: { TEXT: { evil: true }, PIN: 3 } }],
      context(),
    );
    expect(accepted[0].fields).toEqual({ PIN: '3' });
  });
});

describe('suggestibleBlockTypes / isPinLegalForBoard', () => {
  it('WS63 下不包含任何 MicroPython 硬件块', () => {
    const types = suggestibleBlockTypes('xiaohong-ws63');
    expect(types).not.toContain('py_gpio_write');
    expect(types).toContain('py_start');
  });

  it('Pico 下包含硬件块，并可附加自定义类型', () => {
    const types = suggestibleBlockTypes('pico', ['ext_led_blink']);
    expect(types).toContain('py_gpio_write');
    expect(types).toContain('ext_led_blink');
  });

  it('引脚合法性按板型判断', () => {
    expect(isPinLegalForBoard('pico', 15)).toBe(true);
    expect(isPinLegalForBoard('pico', 99)).toBe(false);
    expect(isPinLegalForBoard('esp32', 9)).toBe(false);
  });
});

describe('insertSuggestedBlock：一键插入', () => {
  it('插入到「当程序启动」链尾并预填字段', () => {
    registerHardwareBlocks();
    const ws = new Blockly.Workspace();
    try {
      const start = ws.newBlock('py_start');
      const inserted = insertSuggestedBlock(ws, 'py_print', { fields: { TEXT: 'x' } });
      expect(inserted).not.toBeNull();
      // py_start 用语句输入 DO 承载链条（没有 nextConnection）
      expect(start.getInputTargetBlock('DO')?.type).toBe('py_print');
    } finally {
      ws.dispose();
    }
  });

  it('afterBlockId 指定时挂在指定块之后', () => {
    registerHardwareBlocks();
    const ws = new Blockly.Workspace();
    try {
      const start = ws.newBlock('py_start');
      const wait = ws.newBlock('py_wait');
      start.getInput('DO')?.connection?.connect(wait.previousConnection!);
      insertSuggestedBlock(ws, 'py_print', { afterBlockId: wait.id });
      expect(start.getInputTargetBlock('DO')?.type).toBe('py_wait');
      expect(wait.getNextBlock()?.type).toBe('py_print');
    } finally {
      ws.dispose();
    }
  });

  it('没有入口块时独立放置（不抛错）', () => {
    registerHardwareBlocks();
    const ws = new Blockly.Workspace();
    try {
      const block = insertSuggestedBlock(ws, 'py_print');
      expect(block).not.toBeNull();
      expect(ws.getTopBlocks(false)).toHaveLength(1);
    } finally {
      ws.dispose();
    }
  });

  it('不存在的字段被忽略而不是抛错', () => {
    registerHardwareBlocks();
    const ws = new Blockly.Workspace();
    try {
      const block = insertSuggestedBlock(ws, 'py_print', { fields: { NOT_A_FIELD: '1', TEXT: 'ok' } });
      expect(block).not.toBeNull();
    } finally {
      ws.dispose();
    }
  });
});
