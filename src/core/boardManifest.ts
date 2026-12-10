/**
 * Issue #5：板卡 manifest 与引脚约束。
 *
 * 目标：把「哪块板”“哪些引脚”“支持什么功能”“电平/电流安全边界」从代码里的
 * 隐式约定变成可校验数据，在代码生成前拦截非法引脚。
 *
 * 数据来源与可信度（重要）：
 * - `pico`(RP2040)、`esp32`(ESP32 DevKit) 的引脚功能来自公开数据手册，按手册约束校验；
 * - `xiaohong-ws63` 的 GPIO/PWM/CI1302 映射**尚未建立**（见 Issue #9 与
 *   docs/xiaohong-ws63.md 第 41 行的未完成项），因此该板标记 `pinoutVerified: false`，
 *   校验只做数值范围检查并给出 warning，**不臆造**硬件约束；
 * - `generic` 为无约束兜底板型。
 */
import type { Board } from './projects';

/** 引脚可承载的功能（与 blockly 生成器用到的能力一一对应）。 */
export type PinFunction = 'gpio' | 'adc' | 'pwm' | 'i2c' | 'uart';

export const PIN_FUNCTIONS: readonly PinFunction[] = ['gpio', 'adc', 'pwm', 'i2c', 'uart'];

export interface PinSpec {
  pin: number;
  /** 该引脚可承载的功能；未列出的功能视为不支持。 */
  functions: readonly PinFunction[];
  /** 仅作说明用途，不参与校验（如 strapping pin 的上电电平要求）。 */
  note?: string;
  /** 复位/闪存/调试占用，用户程序不应使用。 */
  reserved?: boolean;
  /** 仅输入引脚（不能输出/PWM）。 */
  inputOnly?: boolean;
}

export interface BoardManifest {
  board: Board;
  displayName: string;
  chip: string;
  /** 引脚映射是否已用实测/原理图核实。false 时校验只做范围检查。 */
  pinoutVerified: boolean;
  /** 逻辑电平区间（伏）。 */
  logicLevel: readonly [number, number];
  /** 单引脚建议最大拉灌电流（毫安）。 */
  maxCurrentMa: number;
  pins: readonly PinSpec[];
}

function uniformPins(from: number, to: number, functions: readonly PinFunction[], note?: string): PinSpec[] {
  const pins: PinSpec[] = [];
  for (let pin = from; pin <= to; pin += 1) pins.push({ pin, functions, note });
  return pins;
}

const RP2040_GPIO: readonly PinFunction[] = ['gpio', 'pwm', 'i2c', 'uart'];

/** Raspberry Pi Pico (RP2040)：GPIO0-29，ADC 仅 26/27/28（ADC3 内部接 VSYS）。 */
const PICO_MANIFEST: BoardManifest = {
  board: 'pico',
  displayName: 'Raspberry Pi Pico (RP2040)',
  chip: 'RP2040',
  pinoutVerified: true,
  logicLevel: [0, 3.3],
  maxCurrentMa: 12,
  pins: uniformPins(0, 29, RP2040_GPIO).map((spec) =>
    spec.pin >= 26 && spec.pin <= 28
      ? { ...spec, functions: [...RP2040_GPIO, 'adc'] as PinFunction[], note: `ADC${spec.pin - 26}` }
      : spec,
  ),
};

/** ESP32 DevKit：GPIO0-39；6-11 接 SPI flash 保留；34-39 仅输入；ADC1=32-39，ADC2=25-27。 */
const ESP32_MANIFEST: BoardManifest = (() => {
  const pins: PinSpec[] = [];
  for (let pin = 0; pin <= 39; pin += 1) {
    if (pin >= 6 && pin <= 11) {
      pins.push({ pin, functions: [], reserved: true, note: 'SPI flash 占用，用户程序不可用' });
      continue;
    }
    const functions: PinFunction[] = ['gpio'];
    if (pin <= 33) functions.push('pwm');
    functions.push('i2c', 'uart');
    if ((pin >= 32 && pin <= 39) || (pin >= 25 && pin <= 27)) functions.push('adc');
    if (pin >= 34) {
      pins.push({ pin, functions, inputOnly: true, note: '仅输入引脚，不能输出/PWM' });
      continue;
    }
    pins.push({ pin, functions });
  }
  // 34-39 只有输入能力：去掉 pwm 输出语义。
  return {
    board: 'esp32',
    displayName: 'ESP32 DevKit',
    chip: 'ESP32',
    pinoutVerified: true,
    logicLevel: [0, 3.3],
    maxCurrentMa: 12,
    pins: pins.map((spec) => (spec.inputOnly
      ? { ...spec, functions: spec.functions.filter((fn) => fn !== 'pwm') }
      : spec)),
  };
})();

/** WS63：引脚映射待 Issue #9 实测锁定，这里只给可配置范围，不做功能断言。 */
const XIAOHONG_WS63_MANIFEST: BoardManifest = {
  board: 'xiaohong-ws63',
  displayName: '小鸿 WS63（引脚映射待核实）',
  chip: 'WS63',
  pinoutVerified: false,
  logicLevel: [0, 3.3],
  maxCurrentMa: 8,
  pins: uniformPins(0, 31, PIN_FUNCTIONS, '引脚映射待 Issue #9 实测确认'),
};

const GENERIC_MANIFEST: BoardManifest = {
  board: 'generic',
  displayName: '通用（无引脚约束）',
  chip: 'generic',
  pinoutVerified: false,
  logicLevel: [0, 3.3],
  maxCurrentMa: 12,
  pins: uniformPins(0, 39, PIN_FUNCTIONS),
};

