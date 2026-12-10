/**
 * Issue #5：板卡 manifest 与引脚约束测试。
 *
 * 覆盖：三块板型的 manifest 完整性、引脚范围/保留/仅输入/ADC 通道规则、
 * 未核实板型只告警不阻断、错误信息含积木定位，以及 generateCode 的集成拦截。
 */
import { describe, expect, it } from 'vitest';
import * as Blockly from 'blockly/core';
import 'blockly/blocks';
import {
  BOARD_MANIFESTS,
  BoardConstraintError,
  getBoardManifest,
  validatePinUsage,
  type PinUse,
} from '../src/core/boardManifest';
import { collectPinUses } from '../src/blockly/pinUsage';
import { registerHardwareBlocks } from '../src/blockly/blocks';
import { generateCode } from '../src/blockly/generator';

function use(pin: number, fn: PinUse['fn'], overrides: Partial<PinUse> = {}): PinUse {
  return { pin, fn, blockId: 'blk1', blockType: 'py_gpio_write', field: 'PIN', ...overrides };
}

describe('board manifest 数据完整性', () => {
  it('覆盖 generic / esp32 / pico / xiaohong-ws63 四种板型', () => {
    for (const board of ['generic', 'esp32', 'pico', 'xiaohong-ws63'] as const) {
      const manifest = getBoardManifest(board);
      expect(manifest.board).toBe(board);
      expect(manifest.pins.length).toBeGreaterThan(0);
      expect(manifest.maxCurrentMa).toBeGreaterThan(0);
    }
  });

  it('公开手册可查的板型标记为已核实，WS63 明确标记未核实', () => {
    expect(getBoardManifest('pico').pinoutVerified).toBe(true);
    expect(getBoardManifest('esp32').pinoutVerified).toBe(true);
    expect(getBoardManifest('xiaohong-ws63').pinoutVerified).toBe(false);
    expect(Object.keys(BOARD_MANIFESTS)).toHaveLength(4);
  });

  it('Pico 只有 26/27/28 具备 ADC，ESP32 的 6-11 为保留、34-39 仅输入', () => {
    const pico = getBoardManifest('pico');
    const adcPins = pico.pins.filter((p) => p.functions.includes('adc')).map((p) => p.pin);
    expect(adcPins).toEqual([26, 27, 28]);

    const esp32 = getBoardManifest('esp32');
    for (let pin = 6; pin <= 11; pin += 1) {
      expect(esp32.pins.find((p) => p.pin === pin)?.reserved).toBe(true);
    }
    for (let pin = 34; pin <= 39; pin += 1) {
      const spec = esp32.pins.find((p) => p.pin === pin);
      expect(spec?.inputOnly).toBe(true);
      expect(spec?.functions).not.toContain('pwm');
    }
  });
});

describe('validatePinUsage：已核实板型的硬约束', () => {
  it('Pico 上 ADC 通道外使用 ADC 报 unsupported_function 并指出支持的通道', () => {
    const { errors } = validatePinUsage('pico', [use(25, 'adc')]);
    expect(errors).toHaveLength(1);
    expect(errors[0].code).toBe('unsupported_function');
    expect(errors[0].message).toContain('不支持 ADC');
    expect(errors[0].message).toContain('ADC');
    expect(validatePinUsage('pico', [use(26, 'adc')]).errors).toHaveLength(0);
  });

  it('Pico 上 PWM 在 GPIO0-29 全部允许', () => {
    expect(validatePinUsage('pico', [use(0, 'pwm'), use(15, 'pwm'), use(29, 'pwm')]).errors).toHaveLength(0);
  });

  it('ESP32 上使用保留引脚（6-11）报 reserved_pin', () => {
    const { errors } = validatePinUsage('esp32', [use(9, 'gpio')]);
    expect(errors).toHaveLength(1);
    expect(errors[0].code).toBe('reserved_pin');
    expect(errors[0].message).toContain('保留');
  });

  it('ESP32 上 34-39 不能 PWM，但可以输入与 ADC', () => {
    const pwm = validatePinUsage('esp32', [use(34, 'pwm')]).errors;
    expect(pwm).toHaveLength(1);
    expect(pwm[0].message).toContain('仅能输入');
    expect(validatePinUsage('esp32', [use(34, 'gpio'), use(34, 'adc')]).errors).toHaveLength(0);
  });

  it('ESP32 上 ADC 只能落在 25-27 与 32-39', () => {
    expect(validatePinUsage('esp32', [use(20, 'adc')]).errors).toHaveLength(1);
    expect(validatePinUsage('esp32', [use(25, 'adc'), use(33, 'adc'), use(39, 'adc')]).errors).toHaveLength(0);
  });

  it('超出引脚范围报 unknown_pin（任何板型都阻断）', () => {
    const { errors } = validatePinUsage('pico', [use(99, 'gpio')]);
    expect(errors).toHaveLength(1);
    expect(errors[0].code).toBe('unknown_pin');
    expect(errors[0].message).toContain('不在');
  });

  it('非法引脚值（NaN）报 invalid_pin_value', () => {
    const { errors } = validatePinUsage('pico', [use(Number.NaN, 'gpio')]);
    expect(errors).toHaveLength(1);
    expect(errors[0].code).toBe('invalid_pin_value');
  });

  it('多个问题一次列出，且每条都带积木定位', () => {
    const { errors } = validatePinUsage('esp32', [
      use(9, 'gpio', { blockId: 'a', blockType: 'py_led_write', field: 'PIN' }),
      use(34, 'pwm', { blockId: 'b', blockType: 'py_pwm_set', field: 'PIN' }),
    ]);
    expect(errors).toHaveLength(2);
    expect(errors.map((e) => e.blockId).sort()).toEqual(['a', 'b']);
    expect(errors.map((e) => e.blockType).sort()).toEqual(['py_led_write', 'py_pwm_set']);
  });
});

