import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getCurrentUser } from '@/lib/auth/current-user'
import type { OpsRow, Batch } from '../../po/_ops'
import { PoShipmentView, type SkuOpt, type CountryOpt, type KaOpt } from './po-shipment-view'

export const dynamic = 'force-dynamic'

/**
 * /admin/po-shipment — PO & Shipment 履约流水线（admin only）
 *
 * 一条流水线管完整 PO 生命周期：
 *   🆕 New PO(po_status='new') → 📦 To Ship(null) → ✈️ Shipped(ship_date) → 📬 Delivered(delivery_date)
 *   旁支：◑ Partial(po_status='partial') · ✗ Cancelled(po_status='cancelled')
 * 每周导入的新 PO 因列默认值 'new' 自动落 New PO，供应链 Confirm 后才进 To Ship。
 * 公开 /po 页现为只读看板；所有发货操作都在这里。国家隔离仍由 channel_po 的 RLS 兜底（admin 可见全部）。
 */

// 某币种 → EUR 的汇率（ECB 周缓存，双源兜底）。用于 PLN、CNY 换算。
async function getToEur(base: string, fallback: number): Promise<number> {
  const WEEK = 60 * 60 * 24 * 7
  const sources: Array<{ url: string; pick: (j: any) => unknown }> = [
    { url: `https://api.frankfurter.dev/v1/latest?base=${base}&symbols=EUR`, pick: (j) => j?.rates?.EUR },
    { url: `https://open.er-api.com/v6/latest/${base}`, pick: (j) => j?.rates?.EUR },
  ]
  for (const s of sources) {
    try {
      const res = await fetch(s.url, { next: { revalidate: WEEK } })
      if (!res.ok) continue
      const r = s.pick(await res.json())
      if (typeof r === 'number' && r > 0 && r < 1) return r
    } catch { /* 试下一个源 */ }
  }
  return fallback
}

