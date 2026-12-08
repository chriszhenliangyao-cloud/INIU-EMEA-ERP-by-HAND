export type OfficeProfile = 'Bigben' | 'Komsa' | 'ICP' | 'LINKU'
export function officeProfile(name: string | null | undefined): OfficeProfile | null {
  switch (name?.trim().toLowerCase()) {
    case 'bigben': return 'Bigben'
    case 'komsa': return 'Komsa'
    case 'icp': return 'ICP'
    case 'linku': case 'tech linku': return 'LINKU'
    default: return null
  }
}
export type PackingGroup = { units: number; cartons: number; grossKg: number }
export type ShipmentPick = { po_id: number; qty: number; poDescription: string; packing: PackingGroup[]; reference?: string }
export type ShipmentDocLine = ShipmentPick & { sku: string; ean: string; name: string; ordered: number }
export function validatedPicks(raw: unknown): ShipmentPick[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 40) throw new Error('请选择 1 到 40 行 SKU。')
  const ids = new Set<number>(); let cartonTotal = 0
  const pos = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
  return raw.map(row => {
    if (!row || !pos(row.po_id) || ids.has(row.po_id) || !pos(row.qty)) throw new Error('有无效或重复的发货行。')
    ids.add(row.po_id)
    if (typeof row.poDescription !== 'string' || !row.poDescription.trim() || row.poDescription.length > 500)
      throw new Error('请从原 PO 确认所选 SKU 的送货单描述。')
    if (!Array.isArray(row.packing) || row.packing.length < 1 || row.packing.length > 2) throw new Error('请填写实际装箱信息。')
    let pieces = 0
    const packing: PackingGroup[] = row.packing.map((g: PackingGroup) => {
      if (!g || !pos(g.units) || !pos(g.cartons) || typeof g.grossKg !== 'number' || !Number.isFinite(g.grossKg) || g.grossKg <= 0)
        throw new Error('每批装箱的件数、箱数及每箱毛重都必须为正数。')
      pieces += g.units * g.cartons; cartonTotal += g.cartons
      return { units: g.units, cartons: g.cartons, grossKg: g.grossKg }
    })
    if (pieces !== row.qty) throw new Error('装箱总件数必须和本次发货数量一致。')
    if (cartonTotal > 300) throw new Error('单次最多生成 300 张箱唛，请拆分发货批次。')
    const reference = typeof row.reference === 'string' ? row.reference.trim() : ''
    if (reference.length > 80) throw new Error('客户参考号过长。')
    return { po_id: row.po_id, qty: row.qty, poDescription: row.poDescription.trim(), reference, packing }
  })
}

