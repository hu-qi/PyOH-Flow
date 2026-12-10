/**
 * Issue #11：设备 firmware profile。
 *
 * 目标：把「这块板跑什么固件、有哪些 API、有什么已知限制」变成结构化数据，
 * 让生成器与工具箱按 profile 适配，而不是所有板型共用一套假设。
 *
 * 数据口径（只写有出处的信息）：
 * - pico / esp32：官方 MicroPython，`machine` 模块 API 一致；ESP32 的 **ADC2 与 WiFi 互斥**
 *   是官方文档明确的限制，`34-39` 仅输入、`6-11` 接 flash（与 boardManifest 对齐）。
 * - generic：按通用 MicroPython 处理，不做板型特有断言。
 * - xiaohong-ws63：目标运行时是 **C SDK（Rust Flow Core → C）**，不是 MicroPython；
 *   仓库文档（docs/xiaohong-ws63.md）明确「阻止向用户展示尚未实现的 MicroPython GPIO 等积木」，
 *   且引脚映射待 Issue #9 实测 —— 因此该 profile 禁用全部 MicroPython 硬件积木。
 */
import type { Board } from './projects';

/** 生成器可能用到的 MicroPython `machine` API。 */
export type MachineApi = 'Pin' | 'ADC' | 'PWM' | 'SoftI2C' | 'UART';

export interface FirmwareProfile {
  board: Board;
  /** 目标运行时：MicroPython 还是 C SDK。 */
  runtime: 'micropython' | 'c-sdk';
  /** 固件版本口径（未核实时写明「待核实」，不臆造版本号）。 */
  version: string;
  /** 该固件下可用的 machine API；空数组表示不产 MicroPython 代码。 */
  apis: readonly MachineApi[];
  /** 已知限制，展示给用户。 */
  knownLimits: readonly string[];
  /** 该固件下不可用的积木类型（工具箱隐藏 + 生成期拦截）。 */
  disabledBlocks: readonly string[];
}

/** MicroPython 板型共用的一套硬件积木。 */
const MICROPYTHON_HARDWARE_BLOCKS = [
  'py_gpio_setup',
  'py_gpio_write',
  'py_gpio_read',
  'py_button_pressed',
  'py_led_setup',
  'py_led_write',
  'py_adc_setup',
  'py_adc_read',
  'py_pwm_set',
  'py_pwm_off',
  'py_buzzer_tone',
  'py_buzzer_off',
  'py_i2c_scan',
  'py_i2c_write',
  'py_uart_write',
];

const MICROPYTHON_APIS: readonly MachineApi[] = ['Pin', 'ADC', 'PWM', 'SoftI2C', 'UART'];

const PICO_PROFILE: FirmwareProfile = {
  board: 'pico',
  runtime: 'micropython',
  version: 'MicroPython 1.23+（RP2040 官方移植）',
  apis: MICROPYTHON_APIS,
  knownLimits: [
    'ADC 仅 GPIO26/27/28（ADC3 内部接 VSYS，用户不可用）',
    '单引脚建议最大拉灌电流 12mA',
  ],
  disabledBlocks: [],
};

const ESP32_PROFILE: FirmwareProfile = {
  board: 'esp32',
  runtime: 'micropython',
  version: 'MicroPython 1.23+（ESP32 官方移植）',
  apis: MICROPYTHON_APIS,
  knownLimits: [
    'ADC2（GPIO25-27）与 WiFi 互斥：开启 WiFi 时 ADC2 读数不可用',
    'GPIO6-11 接 SPI flash，不可用作 IO',
    'GPIO34-39 仅输入，不能输出或 PWM',
  ],
  disabledBlocks: [],
};

const GENERIC_PROFILE: FirmwareProfile = {
  board: 'generic',
  runtime: 'micropython',
  version: '未指定（按通用 MicroPython 处理）',
  apis: MICROPYTHON_APIS,
  knownLimits: ['未指定板型时可移植性无法保证，运行前请核对固件与引脚'],
  disabledBlocks: [],
};

const XIAOHONG_WS63_PROFILE: FirmwareProfile = {
  board: 'xiaohong-ws63',
  runtime: 'c-sdk',
  version: 'WS63 C SDK（Rust Flow Core 生成 C，非 MicroPython）',
  apis: [],
  knownLimits: [
    '目标运行时是 C SDK，不产生 MicroPython 代码',
    'GPIO/PWM/CI1302 引脚映射待 Issue #9 实测确认',
  ],
  disabledBlocks: MICROPYTHON_HARDWARE_BLOCKS,
};

export const FIRMWARE_PROFILES: Readonly<Record<Board, FirmwareProfile>> = {
  generic: GENERIC_PROFILE,
  esp32: ESP32_PROFILE,
  pico: PICO_PROFILE,
  'xiaohong-ws63': XIAOHONG_WS63_PROFILE,
};

export function getFirmwareProfile(board: Board): FirmwareProfile {
  return FIRMWARE_PROFILES[board] ?? GENERIC_PROFILE;
}

/** 该板型下某个积木是否可用（工具箱展示与生成期拦截共用同一判据）。 */
export function isBlockAvailable(board: Board, blockType: string): boolean {
  return !getFirmwareProfile(board).disabledBlocks.includes(blockType);
}

/** 该板型是否产出 MicroPython 代码（C SDK 板型走 Rust/WASM 生成链路）。 */
export function usesMicroPython(board: Board): boolean {
  return getFirmwareProfile(board).runtime === 'micropython';
}

type ToolboxBlock = { kind?: string; type?: string; contents?: ToolboxBlock[] };
type ToolboxCategory = ToolboxBlock & { name?: string };

/**
 * 按 profile 过滤工具箱：隐藏该固件下不可用的积木，并丢掉因此变空的分类。
 * 返回新对象，不修改入参（工具箱常量被多处复用）。
 */
export function filterToolboxForBoard<T>(toolbox: T, board: Board): T {
  const profile = getFirmwareProfile(board);
  if (profile.disabledBlocks.length === 0) return toolbox;
  const disabled = new Set(profile.disabledBlocks);
  const source = toolbox as unknown as { contents?: ToolboxCategory[] };
  const contents = (source.contents ?? []).map((category) => {
    if (!Array.isArray(category.contents)) return category;
    const kept = category.contents.filter((item) => !(item.type && disabled.has(item.type)));
    return { ...category, contents: kept };
  }).filter((category) => !(Array.isArray(category.contents) && category.contents.length === 0));
  return { ...(toolbox as object), contents } as T;
}