export default async function AdminPoShipmentPage() {
  const me = await getCurrentUser()
  if (!me.isAdmin) redirect('/po')

  const supabase = createClient()
  const [plnToEur, cnyToEur] = await Promise.all([getToEur('PLN', 0.23), getToEur('CNY', 0.128)])

  const [{ data: pos, error }, { data: shipList }, { data: docList }, { data: skuList }, { data: countryList }, { data: kaList }, { data: freightList }] = await Promise.all([
    supabase.from('channel_po').select(`
      id, po_number, po_date, qty_ordered, ship_date, delivery_date, notes, fd_buying_price, turnover, currency, po_status, delivered_qty,
      sku:sku_id ( code, name, ean, box_qty, carton_gross_kg, carton_dim_cm, cartons_per_pallet, pallet_gross_kg, colorbox_dim_cm ),
      country:country_id ( code, name_en, flag_emoji ),
      ka:ka_id ( name )
    `).order('po_date', { ascending: false }),
    // 发货批次（唯一事实来源）；父行的日期/已发量由 DB 触发器从这里派生
    supabase.from('po_shipment').select('id, po_id, qty, ship_date, delivery_date, notes')
      .order('ship_date', { ascending: true, nullsFirst: true }).order('id'),
    // 每个 PO 的文档数（供 📎 角标）；文件本体在 Storage，此处只数元数据行
    supabase.from('po_document').select('po_number'),
    supabase.from('sku').select('id, code, name, ean').eq('is_active', true).order('code'),
    supabase.from('country').select('id, code, name_en, flag_emoji, currency').eq('is_active', true).order('sort_order'),
    supabase.from('ka').select('id, name, country_id, fd').eq('is_active', true).order('name'),
    supabase.from('po_freight').select('po_number, delivery_fee, currency'),   // 实际运费（按 PO）
  ])
  // FD 出货价查表：`${sku_id}|${country_id}|${fd}` → 单价（新建 PO 时按 国家×渠道(FD)×SKU 自动带价）
  const { data: fdPriceRows } = await supabase.from('sku_fd_price').select('sku_id, country_id, fd, fd_buying_price').range(0, 99999)
  const fdPrice: Record<string, number> = {}
  ;(fdPriceRows ?? []).forEach((r: any) => { if (r.fd_buying_price != null) fdPrice[`${r.sku_id}|${r.country_id}|${r.fd}`] = Number(r.fd_buying_price) })

  // 货号别名（Add PO 解析时按 EAN / alias / 货号精确匹配；匹配链同 scripts/weekly-po-import.js）
  const { data: aliasRows } = await supabase.from('sku_alias').select('alias_norm, sku_id').range(0, 99999)
  const skuAlias = (aliasRows ?? []).map((a: any) => ({ alias_norm: String(a.alias_norm), sku_id: Number(a.sku_id) }))

  if (error) {
    return (
      <div className="p-6">
        <div className="bg-red-50 border border-red-200 rounded-lg p-4 text-red-700">Failed to load: {error.message}</div>
      </div>
    )
  }

  // 取消原因：po_leadtime slot b0_cancel（与履约看板同一份）
  const { data: cancelList } = await supabase.from('po_leadtime').select('po_line_id, value').eq('slot', 'b0_cancel')
  const cancelReason = new Map<number, string>()
  ;(cancelList ?? []).forEach((c: any) => { if (c.value) cancelReason.set(c.po_line_id, c.value) })

  // 丢货等异常记录(po_exception)：与 Cancelled 同车道展示
  const { data: excList } = await supabase.from('po_exception').select('id, po_line_id, kind, qty, occurred_on, reason, resend_ship_date, resend_delivery_date').order('occurred_on', { ascending: false })
  const exceptions = (excList ?? []).map((e: any) => ({ id: e.id, po_line_id: e.po_line_id, kind: e.kind, qty: Number(e.qty), occurred_on: e.occurred_on, reason: e.reason ?? null, resend_ship_date: e.resend_ship_date ?? null, resend_delivery_date: e.resend_delivery_date ?? null }))

  const rows: OpsRow[] = (pos ?? []).map((r: any) => ({
    id: r.id,
    po_date: r.po_date,
    po_number: r.po_number,
    notes: r.notes,
    ship_date: r.ship_date,
    delivery_date: r.delivery_date,
    po_status: r.po_status,
    qty: r.qty_ordered,
    delivered_qty: r.delivered_qty,
    fd_buying_price: r.fd_buying_price,
    turnover: r.turnover,
    currency: r.currency,
    sku_code: r.sku?.code ?? '',
    sku_name: r.sku?.name ?? '',
    ean: r.sku?.ean ?? null,
    box_qty: r.sku?.box_qty ?? null,
    carton_gross_kg: r.sku?.carton_gross_kg ?? null,
    carton_dim_cm: r.sku?.carton_dim_cm ?? null,
    cartons_per_pallet: r.sku?.cartons_per_pallet ?? null,
    pallet_gross_kg: r.sku?.pallet_gross_kg ?? null,
    colorbox_dim_cm: r.sku?.colorbox_dim_cm ?? null,
    country_code: r.country?.code ?? '',
    country_flag: r.country?.flag_emoji ?? '',
    ka_name: r.ka?.name ?? null,
    cancel_reason: cancelReason.get(r.id) ?? null,
  }))

  const batches: Batch[] = (shipList ?? []).map((b: any) => ({
    id: b.id, po_id: b.po_id, qty: Number(b.qty),
    ship_date: b.ship_date, delivery_date: b.delivery_date, notes: b.notes,
  }))

  // po_number → 文档数
  const docCounts: Record<string, number> = {}
  ;(docList ?? []).forEach((d: any) => { if (d.po_number) docCounts[d.po_number] = (docCounts[d.po_number] ?? 0) + 1 })

  const skus: SkuOpt[] = (skuList ?? []).map((s: any) => ({ id: s.id, code: s.code, name: s.name, ean: s.ean ?? null }))
  const countries: CountryOpt[] = (countryList ?? []).map((c: any) => ({ id: c.id, code: c.code, name: c.name_en, flag: c.flag_emoji, currency: c.currency }))
  const kas: KaOpt[] = (kaList ?? []).map((k: any) => ({ id: k.id, name: k.name, country_id: k.country_id, fd: k.fd }))
  // 实际运费：po_number → { fee, currency }
  const freight: Record<string, { fee: number | null; currency: string | null }> = {}
  ;(freightList ?? []).forEach((f: any) => { freight[f.po_number] = { fee: f.delivery_fee != null ? Number(f.delivery_fee) : null, currency: f.currency ?? null } })

  // 各币种 → EUR 的换算因子（EUR=1），供运费币种切换用
  const fxToEur: Record<string, number> = { EUR: 1, PLN: plnToEur, CNY: cnyToEur }

  return <PoShipmentView rows={rows} batches={batches} docCounts={docCounts} plnToEur={plnToEur} skus={skus} skuAlias={skuAlias} countries={countries} kas={kas} freight={freight} fxToEur={fxToEur} fdPrice={fdPrice} exceptions={exceptions} />
}

export const metadata = { title: 'Shipment Workflow · INIU ERP' }
