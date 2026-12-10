/**
 * Issue #5：从 Blockly 工作区收集引脚使用，交给 boardManifest 校验。
 *
 * 与 boardManifest 分离的原因：core 层保持纯数据，Blockly 依赖只出现在这里，
 * 便于在 Node 环境下单测校验规则本身。
 */
import type * as Blockly from 'blockly/core';
import type { PinFunction, PinUse } from '../core/boardManifest';

interface BlockPinRule {
  fn: PinFunction;
  /** 该积木涉及的引脚字段（PIN / SCL / SDA / TX / RX）。 */
  fields: readonly string[];
}

/** 积木类型 → 引脚使用规则。未列出的积木不参与引脚校验。 */
export const BLOCK_PIN_RULES: Readonly<Record<string, BlockPinRule>> = {
  py_gpio_setup: { fn: 'gpio', fields: ['PIN'] },
  py_gpio_write: { fn: 'gpio', fields: ['PIN'] },
  py_gpio_read: { fn: 'gpio', fields: ['PIN'] },
  py_button_pressed: { fn: 'gpio', fields: ['PIN'] },
  py_led_setup: { fn: 'gpio', fields: ['PIN'] },
  py_led_write: { fn: 'gpio', fields: ['PIN'] },
  py_adc_setup: { fn: 'adc', fields: ['PIN'] },
  py_adc_read: { fn: 'adc', fields: ['PIN'] },
  py_pwm_set: { fn: 'pwm', fields: ['PIN'] },
  py_pwm_off: { fn: 'pwm', fields: ['PIN'] },
  py_buzzer_tone: { fn: 'pwm', fields: ['PIN'] },
  py_buzzer_off: { fn: 'pwm', fields: ['PIN'] },
  py_i2c_scan: { fn: 'i2c', fields: ['SCL', 'SDA'] },
  py_i2c_write: { fn: 'i2c', fields: ['SCL', 'SDA'] },
  py_uart_write: { fn: 'uart', fields: ['TX', 'RX'] },
};

/** 深度遍历工作区内的所有积木（含嵌套输入与后续连接）。 */
export function collectPinUses(workspace: Blockly.Workspace): PinUse[] {
  const uses: PinUse[] = [];
  const visit = (block: Blockly.Block): void => {
    const rule = BLOCK_PIN_RULES[block.type];
    if (rule) {
      for (const field of rule.fields) {
        const raw = block.getFieldValue(field);
        if (raw === null || raw === undefined || raw === '') continue;
        uses.push({
          pin: Number(raw),
          fn: rule.fn,
          blockId: block.id,
          blockType: block.type,
          field,
        });
      }
    }
    for (const input of block.inputList) {
      for (const connection of input.connection ? [input.connection] : []) {
        const target = connection.targetBlock();
        if (target) visit(target);
      }
    }
    const next = block.getNextBlock();
    if (next) visit(next);
  };
  for (const block of workspace.getTopBlocks(true)) visit(block);
  return uses;
}

/** 收集工作区内所有积木类型（用于固件 profile 的可用性校验，Issue #11）。 */
export function collectBlockTypes(workspace: Blockly.Workspace): string[] {
  const types = new Set<string>();
  const visit = (block: Blockly.Block): void => {
    types.add(block.type);
    for (const input of block.inputList) {
      const target = input.connection?.targetBlock();
      if (target) visit(target);
    }
    const next = block.getNextBlock();
    if (next) visit(next);
  };
  for (const block of workspace.getTopBlocks(true)) visit(block);
  return [...types];
}
