/**
 * Issue #15：自定义拓展积木（Schema 校验 + 注册 + 生成）测试。
 */
import { describe, expect, it, beforeEach } from 'vitest';
import * as Blockly from 'blockly/core';
import 'blockly/blocks';
import {
  builtinBlockTypes,
  pythonStringLiteral,
  renderTemplate,
  validateCustomBlock,
  validateCustomBlocks,
} from '../src/core/customBlockSchema';
import {
  customToolboxCategory,
  isCustomBlockRegistered,
  registerCustomBlocks,
  registeredCustomBlocks,
  resetCustomBlocks,
} from '../src/blockly/customBlocks';
import { registerHardwareBlocks } from '../src/blockly/blocks';
import { generateCode } from '../src/blockly/generator';

const VALID: {
  type: string;
  label: string;
  category: string;
  colour: string;
  inputs: { name: string; kind: 'field_number'; default: number; min?: number; max?: number; precision?: number }[];
  template: string;
} = {
  type: 'ext_led_blink',
  label: '闪烁 LED 引脚 %1 持续 %2 秒',
  category: '小鸿拓展',
  colour: '#7c8cf8',
  inputs: [
    { name: 'PIN', kind: 'field_number', default: 3, min: 0, max: 40 },
    { name: 'SECONDS', kind: 'field_number', default: 1, precision: 0.1 },
  ],
  template: 'ext_led_blink({PIN}, {SECONDS})\n',
};

describe('validateCustomBlock：Schema 校验', () => {
  it('合法定义通过并规范化', () => {
    const result = validateCustomBlock(VALID);
    expect(result.ok).toBe(true);
    expect(result.value?.type).toBe('ext_led_blink');
    expect(result.value?.category).toBe('小鸿拓展');
    expect(result.value?.inputs).toHaveLength(2);
  });

  it('非对象直接拒绝', () => {
    expect(validateCustomBlock('nope').ok).toBe(false);
    expect(validateCustomBlock(null).ok).toBe(false);
  });

  it('type 非法 / 与内置冲突 / 与已有自定义冲突都被拒绝', () => {
    expect(validateCustomBlock({ ...VALID, type: 'Bad-Type' }).issues[0].path).toBe('type');
    expect(validateCustomBlock({ ...VALID, type: 'py_print' }).issues[0].message).toContain('内置积木冲突');
    expect(validateCustomBlock(VALID, { existingTypes: ['ext_led_blink'] }).issues[0].message).toContain('已被其它自定义积木占用');
  });

  it('label 为空或过长被拒绝', () => {
    expect(validateCustomBlock({ ...VALID, label: '   ' }).issues[0].path).toBe('label');
    expect(validateCustomBlock({ ...VALID, label: 'x'.repeat(81) }).issues[0].path).toBe('label');
  });

  it('category 不能占用内置分类', () => {
    const result = validateCustomBlock({ ...VALID, category: '控制' });
    expect(result.ok).toBe(false);
    expect(result.issues[0].message).toContain('内置分类冲突');
  });

  it('colour 必须是 #RRGGBB', () => {
    expect(validateCustomBlock({ ...VALID, colour: 'red' }).issues[0].path).toBe('colour');
  });

  it('inputs 数量上限与重复名被拒绝', () => {
    const many = { ...VALID, inputs: Array.from({ length: 9 }, (_, i) => ({ name: `P${i}`, kind: 'field_number' })) };
    expect(validateCustomBlock(many).issues.some((i) => i.path === 'inputs')).toBe(true);

    const dup = { ...VALID, inputs: [{ name: 'PIN', kind: 'field_number' }, { name: 'PIN', kind: 'field_number' }] };
    expect(validateCustomBlock(dup).issues.some((i) => i.message.includes('重复'))).toBe(true);
  });

  it('field_dropdown 必须给 options，default 必须在其中', () => {
    const noOptions = { ...VALID, inputs: [{ name: 'MODE', kind: 'field_dropdown' }] };
    expect(validateCustomBlock(noOptions).issues.some((i) => i.path.includes('options'))).toBe(true);

    const badDefault = {
      ...VALID,
      inputs: [{ name: 'MODE', kind: 'field_dropdown', options: ['A', 'B'], default: 'C' }],
    };
    expect(validateCustomBlock(badDefault).issues.some((i) => i.path.includes('default'))).toBe(true);
  });

  it('模板占位符必须与 inputs 完全对应', () => {
    const unknown = { ...VALID, template: 'f({MISSING})\n' };
    expect(validateCustomBlock(unknown).issues.some((i) => i.message.includes('未声明的占位符'))).toBe(true);

    const unused = { ...VALID, template: 'ext_led_blink({PIN})\n' };
    expect(validateCustomBlock(unused).issues.some((i) => i.message.includes('未在模板中使用'))).toBe(true);
  });

  it('模板禁止 import/exec/eval 等动态执行', () => {
    const dangerous = { ...VALID, template: 'import os\nled({PIN}, {SECONDS})\n' };
    expect(validateCustomBlock(dangerous).issues.some((i) => i.message.includes('不得包含'))).toBe(true);
  });

  it('表达式积木必须声明 output', () => {
    const expr = { ...VALID, statement: false };
    expect(validateCustomBlock(expr).issues.some((i) => i.path === 'output')).toBe(true);
    expect(validateCustomBlock({ ...expr, output: 'Number' }).ok).toBe(true);
  });

  it('内置类型清单包含 GPIO/ADC 等', () => {
    expect(builtinBlockTypes()).toContain('py_gpio_write');
    expect(builtinBlockTypes()).toContain('py_adc_read');
  });
});

