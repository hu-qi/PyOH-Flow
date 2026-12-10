/**
 * Issue #11：设备 firmware profile 测试。
 */
import { describe, expect, it } from 'vitest';
import * as Blockly from 'blockly/core';
import 'blockly/blocks';
import {
  FIRMWARE_PROFILES,
  filterToolboxForBoard,
  getFirmwareProfile,
  isBlockAvailable,
  usesMicroPython,
} from '../src/core/firmwareProfile';
import { toolbox, xiaohongToolbox } from '../src/blockly/toolbox';
import { registerHardwareBlocks } from '../src/blockly/blocks';
import { CodeGuardError } from '../src/core/codeGuard';
import { generateCode } from '../src/blockly/generator';

describe('firmware profile 数据', () => {
  it('覆盖 generic / esp32 / pico / xiaohong-ws63', () => {
    expect(Object.keys(FIRMWARE_PROFILES).sort()).toEqual(['esp32', 'generic', 'pico', 'xiaohong-ws63']);
  });

  it('MicroPython 板型声明 machine API 与版本口径', () => {
    for (const board of ['pico', 'esp32', 'generic'] as const) {
      const profile = getFirmwareProfile(board);
      expect(profile.runtime).toBe('micropython');
      expect(profile.apis.length).toBeGreaterThan(0);
      expect(profile.version.length).toBeGreaterThan(0);
      expect(usesMicroPython(board)).toBe(true);
    }
  });

  it('WS63 的运行时是 C SDK，不声明 MicroPython API', () => {
    const profile = getFirmwareProfile('xiaohong-ws63');
    expect(profile.runtime).toBe('c-sdk');
    expect(profile.apis).toHaveLength(0);
    expect(usesMicroPython('xiaohong-ws63')).toBe(false);
    expect(profile.knownLimits.some((l) => l.includes('引脚映射待'))).toBe(true);
  });

  it('ESP32 profile 记录 ADC2 与 WiFi 互斥这一已知限制', () => {
    expect(getFirmwareProfile('esp32').knownLimits.some((l) => l.includes('ADC2') && l.includes('WiFi'))).toBe(true);
  });

  it('WS63 禁用全部 MicroPython 硬件积木，MicroPython 板型不禁用', () => {
    for (const type of ['py_gpio_write', 'py_adc_read', 'py_pwm_set', 'py_i2c_scan', 'py_uart_write']) {
      expect(isBlockAvailable('xiaohong-ws63', type)).toBe(false);
      expect(isBlockAvailable('pico', type)).toBe(true);
      expect(isBlockAvailable('esp32', type)).toBe(true);
    }
    // 非硬件积木（事件/运算）在 WS63 下仍可用
    expect(isBlockAvailable('xiaohong-ws63', 'py_start')).toBe(true);
    expect(isBlockAvailable('xiaohong-ws63', 'controls_if')).toBe(true);
  });
});

describe('filterToolboxForBoard', () => {
  it('MicroPython 板型原样返回（不复制、不裁剪）', () => {
    expect(filterToolboxForBoard(toolbox, 'pico')).toBe(toolbox);
  });

  it('WS63 工具箱隐藏 MicroPython 硬件积木并丢弃变空分类', () => {
    const filtered = filterToolboxForBoard(toolbox, 'xiaohong-ws63') as {
      contents: { name?: string; contents?: { type?: string }[] }[];
    };
    const types = filtered.contents.flatMap((c) => (c.contents ?? []).map((b) => b.type));
    for (const blocked of ['py_gpio_write', 'py_adc_read', 'py_pwm_set', 'py_i2c_scan', 'py_uart_write']) {
      expect(types).not.toContain(blocked);
    }
    expect(types).toContain('py_start');
    // 原本只有硬件积木的分类（如 GPIO/I2C）应整类消失
    expect(filtered.contents.some((c) => c.name === 'GPIO')).toBe(false);
  });

  it('不修改入参工具箱', () => {
    const before = JSON.stringify(toolbox);
    filterToolboxForBoard(toolbox, 'xiaohong-ws63');
    expect(JSON.stringify(toolbox)).toBe(before);
  });

  it('WS63 专用工具箱本身不含 MicroPython 硬件积木', () => {
    const filtered = filterToolboxForBoard(xiaohongToolbox, 'xiaohong-ws63') as {
      contents: { contents?: { type?: string }[] }[];
    };
    const types = filtered.contents.flatMap((c) => (c.contents ?? []).map((b) => b.type));
    expect(types.some((t) => t && t.startsWith('py_gpio'))).toBe(false);
  });
});

describe('generateCode：按 profile 拦截不可用积木', () => {
  function workspaceWith(blockType: string, fields: Record<string, string> = {}): Blockly.Workspace {
    registerHardwareBlocks();
    const ws = new Blockly.Workspace();
    const start = ws.newBlock('py_start');
    const block = ws.newBlock(blockType);
    for (const [k, v] of Object.entries(fields)) block.setFieldValue(v, k);
    start.getInput('DO')?.connection?.connect(block.previousConnection!);
    return ws;
  }

  it('WS63 下使用 MicroPython 硬件积木会抛 CodeGuardError 并指出固件', () => {
    const ws = workspaceWith('py_led_write', { PIN: '3', STATE: '1' });
    try {
      expect(() => generateCode(ws, 'xiaohong-ws63')).toThrow(CodeGuardError);
      try {
        generateCode(ws, 'xiaohong-ws63');
      } catch (error) {
        const err = error as CodeGuardError;
        expect(err.message).toContain('C SDK');
        expect(err.message).toContain('py_led_write');
      }
    } finally {
      ws.dispose();
    }
  });

  it('WS63 下纯事件/运算积木仍可生成（不被误伤）', () => {
    const ws = new Blockly.Workspace();
    registerHardwareBlocks();
    try {
      const start = ws.newBlock('py_start');
      const print = ws.newBlock('py_print');
      start.getInput('DO')?.connection?.connect(print.previousConnection!);
      const code = generateCode(ws, 'xiaohong-ws63');
      expect(code).toContain('print(');
    } finally {
      ws.dispose();
    }
  });

  it('Pico 下同样的硬件积木正常生成', () => {
    const ws = workspaceWith('py_led_write', { PIN: '15', STATE: '1' });
    try {
      expect(generateCode(ws, 'pico')).toContain('Pin(15, Pin.OUT)');
    } finally {
      ws.dispose();
    }
  });
});
