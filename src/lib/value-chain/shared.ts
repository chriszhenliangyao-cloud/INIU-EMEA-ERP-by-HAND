/**
 * 价值链总表的共用规则。
 *
 * 价值链按「型号」（不分颜色，如 P75-P1）存 RRP 和毛利率；ERP 的 SKU 分颜色（P75-P1-Blue）。
 * 数据库视图 sku_model 用同一份颜色词表把 SKU 归到型号。
 */

// 与 Performance 页 stripColor、数据库视图 sku_model 保持同一份颜色词表
const COLOR_WORDS = new Set(['Black', 'White', 'Orange', 'Blue', 'Titan', 'DesertTitan', 'Red', 'LB'])

/** ERP SKU 编码 → 价值链型号（去掉颜色后缀） */
export function stripColor(code: string): string {
  const i = code.lastIndexOf('-')
  return i > 0 && COLOR_WORDS.has(code.slice(i + 1)) ? code.slice(0, i) : code
}

/** 渠道键：'ES|PCC'；name 为空表示该国只有 RRP（'FR|'） */
export const chanKey = (countryCode: string, name: string) => `${countryCode}|${name}`
export function splitChanKey(key: string): { cc: string; name: string } {
  const i = key.indexOf('|')
  return i < 0 ? { cc: key, name: '' } : { cc: key.slice(0, i), name: key.slice(i + 1) }
}

/** 毛利率四个字段：前端简写 ↔ 数据库列名 */
export const MARGIN_COLS = { buy: 'ka_buying', fd: 'fd_margin', front: 'ka_front', back: 'ka_back' } as const
export type MarginKey = keyof typeof MARGIN_COLS

export const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}
