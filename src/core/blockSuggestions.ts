/**
 * Issue #17：安全的 AI 积木建议。
 *
 * 两层：
 * 1. 本地规则引擎（无需 LLM）——按工作区上下文给出「缺少初始化 / 忙等 / 空项目」等建议；
 * 2. AI 建议的**安全校验层**——LLM 返回的建议必须逐条过固件 profile 与板卡 manifest，
 *    不合法的一律丢弃并给出原因，前端只会看到通过校验的建议。
 *
 * 这样即使模型胡说，也不会把不支持的积木或非法引脚塞进用户的程序。
 */
import type { Board } from './projects';
import { getFirmwareProfile, isBlockAvailable } from './firmwareProfile';
import { getBoardManifest, validatePinUsage, type PinUse } from './boardManifest';

export interface WorkspaceContext {
  board: Board;
  /** 工作区内出现的积木类型（去重）。 */
  blockTypes: string[];
  /** 已使用的引脚（含来源积木）。 */
  pinUses: PinUse[];
  /** 是否有「当程序启动」积木。 */
  hasStartBlock: boolean;
  /** 语句积木数量（用于判断空项目）。 */
  statementCount: number;
}

export interface Suggestion {
  blockType: string;
  /** 面向用户的一句话建议。 */
  reason: string;
  /** 插入时预填的字段（如 PIN）。 */
  fields?: Record<string, string>;
  source: 'rule' | 'ai';
}

export interface RejectedSuggestion {
  blockType?: string;
  reason: string;
}

/** 从上下文推导「本地规则建议」（不依赖任何外部服务）。 */
export function suggestNextBlocks(context: WorkspaceContext): Suggestion[] {
  const profile = getFirmwareProfile(context.board);
  const available = (type: string) => isBlockAvailable(context.board, type);
  const has = (type: string) => context.blockTypes.includes(type);
  const suggestions: Suggestion[] = [];
  const add = (blockType: string, reason: string, fields?: Record<string, string>) => {
    if (!available(blockType)) return;
    if (suggestions.some((item) => item.blockType === blockType)) return;
    suggestions.push({ blockType, reason, fields, source: 'rule' });
  };

  if (profile.runtime !== 'micropython') {
    return [];
  }

  if (!context.hasStartBlock) {
    add('py_start', '还没有「当程序启动」积木：它是程序的入口，其他积木要挂在它下面才会执行');
  }
  if (context.statementCount === 0) {
    add('py_print', '工作区还是空的，先用「打印」验证生成与运行链路');
  }

  // 先读后配：缺少初始化
  const missingSetup: { used: string; setup: string; label: string; field: string }[] = [
    { used: 'py_gpio_read', setup: 'py_gpio_setup', label: '读取 GPIO', field: 'PIN' },
    { used: 'py_gpio_write', setup: 'py_gpio_setup', label: '设置 GPIO', field: 'PIN' },
    { used: 'py_button_pressed', setup: 'py_gpio_setup', label: '按键检测', field: 'PIN' },
    { used: 'py_adc_read', setup: 'py_adc_setup', label: '读取 ADC', field: 'PIN' },
    { used: 'py_led_write', setup: 'py_led_setup', label: '控制 LED', field: 'PIN' },
  ];
  for (const rule of missingSetup) {
    if (!has(rule.used) || has(rule.setup)) continue;
    add(rule.setup, `你用到了「${rule.label}」，建议先插入初始化，明确引脚模式后再读写`);
  }

  // 忙等：forever 里没有等待
  if (has('py_forever') && !has('py_wait')) {
    add('py_wait', '循环体里没有「等待」：加上 0.1~1 秒可避免忙等占满 CPU');
  }

  return suggestions;
}

/** AI 建议的原始形态（对 LLM 输出的宽松解析）。 */
interface RawAiSuggestion {
  type?: unknown;
  reason?: unknown;
  fields?: unknown;
}

