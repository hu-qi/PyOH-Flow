/**
 * Issue #15：自定义拓展积木的持久化（localStorage）+ 启动时注册。
 */
import { validateCustomBlocks } from '../core/customBlockSchema';
import { registerCustomBlocks, registeredCustomBlocks } from './customBlocks';

export const CUSTOM_BLOCKS_STORAGE_KEY = 'pyoh-flow:custom-blocks:v1';

type StorageLike = { getItem(key: string): string | null; setItem(key: string, value: string): void };

function storage(): StorageLike | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null;
  }
}

/** 读取并校验已保存的定义（不注册）。 */
export function loadCustomBlockDefinitions(store: StorageLike | null = storage()): unknown[] {
  if (!store) return [];
  try {
    const raw = store.getItem(CUSTOM_BLOCKS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** 保存定义列表（已注册的会一并写入）。 */
export function saveCustomBlockDefinitions(
  definitions: readonly unknown[],
  store: StorageLike | null = storage(),
): void {
  if (!store) return;
  try {
    store.setItem(CUSTOM_BLOCKS_STORAGE_KEY, JSON.stringify(definitions));
  } catch {
    /* 存储不可用时静默忽略：拓展积木只是可选增强 */
  }
}

/**
 * 启动时把本地保存的合法定义注册进 Blockly。
 * 非法条目被跳过（并返回拒绝明细，便于界面提示）。
 */
export function ensureCustomBlocksLoaded(store: StorageLike | null = storage()): {
  added: number;
  rejected: { index: number; issues: { path: string; message: string }[] }[];
} {
  const saved = loadCustomBlockDefinitions(store);
  if (saved.length === 0) return { added: 0, rejected: [] };
  const existing = registeredCustomBlocks().map((definition) => definition.type);
  const { accepted, rejected } = validateCustomBlocks(saved, { existingTypes: existing });
  const added = registerCustomBlocks(accepted);
  return { added: added.length, rejected };
}

/** 导入一批 JSON 文本：校验 → 保存 → 注册，返回明细。 */
export function importCustomBlocks(
  jsonText: string,
  store: StorageLike | null = storage(),
): { ok: boolean; added: number; rejected: { index: number; issues: { path: string; message: string }[] }[]; error?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (error) {
    return { ok: false, added: 0, rejected: [], error: `JSON 解析失败：${error instanceof Error ? error.message : String(error)}` };
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const existing = registeredCustomBlocks().map((definition) => definition.type);
  const { accepted, rejected } = validateCustomBlocks(list, { existingTypes: existing });
  if (accepted.length === 0) {
    return { ok: false, added: 0, rejected, error: '没有任何定义通过校验' };
  }
  registerCustomBlocks(accepted);
  const merged = [
    ...loadCustomBlockDefinitions(store),
    ...accepted,
  ];
  saveCustomBlockDefinitions(merged, store);
  return { ok: true, added: accepted.length, rejected };
}
