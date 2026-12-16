import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { getCurrentUser } from '@/lib/auth/current-user'
import { MARGIN_COLS, num, splitChanKey, type MarginKey } from '@/lib/value-chain/shared'

export const dynamic = 'force-dynamic'

/**
 * 价值链总表的保存接口。页面每次改动后，把「和上次已保存状态的差异」发过来：
 *   { ops: [{ s: 'rrpc' | 'chanOv', k: 键, v: 新值 | null(=删除，回到基准值) }, ...] }
 *
 *   rrpc   键 'ES|WAL131'       → vc_rrp_override（不改动 ERP 的 sku_country_pricing）
 *   chanOv 键 'ES|PCC|P75-P1'   → vc_margin_override（不改动导入的 vc_margin）
 *
 * 仅 admin；RLS 同样只放行 admin。
 */
type Op = { s: string; k: string; v: any }

export async function POST(req: Request) {
  try {
    const me = await getCurrentUser()
    if (!me.isAdmin) return NextResponse.json({ error: '仅管理员可用' }, { status: 403 })
    const body = await req.json().catch(() => null)
    const ops: Op[] = Array.isArray(body?.ops) ? body.ops : []
    if (ops.length > 2000) return NextResponse.json({ error: '一次改动太多' }, { status: 400 })

    const supabase = createClient()
    const stamp = { updated_at: new Date().toISOString(), updated_by: me.userId }
    const run = async (q: PromiseLike<{ error: any }>) => { const { error } = await q; if (error) throw new Error(error.message) }

    const { data: chans, error: chErr } = await supabase.from('vc_channel').select('id, country_code, name')
    if (chErr) throw new Error(chErr.message)
    const chanId = (key: string): number => {
      const { cc, name } = splitChanKey(key)
      const c = (chans ?? []).find((x: any) => x.country_code === cc && x.name === name)
      if (!c) throw new Error(`找不到渠道「${key}」`)
      return Number(c.id)
    }

    for (const op of ops) {
      const k = String(op?.k ?? ''), v = op?.v
      if (!k) continue
      if (op.s === 'rrpc') {
        const { cc, name: model } = splitChanKey(k)
        const n = num(v)
        if (n == null) await run(supabase.from('vc_rrp_override').delete().eq('country_code', cc).eq('model', model))
        else {
          await run(supabase.from('vc_model').upsert({ model }, { onConflict: 'model', ignoreDuplicates: true }))
          await run(supabase.from('vc_rrp_override').upsert({ country_code: cc, model, rrp: n, ...stamp }, { onConflict: 'country_code,model' }))
        }
      } else if (op.s === 'chanOv') {
        const i = k.indexOf('|'), j = k.indexOf('|', i + 1)
        if (i < 0 || j < 0) throw new Error('渠道键不对')
        const cid = chanId(k.slice(0, j)), model = k.slice(j + 1)
        if (v == null) await run(supabase.from('vc_margin_override').delete().eq('channel_id', cid).eq('model', model))
        else {
          // 空对象 = 「＋ 型号」新增的行，先占位，四个毛利率都为空
          const row: any = { channel_id: cid, model, ...stamp }
          ;(Object.keys(MARGIN_COLS) as MarginKey[]).forEach(key => { row[MARGIN_COLS[key]] = num(v[key]) })
          await run(supabase.from('vc_model').upsert({ model }, { onConflict: 'model', ignoreDuplicates: true }))
          await run(supabase.from('vc_margin_override').upsert(row, { onConflict: 'channel_id,model' }))
        }
      } else {
        throw new Error(`未知的分区 ${op.s}`)
      }
    }
    return NextResponse.json({ ok: true, n: ops.length })
  } catch (e: any) {
    console.error('[value-chain/sync]', e)
    return NextResponse.json({ error: e?.message ?? '保存失败' }, { status: 500 })
  }
}
