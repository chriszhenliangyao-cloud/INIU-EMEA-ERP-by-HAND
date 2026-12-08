import { resolveSku, type ParsedPo, type SkuDict } from '../po-parse'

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
// Bigben's SOP specifies copying the current PO value. Samples use 10 digits,
// but the SOP does not impose exactly 10; preserve the original code as text.
export function validBigbenHsCode(value: string | null | undefined) {
  return /^[0-9]{6,12}$/.test(value?.trim() ?? '')
}

export function bigbenHsBySku(poNumber: string, parsed: ParsedPo, dict: SkuDict): Map<string, string> {
  const result = new Map<string, string>()
  if (parsed.template !== 'bigben' || parsed.po !== poNumber.trim() || !parsed.ok) return result
  const found = new Map<string, Set<string>>()
  for (const line of parsed.lines) {
    const match = resolveSku(line, dict)
    if (match.status !== 'ok' || !match.sku) continue // No model/colour guesses.
    const sku = match.sku.toLowerCase()
    const values = found.get(sku) ?? new Set<string>()
    const code = typeof line.extra.hs_code === 'string' ? line.extra.hs_code.trim() : ''
    values.add(validBigbenHsCode(code) ? code : '')
    found.set(sku, values)
  }
  for (const [sku, values] of found) {
    const code = values.values().next().value
    if (values.size === 1 && code) result.set(sku, code)
  }
  return result
}

// The master carton capacity is a default. The shipment confirmation still
// allows overrides for actual filling and never estimates a tail carton weight.
export function suggestedCartons(qty: number, unitsPerCarton: number, fullOverride?: number) {
  const validQty = Number.isSafeInteger(qty) && qty > 0 ? qty : 0
  const validUnits = Number.isSafeInteger(unitsPerCarton) && unitsPerCarton > 0 ? unitsPerCarton : 0
  const inferred = validUnits ? Math.floor(validQty / validUnits) : 0
  const full = fullOverride ?? inferred
  return { full, tail: validUnits ? Math.max(0,validQty-full*validUnits) : null }
}
// A further partial shipment must leave stock on the PO line.
export function shipmentQuantityLimit(ordered: number, shipped: number | null, leaveOpen = false) {
  return Math.max(0, ordered - (shipped ?? 0) - (leaveOpen ? 1 : 0))
}

export type PackingGroup = { units: number; cartons: number; grossKg: number }

export type ShipmentSelection = { po_id: number; qty: number }
export type SavedShipmentRef = ShipmentSelection & { id: number; ship_date: string }
export type ShipmentPick = ShipmentSelection & { shipment_id?: number; poDescription: string; packing: PackingGroup[]; reference?: string }
export function matchesSavedShipments(picks: ShipmentPick[], saved: SavedShipmentRef[], date: string) {
  const byId = new Map(saved.map(s => [s.id,s]))
  return saved.length===picks.length && picks.every(p => {
    const b = p.shipment_id===undefined ? undefined : byId.get(p.shipment_id)
    return !!b && b.po_id===p.po_id && Number(b.qty)===p.qty && b.ship_date===date
  })
}
export type ShipmentDocLine = ShipmentPick & { sku: string; ean: string; name: string; ordered: number; standardCartonUnits?: number | null; standardCartonSize?: string | null }
export function validatedPicks(raw: unknown): ShipmentPick[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 40) throw new Error('请选择 1 到 40 行 SKU。')
  const ids = new Set<number>(); const shipmentIds = new Set<number>(); let cartonTotal = 0
  const historical = raw.some(r => r?.shipment_id !== undefined)
  const pos = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
  return raw.map(row => {
    if (!row || !pos(row.po_id) || ids.has(row.po_id) || !pos(row.qty)) throw new Error('有无效或重复的发货行。')
    ids.add(row.po_id)
    if (historical) {
      if (!pos(row.shipment_id) || shipmentIds.has(row.shipment_id)) throw new Error('已发批次不能重复，也不能和待发数量混用。')
      shipmentIds.add(row.shipment_id)
    }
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
    return { po_id: row.po_id, qty: row.qty, ...(historical ? {shipment_id:row.shipment_id} : {}), poDescription: row.poDescription.trim(), reference, packing }
  })
}