/**
 * 把 LLM 返回的建议逐条过安全校验。
 * `raw` 支持 `{suggestions:[...]}`、`[...]` 或单个对象。
 */
export function sanitizeAiSuggestions(
  raw: unknown,
  context: WorkspaceContext,
  options: { knownTypes?: readonly string[] } = {},
): { accepted: Suggestion[]; rejected: RejectedSuggestion[] } {
  const accepted: Suggestion[] = [];
  const rejected: RejectedSuggestion[] = [];
  let list: RawAiSuggestion[] = [];
  if (Array.isArray(raw)) list = raw as RawAiSuggestion[];
  else if (raw && typeof raw === 'object') {
    const container = raw as { suggestions?: unknown };
    if (Array.isArray(container.suggestions)) list = container.suggestions as RawAiSuggestion[];
    else list = [raw as RawAiSuggestion];
  }

  const known = new Set(options.knownTypes ?? []);
  const seen = new Set<string>();

  for (const item of list) {
    const type = typeof item?.type === 'string' ? item.type.trim() : '';
    if (!type) {
      rejected.push({ reason: '缺少 type' });
      continue;
    }
    if (known.size > 0 && !known.has(type)) {
      rejected.push({ blockType: type, reason: '不是已知积木类型' });
      continue;
    }
    if (!isBlockAvailable(context.board, type)) {
      rejected.push({ blockType: type, reason: `${context.board} 固件不支持该积木` });
      continue;
    }
    if (seen.has(type)) {
      rejected.push({ blockType: type, reason: '重复建议已合并' });
      continue;
    }

    const fields: Record<string, string> = {};
    if (item.fields && typeof item.fields === 'object' && !Array.isArray(item.fields)) {
      for (const [key, value] of Object.entries(item.fields as Record<string, unknown>)) {
        if (typeof value === 'string' || typeof value === 'number') fields[key] = String(value);
      }
    }

    // 引脚字段必须在该板型的 manifest 内合法
    const pinFields = Object.entries(fields).filter(([key]) => ['PIN', 'SCL', 'SDA', 'TX', 'RX'].includes(key));
    if (pinFields.length > 0) {
      const uses: PinUse[] = pinFields.map(([key, value]) => ({
        pin: Number(value),
        fn: 'gpio' as const,
        blockId: 'ai-suggestion',
        blockType: type,
        field: key,
      }));
      const { errors } = validatePinUsage(context.board, uses);
      if (errors.length > 0) {
        rejected.push({ blockType: type, reason: `引脚不合法：${errors[0].message}` });
        continue;
      }
    }

    seen.add(type);
    accepted.push({
      blockType: type,
      reason: typeof item.reason === 'string' && item.reason.trim() ? item.reason.trim() : '来自 AI 的建议',
      fields: Object.keys(fields).length ? fields : undefined,
      source: 'ai',
    });
  }

  return { accepted, rejected };
}

/** 该板型可被建议的积木类型（内置中未被 profile 禁用的 + 已注册的自定义积木）。 */
export function suggestibleBlockTypes(board: Board, extraTypes: readonly string[] = []): string[] {
  const builtin = [
    'py_start', 'py_forever', 'py_wait', 'py_print', 'py_ticks',
    'py_gpio_setup', 'py_gpio_write', 'py_gpio_read', 'py_button_pressed',
    'py_adc_setup', 'py_adc_read', 'py_led_setup', 'py_led_write',
    'py_pwm_set', 'py_pwm_off', 'py_buzzer_tone', 'py_buzzer_off',
    'py_i2c_scan', 'py_i2c_write', 'py_uart_write',
  ];
  return [...builtin, ...extraTypes].filter((type) => isBlockAvailable(board, type));
}

/** 建议里引用的引脚在该板型下是否可用（供 UI 预校验）。 */
export function isPinLegalForBoard(board: Board, pin: number): boolean {
  const manifest = getBoardManifest(board);
  return manifest.pins.some((spec) => spec.pin === pin && !spec.reserved);
}
