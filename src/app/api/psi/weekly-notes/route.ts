import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { getCurrentUser } from '@/lib/auth/current-user'

export const dynamic = 'force-dynamic'
export const revalidate = 0

const KINDS = ['driver', 'reason', 'action']
const MAX_LENGTH = 1000

/**
 * Weekly Analysis 里手写的内容（psi_weekly_note）。
 *   driver = 谁带动的，reason = 我的判断，action = 动作；每个渠道×SKU×周×类型一条。
 * 读按 country 隔离，写仅 admin，都由 RLS 兜底。
 */
export async function GET() {
  try {
    const me = await getCurrentUser()
    const supabase = createClient()
    const notes = await fetchAllRows((from, to) => supabase.from('psi_weekly_note')
      .select('ka_id, sku_id, week_label, kind, body', { count: 'exact' })
      .order('id')
      .range(from, to))
    return NextResponse.json({ ok: true, canEdit: me.isAdmin && me.isActive, notes }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err: any) {
    if (err?.digest?.startsWith?.('NEXT_REDIRECT')) throw err
    return NextResponse.json({ error: err?.message ?? String(err) }, { status: 500 })
  }
}

/** 保存一条；body 为空表示删除。 */
export async function PUT(request: Request) {
  try {
    const me = await getCurrentUser()
    if (!me.isAdmin || !me.isActive) return NextResponse.json({ error: '仅管理员可以填写' }, { status: 403 })

    const input = await request.json().catch(() => null)
    const kaId = input?.ka_id, skuId = input?.sku_id, week = input?.week_label, kind = input?.kind
    const body = typeof input?.body === 'string' ? input.body.trim() : null
    if (!Number.isInteger(kaId) || !Number.isInteger(skuId) || !/^\d{4}W\d{2}$/.test(String(week)) ||
        !KINDS.includes(kind) || body === null || body.length > MAX_LENGTH) {
      return NextResponse.json({ error: '参数不正确' }, { status: 400 })
    }

    const supabase = createClient()
    if (!body) {
      const { error } = await supabase.from('psi_weekly_note').delete()
        .match({ ka_id: kaId, sku_id: skuId, week_label: week, kind })
      if (error) throw new Error(error.message)
      return NextResponse.json({ ok: true })
    }

    const { data: ka, error: kaError } = await supabase.from('ka').select('country_id').eq('id', kaId).maybeSingle()
    if (kaError) throw new Error(kaError.message)
    if (!ka) return NextResponse.json({ error: '渠道不存在' }, { status: 400 })

    const { error } = await supabase.from('psi_weekly_note').upsert({
      country_id: ka.country_id, ka_id: kaId, sku_id: skuId, week_label: week, kind, body,
      updated_by: me.userId, updated_at: new Date().toISOString(),
    }, { onConflict: 'ka_id,sku_id,week_label,kind' })
    if (error) throw new Error(error.message)
    return NextResponse.json({ ok: true })
  } catch (err: any) {
    if (err?.digest?.startsWith?.('NEXT_REDIRECT')) throw err
    return NextResponse.json({ error: err?.message ?? String(err) }, { status: 500 })
  }
}