export const BOARD_MANIFESTS: Readonly<Record<Board, BoardManifest>> = {
  generic: GENERIC_MANIFEST,
  esp32: ESP32_MANIFEST,
  pico: PICO_MANIFEST,
  'xiaohong-ws63': XIAOHONG_WS63_MANIFEST,
};

export function getBoardManifest(board: Board): BoardManifest {
  return BOARD_MANIFESTS[board] ?? GENERIC_MANIFEST;
}

/** 一次引脚使用：pin + 功能 + 来源积木（用于错误定位）。 */
export interface PinUse {
  pin: number;
  fn: PinFunction;
  /** Blockly 积木 id，作为错误定位锚点。 */
  blockId: string;
  blockType: string;
  /** 触发使用的字段名（PIN/SCL/SDA/TX/RX）。 */
  field: string;
}

export type PinViolationCode =
  | 'unknown_pin'
  | 'unsupported_function'
  | 'reserved_pin'
  | 'invalid_pin_value'
  | 'unverified_pinout';

export interface PinViolation {
  code: PinViolationCode;
  message: string;
  pin: number;
  fn: PinFunction;
  blockId: string;
  blockType: string;
  field: string;
}

export interface BoardValidationResult {
  /** 阻断生成的问题。 */
  errors: PinViolation[];
  /** 不阻断生成、但应提示用户的问题（如未核实板型）。 */
  warnings: PinViolation[];
}

export class BoardConstraintError extends Error {
  readonly errors: PinViolation[];

  constructor(board: Board, errors: PinViolation[]) {
    const detail = errors
      .map((e) => `· ${e.message}（积木 ${e.blockType}#${e.blockId}，字段 ${e.field}）`)
      .join('\n');
    super(`板卡 ${getBoardManifest(board).displayName} 引脚校验未通过：\n${detail}`);
    this.name = 'BoardConstraintError';
    this.errors = errors;
  }
}

function unsupportedHint(manifest: BoardManifest, pin: number, fn: PinFunction): string {
  const spec = manifest.pins.find((p) => p.pin === pin);
  if (!spec) return '';
  if (spec.reserved) return '（该引脚被闪存/调试占用）';
  if (spec.inputOnly) return '（该引脚仅能输入）';
  const supported = spec.functions.filter((f) => f !== fn).join('/');
  return supported ? `（该引脚支持：${supported}）` : '（该引脚不支持任何用户功能）';
}

/**
 * 校验一组引脚使用。
 * 板型 `pinoutVerified=false` 时只报 `invalid_pin_value`（数值越界），其余降级为 warning。
 */
export function validatePinUsage(board: Board, uses: readonly PinUse[]): BoardValidationResult {
  const manifest = getBoardManifest(board);
  const errors: PinViolation[] = [];
  const warnings: PinViolation[] = [];
  const byPin = new Map(manifest.pins.map((p) => [p.pin, p]));

  if (!manifest.pinoutVerified && uses.length > 0) {
    warnings.push({
      code: 'unverified_pinout',
      message: `${manifest.displayName} 的引脚映射尚未实测确认，生成结果请以原理图/HAL 为准`,
      pin: uses[0].pin,
      fn: uses[0].fn,
      blockId: uses[0].blockId,
      blockType: uses[0].blockType,
      field: uses[0].field,
    });
  }

  for (const use of uses) {
    const push = (v: PinViolation) => (manifest.pinoutVerified ? errors : warnings).push(v);
    if (!Number.isInteger(use.pin) || use.pin < 0) {
      (manifest.pinoutVerified ? errors : warnings).push({
        code: 'invalid_pin_value',
        message: `引脚编号「${use.pin}」不是合法整数`,
        pin: use.pin,
        fn: use.fn,
        blockId: use.blockId,
        blockType: use.blockType,
        field: use.field,
      });
      continue;
    }
    const spec = byPin.get(use.pin);
    if (!spec) {
      // 数值范围外的引脚：任何板型都算错误（这是可离线判定的硬事实）。
      errors.push({
        code: 'unknown_pin',
        message: `引脚 ${use.pin} 不在 ${manifest.displayName} 的引脚范围内`,
        pin: use.pin,
        fn: use.fn,
        blockId: use.blockId,
        blockType: use.blockType,
        field: use.field,
      });
      continue;
    }
    if (spec.reserved) {
      push({
        code: 'reserved_pin',
        message: `引脚 ${use.pin} 为保留引脚${unsupportedHint(manifest, use.pin, use.fn)}`,
        pin: use.pin,
        fn: use.fn,
        blockId: use.blockId,
        blockType: use.blockType,
        field: use.field,
      });
      continue;
    }
    if (!spec.functions.includes(use.fn)) {
      push({
        code: 'unsupported_function',
        message: `引脚 ${use.pin} 不支持 ${use.fn.toUpperCase()}${unsupportedHint(manifest, use.pin, use.fn)}`,
        pin: use.pin,
        fn: use.fn,
        blockId: use.blockId,
        blockType: use.blockType,
        field: use.field,
      });
    }
  }
  return { errors, warnings };
}

/** 人类可读的 warning 摘要，供生成结果顶部的注释使用。 */
export function formatWarnings(warnings: readonly PinViolation[]): string {
  if (!warnings.length) return '';
  return ['# ⚠ 引脚提示（未阻断生成）', ...warnings.map((w) => `# ${w.message}`)].join('\n');
}
