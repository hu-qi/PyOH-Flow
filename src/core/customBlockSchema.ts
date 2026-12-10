/**
 * Issue #15：经 Schema 验证的自定义拓展积木。
 *
 * 允许用户以 JSON 提交积木定义，经**本地 Schema 校验**后注册到工具箱并参与代码生成。
 * 不引入 ajv 等新依赖：校验器手写，报错信息按路径给出，便于界面上直接定位。
 *
 * 安全边界（重要）：
 * - 生成模板只允许「占位符替换」，不做任意表达式求值；
 * - 文本字段渲染为 Python 字符串字面量（转义引号/反斜杠/换行），避免注入；
 * - 自定义类型禁止与内置类型重名（防止覆盖内置生成器）。
 */

export type InputKind = 'value' | 'field_text' | 'field_number' | 'field_dropdown';

export interface CustomBlockInput {
  /** 占位符名，模板里写作 `{name}`。 */
  name: string;
  kind: InputKind;
  /** 文本默认值 / 数字默认值 / 下拉默认选项。 */
  default?: string | number;
  /** 仅 field_dropdown 使用。 */
  options?: string[];
  /** 仅 field_number 使用。 */
  precision?: number;
  min?: number;
  max?: number;
}

export interface CustomBlockDefinition {
  /** 积木类型，全局唯一，不能与内置类型冲突。 */
  type: string;
  /** 积木上显示的文本，支持 %1 %2 … 依次对应 inputs。 */
  label: string;
  /** 归属分类（工具栏里的分组名）。 */
  category?: string;
  colour?: string;
  inputs: CustomBlockInput[];
  /** 代码生成模板，例如 `led_blink({PIN}, {SECONDS})\n`。 */
  template: string;
  /** 该积木是否有前/后连接（语句块）；false 表示返回值表达式块。 */
  statement?: boolean;
  /** 表达式块的输出类型（statement=false 时使用）。 */
  output?: 'Number' | 'String' | 'Boolean' | null;
}

export interface ValidationIssue {
  /** JSON 路径，如 `inputs[0].name`。 */
  path: string;
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  issues: ValidationIssue[];
  value?: CustomBlockDefinition;
}

export const CUSTOM_TYPE_PATTERN = /^[a-z][a-z0-9_]{2,40}$/;
export const PLACEHOLDER_PATTERN = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const RESERVED_CATEGORIES = new Set(['事件', '控制', '运算', '系统', '变量', '自制积木']);

/** 内置积木类型（自定义类型不得占用）。 */
export function builtinBlockTypes(): string[] {
  return [
    'py_start', 'py_forever', 'py_wait', 'py_print', 'py_ticks',
    'py_gpio_setup', 'py_gpio_write', 'py_gpio_read', 'py_button_pressed',
    'py_adc_setup', 'py_adc_read', 'py_led_setup', 'py_led_write',
    'py_pwm_set', 'py_pwm_off', 'py_buzzer_tone', 'py_buzzer_off',
    'py_i2c_scan', 'py_i2c_write', 'py_uart_write',
  ];
}

