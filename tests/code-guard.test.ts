/**
 * Issue #14：代码静态校验测试（资源冲突 + API 合法性 + 生成链路集成）。
 */
import { describe, expect, it } from 'vitest';
import * as Blockly from 'blockly/core';
import 'blockly/blocks';
import { CodeGuardError, checkApiUsage, collectEditorHints, detectPinConflicts } from '../src/core/codeGuard';
import { collectPinUses } from '../src/blockly/pinUsage';
import { registerHardwareBlocks } from '../src/blockly/blocks';
import { generateCode } from '../src/blockly/generator';
import type { PinUse } from '../src/core/boardManifest';

function use(pin: number, fn: PinUse['fn'], blockId = `blk-${pin}-${fn}`): PinUse {
  return { pin, fn, blockId, blockType: `py_${fn}`, field: 'PIN' };
}

describe('detectPinConflicts：资源冲突', () => {
  it('同一引脚 ADC 采样 + PWM 输出判为互斥冲突', () => {
    const conflicts = detectPinConflicts([use(5, 'adc'), use(5, 'pwm')]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].pin).toBe(5);
    expect(conflicts[0].roles.sort()).toEqual(['adc', 'pwm']);
    expect(conflicts[0].message).toContain('互斥');
    expect(conflicts[0].blocks).toHaveLength(2);
  });

  it('I2C 总线引脚与 GPIO 输出冲突', () => {
    const conflicts = detectPinConflicts([use(4, 'i2c'), use(4, 'gpio')]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].message).toContain('i2c + gpio');
  });

  it('gpio 与 pwm 同引脚视为可叠加（不报冲突）', () => {
    expect(detectPinConflicts([use(9, 'gpio'), use(9, 'pwm')])).toHaveLength(0);
  });

  it('同功能重复使用不报冲突', () => {
    expect(detectPinConflicts([use(1, 'gpio'), use(1, 'gpio'), use(1, 'gpio')])).toHaveLength(0);
  });

  it('不同引脚互不影响', () => {
    expect(detectPinConflicts([use(1, 'adc'), use(2, 'pwm'), use(3, 'uart')])).toHaveLength(0);
  });

  it('uart 与 i2c 同属总线组，不报冲突', () => {
    expect(detectPinConflicts([use(6, 'uart'), use(6, 'i2c')])).toHaveLength(0);
  });

  it('冲突信息包含涉及的积木 id', () => {
    const conflicts = detectPinConflicts([use(7, 'adc', 'A1'), use(7, 'uart', 'B2')]);
    expect(conflicts[0].blocks.map((b) => b.blockId).sort()).toEqual(['A1', 'B2']);
  });
});

describe('checkApiUsage：API 合法性', () => {
  const good = 'from machine import Pin\n\nx = Pin(1, Pin.OUT)\n';

  it('导入与使用一致时无问题', () => {
    expect(checkApiUsage(good)).toHaveLength(0);
  });

  it('使用了未导入的 API 报 missing_import', () => {
    const code = 'from machine import Pin\n\np = PWM(Pin(2))\n';
    const issues = checkApiUsage(code);
    expect(issues.map((i) => `${i.kind}:${i.api}`)).toContain('missing_import:PWM');
    // Pin 已导入且被使用 → 不应误报
    expect(issues.some((i) => i.api === 'Pin')).toBe(false);
  });

  it('导入但未使用报 unused_import', () => {
    const code = 'from machine import Pin, UART\n\nx = Pin(1)\n';
    const issues = checkApiUsage(code);
    expect(issues.map((i) => `${i.kind}:${i.api}`)).toContain('unused_import:UART');
  });

  it('machine.xxx() 属性写法报 unknown_api', () => {
    const code = 'from machine import Pin\n\nx = machine.Pin(1)\n';
    const issues = checkApiUsage(code);
    expect(issues.map((i) => i.kind)).toContain('unknown_api');
  });

  it('完全没有 machine 导入时，用到的 API 全部报 missing_import', () => {
    const issues = checkApiUsage('x = Pin(1)\n');
    expect(issues.map((i) => i.api)).toEqual(['Pin']);
    expect(issues[0].kind).toBe('missing_import');
  });

  it('空代码不产生问题', () => {
    expect(checkApiUsage('')).toHaveLength(0);
  });
});

