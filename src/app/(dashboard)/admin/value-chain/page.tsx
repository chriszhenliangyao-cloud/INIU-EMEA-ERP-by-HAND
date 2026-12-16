import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getCurrentUser } from '@/lib/auth/current-user'
import { ValueChainView, type VcRow } from './value-chain-view'

/**
 * /admin/value-chain — 价值链（DEMO，admin only）
 *
 * 与 OP 的「价值链测算」分工：OP 用预设 margin 做事前测算；ERP 这页用真实数据做事后对照。
 * 每行 = 一个 SKU × 一个出货渠道（FD / 直供 KA），全部折成 EUR/件：
 *
 *   RRP(含税) → RRP 不含税 → 渠道加价(KA+FD 合计) → FD 采购价(价目表)
 *            → 实际 PO 均价(当年、不含取消) → − 实际运费/件 → 到手价 → − BOM → GP
 *
 * GP% = GP ÷ 到手价（与 OP 的 gpPercent 同口径），阈值沿用 OP：≥30% 良好 / 20–30% 预警 / <20% 危险。
 * 数据来源：sku_country_pricing(RRP) · sku_fd_price(价目表) · ka.vat · sku.bom_cost_rmb ·
 *           channel_po(实际成交) · po_freight(实际运费，按 PO 件数摊到每件)。
 */

async function getToEur(base: string, fallback: number): Promise<number> {
  const WEEK = 60 * 60 * 24 * 7
  const sources = [
    `https://api.frankfurter.dev/v1/latest?base=${base}&symbols=EUR`,
    `https://open.er-api.com/v6/latest/${base}`,
  ]
  for (const url of sources) {
    try {
      const res = await fetch(url, { next: { revalidate: WEEK } })
      if (!res.ok) continue
      const j: any = await res.json()
      const r = j?.rates?.EUR
      if (typeof r === 'number' && r > 0 && r < 5) return r
    } catch { /* 试下一个源 */ }
  }
  return fallback
}