describe('validatePinUsage：未核实板型只告警', () => {
  it('WS63 的范围内引脚不产生阻断错误', () => {
    const result = validatePinUsage('xiaohong-ws63', [use(0, 'gpio'), use(31, 'uart')]);
    expect(result.errors).toHaveLength(0);
  });

  it('WS63 对任何引脚使用都附一条 unverified_pinout 告警', () => {
    const { warnings } = validatePinUsage('xiaohong-ws63', [use(3, 'gpio')]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].code).toBe('unverified_pinout');
    expect(warnings[0].message).toContain('尚未实测确认');
  });

  it('WS63 的越界引脚仍然是阻断错误', () => {
    const { errors } = validatePinUsage('xiaohong-ws63', [use(40, 'gpio')]);
    expect(errors).toHaveLength(1);
    expect(errors[0].code).toBe('unknown_pin');
  });
});

describe('BoardConstraintError 文案', () => {
  it('错误信息包含板型、积木类型、积木 id 与字段', () => {
    const { errors } = validatePinUsage('esp32', [use(9, 'gpio', { blockId: 'abc123', blockType: 'py_led_write', field: 'PIN' })]);
    const err = new BoardConstraintError('esp32', errors);
    expect(err.name).toBe('BoardConstraintError');
    expect(err.message).toContain('ESP32 DevKit');
    expect(err.message).toContain('py_led_write#abc123');
    expect(err.message).toContain('字段 PIN');
    expect(err.errors).toHaveLength(1);
  });
});

describe('collectPinUses + generateCode 集成', () => {
  function workspaceWith(blockType: string, fields: Record<string, string>): Blockly.Workspace {
    registerHardwareBlocks();
    const ws = new Blockly.Workspace();
    const start = ws.newBlock('py_start');
    const block = ws.newBlock(blockType);
    for (const [k, v] of Object.entries(fields)) block.setFieldValue(v, k);
    start.getInput('DO')?.connection?.connect(block.previousConnection!);
    return ws;
  }

  it('collectPinUses 能抓到 I2C 的 SCL/SDA 两个字段', () => {
    const ws = workspaceWith('py_i2c_scan', { SCL: '5', SDA: '4' });
    try {
      const uses = collectPinUses(ws);
      expect(uses.map((u) => `${u.fn}:${u.field}:${u.pin}`)).toEqual(['i2c:SCL:5', 'i2c:SDA:4']);
      expect(uses.every((u) => u.blockId.length > 0)).toBe(true);
    } finally {
      ws.dispose();
    }
  });

  it('合法引脚在 Pico 上能正常生成代码', () => {
    const ws = workspaceWith('py_led_write', { PIN: '15', STATE: '1' });
    try {
      const code = generateCode(ws, 'pico');
      expect(code).toContain('Pin(15, Pin.OUT).value(1)');
      expect(code).toContain('# Board profile: pico');
    } finally {
      ws.dispose();
    }
  });

  it('非法引脚（ESP32 保留引脚）在生成前抛出 BoardConstraintError', () => {
    const ws = workspaceWith('py_led_write', { PIN: '9', STATE: '1' });
    try {
      expect(() => generateCode(ws, 'esp32')).toThrow(BoardConstraintError);
      try {
        generateCode(ws, 'esp32');
      } catch (error) {
        const err = error as BoardConstraintError;
        expect(err.message).toContain('py_led_write#');
        expect(err.message).toContain('保留');
      }
    } finally {
      ws.dispose();
    }
  });

  it('未核实引脚映射的板型（generic）生成结果顶部带提示注释', () => {
    // Issue #11 之后 WS63 不再产出 MicroPython 硬件代码（固件 profile 直接拦截），
    // 因此「未核实引脚」告警改由 generic 板型验证。
    const ws = workspaceWith('py_led_write', { PIN: '3', STATE: '1' });
    try {
      const code = generateCode(ws, 'generic');
      expect(code).toContain('# ⚠ 引脚提示（未阻断生成）');
      expect(code).toContain('尚未实测确认');
    } finally {
      ws.dispose();
    }
  });

  it('WS63 下 MicroPython 硬件积木由固件 profile 拦截（Issue #11）', () => {
    const ws = workspaceWith('py_led_write', { PIN: '3', STATE: '1' });
    try {
      expect(() => generateCode(ws, 'xiaohong-ws63')).toThrow(/C SDK/);
    } finally {
      ws.dispose();
    }
  });
});