describe('generateCode 集成：静态校验接入生成流程', () => {
  function workspace(blockType: string, fields: Record<string, string>): Blockly.Workspace {
    registerHardwareBlocks();
    const ws = new Blockly.Workspace();
    const start = ws.newBlock('py_start');
    const block = ws.newBlock(blockType);
    for (const [k, v] of Object.entries(fields)) block.setFieldValue(v, k);
    start.getInput('DO')?.connection?.connect(block.previousConnection!);
    return ws;
  }

  it('正常程序通过全部校验并生成源码', () => {
    const ws = workspace('py_led_write', { PIN: '15', STATE: '1' });
    try {
      const code = generateCode(ws, 'pico');
      expect(code).toContain('from machine import Pin');
      expect(code).toContain('Pin(15, Pin.OUT)');
    } finally {
      ws.dispose();
    }
  });

  it('ADC + PWM 抢同一引脚时生成前抛 CodeGuardError', () => {
    const ws = new Blockly.Workspace();
    registerHardwareBlocks();
    try {
      const start = ws.newBlock('py_start');
      // Pico 的合法 ADC 引脚是 26/27/28；这里用 26 让「manifest 校验」通过，
      // 从而验证第二道「资源冲突」检查确实生效。
      const adc = ws.newBlock('py_adc_setup');
      adc.setFieldValue('26', 'PIN');
      const pwm = ws.newBlock('py_pwm_set');
      pwm.setFieldValue('26', 'PIN');
      start.getInput('DO')?.connection?.connect(adc.previousConnection!);
      adc.nextConnection?.connect(pwm.previousConnection!);

      expect(() => generateCode(ws, 'pico')).toThrow(CodeGuardError);
      try {
        generateCode(ws, 'pico');
      } catch (error) {
        const err = error as CodeGuardError;
        expect(err.message).toContain('引脚 26 被同时用作');
        expect(err.message).toContain('积木');
      }
    } finally {
      ws.dispose();
    }
  });

  it('collectPinUses 与冲突检测串联：同一引脚两角色被识别', () => {
    const ws = new Blockly.Workspace();
    registerHardwareBlocks();
    try {
      const start = ws.newBlock('py_start');
      const i2c = ws.newBlock('py_i2c_scan');
      i2c.setFieldValue('4', 'SCL');
      i2c.setFieldValue('5', 'SDA');
      start.getInput('DO')?.connection?.connect(i2c.previousConnection!);
      const uses = collectPinUses(ws);
      expect(detectPinConflicts(uses)).toHaveLength(0);
    } finally {
      ws.dispose();
    }
  });
});

describe('collectEditorHints：拖拽后的实时提示（Issue #13）', () => {
  it('没有引脚使用时没有任何提示', () => {
    expect(collectEditorHints('pico', [])).toEqual([]);
  });

  it('合法引脚不产生提示', () => {
    expect(collectEditorHints('pico', [use(15, 'pwm')])).toEqual([]);
  });

  it('非法引脚产生 error 级提示', () => {
    const hints = collectEditorHints('esp32', [use(9, 'gpio')]);
    expect(hints).toHaveLength(1);
    expect(hints[0].level).toBe('error');
    expect(hints[0].message).toContain('保留');
  });

  it('同一引脚互斥角色产生 error 级冲突提示', () => {
    const hints = collectEditorHints('pico', [use(26, 'adc'), use(26, 'pwm')]);
    expect(hints.some((h) => h.level === 'error' && h.message.includes('互斥'))).toBe(true);
  });

  it('未核实板型（WS63）只产生 warning 级提示', () => {
    const hints = collectEditorHints('xiaohong-ws63', [use(3, 'gpio')]);
    expect(hints).toHaveLength(1);
    expect(hints[0].level).toBe('warning');
    expect(hints[0].message).toContain('尚未实测确认');
  });

  it('error 提示排在 warning 之前', () => {
    // WS63 越界引脚（error）+ 未核实告警（warning）
    const hints = collectEditorHints('xiaohong-ws63', [use(40, 'gpio')]);
    expect(hints[0].level).toBe('error');
    expect(hints[hints.length - 1].level).toBe('warning');
  });
});