describe('pythonStringLiteral / renderTemplate', () => {
  it('转义引号、反斜杠与换行，避免注入', () => {
    expect(pythonStringLiteral("it's")).toBe("'it\\'s'");
    expect(pythonStringLiteral('a\\b')).toBe("'a\\\\b'");
    expect(pythonStringLiteral('a\nb')).toBe("'a\\nb'");
  });

  it('只做占位符替换', () => {
    expect(renderTemplate('f({A}, {B})', { A: '1', B: '2' })).toBe('f(1, 2)');
    expect(renderTemplate('f({A})', { A: { toCode: () => 'x + 1' } })).toBe('f(x + 1)');
    expect(renderTemplate('f({A})', {})).toBe('f()');
  });

  it('批量校验统计 accepted / rejected', () => {
    const { accepted, rejected } = validateCustomBlocks([VALID, { ...VALID, type: 'py_print' }, { ...VALID, type: 'ext_two', template: 'ext_two({PIN})\n' }]);
    expect(accepted).toHaveLength(1);
    expect(rejected).toHaveLength(2);
  });
});

describe('registerCustomBlocks：注册与生成', () => {
  beforeEach(() => {
    registerHardwareBlocks();
    resetCustomBlocks();
  });

  it('注册后可从注册表查到，且工具箱含该积木', () => {
    const added = registerCustomBlocks([VALID]);
    expect(added).toHaveLength(1);
    expect(isCustomBlockRegistered('ext_led_blink')).toBe(true);
    const category = customToolboxCategory();
    expect(category?.contents.map((b) => b.type)).toEqual(['ext_led_blink']);
    expect(registeredCustomBlocks()).toHaveLength(1);
  });

  it('重复注册同一 type 幂等', () => {
    registerCustomBlocks([VALID]);
    expect(registerCustomBlocks([VALID])).toHaveLength(0);
    expect(registeredCustomBlocks()).toHaveLength(1);
  });

  it('自定义积木能生成代码，且不受固件能力表拦截', () => {
    const { value } = validateCustomBlock(VALID);
    registerCustomBlocks([value!]);
    const ws = new Blockly.Workspace();
    try {
      const start = ws.newBlock('py_start');
      const custom = ws.newBlock('ext_led_blink');
      custom.setFieldValue('5', 'PIN');
      custom.setFieldValue('2', 'SECONDS');
      start.getInput('DO')?.connection?.connect(custom.previousConnection!);
      const code = generateCode(ws, 'pico');
      expect(code).toContain('ext_led_blink(5, 2)');
    } finally {
      ws.dispose();
    }
  });

  it('文本字段渲染为带引号的字符串字面量', () => {
    const def = {
      ...VALID,
      type: 'ext_log',
      label: '记录 %1',
      inputs: [{ name: 'TEXT', kind: 'field_text', default: 'hi' }],
      template: 'ext_log({TEXT})\n',
    };
    const { value } = validateCustomBlock(def);
    registerCustomBlocks([value!]);
    const ws = new Blockly.Workspace();
    try {
      const start = ws.newBlock('py_start');
      const custom = ws.newBlock('ext_log');
      custom.setFieldValue("a'b", 'TEXT');
      start.getInput('DO')?.connection?.connect(custom.previousConnection!);
      const code = generateCode(ws, 'pico');
      expect(code).toContain("ext_log('a\\'b')");
    } finally {
      ws.dispose();
    }
  });

  it('表达式积木返回可嵌入的表达式', () => {
    const def = {
      ...VALID,
      type: 'ext_scale',
      label: '缩放 %1 倍',
      statement: false,
      output: 'Number' as const,
      inputs: [{ name: 'K', kind: 'field_number', default: 2 }],
      template: 'scale({K})',
    };
    const { value } = validateCustomBlock(def);
    registerCustomBlocks([value!]);
    const ws = new Blockly.Workspace();
    try {
      const start = ws.newBlock('py_start');
      const print = ws.newBlock('py_print');
      const scale = ws.newBlock('ext_scale');
      scale.setFieldValue('3', 'K');
      print.getInput('TEXT')?.connection?.connect(scale.outputConnection!);
      start.getInput('DO')?.connection?.connect(print.previousConnection!);
      const code = generateCode(ws, 'pico');
      expect(code).toContain('print(scale(3))');
    } finally {
      ws.dispose();
    }
  });

  it('未注册积木不会被误放行（固件能力表仍生效）', () => {
    const ws = new Blockly.Workspace();
    try {
      const start = ws.newBlock('py_start');
      const led = ws.newBlock('py_led_write');
      led.setFieldValue('3', 'PIN');
      start.getInput('DO')?.connection?.connect(led.previousConnection!);
      // WS63 的 profile 禁用 MicroPython 硬件积木 → 仍应拦截
      expect(() => generateCode(ws, 'xiaohong-ws63')).toThrow(/C SDK/);
    } finally {
      ws.dispose();
    }
  });
});
