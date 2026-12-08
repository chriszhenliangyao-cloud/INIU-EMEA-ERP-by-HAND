import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { getCurrentUser } from '@/lib/auth/current-user'
import { matchesSavedShipments, officeProfile, validBigbenHsCode, validatedPicks } from '@/lib/shipping-docs/selection'
import { generateShipmentZip, shipmentZipName } from '@/lib/shipping-docs/generate'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
const failure = (error: string, status: number) => NextResponse.json({error},{status})

export async function POST(request: NextRequest) {
  const me=await getCurrentUser()
  if(!me.isAdmin||!me.isActive)return failure('没有发货资料权限。',403)
  let date: string, picks: ReturnType<typeof validatedPicks>
  try {
    const body=await request.json()
    date=String(body?.date||'')
    const stamp=new Date(date+'T00:00:00Z')
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(stamp.valueOf())||stamp.toISOString().slice(0,10)!==date)throw new Error('发货日期无效。')
    picks=validatedPicks(body?.picks)
  } catch(e) { return failure(e instanceof Error?e.message:'发货资料输入无效。',400) }
  const db=createClient()
  const historical=picks[0].shipment_id!==undefined
  if(historical){
    const {data:confirmed,error:confirmError}=await db.from('po_shipment').select('id,po_id,qty,ship_date')
      .in('id',picks.map(p=>p.shipment_id!))
    if(confirmError||!confirmed||!matchesSavedShipments(picks,confirmed,date))
      return failure('已发批次、日期或数量有变化，请重新选择批次。',409)
  }
  const {data:rows,error}=await db.from('channel_po')
    .select('id,po_number,ka_id,country_id,po_status,qty_ordered,delivered_qty,ka:ka_id(name),sku:sku_id(code,name,ean,box_qty,carton_dim_cm)')
    .in('id',picks.map(p=>p.po_id))
  if(error||!rows||rows.length!==picks.length)return failure('无法核对所选发货行，请刷新后重试。',409)
  type Row={id:number;po_number:string|null;ka_id:number|null;country_id:number;po_status:string|null;qty_ordered:number;delivered_qty:number|null;ka:{name:string}|null;sku:{code:string;name:string;ean:string|null;box_qty:number|null;carton_dim_cm:string|null}|null}
  const byId=new Map((rows as unknown as Row[]).map(r=>[r.id,r]))
  const first=byId.get(picks[0].po_id)
  const po=first?.po_number, profile=officeProfile(first?.ka?.name), kaId=first?.ka_id
  if(!po||!profile||!kaId)return failure('这张 PO 没有已验证的客户发货资料模板。',422)
  const {data:cfg,error:cfgError}=await db.from('ka_shipping_config').select('ka_id').eq('ka_id',kaId).maybeSingle()
  if(cfgError||!cfg)return failure('客户的发货资料配置未就绪。',422)
  const lines=[]
  for(const pick of picks){
    const row=byId.get(pick.po_id)
    if(!row||!row.sku?.code||!row.sku.name||row.po_number!==po||row.ka_id!==kaId||row.country_id!==first.country_id||(!historical && (row.po_status==='cancelled'||row.po_status==='new'||pick.qty>Number(row.qty_ordered)-Number(row.delivered_qty||0))))
      return failure('PO 行状态或剩余数量已变化，请刷新后重试。',409)
    if(profile==='Bigben'&&!validBigbenHsCode(pick.reference))return failure(row.sku.code+'：请核对并填写本次 Bigben PO 上该 SKU 的 HS Code。',422)
    if(profile==='ICP'&&!pick.reference)return failure(row.sku.code+'：请填写已核对的 ICP 客户货号。',422)
    lines.push({...pick,sku:row.sku.code,name:row.sku.name,ean:row.sku.ean||'',ordered:Number(row.qty_ordered),standardCartonUnits:row.sku.box_qty,standardCartonSize:row.sku.carton_dim_cm})
  }
  try{
    const zip=await generateShipmentZip({profile,po,date,lines})
    if(zip.length>4_000_000)return failure('资料太大，请拆分发货批次。',422)
    return new NextResponse(new Uint8Array(zip),{headers:{'Content-Type':'application/zip','Cache-Control':'no-store',
      'Content-Disposition':`attachment; filename="${shipmentZipName(po,date)}"`}})
  }catch(e){
    console.error('[shipping-docs] generation failed', e instanceof Error ? e.message : e)
    return failure('生成发货资料失败，发货记录未变更。',500)
  }
}

