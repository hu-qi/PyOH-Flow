/**
 * Issue #15：把通过 Schema 校验的自定义积木注册进 Blockly 与代码生成器。
 *
 * 只做「模板替换」，不执行任何用户表达式；文本输入渲染为 Python 字符串字面量。
 */
import * as Blockly from 'blockly/core';
import { pythonGenerator, Order } from 'blockly/python';
import {
  renderTemplate,
  pythonStringLiteral,
  type CustomBlockDefinition,
} from '../core/customBlockSchema';

export const CUSTOM_CATEGORY_DEFAULT = '自定义拓展';

const registered = new Map<string, CustomBlockDefinition>();

/** 已注册的自定义积木（只读快照）。 */
export function registeredCustomBlocks(): CustomBlockDefinition[] {
  return [...registered.values()];
}

export function isCustomBlockRegistered(type: string): boolean {
  return registered.has(type);
}

function blockJson(definition: CustomBlockDefinition): Record<string, unknown> {
  const args = definition.inputs.map((input) => {
    switch (input.kind) {
      case 'value':
        return { type: 'input_value', name: input.name };
      case 'field_text':
        return { type: 'field_input', name: input.name, text: String(input.default ?? '') };
      case 'field_number':
        return {
          type: 'field_number',
          name: input.name,
          value: Number(input.default ?? 0),
          ...(input.precision !== undefined ? { precision: input.precision } : {}),
          ...(input.min !== undefined ? { min: input.min } : {}),
          ...(input.max !== undefined ? { max: input.max } : {}),
        };
      case 'field_dropdown':
      default:
        return {
          type: 'field_dropdown',
          name: input.name,
          options: (input.options ?? []).map((option) => [option, option]),
        };
    }
  });

  return {
    type: definition.type,
    message0: definition.label,
    args0: args,
    colour: definition.colour,
    tooltip: `自定义拓展积木（模板：${definition.template.trim().slice(0, 40)}）`,
    ...(definition.statement
      ? { previousStatement: null, nextStatement: null }
      : { output: definition.output ?? 'String' }),
  };
}

function valueFor(block: Blockly.Block, input: CustomBlockDefinition['inputs'][number]): string {
  switch (input.kind) {
    case 'value': {
      const code = pythonGenerator.valueToCode(block, input.name, Order.NONE);
      if (code) return code;
      return input.default === undefined ? 'None' : pythonStringLiteral(String(input.default));
    }
    case 'field_text':
      return pythonStringLiteral(String(block.getFieldValue(input.name) ?? ''));
    case 'field_number': {
      const raw = Number(block.getFieldValue(input.name));
      return Number.isFinite(raw) ? String(raw) : '0';
    }
    case 'field_dropdown':
    default:
      return String(block.getFieldValue(input.name) ?? '');
  }
}

/**
 * 注册一批自定义积木：定义 Blockly 外观 + 生成器处理器。
 * 重复注册同 type 会被忽略（保持幂等）。
 */
export function registerCustomBlocks(definitions: readonly CustomBlockDefinition[]): CustomBlockDefinition[] {
  const added: CustomBlockDefinition[] = [];
  const fresh = definitions.filter((definition) => !registered.has(definition.type));
  if (fresh.length === 0) return added;

  Blockly.common.defineBlocksWithJsonArray(fresh.map(blockJson) as unknown as Blockly.utils.toolbox.BlockInfo[]);

  for (const definition of fresh) {
    pythonGenerator.forBlock[definition.type] = (block: Blockly.Block) => {
      const values: Record<string, string> = {};
      for (const input of definition.inputs) values[input.name] = valueFor(block, input);
      const rendered = renderTemplate(definition.template, values);
      if (definition.statement) {
        return rendered.endsWith('\n') ? rendered : `${rendered}\n`;
      }
      return [rendered.trim(), Order.NONE];
    };
    registered.set(definition.type, definition);
    added.push(definition);
  }
  return added;
}

/** 清空注册表（测试与「重置拓展」用；不撤销 Blockly 侧定义）。 */
export function resetCustomBlocks(): void {
  registered.clear();
}

/** 生成「自定义拓展」工具箱分类；没有注册积木时返回 null。 */
export function customToolboxCategory(): { kind: 'category'; name: string; colour: string; contents: { kind: 'block'; type: string }[] } | null {
  if (registered.size === 0) return null;
  const categories = new Map<string, { kind: 'block'; type: string }[]>();
  for (const definition of registered.values()) {
    const name = definition.category || CUSTOM_CATEGORY_DEFAULT;
    const list = categories.get(name) ?? [];
    list.push({ kind: 'block', type: definition.type });
    categories.set(name, list);
  }
  // 单一分类时直接返回该分类；多分类时用第一个分类名承载（保持工具箱结构简单）
  const [name, contents] = [...categories.entries()][0];
  return { kind: 'category', name, colour: '#7c8cf8', contents };
}
