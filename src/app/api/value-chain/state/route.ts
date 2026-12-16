import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { getCurrentUser } from '@/lib/auth/current-user'
import { chanKey, MARGIN_COLS, num, stripColor, type MarginKey } from '@/lib/value-chain/shared'

export const dynamic = 'force-dynamic'
export const revalidate = 0

/**
 * 价值链总表的全部数据（public/value-chain-table.html 启动时拉一次）。
 *
 *   md —— 基准：RRP 来自 ERP 的 sku_country_pricing；毛利率来自 vc_margin（导入值）
 *   db —— 覆盖值：rrpc（vc_rrp_override）、chanOv（vc_margin_override）
 *
 * 仅 admin。数据层另有 RLS（is_admin()）兜底。
 */
export async function GET() {
  try {
    const me = await getCurrentUser()
    if (!me.isAdmin) return NextResponse.json({ error: '仅管理员可用' }, { status: 403 })
    const supabase = createClient()

    const all = <T,>(q: PromiseLike<{ data: T[] | null; error: any }>) =>
      Promise.resolve(q).then(r => { if (r.error) throw new Error(r.error.message); return r.data ?? [] })

    const [skus, countries, rrps, channels, margins, marginOv, rrpOv, vcModels] = await Promise.all([
      all<any>(supabase.from('sku').select('id, code, category').range(0, 9999)),
      all<any>(supabase.from('country').select('id, code')),
      all<any>(supabase.from('sku_country_pricing').select('sku_id, country_id, rrp').range(0, 9999)),
      all<any>(supabase.from('vc_channel').select('id, country_code, name, vat, currency').eq('is_active', true).order('sort_order').order('name')),
      all<any>(supabase.from('vc_margin').select('channel_id, model, category, ka_buying, fd_margin, ka_front, ka_back').range(0, 9999)),
      all<any>(supabase.from('vc_margin_override').select('channel_id, model, ka_buying, fd_margin, ka_front, ka_back').range(0, 9999)),
      all<any>(supabase.from('vc_rrp_override').select('country_code, model, rrp').range(0, 9999)),
      all<any>(supabase.from('vc_model').select('model, category').range(0, 9999)),
    ])

    const ccById: Record<number, string> = {}
    countries.forEach(c => { ccById[c.id] = c.code })
    const skuById: Record<number, any> = {}
    skus.forEach(s => { skuById[s.id] = s })

    const md: any = { rrp: {}, cat: {}, marg: {}, catm: {}, vat: {}, cur: {}, conf: {} }
    // 型号 → 品类：先用 vc_model（含 ERP 没有 SKU 的型号），ERP 的 sku.category 优先覆盖
    vcModels.forEach(m => { if (m.category) md.cat[m.model] = m.category })
    skus.forEach(s => { if (s.category) md.cat[stripColor(s.code)] = s.category })
    // RRP：同一型号不同颜色若价格不同，取最先出现的一个（目前没有不一致）
    rrps.forEach(r => {
      const cc = ccById[r.country_id]; const s = skuById[r.sku_id]; const v = num(r.rrp)
      if (!cc || !s || v == null) return
      const m = stripColor(s.code)
      ;(md.rrp[cc] ??= {})
      if (md.rrp[cc][m] == null) md.rrp[cc][m] = v
    })
    const chKeyById: Record<number, string> = {}
    channels.forEach(ch => {
      const key = chanKey(ch.country_code, ch.name)
      chKeyById[ch.id] = key
      md.vat[ch.country_code] ??= Number(ch.vat)
      if (ch.currency && ch.currency !== 'EUR') md.cur[ch.country_code] = ch.currency
      if (ch.name) { md.marg[key] ??= {}; md.catm[key] ??= {} }
      md.rrp[ch.country_code] ??= {}
    })
    margins.forEach(r => {
      const key = chKeyById[r.channel_id]; if (!key || !md.marg[key]) return
      const row = [num(r.ka_buying), num(r.fd_margin), num(r.ka_front), num(r.ka_back)]
      if (r.model) md.marg[key][r.model] = row
      else if (r.category) md.catm[key][r.category] = row
    })

    const db: any = { rrpc: {}, chanOv: {} }
    rrpOv.forEach(r => {
      const v = num(r.rrp); if (v == null) return
      db.rrpc[`${r.country_code}|${r.model}`] = v
      // 覆盖值与 ERP 价格表不同 → 页面上标「RRP 待确认」
      const erp = md.rrp[r.country_code]?.[r.model]
      if (erp != null && Math.abs(erp - v) > 1e-9) md.conf[`${r.country_code}|${r.model}`] = erp
    })
    marginOv.forEach(r => {
      const key = chKeyById[r.channel_id]; if (!key) return
      const o: Record<string, number> = {}
      ;(Object.keys(MARGIN_COLS) as MarginKey[]).forEach(k => { const v = num(r[MARGIN_COLS[k]]); if (v != null) o[k] = v })
      db.chanOv[`${key}|${r.model}`] = o
    })

    return NextResponse.json({ md, db })
  } catch (e: any) {
    console.error('[value-chain/state]', e)
    return NextResponse.json({ error: e?.message ?? '加载失败' }, { status: 500 })
  }
}