export default async function ValueChainPage({ searchParams }: { searchParams?: { year?: string } }) {
  const me = await getCurrentUser()
  if (!me.isAdmin) redirect('/po')

  const supabase = createClient()
  const year = Number(searchParams?.year) || new Date().getFullYear()

  const [{ data: skus }, { data: countries }, { data: kas }, { data: rrps }, { data: fdPrices }, { data: pos }, { data: freights }, plnToEur, cnyToEur, sekToEur] = await Promise.all([
    supabase.from('sku').select('id, code, name, category, sort_order, bom_cost_rmb').eq('is_active', true).order('sort_order').order('code'),
    supabase.from('country').select('id, code, flag_emoji, sort_order').eq('is_active', true).order('sort_order'),
    supabase.from('ka').select('id, name, country_id, ka_type, vat, fd').eq('is_active', true),
    supabase.from('sku_country_pricing').select('sku_id, country_id, rrp, currency').range(0, 9999),
    supabase.from('sku_fd_price').select('sku_id, country_id, fd, fd_buying_price, currency').range(0, 9999),
    supabase.from('channel_po').select('po_number, ka_id, sku_id, qty_ordered, turnover, currency, po_date')
      .or('po_status.is.null,po_status.neq.cancelled').range(0, 49999),
    supabase.from('po_freight').select('po_number, delivery_fee, currency').range(0, 9999),
    getToEur('PLN', 0.23), getToEur('CNY', 0.13), getToEur('SEK', 0.09),
  ])

  const fx: Record<string, number> = { EUR: 1, PLN: plnToEur, CNY: cnyToEur, SEK: sekToEur }
  const toEur = (v: any, ccy: string | null | undefined) => (Number(v) || 0) * (fx[ccy ?? 'EUR'] ?? 1)
  const normPo = (s: any) => String(s ?? '').replace(/\.0$/, '')

  const countryById: Record<number, any> = {}
  ;(countries ?? []).forEach((c: any) => { countryById[c.id] = c })
  const kaById: Record<number, any> = {}
  ;(kas ?? []).forEach((k: any) => { kaById[k.id] = k })

  // 每张 PO 的总件数（全量，不限年份）→ 运费/件
  const poUnits: Record<string, number> = {}
  ;(pos ?? []).forEach((p: any) => { const k = normPo(p.po_number); poUnits[k] = (poUnits[k] ?? 0) + (Number(p.qty_ordered) || 0) })
  const freightPerUnit: Record<string, number> = {}
  ;(freights ?? []).forEach((f: any) => { const k = normPo(f.po_number); const u = poUnits[k]; if (u > 0) freightPerUnit[k] = toEur(f.delivery_fee, f.currency || 'EUR') / u })

  // 当年实际成交：按 渠道(ka) × SKU 聚合
  type Agg = { qty: number; value: number; fQty: number; fFee: number }
  const actual: Record<string, Agg> = {}
  const kaFreight: Record<number, { qty: number; fee: number }> = {}
  ;(pos ?? []).forEach((p: any) => {
    if (String(p.po_date).slice(0, 4) !== String(year)) return
    const qty = Number(p.qty_ordered) || 0
    const a = (actual[`${p.ka_id}:${p.sku_id}`] ??= { qty: 0, value: 0, fQty: 0, fFee: 0 })
    a.qty += qty; a.value += toEur(p.turnover, p.currency)
    const fpu = freightPerUnit[normPo(p.po_number)]
    if (fpu != null) {
      a.fQty += qty; a.fFee += fpu * qty
      const kf = (kaFreight[p.ka_id] ??= { qty: 0, fee: 0 }); kf.qty += qty; kf.fee += fpu * qty
    }
  })

  // 渠道清单：价目表里的 (国家, FD) → 对应 KA；再加上当年有 PO 但没有价目表的直供 KA
  const fdToKa = (countryId: number, fd: string) => {
    const list = (kas ?? []).filter((k: any) => k.country_id === countryId)
    return list.find((k: any) => k.ka_type === 'distributor' && k.fd === fd)
      ?? list.find((k: any) => k.name.toLowerCase() === fd.replace(/\(.*\)/, '').trim().toLowerCase())
  }
  const channels: Record<number, { kaId: number; fd: string | null }> = {}
  ;(fdPrices ?? []).forEach((f: any) => { const k = fdToKa(f.country_id, f.fd); if (k) channels[k.id] = { kaId: k.id, fd: f.fd } })
  Object.keys(actual).forEach(key => { const kaId = Number(key.split(':')[0]); if (kaById[kaId] && !channels[kaId]) channels[kaId] = { kaId, fd: null } })

  const rrpBy: Record<string, any> = {}
  ;(rrps ?? []).forEach((r: any) => { rrpBy[`${r.sku_id}:${r.country_id}`] = r })
  const listBy: Record<string, any> = {}
  ;(fdPrices ?? []).forEach((f: any) => { listBy[`${f.sku_id}:${f.country_id}:${f.fd}`] = f })

  const rows: VcRow[] = []
  Object.values(channels).forEach(ch => {
    const ka = kaById[ch.kaId]; const c = countryById[ka.country_id]; if (!c) return
    const kf = kaFreight[ka.id]
    ;(skus ?? []).forEach((s: any) => {
      const list = ch.fd ? listBy[`${s.id}:${ka.country_id}:${ch.fd}`] : null
      const a = actual[`${ka.id}:${s.id}`]
      if (!list && !a) return
      const rrp = rrpBy[`${s.id}:${ka.country_id}`]
      rows.push({
        key: `${ka.id}:${s.id}`,
        country: c.code, flag: c.flag_emoji, channel: ka.name,
        sku: s.code, name: s.name, category: s.category || '—',
        vat: ka.vat != null ? Number(ka.vat) / 100 : null,
        rrp: rrp ? toEur(rrp.rrp, rrp.currency) : null,
        rrpLocal: rrp ? Number(rrp.rrp) : null, rrpCcy: rrp?.currency ?? null,
        listPrice: list ? toEur(list.fd_buying_price, list.currency) : null,
        actualPrice: a && a.qty > 0 ? a.value / a.qty : null,
        units: a?.qty ?? 0,
        freight: a && a.fQty > 0 ? a.fFee / a.fQty : (kf && kf.qty > 0 ? kf.fee / kf.qty : null),
        freightEstimated: !(a && a.fQty > 0),
        freightCoverage: a && a.qty > 0 ? a.fQty / a.qty : 0,
        bom: s.bom_cost_rmb != null ? Number(s.bom_cost_rmb) * cnyToEur : null,
      })
    })
  })

  return <ValueChainView rows={rows} year={year} fx={{ PLN: plnToEur, CNY: cnyToEur, SEK: sekToEur }} />
}