/** 把文本渲染成安全的 Python 字符串字面量（不执行任何表达式）。 */
export function pythonStringLiteral(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r');
  return `'${escaped}'`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 校验一份自定义积木定义。
 * 返回值里的 `value` 只在 `ok === true` 时存在（已规范化）。
 */
export function validateCustomBlock(
  input: unknown,
  options: { existingTypes?: readonly string[] } = {},
): ValidationResult {
  const issues: ValidationIssue[] = [];
  const push = (path: string, message: string) => issues.push({ path, message });

  if (!isRecord(input)) return { ok: false, issues: [{ path: '', message: '积木定义必须是 JSON 对象' }] };

  const type = input.type;
  if (typeof type !== 'string' || !CUSTOM_TYPE_PATTERN.test(type)) {
    push('type', 'type 必须是 3-41 位小写字母/数字/下划线，且以字母开头');
  } else if (builtinBlockTypes().includes(type)) {
    push('type', `type 与内置积木冲突：${type}`);
  } else if (options.existingTypes?.includes(type)) {
    push('type', `type 已被其它自定义积木占用：${type}`);
  }

  const label = input.label;
  if (typeof label !== 'string' || label.trim().length === 0) push('label', 'label 不能为空');
  else if (label.length > 80) push('label', 'label 过长（<=80 字符）');

  const category = input.category;
  if (category !== undefined) {
    if (typeof category !== 'string' || category.trim().length === 0) push('category', 'category 必须是字符串');
    else if (RESERVED_CATEGORIES.has(category)) push('category', `category 与内置分类冲突：${category}`);
  }

  const colour = input.colour;
  if (colour !== undefined && (typeof colour !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(colour))) {
    push('colour', 'colour 必须是 #RRGGBB');
  }

  const inputs = input.inputs;
  const names = new Set<string>();
  const normalisedInputs: CustomBlockInput[] = [];
  if (!Array.isArray(inputs)) {
    push('inputs', 'inputs 必须是数组');
  } else {
    if (inputs.length > 8) push('inputs', 'inputs 最多 8 个');
    inputs.forEach((raw, index) => {
      const path = `inputs[${index}]`;
      if (!isRecord(raw)) {
        push(path, '每个 input 必须是对象');
        return;
      }
      const name = raw.name;
      if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        push(`${path}.name`, 'name 必须是合法标识符');
      } else if (names.has(name)) {
        push(`${path}.name`, `name 重复：${name}`);
      } else {
        names.add(name);
      }
      const kind = raw.kind;
      if (kind !== 'value' && kind !== 'field_text' && kind !== 'field_number' && kind !== 'field_dropdown') {
        push(`${path}.kind`, 'kind 必须是 value / field_text / field_number / field_dropdown');
        return;
      }
      if (kind === 'field_dropdown') {
        const opts = raw.options;
        if (!Array.isArray(opts) || opts.length === 0 || opts.some((o) => typeof o !== 'string' || !o)) {
          push(`${path}.options`, 'field_dropdown 必须提供非空字符串数组 options');
        } else if (raw.default !== undefined && !opts.includes(String(raw.default))) {
          push(`${path}.default`, 'default 必须是 options 中的一个');
        }
      }
      if (kind === 'field_number' && raw.default !== undefined && typeof raw.default !== 'number') {
        push(`${path}.default`, 'field_number 的 default 必须是数字');
      }
      if (kind === 'field_text' && raw.default !== undefined && typeof raw.default !== 'string') {
        push(`${path}.default`, 'field_text 的 default 必须是字符串');
      }
      normalisedInputs.push({
        name: String(name ?? ''),
        kind,
        default: raw.default as string | number | undefined,
        options: Array.isArray(raw.options) ? (raw.options as string[]) : undefined,
        precision: typeof raw.precision === 'number' ? raw.precision : undefined,
        min: typeof raw.min === 'number' ? raw.min : undefined,
        max: typeof raw.max === 'number' ? raw.max : undefined,
      });
    });
  }

  const template = input.template;
  if (typeof template !== 'string' || template.trim().length === 0) {
    push('template', 'template 不能为空');
  } else {
    const placeholders = [...template.matchAll(PLACEHOLDER_PATTERN)].map((m) => m[1]);
    const unknown = placeholders.filter((p) => !names.has(p));
    if (unknown.length) push('template', `模板里出现未声明的占位符：${[...new Set(unknown)].join(', ')}`);
    const missing = [...names].filter((n) => !placeholders.includes(n));
    if (missing.length) push('template', `以下 input 未在模板中使用：${missing.join(', ')}`);
    if (/\bimport\b|\bexec\b|\beval\b|\b__import__\b/.test(template)) {
      push('template', '模板不得包含 import/exec/eval/__import__（生成代码只允许调用用户声明的接口）');
    }
  }

  const statement = (input.statement ?? true) as boolean;
  if (typeof statement !== 'boolean') push('statement', 'statement 必须是布尔值');
  const output = input.output ?? null;
  if (statement === false && !['Number', 'String', 'Boolean'].includes(String(output))) {
    push('output', '表达式积木（statement=false）必须声明 output 为 Number/String/Boolean');
  }

  if (issues.length) return { ok: false, issues };
  return {
    ok: true,
    issues: [],
    value: {
      type: String(type),
      label: String(label).trim(),
      category: category ? String(category) : '自定义拓展',
      colour: colour ? String(colour) : '#7c8cf8',
      inputs: normalisedInputs,
      template: String(template),
      statement,
      output: statement === false ? (output as 'Number' | 'String' | 'Boolean') : null,
    },
  };
}

/** 把模板里的 `{name}` 换成实际值（调用方负责把值渲染成安全的 Python 片段）。 */
export function renderTemplate(
  template: string,
  values: Record<string, { toCode: () => string } | string | number>,
): string {
  return template.replace(PLACEHOLDER_PATTERN, (_match, name: string) => {
    const value = values[name];
    if (value === undefined) return '';
    if (typeof value === 'string' || typeof value === 'number') return String(value);
    return value.toCode();
  });
}

/** 校验并注册一批定义，返回成功/失败明细（UI 用来显示哪几条被拒）。 */
export function validateCustomBlocks(
  definitions: unknown[],
  options: { existingTypes?: readonly string[] } = {},
): { accepted: CustomBlockDefinition[]; rejected: { index: number; issues: ValidationIssue[] }[] } {
  const accepted: CustomBlockDefinition[] = [];
  const rejected: { index: number; issues: ValidationIssue[] }[] = [];
  const taken = new Set<string>(options.existingTypes ?? []);
  definitions.forEach((definition, index) => {
    const result = validateCustomBlock(definition, { existingTypes: [...taken] });
    if (result.ok && result.value) {
      accepted.push(result.value);
      taken.add(result.value.type);
    } else {
      rejected.push({ index, issues: result.issues });
    }
  });
  return { accepted, rejected };
}
