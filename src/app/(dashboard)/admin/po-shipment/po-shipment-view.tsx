'use client'

import { Fragment, useMemo, useRef, useState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import { fmtNum } from '@/lib/utils'
import { fmtMoney, stageOf, toEUR, convertMoney, type Batch, type OpsRow, type Stage } from '../../po/_ops'
import { PoDocsModal } from './po-docs-modal'
import { bigbenHsBySku, officeProfile, shipmentQuantityLimit, suggestedCartons, validBigbenHsCode, validatedPicks, type PackingGroup, type ShipmentPick, type SavedShipmentRef, type ShipmentSelection } from '@/lib/shipping-docs/selection'
import { extractLines, parsePo, type SkuDict } from '@/lib/po-parse'
import { loadPdfjs } from '@/lib/po-pdf-client'
import { ImportPoModal, type SkuAlias } from './import-po-modal'
import { buildXlsx, downloadXlsx, type XlsxCell, type XlsxMerge, type XlsxStyle } from '@/lib/xlsx'

export type SkuOpt = { id: number; code: string; name: string; ean?: string | null }
export type CountryOpt = { id: number; code: string; name: string; flag: string; currency?: string | null }
export type KaOpt = { id: number; name: string; country_id: number; fd?: string | null }
// FD 出货价查表：`${sku_id}|${country_id}|${fd}` → 单价
export type FdPriceMap = Record<string, number>
// 异常记录（目前只有丢货）：与 Cancelled 同车道展示，不改 PO 数量/金额
export type PoException = { id: number; po_line_id: number; kind: string; qty: number; occurred_on: string; reason: string | null; resend_ship_date: string | null; resend_delivery_date: string | null }

type StageMeta = { key: Stage; icon: string; label: string; a: string; bg: string; bd: string; tx: string; desc: string }
const STAGES: Record<Stage, StageMeta> = {
  new:       { key: 'new',       icon: '🆕', label: 'New PO',    a: '#6366f1', bg: '#eef2ff', bd: '#c7d2fe', tx: '#4338ca', desc: '刚导入 / 手动新建、且尚未发货的单，等待核对。Confirm 进入待发；也可直接作废。' },
  toship:    { key: 'toship',    icon: '📦', label: 'To Ship',   a: '#f59e0b', bg: '#fffbeb', bd: '#fde68a', tx: '#b45309', desc: '已确认、等待发货。全发→Mark shipped；只发一部分→Partial（剩余量转入 Partial 车道继续跟）；客户取消→Cancel。' },
  shipped:   { key: 'shipped',   icon: '✈️', label: 'Shipped',   a: '#10b981', bg: '#ecfdf5', bd: '#a7f3d0', tx: '#047857', desc: '已全部发出、在途。展开逐批录入送达日；全部批次都送达即自动归入 Delivered。' },
  delivered: { key: 'delivered', icon: '📬', label: 'Delivered', a: '#64748b', bg: '#f8fafc', bd: '#e2e8f0', tx: '#475569', desc: '发满且全部批次都已送达 = 自动完成。展开可追溯每张 PO 下每个 SKU 的每一批发运。' },
  partial:   { key: 'partial',   icon: '◑',  label: 'Partial',   a: '#0ea5e9', bg: '#f0f9ff', bd: '#bae6fd', tx: '#0369a1', desc: '部分已发，Remaining 为仍待发的未结量（open）。展开可给已发批次录送达日；可多次 Ship remaining 分批发货，发完自动归 Shipped。' },
  cancelled: { key: 'cancelled', icon: '✗',  label: 'Cancelled / Exception', a: '#f43f5e', bg: '#fff1f2', bd: '#fecdd3', tx: '#be123c', desc: '已取消 / 异常（取消的数量和金额不计入订单总数）。取消的行可 Reopen 退回待发；Shipped 里记录的丢货异常也列在这里，可撤销。' },
}

// To Ship 账龄：距 PO 日多少天。>14 黄，>30 红。
const daysSince = (d: string) => Math.max(0, Math.round((Date.now() - new Date(d + 'T00:00:00').getTime()) / 86400000))
const ageTone = (n: number) => n > 30 ? 'bg-rose-50 text-rose-700' : n > 14 ? 'bg-amber-50 text-amber-700' : 'bg-gray-100 text-gray-500'

// ISO 周工具：周台账按 ISO 周（周一起）分组
const isoWeekKey = (iso: string): string => {
  const t = new Date(iso + 'T00:00:00Z')
  const day = t.getUTCDay() || 7
  t.setUTCDate(t.getUTCDate() + 4 - day)              // 移到本周四 → 决定属于哪个 ISO 年/周
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1))
  const wk = Math.ceil(((t.getTime() - y0.getTime()) / 86400000 + 1) / 7)
  return `${t.getUTCFullYear()}-W${String(wk).padStart(2, '0')}`
}
const isoMonday = (iso: string): string => {
  const d = new Date(iso + 'T00:00:00Z')
  const day = d.getUTCDay() || 7
  d.setUTCDate(d.getUTCDate() - day + 1)
  return d.toISOString().slice(0, 10)
}

export function PoShipmentView({ rows, batches, docCounts, plnToEur, skus, skuAlias = [], countries, kas, freight, fxToEur, fdPrice = {}, exceptions = [] }: {
  rows: OpsRow[]; batches: Batch[]; docCounts: Record<string, number>; plnToEur: number; skus: SkuOpt[]; skuAlias?: SkuAlias[]; countries: CountryOpt[]; kas: KaOpt[]
  freight: Record<string, { fee: number | null; currency: string | null }>
  fxToEur: Record<string, number>
  fdPrice?: FdPriceMap
  exceptions?: PoException[]
}) {
  const supabase = useRef(createClient()).current
  const router = useRouter()
  const today = useRef(new Date().toISOString().slice(0, 10)).current

  const [latestShipmentDocs, setLatestShipmentDocs] = useState<{url: string; filename: string} | null>(null)
  const bulkSubmitting = useRef(false)
  const docsSubmitting = useRef(false)
  const [savedDocBatches, setSavedDocBatches] = useState<SavedShipmentRef[] | null>(null)
  const [docHistoryPo, setDocHistoryPo] = useState<string | null>(null)
  useEffect(() => () => { if (latestShipmentDocs) URL.revokeObjectURL(latestShipmentDocs.url) }, [latestShipmentDocs])
  const [active, setActive] = useState<Stage>('toship')
  const [busy, setBusy] = useState<string | null>(null)     // 'line:12' / 'grp:PO123'
  const [dates, setDates] = useState<Record<string, string>>({})   // 行/组 → 发货日
  const [poSearch, setPoSearch] = useState('')
  const [kaFilter, setKaFilter] = useState('')
  const [open, setOpen] = useState<Set<string>>(new Set())  // 展开的组 / 行
  const [addOpen, setAddOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)   // 📄 Add PO（上传 PDF 自动解析）
  const [exportOpen, setExportOpen] = useState(false)
  const [poDetailsOpen, setPoDetailsOpen] = useState(false)
  const [docsPo, setDocsPo] = useState<string | null>(null)
  const poSkuDict = useMemo<SkuDict>(() => {
    const byId=new Map(skus.map(s=>[s.id,s.code]))
    const alias: Record<string,string> = Object.create(null)
    for(const a of skuAlias) {
      const code=byId.get(a.sku_id)
      if(code) alias[a.alias_norm]=code
    }
    return {skus,alias}
  },[skus,skuAlias])
  const [bulkShipGrp, setBulkShipGrp] = useState<Grp | null>(null)   // 打开「选择发货」弹窗的 PO 组
  const [remainingMode, setRemainingMode] = useState<{date:string; leaveOpen:boolean} | null>(null)

  const [ltGroups, setLtGroups] = useState<Grp[] | null>(null)      // 打开交期编辑器的已选 PO
  // 周台账：选中周 + 显示范围（周数）
  const [ledgerWeek, setLedgerWeek] = useState<string | null>(null)
  const [weeksBack, setWeeksBack] = useState(8)

  // ===== 周台账数据：完全由已加载的 rows/batches 现算，router.refresh() 后自动同步 =====
  const rowById = useMemo(() => new Map(rows.map(r => [r.id, r])), [rows])
  type WkPo = { po: string; ka: string | null; ctry: string; flag: string; qty: number; eur: number; lines: number }
  type WkShip = { po: string; ka: string | null; sku: string; qty: number; date: string; delivered: boolean }
  const ledger = useMemo(() => {
    const m = new Map<string, {
      key: string; monday: string
      poSet: Set<string>; inQty: number; inEur: number
      outBatches: number; outQty: number; outDelivered: number
      pos: Map<string, WkPo>; ships: WkShip[]
    }>()
    const slot = (iso: string) => {
      const key = isoWeekKey(iso)
      let s = m.get(key)
      if (!s) { s = { key, monday: isoMonday(iso), poSet: new Set(), inQty: 0, inEur: 0, outBatches: 0, outQty: 0, outDelivered: 0, pos: new Map(), ships: [] }; m.set(key, s) }
      return s
    }
    // 进单：按 po_date
    rows.forEach(r => {
      if (!r.po_date || r.po_status === 'cancelled') return   // 已取消的行不计入进单
      const s = slot(r.po_date)
      const eur = toEUR(r.turnover, r.currency, plnToEur)
      const poKey = r.po_number ?? `(no PO#)-${r.id}`
      s.poSet.add(poKey); s.inQty += r.qty; s.inEur += eur
      const p = s.pos.get(poKey)
      if (p) { p.qty += r.qty; p.eur += eur; p.lines += 1 }
      else s.pos.set(poKey, { po: r.po_number ?? '(no PO#)', ka: r.ka_name, ctry: r.country_code, flag: r.country_flag, qty: r.qty, eur, lines: 1 })
    })
    // 发货：按批次 ship_date
    batches.forEach(b => {
      if (!b.ship_date) return
      const parent = rowById.get(b.po_id)
      const s = slot(b.ship_date)
      s.outBatches += 1; s.outQty += b.qty
      if (b.delivery_date) s.outDelivered += 1
      s.ships.push({
        po: parent?.po_number ?? '(no PO#)', ka: parent?.ka_name ?? null,
        sku: parent?.sku_code ?? '—', qty: b.qty, date: b.ship_date, delivered: !!b.delivery_date,
      })
    })
    return Array.from(m.values()).sort((a, z) => z.key.localeCompare(a.key))
  }, [rows, batches, rowById, plnToEur])

  const shownWeeks = useMemo(() => ledger.slice(0, weeksBack), [ledger, weeksBack])
  const activeWeek = useMemo(
    () => ledger.find(w => w.key === ledgerWeek) ?? shownWeeks[0] ?? null,
    [ledger, ledgerWeek, shownWeeks])

  const batchesByPo = useMemo(() => {
    const m = new Map<number, Batch[]>()
    batches.forEach(b => { const a = m.get(b.po_id); a ? a.push(b) : m.set(b.po_id, [b]) })
    return m
  }, [batches])

  const buckets = useMemo(() => {
    const b: Record<Stage, OpsRow[]> = { new: [], toship: [], shipped: [], delivered: [], partial: [], cancelled: [] }
    rows.forEach(r => b[stageOf(r)].push(r))
    // 已有发货批次的部分发货行：已发出的那部分同时出现在 Shipped（可录送达日），余量仍在 Partial 继续跟
    b.partial.forEach(r => {
      const sent = (batchesByPo.get(r.id) ?? []).reduce((t, x) => t + x.qty, 0)
      if (sent > 0) b.shipped.push({ ...r, qty: sent, partial_total: r.qty })
    })
    Object.values(b).forEach(arr => arr.sort((a, z) => (z.po_date ?? '').localeCompare(a.po_date ?? '')))
    return b
  }, [rows, batchesByPo])

  // KA 筛选（表头下拉，跨车道保留）。选项 = 当前车道里出现的 KA
  const kaOptions = useMemo(
    () => Array.from(new Set([...buckets[active], ...(active === 'cancelled' ? exceptions.map(e => rowById.get(e.po_line_id)).filter(Boolean) as OpsRow[] : [])].map(r => r.ka_name).filter(Boolean) as string[])).sort(),
    [buckets, active, exceptions, rowById])
  const list = useMemo(() => {
    const base = buckets[active]
    const q = poSearch.trim().toLowerCase()
    return base.filter(r =>
      (!q || (r.po_number ?? '').toLowerCase().includes(q)) &&
      (!kaFilter || r.ka_name === kaFilter))
  }, [buckets, active, poSearch, kaFilter])
  const excItems = useMemo(() => {
    const q = poSearch.trim().toLowerCase()
    return exceptions.map(e => ({ e, l: rowById.get(e.po_line_id)! })).filter(x => x.l &&
      (!q || (x.l.po_number ?? '').toLowerCase().includes(q)) && (!kaFilter || x.l.ka_name === kaFilter))
  }, [exceptions, rowById, poSearch, kaFilter])
  const kaProps = { value: kaFilter, onChange: setKaFilter, options: kaOptions }

  const toggle = (k: string) => setOpen(s => { const n = new Set(s); n.has(k) ? n.delete(k) : n.add(k); return n })
  const dateOf = (k: string) => dates[k] || today

  // ===== 写操作。批次是唯一事实来源；父行 ship/delivery/delivered_qty/po_status 由 DB 触发器派生 =====
  const after = (err: any, key: string) => {
    if (err) { setBusy(null); alert(`操作失败: ${err.message}`); return false }
    router.refresh(); return true
  }
  const confirmPo = async (ids: number[], key: string) => {
    setBusy(key)
    const { error } = await supabase.from('channel_po').update({ po_status: null }).in('id', ids)
    after(error, key)
  }
  // 取消原因：存 po_leadtime.b0_cancel（与履约看板同一份）；空=清除
  const saveReason = async (ids: number[], reason: string | null) => {
    const text = (reason ?? '').trim()
    if (!text) return supabase.from('po_leadtime').delete().in('po_line_id', ids).eq('slot', 'b0_cancel')
    return supabase.from('po_leadtime').upsert(ids.map(id => ({ po_line_id: id, slot: 'b0_cancel', value: text })), { onConflict: 'po_line_id,slot' })
  }
  const cancelPo = async (ids: number[], key: string) => {
    if (!confirm(`取消 ${ids.length} 行 PO？\n取消后的数量和金额不再计入订单总数。`)) return
    const reason = prompt('取消原因（可留空）：', '')
    if (reason == null) return
    setBusy(key)
    const { error } = await supabase.from('channel_po').update({ po_status: 'cancelled' }).in('id', ids)
    if (error) { after(error, key); return }
    const { error: e2 } = await saveReason(ids, reason)
    after(e2, key)
  }
  const editReason = async (l: OpsRow, key: string) => {
    const reason = prompt(`${l.po_number} · ${l.sku_code} — 取消原因：`, l.cancel_reason ?? '')
    if (reason == null) return
    setBusy(key)
    const { error } = await saveReason([l.id], reason)
    after(error, key)
  }
  // 丢货记录（Shipped 行）：数量 ≤ 该行已发 − 已记丢货；写 po_exception，不动 PO 数量/金额
  const excByLine = useMemo(() => {
    const m = new Map<number, PoException[]>()
    exceptions.forEach(e => { const a = m.get(e.po_line_id); a ? a.push(e) : m.set(e.po_line_id, [e]) })
    return m
  }, [exceptions])
  const [lossGrp, setLossGrp] = useState<{ grp: Grp; pre: number | null } | null>(null)   // 「丢货补发」弹窗：PO 组 + 预选的行
  const submitLoss = async (items: { po_line_id: number; qty: number }[], reason: string, date: string, key: string) => {
    if (!items.length) { alert('请至少勾选一个 SKU 并填写数量。'); return }
    setBusy(key)
    const { error } = await supabase.from('po_exception').insert(
      items.map(it => ({ po_line_id: it.po_line_id, kind: 'lost', qty: it.qty, occurred_on: date, reason: reason.trim() || null })))
    if (error) { after(error, key); return }
    setLossGrp(null)
    after(null, key)
  }
  const editExcReason = async (e: PoException, key: string) => {
    const reason = prompt('异常原因：', e.reason ?? '')
    if (reason == null) return
    setBusy(key)
    const { error } = await supabase.from('po_exception').update({ reason: reason.trim() || null }).eq('id', e.id)
    after(error, key)
  }
  // 补发进度：补发发货日 → 补发送达日；可逐步回退，最后才是删除记录
  const patchException = async (e: PoException, patch: Partial<Pick<PoException, 'resend_ship_date' | 'resend_delivery_date'>>, key: string) => {
    setBusy(key)
    const { error } = await supabase.from('po_exception').update(patch).eq('id', e.id)
    after(error, key)
  }
  const removeException = async (e: PoException, key: string) => {
    if (!confirm(`撤销这条丢货记录（${e.qty} 件）？`)) return
    setBusy(key)
    const { error } = await supabase.from('po_exception').delete().eq('id', e.id)
    after(error, key)
  }
  // 单行取消：可选取消数量。取消量 = 整行 → 只打 Cancelled 标签；小于整行 → 拆出一条已取消的行，剩余继续跟
  const cancelLine = async (l: OpsRow, key: string) => {
    const max = l.qty - (l.delivered_qty ?? 0)
    if (max <= 0) { alert('这一行已全部发出，没有可取消的数量。'); return }
    const input = prompt(`取消 ${l.sku_code} — 取消数量（可取消 ${max}，默认全部）：`, String(max))
    if (input == null) return
    const n = input.trim() === '' ? max : Math.floor(Number(input))
    if (!Number.isFinite(n) || n <= 0 || n > max) { alert(`请输入 1 到 ${max} 之间的数量。`); return }
    if (n === l.qty) { cancelPo([l.id], key); return }
    if (!confirm(`取消 ${l.sku_code} 的 ${n} 件？\n该行拆成：取消 ${n} 件（Cancelled，不计入总数）+ 剩余 ${l.qty - n} 件继续履约。`)) return
    const reason = prompt('取消原因（可留空）：', '')
    if (reason == null) return
    setBusy(key)
    const { data: newId, error } = await supabase.rpc('cancel_po_qty', { p_line_id: l.id, p_qty: n })
    if (error) { after(error, key); return }
    const { error: e2 } = await saveReason([Number(newId)], reason)
    after(e2, key)
  }
  // 发货 = 新增一条批次（绝不覆盖既有批次的日期）
  const addBatches = async (b: { po_id: number; qty: number; ship_date: string }[], key: string) => {
    setBusy(key)
    const { error } = await supabase.from('po_shipment').insert(b)
    // 发货成功 → 周台账自动跳到这批货所属的那一周
    if (!error && b[0]?.ship_date) setLedgerWeek(isoWeekKey(b[0].ship_date))
    after(error, key)
  }
  const markShipped = (lines: OpsRow[], key: string) => {
    const b = lines.map(l => ({ po_id: l.id, qty: l.qty - (l.delivered_qty ?? 0), ship_date: dateOf(key) })).filter(x => x.qty > 0)
    if (!b.length) { alert('这些行已全部发完。'); return }
    addBatches(b, key)
  }
  const markPartial = (l: OpsRow, key: string) => {
    const input = prompt(`部分发货 — 本次发货数量（共 ${l.qty}）：`, '')
    if (input == null) return
    const n = Math.floor(Number(input))
    if (!Number.isFinite(n) || n <= 0 || n >= l.qty) { alert(`请输入 1 到 ${l.qty - 1} 之间的数量（整单发完请用 Mark shipped）。`); return }
    addBatches([{ po_id: l.id, qty: n, ship_date: dateOf(key) }], key)
  }
  // 发货和生成文件是两个独立动作。发货只写所选 SKU、数量和日期。
  const submitBulkShip = async (picks: ShipmentSelection[], ship_date: string, key: string) => {
    if (bulkSubmitting.current || docsSubmitting.current || !bulkShipGrp || savedDocBatches) return
    const b = picks.map(({po_id, qty}) => ({ po_id, qty, ship_date }))
    if (!b.length) return
    bulkSubmitting.current = true
    setBusy(key)
    try {
      const { data, error } = await supabase.from('po_shipment').insert(b).select('id,po_id,qty,ship_date')
      if (error) {
        if (!error.code) throw error
        alert('发货未保存：' + error.message); return
      }
      const saved = (data || []) as SavedShipmentRef[]
      setLedgerWeek(isoWeekKey(ship_date))
      if (officeProfile(bulkShipGrp.ka_name) && saved.length === b.length) {
        setSavedDocBatches(saved)
      } else {
        setBulkShipGrp(null)
        if (officeProfile(bulkShipGrp.ka_name)) alert('发货已保存。可从 PO 附件入口选择已发批次补出资料。')
      }
      router.refresh()
    } catch {
      setBulkShipGrp(null); router.refresh()
      alert('没有收到发货保存回执。请先刷新核对已发数量，不要重复确认。')
    } finally {
      bulkSubmitting.current = false
      setBusy(null)
    }
  }
  const generateBulkDocs = async (picks: ShipmentPick[], date: string, key: string) => {
    if (docsSubmitting.current || bulkSubmitting.current) return
    docsSubmitting.current = true
    setBusy('docs:'+key)
    try {
      const response = await fetch('/api/shipping-docs', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date, picks }),
      })
      if (!response.ok || !(response.headers.get('content-type') || '').includes('application/zip')) {
        const info = await response.json().catch(() => ({}))
        throw new Error(typeof info.error === 'string' ? info.error : '无法生成发货资料，请重新登录后重试。')
      }
      const blob = await response.blob()
      if (!blob.size) throw new Error('生成的资料包为空。')
      const filename = response.headers.get('content-disposition')?.match(/filename="([a-zA-Z0-9_.-]+)"/)?.[1] || 'Shipment-Documents.zip'
      const url = URL.createObjectURL(blob)
      setLatestShipmentDocs({url,filename})
      const anchor = document.createElement('a')
      anchor.href=url; anchor.download=filename
      document.body.appendChild(anchor); anchor.click(); anchor.remove()
    } finally {
      docsSubmitting.current=false
      setBusy(null)
    }
  }
  const closeBulkShip = () => { setBulkShipGrp(null); setSavedDocBatches(null); setRemainingMode(null) }
  const openRemaining = (g: Grp, key: string, leaveOpen = false) => {
    if (!g.po_number || !officeProfile(g.ka_name)) return false
    setSavedDocBatches(null)
    setRemainingMode({date:dateOf(key),leaveOpen})
    setBulkShipGrp(g)
    return true
  }
  const shipGroupRemaining = (g: Grp, key: string) => {
    if (openRemaining(g,key)) return
    const remaining=g.lines.reduce((total,line)=>total+shipmentQuantityLimit(line.qty,line.delivered_qty),0)
    if (confirm(`把整张 PO 的全部剩余量（共 ${fmtNum(remaining)}）在 ${dateOf(key)} 发出？\n发完将自动归入 Shipped。`))
      markShipped(g.lines,key)
  }
  // 发完全部剩余量 → 该行结清，自动归 Shipped
  const shipRemaining = (l: OpsRow, key: string) => {
    const remaining = l.qty - (l.delivered_qty ?? 0)
    if (remaining <= 0) { alert('这一行已全部发完。'); return }
    if (openRemaining(groupByPo([l])[0],key)) return
    if (!confirm(`把 ${l.sku_code} 的全部剩余量 ${remaining} 在 ${dateOf(key)} 发出？\n发完该行将结清并归入 Shipped。`)) return
    addBatches([{ po_id: l.id, qty: remaining, ship_date: dateOf(key) }], key)
  }
  // 再发一批但不发完 → 仍留在 Partial 继续跟
  const partialRemaining = (l: OpsRow, key: string) => {
    const remaining = l.qty - (l.delivered_qty ?? 0)
    if (remaining <= 1) { alert(`剩余仅 ${remaining}，请直接用「发余量」发完。`); return }
    if (openRemaining(groupByPo([l])[0],key,true)) return
    const input = prompt(`部分发货 — 本次发货数量（剩余 ${remaining}，需小于 ${remaining}）：`, '')
    if (input == null) return
    const n = Math.floor(Number(input))
    if (!Number.isFinite(n) || n <= 0 || n >= remaining) { alert(`请输入 1 到 ${remaining - 1} 之间的数量（要发完请用「发余量」）。`); return }
    addBatches([{ po_id: l.id, qty: n, ship_date: dateOf(key) }], key)
  }
  // 退回待发：删掉全部批次（触发器把父行日期/已发量清空），并清掉状态标签
  const reopen = async (id: number, key: string) => {
    if (!confirm('退回 To Ship？\n将删除该行的全部发货批次记录，并清除 shipped / partial / cancelled 标记。')) return
    setBusy(key)
    const { error: e1 } = await supabase.from('po_shipment').delete().eq('po_id', id)
    if (e1) { setBusy(null); alert(`操作失败: ${e1.message}`); return }
    const { error: e2 } = await supabase.from('channel_po').update({ po_status: null }).eq('id', id)
    if (!e2) await supabase.from('po_leadtime').delete().eq('po_line_id', id).eq('slot', 'b0_cancel')
    after(e2, key)
  }
  const patchBatch = async (batchId: number, patch: Record<string, any>, key: string) => {
    setBusy(key)
    const { error } = await supabase.from('po_shipment').update(patch).eq('id', batchId)
    after(error, key)
  }
  // 整单送达：把该 PO 下所有 SKU 行、所有"未录送达日"的批次一次性标记送达
  const deliverGroup = async (lineIds: number[], date: string, key: string) => {
    setBusy(key)
    const { error } = await supabase.from('po_shipment').update({ delivery_date: date }).in('po_id', lineIds).is('delivery_date', null)
    after(error, key)
  }
  // 实际运费：按 po_number upsert 到 po_freight（空值=清除）
  const saveFreight = async (po: string, fee: number | null, currency: string | null, key: string) => {
    setBusy(key)
    const { data: { user } } = await supabase.auth.getUser()
    const { error } = await supabase.from('po_freight').upsert({
      po_number: po, delivery_fee: fee, currency: currency ?? 'EUR', updated_by: user?.id, updated_at: new Date().toISOString(),
    }, { onConflict: 'po_number' })
    after(error, key)
  }
  const saveLineNotes = async (id: number, notes: string, key: string) => {
    setBusy(key)
    const { error } = await supabase.from('channel_po').update({ notes: notes.trim() || null }).eq('id', id)
    after(error, key)
  }

  const m = STAGES[active]
  const grouped = active === 'new' || active === 'toship'

  return (
    <div className="p-6 max-w-[1560px] mx-auto">
      <PosStyle />
      <div className="mb-4 flex items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">🚚 Shipment Workflow</h1>
          <p className="text-sm text-gray-500 mt-1">
            一条履约流水线管完整 PO 生命周期。发货记录以<span className="font-medium text-gray-700">批次</span>存储，同一 SKU 可分多次发运、各批独立日期与备注。
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button onClick={() => setPoDetailsOpen(true)} title="导出所选 PO 为 PO Details 子表格式，用于粘贴回「线下零售渠道发货记录表」"
            className="group inline-flex items-center gap-2.5 pl-3 pr-4 py-2 rounded-xl border border-sky-200 bg-white hover:border-sky-300 hover:bg-sky-50/60 shadow-sm transition">
            <span className="grid place-items-center w-8 h-8 rounded-lg bg-sky-600 text-white text-base group-hover:bg-sky-700 transition">📄</span>
            <span className="text-left leading-tight">
              <span className="block text-sm font-semibold text-gray-900">PO Details</span>
              <span className="block text-[11px] text-gray-400">导出明细 · 粘贴用</span>
            </span>
          </button>
          <button onClick={() => setExportOpen(true)} title="导出所选 PO 的发货批次与各批 ETA，用于追踪交期 / 回复客户到货时间"
            className="group inline-flex items-center gap-2.5 pl-3 pr-4 py-2 rounded-xl border border-emerald-200 bg-white hover:border-emerald-300 hover:bg-emerald-50/60 shadow-sm transition">
            <span className="grid place-items-center w-8 h-8 rounded-lg bg-emerald-600 text-white text-base group-hover:bg-emerald-700 transition">📋</span>
            <span className="text-left leading-tight">
              <span className="block text-sm font-semibold text-gray-900">Order Leadtime</span>
              <span className="block text-[11px] text-gray-400">导出交期表 · 各批 ETA</span>
            </span>
          </button>
        </div>
      </div>

      <div className="flex gap-5 items-start">
        <div className="w-[236px] flex-none">
          <RailNode meta={STAGES.new}    count={buckets.new.length}    active={active === 'new'}    onClick={() => setActive('new')} />
          <div className="conn">▼</div>
          <RailNode meta={STAGES.toship} count={buckets.toship.length} active={active === 'toship'} onClick={() => setActive('toship')} />
          <div className="branchwrap">
            <RailBranch meta={STAGES.partial}   count={buckets.partial.length}   active={active === 'partial'}   onClick={() => setActive('partial')} />
            <RailBranch meta={STAGES.cancelled} count={buckets.cancelled.length + exceptions.length} active={active === 'cancelled'} onClick={() => setActive('cancelled')} />
          </div>
          <div className="conn">▼</div>
          <RailNode meta={STAGES.shipped}   count={buckets.shipped.length}   active={active === 'shipped'}   onClick={() => setActive('shipped')} />
          <div className="conn">▼</div>
          <RailNode meta={STAGES.delivered} count={buckets.delivered.length} active={active === 'delivered'} onClick={() => setActive('delivered')} />
          <div className="mt-3 text-[10.5px] leading-relaxed text-gray-400 px-2.5 py-2 bg-gray-50/70 border border-dashed border-gray-200 rounded-[10px]">
            <span className="text-sky-700">◑ Partial</span> 剩余量仍待发，可多次分批 → 发完回 <span className="text-emerald-700">Shipped</span><br />
            <span className="text-emerald-700">✈️ Shipped</span> 逐批录送达日 → 全达自动进 <span className="text-slate-600">Delivered</span>
          </div>
        </div>

        <div className="flex-1 min-w-0 bg-white rounded-2xl border border-black/[0.06] shadow-[0_1px_2px_rgba(0,0,0,0.03),0_6px_20px_rgba(0,0,0,0.04)] p-4">
          <div className="flex items-start justify-between gap-3 mb-2">
            <div>
              <div className="text-[15px] font-semibold" style={{ color: m.tx }}>{m.icon} {m.label}
                <span className="ml-2 text-xs font-normal text-gray-400">· {list.length} lines · {fmtNum(list.reduce((s, r) => s + r.qty, 0))} units</span>
              </div>
              <div className="text-xs text-gray-400 mt-0.5 max-w-[880px]">{m.desc}</div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <div className="relative">
                <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-xs pointer-events-none">🔍</span>
                <input value={poSearch} onChange={e => setPoSearch(e.target.value)} placeholder="Search PO #…" className="fld pl-7 pr-7 w-[190px] h-[34px] text-[13px]" />
                {poSearch && <button onClick={() => setPoSearch('')} className="absolute right-1.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 text-sm leading-none">×</button>}
              </div>
              {active === 'new' && <button onClick={() => setAddOpen(true)} className="btn b-indigo" style={{ padding: '7px 14px' }}>＋ Add PO manually</button>}
              {active === 'new' && <button onClick={() => setImportOpen(true)} className="btn b-indigo" style={{ padding: '7px 14px' }} title="上传 PO 的 PDF，按 KA 模板自动解析 SKU / 数量 / 单价">📄 Add PO</button>}
            </div>
          </div>

          <div className="rounded-[10px] overflow-hidden mt-2.5" style={{ borderLeft: `3px solid ${m.a}` }}>
            <div className="overflow-x-auto max-h-[600px] overflow-y-auto border border-gray-100 border-l-0 rounded-r-[10px]">
              {grouped && <GroupedTable stage={active} meta={m} rows={list} open={open} toggle={toggle} busy={busy} dateOf={dateOf} setDate={(k, v) => setDates(p => ({ ...p, [k]: v }))} today={today}
                onConfirm={confirmPo} onCancel={cancelPo} onCancelLine={cancelLine} onShip={markShipped} onPartial={markPartial} onBulkShip={g=>{setRemainingMode(null);setSavedDocBatches(null);setBulkShipGrp(g)}} poSearch={poSearch} docCounts={docCounts} onDocs={setDocsPo} kaProps={kaProps} />}
              {active === 'partial' && <PartialGroupedTable meta={m} rows={list} batchesByPo={batchesByPo} open={open} toggle={toggle} busy={busy}
                dateOf={dateOf} setDate={(k, v) => setDates(p => ({ ...p, [k]: v }))} today={today} onShipGroup={shipGroupRemaining} onShipRemaining={shipRemaining} onPartialRemaining={partialRemaining} onReopen={reopen} onPatchBatch={patchBatch} onSaveNotes={saveLineNotes} poSearch={poSearch} docCounts={docCounts} onDocs={setDocsPo} kaProps={kaProps} />}
              {active === 'shipped' && <ShippedGroupedTable meta={m} rows={list} batchesByPo={batchesByPo} open={open} toggle={toggle} busy={busy} today={today}
                onReopen={reopen} onPatchBatch={patchBatch} onSaveNotes={saveLineNotes} onDeliverGroup={deliverGroup} excByLine={excByLine} onLoss={(grp, pre) => setLossGrp({ grp, pre })} poSearch={poSearch} docCounts={docCounts} onDocs={setDocsPo} kaProps={kaProps} />}
              {active === 'cancelled' && <CancelledTable meta={m} rows={list} busy={busy} open={open} toggle={toggle} onReopen={reopen} onReason={editReason} excItems={excItems} onExcReason={editExcReason} onExcRemove={removeException} onExcPatch={patchException} today={today} poSearch={poSearch} docCounts={docCounts} onDocs={setDocsPo} kaProps={kaProps} />}
              {active === 'delivered' && <DeliveredTable meta={m} rows={list} batchesByPo={batchesByPo} open={open} toggle={toggle} poSearch={poSearch} docCounts={docCounts} onDocs={setDocsPo} freight={freight} onSaveFreight={saveFreight} busy={busy} fxToEur={fxToEur} kaProps={kaProps} />}
            </div>
          </div>
        </div>
      </div>

      <WeeklyLedger weeks={shownWeeks} active={activeWeek} onPick={setLedgerWeek}
        weeksBack={weeksBack} setWeeksBack={setWeeksBack} total={ledger.length} />

      {lossGrp && <LossModal grp={lossGrp.grp} pre={lossGrp.pre} today={today} busy={busy} batchesByPo={batchesByPo} excByLine={excByLine}
        onClose={() => setLossGrp(null)} onSubmit={submitLoss} />}

      {latestShipmentDocs && <div className="fixed bottom-5 right-5 z-40 flex items-center gap-3 rounded-lg border border-emerald-200 bg-white px-4 py-2 text-sm shadow">
        <span>发货资料已生成</span>
        <a className="text-blue-700 underline" href={latestShipmentDocs.url} download={latestShipmentDocs.filename}>重新下载 Word / Excel</a>
        <button aria-label="关闭" onClick={() => setLatestShipmentDocs(null)}>×</button>
      </div>}
      {bulkShipGrp && <BulkShipModal key={bulkShipGrp.key} grp={bulkShipGrp} today={today} busy={busy} saved={savedDocBatches} remainingMode={remainingMode} supabase={supabase} skuDict={poSkuDict}
        onClose={closeBulkShip} onSubmit={submitBulkShip} onGenerate={generateBulkDocs} />}

      {addOpen && <AddPoModal today={today} skus={skus} countries={countries} kas={kas} fdPrice={fdPrice} onClose={() => setAddOpen(false)}
        onDone={() => { setAddOpen(false); router.refresh() }} supabase={supabase} />}
      {importOpen && <ImportPoModal today={today} skus={skus} skuAlias={skuAlias} countries={countries} kas={kas} supabase={supabase} onClose={() => setImportOpen(false)}
        onDone={() => { setImportOpen(false); router.refresh() }} />}
      {exportOpen && <ExportModal rows={rows} batchesByPo={batchesByPo} today={today} onClose={() => setExportOpen(false)}
        onEdit={(g) => { setExportOpen(false); setLtGroups(g) }} />}
      {ltGroups && <LeadtimeEditorModal groups={ltGroups} batchesByPo={batchesByPo} today={today} supabase={supabase} onClose={() => setLtGroups(null)} />}
      {poDetailsOpen && <PoDetailsExportModal rows={rows} today={today} onClose={() => setPoDetailsOpen(false)} />}
      {docsPo && <PoDocsModal poNumber={docsPo} onClose={() => setDocsPo(null)} onChanged={() => router.refresh()}
        onGenerateSaved={rows.some(r=>r.po_number===docsPo && !!officeProfile(r.ka_name) && (batchesByPo.get(r.id)||[]).some(b=>b.ship_date&&b.qty>0))
          ? () => { setDocHistoryPo(docsPo); setDocsPo(null) } : undefined} />}
      {docHistoryPo && <SavedShipmentPicker poNumber={docHistoryPo} rows={rows} batchesByPo={batchesByPo} onClose={()=>setDocHistoryPo(null)}
        onPick={(grp,saved)=>{setDocHistoryPo(null);setRemainingMode(null);setSavedDocBatches(saved);setBulkShipGrp(grp)}} />}
    </div>
  )
}

// ===== 周台账：每周进单 vs 发货，点某周看明细。数据由 rows/batches 现算，随页面刷新自动更新 =====
type WkRow = {
  key: string; monday: string
  poSet: Set<string>; inQty: number; inEur: number
  outBatches: number; outQty: number; outDelivered: number
  pos: Map<string, { po: string; ka: string | null; ctry: string; flag: string; qty: number; eur: number; lines: number }>
  ships: { po: string; ka: string | null; sku: string; qty: number; date: string; delivered: boolean }[]
}
function WeeklyLedger({ weeks, active, onPick, weeksBack, setWeeksBack, total }: {
  weeks: WkRow[]; active: WkRow | null; onPick: (k: string) => void
  weeksBack: number; setWeeksBack: (n: number) => void; total: number
}) {
  const max = Math.max(1, ...weeks.map(w => Math.max(w.inQty, w.outQty)))
  const md = (iso: string) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`
  const eur = (n: number) => '€' + fmtNum(Math.round(n))

  return (
    <div className="bg-white rounded-2xl border border-black/[0.06] shadow-[0_1px_2px_rgba(0,0,0,0.04),0_4px_16px_rgba(0,0,0,0.05)] p-4 mt-5">
      <div className="flex items-center gap-2 mb-3 flex-wrap">
        <span className="text-base font-semibold text-gray-900">🗓️ 周台账</span>
        <span className="text-xs text-gray-400">每周进单 vs 发货 · 点某周看明细</span>
        <span className="ml-auto flex items-center gap-1.5">
          <span className="text-[11px] text-gray-400 mr-0.5">显示</span>
          {[8, 12, 26, 999].map(n => (
            <button key={n} onClick={() => setWeeksBack(n)}
              className={`px-2 py-1 text-[11px] rounded-md border transition ${weeksBack === n
                ? 'bg-gray-800 text-white border-gray-800'
                : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'}`}>
              {n === 999 ? `全部 (${total})` : `${n} 周`}
            </button>
          ))}
        </span>
      </div>

      <div className="flex items-center gap-3 mb-2 text-[11px] text-gray-500">
        <span className="inline-flex items-center gap-1"><span className="inline-block w-2.5 h-1.5 rounded-sm bg-indigo-500" />进单</span>
        <span className="inline-flex items-center gap-1"><span className="inline-block w-2.5 h-1.5 rounded-sm bg-emerald-500" />发货</span>
      </div>

      <div className="border border-gray-100 rounded-xl p-1.5 max-h-[300px] overflow-y-auto">
        {weeks.map(w => {
          const on = active?.key === w.key
          return (
            <button key={w.key} onClick={() => onPick(w.key)}
              className={`w-full grid items-center gap-3 px-2.5 py-2 rounded-lg text-left transition ${on ? 'bg-gray-50 ring-1 ring-gray-300' : 'hover:bg-gray-50/70'}`}
              style={{ gridTemplateColumns: '78px 1fr 104px 104px' }}>
              <span>
                <span className="block text-[13px] font-semibold text-gray-800">{w.key.slice(5)}</span>
                <span className="block text-[10.5px] text-gray-400">{md(w.monday)} 起</span>
              </span>
              <span className="block">
                <span className="flex items-center gap-1.5 mb-0.5">
                  <span className="h-[6px] rounded bg-indigo-500" style={{ width: `${Math.max(2, w.inQty / max * 100)}%` }} />
                  <span className="text-[10.5px] text-gray-400 tabular-nums">{fmtNum(w.inQty)}</span>
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="h-[6px] rounded bg-emerald-500" style={{ width: `${Math.max(2, w.outQty / max * 100)}%` }} />
                  <span className="text-[10.5px] text-gray-400 tabular-nums">{fmtNum(w.outQty)}</span>
                </span>
              </span>
              <span className="text-right">
                <span className="block text-[12px] text-gray-800 tabular-nums">{w.poSet.size} PO</span>
                <span className="block text-[10.5px] text-gray-400 tabular-nums">{w.inEur > 0 ? eur(w.inEur) : '—'}</span>
              </span>
              <span className="text-right">
                <span className="block text-[12px] text-gray-800 tabular-nums">{w.outBatches} 批</span>
                <span className="block text-[10.5px] text-gray-400 tabular-nums">{w.outDelivered} 已达</span>
              </span>
            </button>
          )
        })}
        {!weeks.length && <div className="py-10 text-center text-gray-300 text-sm">暂无数据</div>}
      </div>

      {active && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 mt-3">
          <div className="border border-gray-200 rounded-xl overflow-hidden">
            <div className="px-3 py-2 border-b border-gray-100 flex items-center gap-2">
              <span className="text-[13px] font-semibold text-indigo-700">📥 本周进单</span>
              <span className="ml-auto text-[11px] text-gray-400">{active.key.slice(5)} · {active.pos.size} PO</span>
            </div>
            {active.pos.size ? (
              <table className="w-full text-[12px]">
                <thead><tr className="text-left text-[10.5px] text-gray-500 border-b border-gray-100">
                  <th className="py-1.5 px-3 font-semibold">PO #</th><th className="py-1.5 px-2 font-semibold">KA</th>
                  <th className="py-1.5 px-2 font-semibold text-right">SKU</th><th className="py-1.5 px-2 font-semibold text-right">Qty</th>
                  <th className="py-1.5 px-3 font-semibold text-right">金额</th>
                </tr></thead>
                <tbody className="divide-y divide-gray-50">
                  {Array.from(active.pos.values()).sort((a, b) => b.qty - a.qty).map(p => (
                    <tr key={p.po} className="hover:bg-gray-50/60">
                      <td className="py-1.5 px-3 font-mono text-[11px] font-semibold text-gray-800 whitespace-nowrap">{p.po}</td>
                      <td className="py-1.5 px-2 whitespace-nowrap"><span className="px-1.5 py-0.5 rounded text-[11px] bg-blue-50 text-blue-600">{p.ka ?? '-'}</span> <span className="text-[10.5px] text-gray-400">{p.flag} {p.ctry}</span></td>
                      <td className="py-1.5 px-2 text-right text-gray-500 tabular-nums">{p.lines}</td>
                      <td className="py-1.5 px-2 text-right tabular-nums font-medium">{fmtNum(p.qty)}</td>
                      <td className="py-1.5 px-3 text-right tabular-nums text-gray-600">{p.eur > 0 ? eur(p.eur) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : <div className="py-8 text-center text-gray-300 text-[12px]">本周没有新进单</div>}
          </div>

          <div className="border border-gray-200 rounded-xl overflow-hidden">
            <div className="px-3 py-2 border-b border-gray-100 flex items-center gap-2">
              <span className="text-[13px] font-semibold text-emerald-700">🚚 本周发货</span>
              <span className="ml-auto text-[11px] text-gray-400">{active.key.slice(5)} · {active.ships.length} 批 · {fmtNum(active.outQty)} 台</span>
            </div>
            {active.ships.length ? (
              <table className="w-full text-[12px]">
                <thead><tr className="text-left text-[10.5px] text-gray-500 border-b border-gray-100">
                  <th className="py-1.5 px-3 font-semibold">PO #</th><th className="py-1.5 px-2 font-semibold">SKU</th>
                  <th className="py-1.5 px-2 font-semibold text-right">Qty</th><th className="py-1.5 px-3 font-semibold">发货日</th>
                </tr></thead>
                <tbody className="divide-y divide-gray-50">
                  {active.ships.slice().sort((a, b) => a.date.localeCompare(b.date) || a.po.localeCompare(b.po)).map((s, i) => (
                    <tr key={i} className="hover:bg-gray-50/60">
                      <td className="py-1.5 px-3 font-mono text-[11px] font-semibold text-gray-800 whitespace-nowrap">{s.po}</td>
                      <td className="py-1.5 px-2 whitespace-nowrap"><span className="font-mono text-[11px] text-gray-700">{s.sku}</span> <span className="text-[10.5px] text-gray-400">{s.ka ?? ''}</span></td>
                      <td className="py-1.5 px-2 text-right tabular-nums font-medium">{fmtNum(s.qty)}</td>
                      <td className="py-1.5 px-3 font-mono text-[11px] text-gray-500 whitespace-nowrap">
                        {s.date}{s.delivered && <span className="ml-1 text-emerald-600" title="已送达">✓</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : <div className="py-8 text-center text-gray-300 text-[12px]">本周没有发货</div>}
          </div>
        </div>
      )}
    </div>
  )
}

// PO 文档角标（点开该 PO 的文档面板）。无 PO # 的行不显示。
function DocsBadge({ po, count, onDocs }: { po: string | null; count: number; onDocs: (po: string) => void }) {
  if (!po) return null
  return (
    <button onClick={e => { e.stopPropagation(); onDocs(po) }} title="PO 文档：箱唛 / 送货单 / 装箱单 / POD / 发票"
      className={`ml-1.5 inline-flex items-center px-1.5 py-0.5 rounded text-[10px] align-middle transition ${count ? 'bg-indigo-50 text-indigo-600 hover:bg-indigo-100' : 'bg-gray-100 text-gray-400 hover:bg-gray-200'}`}>
      📎{count ? ` ${count}` : ''}
    </button>
  )
}

// ===== 按 PO # 归并（New PO / To Ship）：主行批量操作，展开逐 SKU 行 =====
type Grp = { key: string; po_number: string | null; country_code: string; country_flag: string; ka_name: string | null; po_date: string; lines: OpsRow[]; qty: number }
function groupByPo(rows: OpsRow[]): Grp[] {
  const map = new Map<string, Grp>()
  rows.forEach(r => {
    const key = r.po_number ? `po:${r.po_number}` : `id:${r.id}`   // 无 PO # 的行各自成组
    const g = map.get(key)
    if (g) { g.lines.push(r); g.qty += r.qty; if (r.po_date < g.po_date) g.po_date = r.po_date }
    else map.set(key, { key, po_number: r.po_number, country_code: r.country_code, country_flag: r.country_flag, ka_name: r.ka_name, po_date: r.po_date, lines: [r], qty: r.qty })
  })
  const out = Array.from(map.values())
  out.forEach(g => g.lines.sort((a, z) => a.sku_code.localeCompare(z.sku_code)))
  return out.sort((a, z) => z.po_date.localeCompare(a.po_date))
}

function GroupedTable({ stage, meta, rows, open, toggle, busy, dateOf, setDate, today, onConfirm, onCancel, onCancelLine, onShip, onPartial, onBulkShip, poSearch, docCounts, onDocs, kaProps }: {
  stage: Stage; meta: StageMeta; rows: OpsRow[]; open: Set<string>; toggle: (k: string) => void; busy: string | null
  dateOf: (k: string) => string; setDate: (k: string, v: string) => void; today: string
  onConfirm: (ids: number[], key: string) => void; onCancel: (ids: number[], key: string) => void; onCancelLine: (l: OpsRow, key: string) => void
  onShip: (lines: OpsRow[], key: string) => void; onPartial: (l: OpsRow, key: string) => void; onBulkShip: (g: Grp) => void; poSearch: string
  docCounts: Record<string, number>; onDocs: (po: string) => void; kaProps: KaProps
}) {
  const groups = useMemo(() => groupByPo(rows), [rows])
  const isNew = stage === 'new'

  return (
    <table className="w-full text-[12.5px]">
      <thead className="sticky top-0 z-10" style={{ background: meta.bg }}>
        <tr className="border-b border-gray-200">
          <Th> </Th><Th>PO #</Th><Th>Country</Th><KaTh {...kaProps} /><Th center>SKUs</Th><Th right>Total Qty</Th><Th>PO Date</Th>
          {!isNew && <Th center>Waiting</Th>}
          <Th center>整张 PO 操作</Th>
        </tr>
      </thead>
      <tbody className="divide-y divide-gray-100">
        {groups.map(g => {
          const o = open.has(g.key)
          const gk = `grp:${g.key}`
          const ids = g.lines.map(l => l.id)
          const age = daysSince(g.po_date)
          return (
            <Fragment key={g.key}>
              <tr className="hover:bg-gray-50/60">
                <td className="pl-3 pr-1 py-2 w-6 cursor-pointer" onClick={() => toggle(g.key)}>
                  <span className="inline-block text-gray-400 transition-transform" style={{ transform: o ? 'rotate(90deg)' : 'none' }}>▶</span>
                </td>
                <td className="px-3 py-2 font-mono text-xs font-semibold text-gray-800 whitespace-nowrap"><span className="cursor-pointer" onClick={() => toggle(g.key)}>{g.po_number ?? <span className="text-gray-300">（无 PO #）</span>}</span><DocsBadge po={g.po_number} count={docCounts[g.po_number ?? ''] ?? 0} onDocs={onDocs} /></td>
                <td className="px-3 py-2 whitespace-nowrap"><span className="inline-block px-2 py-0.5 rounded text-xs bg-red-50 text-red-600">{g.country_flag} {g.country_code}</span></td>
                <td className="px-3 py-2"><span className="inline-block px-2 py-0.5 rounded text-xs bg-blue-50 text-blue-600">{g.ka_name ?? '-'}</span></td>
                <td className="px-3 py-2 text-center text-gray-500 tabular-nums">{g.lines.length}</td>
                <td className="px-3 py-2 text-right font-semibold tabular-nums">{fmtNum(g.qty)}</td>
                <td className="px-3 py-2 font-mono text-xs text-gray-500 whitespace-nowrap">{g.po_date}</td>
                {!isNew && <td className="px-3 py-2 text-center"><span className={`inline-block px-2 py-0.5 rounded text-[11px] tabular-nums ${ageTone(age)}`}>{age}d</span></td>}
                <td className="px-3 py-2.5" onClick={e => e.stopPropagation()}>
                  {/* 主行只放一行紧凑操作（与 Shipped/Partial 一致）；Cancel 整张 PO 收进展开的抽屉 */}
                  <div className="flex items-center gap-1.5 justify-center">
                    {isNew ? (
                      <button onClick={() => onConfirm(ids, gk)} disabled={busy === gk} className="btn b-green whitespace-nowrap">{busy === gk ? '…' : `✅ Confirm 整张 PO (${ids.length})`}</button>
                    ) : (
                      <>
                        <input type="date" value={dateOf(gk)} max={today} onChange={e => setDate(gk, e.target.value)} className="lg-date" />
                        <button onClick={() => onShip(g.lines, gk)} disabled={busy === gk} className="btn b-green whitespace-nowrap">{busy === gk ? '…' : `🚚 整张发货 (${ids.length})`}</button>
                        <button onClick={() => onBulkShip(g)} disabled={busy === gk} className="btn b-blue whitespace-nowrap" title="打开发货明细，勾选要发的 SKU 并填数量，一次提交">◑ 选择发货</button>
                      </>
                    )}
                  </div>
                </td>
              </tr>
              {o && (
                <tr className="bg-slate-50/60">
                  <td></td>
                  <td colSpan={isNew ? 7 : 8} className="px-3 py-2.5">
                    <div className="flex items-center justify-between mb-1.5">
                      <div className="text-[10px] font-semibold text-gray-400 uppercase tracking-wide">{g.lines.length} 个 SKU · 也可单行操作</div>
                      <button onClick={() => onCancel(ids, gk)} disabled={busy === gk} className="btn b-red whitespace-nowrap">✗ Cancel 整张 PO</button>
                    </div>
                    <table className="w-full text-[12px]">
                      <thead><tr className="text-left text-[10.5px] text-gray-500 border-b border-gray-200">
                        <th className="py-1 pr-3 font-semibold">SKU</th><th className="py-1 pr-3 font-semibold">Product</th>
                        <th className="py-1 pr-3 font-semibold text-right">Qty</th><th className="py-1 pr-3 font-semibold text-right">Unit Price</th>
                        <th className="py-1 pr-3 font-semibold text-right">Turnover</th><th className="py-1 pr-3 font-semibold">Notes</th>
                        <th className="py-1 font-semibold text-center">Action</th>
                      </tr></thead>
                      <tbody>
                        {g.lines.map(l => {
                          const lk = `line:${l.id}`
                          return (
                            <tr key={l.id} className="border-b border-gray-100 last:border-0">
                              <td className="py-1.5 pr-3 font-mono text-[11px] text-gray-700 whitespace-nowrap">{l.sku_code}</td>
                              <td className="py-1.5 pr-3 text-gray-600">{l.sku_name || '-'}</td>
                              <td className="py-1.5 pr-3 text-right tabular-nums font-medium">{fmtNum(l.qty)}</td>
                              <td className="py-1.5 pr-3 text-right tabular-nums text-gray-500 whitespace-nowrap">{fmtMoney(l.fd_buying_price, l.currency)}</td>
                              <td className="py-1.5 pr-3 text-right tabular-nums text-gray-700 whitespace-nowrap">{fmtMoney(l.turnover, l.currency)}</td>
                              <td className="py-1.5 pr-3 text-[11px] text-gray-400">{l.notes || '—'}</td>
                              <td className="py-1.5">
                                <div className="flex gap-1.5 justify-center">
                                  {isNew ? (
                                    <>
                                      <button onClick={() => onConfirm([l.id], lk)} disabled={busy === lk} className="btn b-green">✅ Confirm</button>
                                      <button onClick={() => onCancelLine(l, lk)} disabled={busy === lk} title="取消（可选数量）" className="btn b-red">✗</button>
                                    </>
                                  ) : (
                                    <>
                                      <input type="date" value={dateOf(lk)} max={today} onChange={e => setDate(lk, e.target.value)} className="lg-date" />
                                      <button onClick={() => onShip([l], lk)} disabled={busy === lk} className="btn b-green">Ship</button>
                                      <button onClick={() => onPartial(l, lk)} disabled={busy === lk} className="btn b-blue">Partial</button>
                                      <button onClick={() => onCancelLine(l, lk)} disabled={busy === lk} title="取消（可选数量）" className="btn b-red">✗</button>
                                    </>
                                  )}
                                </div>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </td>
                </tr>
              )}
            </Fragment>
          )
        })}
        {!groups.length && <tr><td colSpan={9} className="py-12 text-center text-gray-300">{poSearch ? `没有匹配「${poSearch}」的 PO` : '此阶段暂无记录 🎉'}</td></tr>}
      </tbody>
    </table>
  )
}

// ===== Shipped / Partial：逐 SKU 行，展开看批次并逐批录送达日 =====
// ===== Partial：按 PO # 归并。主行可「整单发余量」，展开逐 SKU 单发 / 逐批录送达日 =====
function PartialGroupedTable({ meta, rows, batchesByPo, open, toggle, busy, dateOf, setDate, today, onShipGroup, onShipRemaining, onPartialRemaining, onReopen, onPatchBatch, onSaveNotes, poSearch, docCounts, onDocs, kaProps }: {
  meta: StageMeta; rows: OpsRow[]; batchesByPo: Map<number, Batch[]>; open: Set<string>; toggle: (k: string) => void; busy: string | null
  dateOf: (k: string) => string; setDate: (k: string, v: string) => void; today: string
  onShipGroup: (g: Grp, key: string) => void
  onShipRemaining: (l: OpsRow, key: string) => void; onPartialRemaining: (l: OpsRow, key: string) => void
  onReopen: (id: number, key: string) => void
  onPatchBatch: (batchId: number, patch: Record<string, any>, key: string) => void
  onSaveNotes: (id: number, notes: string, key: string) => void; poSearch: string
  docCounts: Record<string, number>; onDocs: (po: string) => void; kaProps: KaProps
}) {
  const groups = useMemo(() => groupByPo(rows).map(g => {
    const delivered = g.lines.reduce((s, l) => s + (l.delivered_qty ?? 0), 0)
    return { ...g, delivered, remaining: g.qty - delivered }
  }), [rows])

  return (
    <table className="w-full text-[12.5px]">
      <thead className="sticky top-0 z-10" style={{ background: meta.bg }}>
        <tr className="border-b border-gray-200">
          <Th> </Th><Th>PO #</Th><Th>Country</Th><KaTh {...kaProps} /><Th center>SKUs</Th>
          <Th right>Ordered</Th><Th right className="text-emerald-600" >Shipped 已发</Th><Th right className="text-amber-600">Remaining ⏳</Th>
          <Th>PO Date</Th><Th center>整单发余量 / 逐 SKU</Th>
        </tr>
      </thead>
      <tbody className="divide-y divide-gray-100">
        {groups.map(g => {
          const o = open.has(g.key)
          const gk = `grp:${g.key}`
          return (
            <Fragment key={g.key}>
              <tr className="hover:bg-gray-50/60 cursor-pointer" onClick={() => toggle(g.key)}>
                <td className="pl-3 pr-1 py-2 w-6"><span className="inline-block text-gray-400 transition-transform" style={{ transform: o ? 'rotate(90deg)' : 'none' }}>▶</span></td>
                <td className="px-3 py-2 font-mono text-xs font-semibold text-gray-800 whitespace-nowrap">{g.po_number ?? <span className="text-gray-300">（无 PO #）</span>}<DocsBadge po={g.po_number} count={docCounts[g.po_number ?? ''] ?? 0} onDocs={onDocs} /></td>
                <td className="px-3 py-2 whitespace-nowrap"><span className="inline-block px-2 py-0.5 rounded text-xs bg-red-50 text-red-600">{g.country_flag} {g.country_code}</span></td>
                <td className="px-3 py-2"><span className="inline-block px-2 py-0.5 rounded text-xs bg-blue-50 text-blue-600">{g.ka_name ?? '-'}</span></td>
                <td className="px-3 py-2 text-center text-gray-500 tabular-nums">{g.lines.length}</td>
                <td className="px-3 py-2 text-right font-medium tabular-nums">{fmtNum(g.qty)}</td>
                <td className="px-3 py-2 text-right font-semibold text-emerald-700 tabular-nums">{fmtNum(g.delivered)}</td>
                <td className="px-3 py-2 text-right font-bold text-amber-700 tabular-nums">{fmtNum(g.remaining)}</td>
                <td className="px-3 py-2 font-mono text-xs text-gray-500 whitespace-nowrap">{g.po_date}</td>
                <td className="px-3 py-2.5" onClick={e => e.stopPropagation()}>
                  <div className="flex items-center gap-1.5 justify-center">
                    <input type="date" value={dateOf(gk)} max={today} onChange={e => setDate(gk, e.target.value)} className="lg-date" />
                    <button onClick={() => onShipGroup(g,gk)}
                      disabled={busy === gk} className="btn b-green whitespace-nowrap">{busy === gk ? '…' : `🚚 整单发余量 (${fmtNum(g.remaining)})`}</button>
                  </div>
                </td>
              </tr>
              {o && (
                <tr className="bg-slate-50/60">
                  <td></td>
                  <td colSpan={9} className="px-3 py-2.5">
                    <div className="text-[10px] font-semibold text-gray-400 uppercase tracking-wide mb-1.5">{g.lines.length} 个 SKU · 可单独发余量；再展开可逐批录送达日</div>
                    <table className="w-full text-[12px]">
                      <thead><tr className="text-left text-[10.5px] text-gray-500 border-b border-gray-200">
                        <th className="py-1 pr-3 font-semibold w-5"></th><th className="py-1 pr-3 font-semibold">SKU</th><th className="py-1 pr-3 font-semibold">Product</th>
                        <th className="py-1 pr-3 font-semibold text-right">Ordered</th><th className="py-1 pr-3 font-semibold text-right">Shipped 已发</th><th className="py-1 pr-3 font-semibold text-right">Delivered 已送达</th>
                        <th className="py-1 pr-3 font-semibold text-right">Remaining</th><th className="py-1 pr-3 font-semibold">🚚 Ship Date</th>
                        <th className="py-1 font-semibold text-right">Action</th>
                      </tr></thead>
                      <tbody>
                        {g.lines.map(l => {
                          const lo = open.has(`l${l.id}`)
                          const lk = `line:${l.id}`
                          const bs = batchesByPo.get(l.id) ?? []
                          const remaining = l.qty - (l.delivered_qty ?? 0)
                          const undelivered = bs.filter(b => !b.delivery_date).length
                          return (
                            <Fragment key={l.id}>
                              <tr className="border-b border-gray-100 last:border-0 align-top">
                                <td className="py-1.5 pr-1 cursor-pointer" onClick={() => toggle(`l${l.id}`)}><span className="inline-block text-gray-400 transition-transform text-[10px]" style={{ transform: lo ? 'rotate(90deg)' : 'none' }}>▶</span></td>
                                <td className="py-1.5 pr-3 font-mono text-[11px] text-gray-700 whitespace-nowrap">{l.sku_code}</td>
                                <td className="py-1.5 pr-3 text-gray-600">{l.sku_name || '-'}</td>
                                <td className="py-1.5 pr-3 text-right tabular-nums font-medium">{fmtNum(l.qty)}</td>
                                <td className="py-1.5 pr-3 text-right tabular-nums font-semibold text-emerald-700">{fmtNum(l.delivered_qty ?? 0)}</td>
                                <td className="py-1.5 pr-3 text-right tabular-nums text-slate-600">{fmtNum(bs.reduce((t, x) => t + (x.delivery_date ? x.qty : 0), 0))}</td>
                                <td className="py-1.5 pr-3 text-right tabular-nums font-bold text-amber-700">{fmtNum(remaining)}</td>
                                <td className="py-1.5 pr-3 font-mono text-[11px] text-gray-500 whitespace-nowrap">{l.ship_date ?? '–'}<span className="ml-1.5 px-1.5 py-0.5 rounded text-[10px] bg-gray-100 text-gray-500" title={`${bs.length} 批发运，${undelivered} 批未录送达日`}>{bs.length}批</span></td>
                                <td className="py-1.5">
                                  <div className="flex gap-1.5 justify-end items-center">
                                    <input type="date" value={dateOf(lk)} max={today} onChange={e => setDate(lk, e.target.value)} className="lg-date" />
                                    <button onClick={() => onShipRemaining(l, lk)} disabled={busy === lk} className="btn b-green whitespace-nowrap" title="把剩余量一次发完，该行结清并归入 Shipped">{busy === lk ? '…' : `🚚 发余量 ${fmtNum(remaining)}`}</button>
                                    <button onClick={() => onPartialRemaining(l, lk)} disabled={busy === lk || remaining <= 1} className="btn b-blue" title="再发一批但不发完，剩余量继续留在 Partial">Partial</button>
                                    <button onClick={() => onReopen(l.id, lk)} disabled={busy === lk} className="btn b-grey">↩ Reopen</button>
                                  </div>
                                </td>
                              </tr>
                              {lo && (
                                <tr><td></td><td colSpan={7} className="py-2">
                                  <BatchPanel batches={bs} lineQty={l.qty} busy={busy} today={today} onPatch={onPatchBatch} />
                                  <LineNotes line={l} busy={busy} onSave={onSaveNotes} />
                                </td></tr>
                              )}
                            </Fragment>
                          )
                        })}
                      </tbody>
                    </table>
                  </td>
                </tr>
              )}
            </Fragment>
          )
        })}
        {!groups.length && <tr><td colSpan={10} className="py-12 text-center text-gray-300">{poSearch ? `没有匹配「${poSearch}」的 PO` : '此阶段暂无记录 🎉'}</td></tr>}
      </tbody>
    </table>
  )
}

// 批次面板：每批的 qty / 发货日 / 送达日（可录入）/ 备注（可编辑）
function BatchPanel({ batches, lineQty, busy, today, onPatch }: {
  batches: Batch[]; lineQty: number; busy: string | null; today: string
  onPatch: (batchId: number, patch: Record<string, any>, key: string) => void
}) {
  const [d, setD] = useState<Record<number, string>>({})
  const [n, setN] = useState<Record<number, string>>(() => Object.fromEntries(batches.map(b => [b.id, b.notes ?? ''])))
  const shipped = batches.reduce((s, b) => s + b.qty, 0)

  return (
    <>
      <div className="text-[10px] font-semibold text-gray-400 uppercase tracking-wide mb-1.5">
        发货批次 · {batches.length} 批 · 已发 {fmtNum(shipped)} / {fmtNum(lineQty)}
      </div>
      {!batches.length ? <div className="text-xs text-gray-300 py-3">暂无批次</div> : (
        <table className="w-full text-[12px] mb-2">
          <thead><tr className="text-left text-[10.5px] text-gray-500 border-b border-gray-200">
            <th className="py-1 pr-3 font-semibold">批次</th><th className="py-1 pr-3 font-semibold text-right">Qty</th>
            <th className="py-1 pr-3 font-semibold">🚚 Ship Date</th><th className="py-1 pr-3 font-semibold">📬 Delivery Date</th>
            <th className="py-1 font-semibold">Notes</th>
          </tr></thead>
          <tbody>
            {batches.map((b, i) => {
              const bk = `batch:${b.id}`
              const dirty = (n[b.id] ?? '') !== (b.notes ?? '')
              return (
                <tr key={b.id} className="border-b border-gray-100 last:border-0">
                  <td className="py-1.5 pr-3 text-gray-400">#{i + 1}</td>
                  <td className="py-1.5 pr-3 text-right tabular-nums font-medium">{fmtNum(b.qty)}</td>
                  <td className="py-1.5 pr-3 font-mono text-[11px] text-gray-500 whitespace-nowrap">{b.ship_date ?? '–'}</td>
                  <td className="py-1.5 pr-3 whitespace-nowrap">
                    {b.delivery_date ? (
                      <span className="inline-flex items-center gap-1.5">
                        <span className="font-mono text-[11px] text-emerald-700">{b.delivery_date}</span>
                        <button onClick={() => onPatch(b.id, { delivery_date: null }, bk)} disabled={busy === bk} className="text-gray-300 hover:text-rose-500 text-xs" title="清除送达日">×</button>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5">
                        <input type="date" value={d[b.id] ?? today} max={today} onChange={e => setD(p => ({ ...p, [b.id]: e.target.value }))} className="lg-date" />
                        <button onClick={() => onPatch(b.id, { delivery_date: d[b.id] ?? today }, bk)} disabled={busy === bk} className="btn b-green" style={{ padding: '4px 8px' }}>
                          {busy === bk ? '…' : '📬 送达'}
                        </button>
                      </span>
                    )}
                  </td>
                  <td className="py-1.5">
                    <div className="flex items-center gap-1.5">
                      <input value={n[b.id] ?? ''} onChange={e => setN(p => ({ ...p, [b.id]: e.target.value }))} placeholder="本批备注…"
                        className="fld flex-1 min-w-0 h-[28px] text-[11px] py-1" />
                      <button onClick={() => onPatch(b.id, { notes: (n[b.id] ?? '').trim() || null }, bk)} disabled={!dirty || busy === bk}
                        className={`shrink-0 px-2 py-1 text-[11px] rounded-md ${dirty ? 'bg-gray-700 text-white hover:bg-gray-800' : 'bg-gray-100 text-gray-400'}`}>Save</button>
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </>
  )
}

function LineNotes({ line, busy, onSave }: { line: OpsRow; busy: string | null; onSave: (id: number, notes: string, key: string) => void }) {
  const [v, setV] = useState(line.notes ?? '')
  const lk = `note:${line.id}`
  const dirty = v !== (line.notes ?? '')
  return (
    <div className="flex items-start gap-2 mt-1">
      <span className="text-[10px] font-semibold text-gray-400 uppercase tracking-wide pt-1.5 shrink-0">行备注</span>
      <textarea value={v} onChange={e => setV(e.target.value)} rows={1} placeholder="整行备注（跨批次）…"
        className="flex-1 min-w-0 resize-y rounded-md border border-gray-300 px-2 py-1 text-xs outline-none focus:ring-1 focus:ring-gray-400" />
      <button onClick={() => onSave(line.id, v, lk)} disabled={!dirty || busy === lk}
        className={`shrink-0 px-2.5 py-1 text-xs rounded-md ${dirty ? 'bg-gray-700 text-white hover:bg-gray-800' : 'bg-gray-100 text-gray-400'}`}>Save</button>
    </div>
  )
}

function CancelledTable({ meta, rows, busy, open, toggle, onReopen, onReason, excItems, onExcReason, onExcRemove, onExcPatch, today, poSearch, docCounts, onDocs, kaProps }: {
  meta: StageMeta; rows: OpsRow[]; busy: string | null; open: Set<string>; toggle: (k: string) => void
  onReopen: (id: number, key: string) => void; onReason: (l: OpsRow, key: string) => void
  excItems: { e: PoException; l: OpsRow }[]
  onExcReason: (e: PoException, key: string) => void; onExcRemove: (e: PoException, key: string) => void
  onExcPatch: (e: PoException, patch: Partial<Pick<PoException, 'resend_ship_date' | 'resend_delivery_date'>>, key: string) => void
  today: string; poSearch: string; docCounts: Record<string, number>; onDocs: (po: string) => void; kaProps: KaProps
}) {
  const [resendDate, setResendDate] = useState<Record<number, string>>({})
  // 按 PO 归并（与其它车道一致的抽屉）：取消行 + 丢货异常行都挂在所属 PO 下
  type CGrp = { key: string; po_number: string | null; country_code: string; country_flag: string; ka_name: string | null; po_date: string
    cancels: OpsRow[]; excs: { e: PoException; l: OpsRow }[] }
  const groups = useMemo(() => {
    const m = new Map<string, CGrp>()
    const get = (l: OpsRow) => {
      const key = l.po_number ? `po:${l.po_number}` : `id:${l.id}`
      let g = m.get(key)
      if (!g) { g = { key, po_number: l.po_number, country_code: l.country_code, country_flag: l.country_flag, ka_name: l.ka_name, po_date: l.po_date ?? '', cancels: [], excs: [] }; m.set(key, g) }
      return g
    }
    rows.forEach(l => get(l).cancels.push(l))
    excItems.forEach(x => get(x.l).excs.push(x))
    return Array.from(m.values()).sort((a, z) => z.po_date.localeCompare(a.po_date) || (a.po_number ?? '').localeCompare(z.po_number ?? ''))
  }, [rows, excItems])

  return (
    <table className="w-full text-[12.5px]">
      <thead className="sticky top-0 z-10" style={{ background: meta.bg }}>
        <tr className="border-b border-gray-200">
          <Th> </Th><Th>PO #</Th><Th>Country</Th><KaTh {...kaProps} /><Th center>SKUs</Th><Th right>取消 / 丢货 (件)</Th><Th>PO Date</Th><Th>状态</Th>
        </tr>
      </thead>
      <tbody className="divide-y divide-gray-100">
        {groups.map(g => {
          const ok = `cx:${g.key}`
          const o = open.has(ok)
          const cancelQty = g.cancels.reduce((s, l) => s + l.qty, 0)
          const lostQty = g.excs.reduce((s, x) => s + x.e.qty, 0)
          const pending = g.excs.filter(x => !x.e.resend_ship_date).length
          const transit = g.excs.filter(x => x.e.resend_ship_date && !x.e.resend_delivery_date).length
          const skuCount = new Set([...g.cancels.map(l => l.sku_code), ...g.excs.map(x => x.l.sku_code)]).size
          return (
            <Fragment key={g.key}>
              <tr className="hover:bg-gray-50/60 cursor-pointer" onClick={() => toggle(ok)}>
                <td className="pl-3 pr-1 py-2 w-6"><span className="inline-block text-gray-400 transition-transform" style={{ transform: o ? 'rotate(90deg)' : 'none' }}>▶</span></td>
                <td className="px-3 py-2 font-mono text-xs font-semibold text-gray-800 whitespace-nowrap" onClick={e => e.stopPropagation()}>
                  <span className="cursor-pointer" onClick={() => toggle(ok)}>{g.po_number ?? <span className="text-gray-300">（无 PO #）</span>}</span>
                  <DocsBadge po={g.po_number} count={docCounts[g.po_number ?? ''] ?? 0} onDocs={onDocs} />
                </td>
                <td className="px-3 py-2 whitespace-nowrap"><span className="inline-block px-2 py-0.5 rounded text-xs bg-red-50 text-red-600">{g.country_flag} {g.country_code}</span></td>
                <td className="px-3 py-2"><span className="inline-block px-2 py-0.5 rounded text-xs bg-blue-50 text-blue-600">{g.ka_name ?? '-'}</span></td>
                <td className="px-3 py-2 text-center text-gray-500 tabular-nums">{skuCount}</td>
                <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">
                  {cancelQty > 0 && <span className="font-semibold text-gray-800">{fmtNum(cancelQty)}</span>}
                  {cancelQty > 0 && lostQty > 0 && <span className="text-gray-300"> / </span>}
                  {lostQty > 0 && <span className="font-semibold text-amber-700">⚠ {fmtNum(lostQty)}</span>}
                </td>
                <td className="px-3 py-2 font-mono text-xs text-gray-500 whitespace-nowrap">{g.po_date}</td>
                <td className="px-3 py-2 whitespace-nowrap text-[11px]">
                  {g.cancels.length > 0 && <span className="inline-block mr-1 px-2 py-0.5 rounded bg-rose-50 text-rose-700">✗ 取消 {g.cancels.length}</span>}
                  {g.excs.length > 0 && <span className="inline-block mr-1 px-2 py-0.5 rounded bg-amber-100 text-amber-800">⚠ 丢货 {g.excs.length}</span>}
                  {pending > 0 && <span className="inline-block mr-1 px-2 py-0.5 rounded bg-rose-100 text-rose-700">待补发 {pending}</span>}
                  {transit > 0 && <span className="inline-block px-2 py-0.5 rounded bg-sky-50 text-sky-700">补发在途 {transit}</span>}
                </td>
              </tr>
              {o && (
                <tr className="bg-slate-50/60">
                  <td></td>
                  <td colSpan={7} className="px-3 py-2.5">
                    <div className="text-[10px] font-semibold text-gray-400 uppercase tracking-wide mb-1.5">{g.cancels.length + g.excs.length} 条记录 · 取消 / 丢货补发</div>
                    <table className="w-full text-[12px]">
                      <thead><tr className="text-left text-[10.5px] text-gray-500 border-b border-gray-200">
                        <th className="py-1 pr-3 font-semibold">类型</th><th className="py-1 pr-3 font-semibold">SKU</th><th className="py-1 pr-3 font-semibold">Product</th>
                        <th className="py-1 pr-3 font-semibold text-right">Qty</th><th className="py-1 pr-3 font-semibold text-right">Unit Price</th>
                        <th className="py-1 pr-3 font-semibold text-right">Turnover</th><th className="py-1 pr-3 font-semibold">原因</th>
                        <th className="py-1 pr-3 font-semibold">进度 / Notes</th><th className="py-1 font-semibold text-center">Action</th>
                      </tr></thead>
                      <tbody>
                        {g.cancels.map(l => {
                          const lk = `line:${l.id}`
                          return (
                            <tr key={`c${l.id}`} className="border-b border-gray-100 last:border-0 align-top">
                              <td className="py-1.5 pr-3 whitespace-nowrap"><span className="inline-block px-2 py-0.5 rounded text-[11px] bg-rose-50 text-rose-700">✗ 取消</span></td>
                              <td className="py-1.5 pr-3 font-mono text-[11px] text-gray-700 whitespace-nowrap">{l.sku_code}</td>
                              <td className="py-1.5 pr-3 text-gray-600">{l.sku_name || '-'}</td>
                              <td className="py-1.5 pr-3 text-right tabular-nums font-medium">{fmtNum(l.qty)}</td>
                              <td className="py-1.5 pr-3 text-right tabular-nums text-gray-500 whitespace-nowrap">{fmtMoney(l.fd_buying_price, l.currency)}</td>
                              <td className="py-1.5 pr-3 text-right tabular-nums text-gray-700 whitespace-nowrap">{fmtMoney(l.turnover, l.currency)}</td>
                              <td className="py-1.5 pr-3 max-w-[260px]">
                                <button onClick={() => onReason(l, lk)} disabled={busy === lk} title="点击编辑取消原因"
                                  className={`text-left hover:underline ${l.cancel_reason ? 'text-gray-700' : 'text-gray-300'}`}>{l.cancel_reason || '＋ 填写原因'}</button>
                              </td>
                              <td className="py-1.5 pr-3 text-[11px] text-gray-400">{l.notes || '—'}</td>
                              <td className="py-1.5 text-center"><button onClick={() => onReopen(l.id, lk)} disabled={busy === lk} className="btn b-grey">↩ Reopen</button></td>
                            </tr>
                          )
                        })}
                        {g.excs.map(({ e, l }) => {
                          const ek = `exc:${e.id}`
                          return (
                            <tr key={ek} className="border-b border-gray-100 last:border-0 align-top bg-amber-50/30">
                              <td className="py-1.5 pr-3 whitespace-nowrap"><span className="inline-block px-2 py-0.5 rounded text-[11px] bg-amber-100 text-amber-800 font-medium">⚠ 丢货</span></td>
                              <td className="py-1.5 pr-3 font-mono text-[11px] text-gray-700 whitespace-nowrap">{l.sku_code}</td>
                              <td className="py-1.5 pr-3 text-gray-600">{l.sku_name || '-'}</td>
                              <td className="py-1.5 pr-3 text-right tabular-nums font-medium">{fmtNum(e.qty)}</td>
                              <td className="py-1.5 pr-3 text-right tabular-nums text-gray-500 whitespace-nowrap">{fmtMoney(l.fd_buying_price, l.currency)}</td>
                              <td className="py-1.5 pr-3 text-right tabular-nums text-gray-700 whitespace-nowrap">{l.fd_buying_price != null ? fmtMoney(l.fd_buying_price * e.qty, l.currency) : '—'}</td>
                              <td className="py-1.5 pr-3 max-w-[260px]">
                                <button onClick={() => onExcReason(e, ek)} disabled={busy === ek} title="点击编辑原因"
                                  className={`text-left hover:underline ${e.reason ? 'text-gray-700' : 'text-gray-300'}`}>{e.reason || '＋ 填写原因'}</button>
                                <div className="text-[10px] text-gray-400 font-mono">丢货记录 {e.occurred_on}</div>
                              </td>
                              <td className="py-1.5 pr-3 text-[11px] text-gray-500">
                                {e.resend_delivery_date ? <>补发已送达 <span className="font-mono">{e.resend_delivery_date}</span>（发 <span className="font-mono">{e.resend_ship_date}</span>）</>
                                  : e.resend_ship_date ? <>补发在途 · 发出 <span className="font-mono">{e.resend_ship_date}</span></>
                                  : <span className="text-rose-600">待补发</span>}
                              </td>
                              <td className="py-1.5">
                                <div className="flex items-center gap-1.5 justify-center flex-wrap">
                                  {!e.resend_delivery_date && (
                                    <>
                                      <input type="date" value={resendDate[e.id] ?? today} max={today} min={e.resend_ship_date ?? undefined}
                                        onChange={ev => setResendDate(p => ({ ...p, [e.id]: ev.target.value }))} className="lg-date" />
                                      {!e.resend_ship_date
                                        ? <button onClick={() => onExcPatch(e, { resend_ship_date: resendDate[e.id] ?? today }, ek)} disabled={busy === ek} className="btn b-green whitespace-nowrap">🚚 补发发货</button>
                                        : <button onClick={() => onExcPatch(e, { resend_delivery_date: resendDate[e.id] ?? today }, ek)} disabled={busy === ek} className="btn b-green whitespace-nowrap">📬 补发送达</button>}
                                    </>
                                  )}
                                  {e.resend_delivery_date
                                    ? <button onClick={() => onExcPatch(e, { resend_delivery_date: null }, ek)} disabled={busy === ek} className="btn b-grey" title="撤回送达日">↩ 撤回送达</button>
                                    : e.resend_ship_date
                                      ? <button onClick={() => onExcPatch(e, { resend_ship_date: null }, ek)} disabled={busy === ek} className="btn b-grey" title="撤回补发发货日">↩ 撤回发货</button>
                                      : <button onClick={() => onExcRemove(e, ek)} disabled={busy === ek} className="btn b-grey" title="删除这条丢货记录">↩ 撤销</button>}
                                </div>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </td>
                </tr>
              )}
            </Fragment>
          )
        })}
        {!groups.length && <tr><td colSpan={8} className="py-12 text-center text-gray-300">{poSearch ? `没有匹配「${poSearch}」的 PO` : '没有记录'}</td></tr>}
      </tbody>
    </table>
  )
}

// ===== Shipped：按 PO # 归并（📎 挂 PO 主行），展开逐 SKU 逐批录送达日 + Reopen =====
function ShippedGroupedTable({ meta, rows, batchesByPo, open, toggle, busy, today, onReopen, onPatchBatch, onSaveNotes, onDeliverGroup, excByLine, onLoss, poSearch, docCounts, onDocs, kaProps }: {
  meta: StageMeta; rows: OpsRow[]; batchesByPo: Map<number, Batch[]>; open: Set<string>; toggle: (k: string) => void; busy: string | null; today: string
  onReopen: (id: number, key: string) => void
  onPatchBatch: (batchId: number, patch: Record<string, any>, key: string) => void
  onSaveNotes: (id: number, notes: string, key: string) => void
  onDeliverGroup: (lineIds: number[], date: string, key: string) => void
  excByLine: Map<number, PoException[]>; onLoss: (grp: Grp, pre: number | null) => void
  poSearch: string; docCounts: Record<string, number>; onDocs: (po: string) => void; kaProps: KaProps
}) {
  const [gdate, setGdate] = useState<Record<string, string>>({})
  const groups = useMemo(() => groupByPo(rows).map(g => {
    const all = g.lines.flatMap(l => batchesByPo.get(l.id) ?? [])
    const ships = all.map(b => b.ship_date).filter(Boolean) as string[]
    return { ...g, firstShip: ships.length ? ships.reduce((a, b) => a < b ? a : b) : null, undelivered: all.filter(b => !b.delivery_date).length }
  }), [rows, batchesByPo])

  return (
    <table className="w-full text-[12.5px]">
      <thead className="sticky top-0 z-10" style={{ background: meta.bg }}>
        <tr className="border-b border-gray-200">
          <Th> </Th><Th>PO #</Th><Th>Country</Th><KaTh {...kaProps} /><Th center>SKUs</Th><Th right>Total Qty</Th><Th>PO Date</Th><Th>Shipped</Th><Th center>整单送达 / 逐批</Th>
        </tr>
      </thead>
      <tbody className="divide-y divide-gray-100">
        {groups.map(g => {
          const o = open.has(g.key)
          const gk = `grp:${g.key}`
          return (
            <Fragment key={g.key}>
              <tr className="hover:bg-gray-50/60 cursor-pointer" onClick={() => toggle(g.key)}>
                <td className="pl-3 pr-1 py-2 w-6"><span className="inline-block text-gray-400 transition-transform" style={{ transform: o ? 'rotate(90deg)' : 'none' }}>▶</span></td>
                <td className="px-3 py-2 font-mono text-xs font-semibold text-gray-800 whitespace-nowrap">{g.po_number ?? <span className="text-gray-300">（无 PO #）</span>}<DocsBadge po={g.po_number} count={docCounts[g.po_number ?? ''] ?? 0} onDocs={onDocs} /></td>
                <td className="px-3 py-2 whitespace-nowrap"><span className="inline-block px-2 py-0.5 rounded text-xs bg-red-50 text-red-600">{g.country_flag} {g.country_code}</span></td>
                <td className="px-3 py-2"><span className="inline-block px-2 py-0.5 rounded text-xs bg-blue-50 text-blue-600">{g.ka_name ?? '-'}</span></td>
                <td className="px-3 py-2 text-center text-gray-500 tabular-nums">{g.lines.length}</td>
                <td className="px-3 py-2 text-right font-semibold tabular-nums">{fmtNum(g.qty)}</td>
                <td className="px-3 py-2 font-mono text-xs text-gray-500 whitespace-nowrap">{g.po_date}</td>
                <td className="px-3 py-2 font-mono text-xs text-gray-500 whitespace-nowrap">{g.firstShip ?? '–'}</td>
                <td className="px-3 py-2.5" onClick={e => e.stopPropagation()}>
                  {g.undelivered > 0 ? (
                    <div className="flex items-center gap-1.5 justify-center">
                      <button onClick={() => onLoss(g, null)} className="btn b-red whitespace-nowrap" title="本 PO 丢货补发：自选 SKU 和数量，记入 Cancelled / Exception">⚠ 丢货补发</button>
                      <input type="date" value={gdate[g.key] ?? today} max={today} onChange={e => setGdate(p => ({ ...p, [g.key]: e.target.value }))} className="lg-date" />
                      <button onClick={() => { if (confirm(`把整张 PO 的 ${g.undelivered} 个未录批次全部标记为 ${gdate[g.key] ?? today} 送达？`)) onDeliverGroup(g.lines.map(l => l.id), gdate[g.key] ?? today, gk) }}
                        disabled={busy === gk} className="btn b-green whitespace-nowrap">{busy === gk ? '…' : `📬 整单送达 (${g.undelivered})`}</button>
                    </div>
                  ) : <div className="flex items-center gap-1.5 justify-center"><button onClick={() => onLoss(g, null)} className="btn b-red whitespace-nowrap">⚠ 丢货补发</button><span className="inline-block px-2 py-0.5 rounded text-[11px] bg-emerald-50 text-emerald-700">✓ 全部已达</span></div>}
                </td>
              </tr>
              {o && (
                <tr className="bg-slate-50/60">
                  <td></td>
                  <td colSpan={8} className="px-3 py-2.5">
                    <div className="text-[10px] font-semibold text-gray-400 uppercase tracking-wide mb-1.5">{g.lines.length} 个 SKU · 展开逐批录送达日</div>
                    <table className="w-full text-[12px]">
                      <thead><tr className="text-left text-[10.5px] text-gray-500 border-b border-gray-200">
                        <th className="py-1 pr-3 font-semibold w-5"></th><th className="py-1 pr-3 font-semibold">SKU</th><th className="py-1 pr-3 font-semibold">Product</th>
                        <th className="py-1 pr-3 font-semibold text-right">Qty</th><th className="py-1 pr-3 font-semibold">🚚 Ship Date</th><th className="py-1 font-semibold text-right">Action</th>
                      </tr></thead>
                      <tbody>
                        {g.lines.map(l => {
                          const lo = open.has(`l${l.id}`)
                          const lk = `line:${l.id}`
                          const bs = batchesByPo.get(l.id) ?? []
                          const undelivered = bs.filter(b => !b.delivery_date).length
                          const lostQty = (excByLine.get(l.id) ?? []).reduce((s, e) => s + e.qty, 0)
                          return (
                            <Fragment key={l.id}>
                              <tr className="border-b border-gray-100 last:border-0 align-top">
                                <td className="py-1.5 pr-1 cursor-pointer" onClick={() => toggle(`l${l.id}`)}><span className="inline-block text-gray-400 transition-transform text-[10px]" style={{ transform: lo ? 'rotate(90deg)' : 'none' }}>▶</span></td>
                                <td className="py-1.5 pr-3 font-mono text-[11px] text-gray-700 whitespace-nowrap">{l.sku_code}</td>
                                <td className="py-1.5 pr-3 text-gray-600">{l.sku_name || '-'}</td>
                                <td className="py-1.5 pr-3 text-right tabular-nums font-medium">{fmtNum(l.qty)}</td>
                                <td className="py-1.5 pr-3 font-mono text-[11px] text-gray-500 whitespace-nowrap">{l.ship_date ?? '–'}<span className="ml-1.5 px-1.5 py-0.5 rounded text-[10px] bg-gray-100 text-gray-500">{bs.length}批</span>
                                  {l.partial_total != null && <span className="ml-1.5 px-1.5 py-0.5 rounded text-[10px] bg-sky-50 text-sky-700 font-sans" title="这一行只发出了一部分，余量仍在 Partial 车道继续跟">◑ 订购 {fmtNum(l.partial_total)} · 余 {fmtNum(l.partial_total - l.qty)} 待发</span>}
                                  {lostQty > 0 && <span className="ml-1.5 px-1.5 py-0.5 rounded text-[10px] bg-rose-50 text-rose-700 font-sans" title="已记录丢货，详见 Cancelled / Exception">⚠ 丢 {fmtNum(lostQty)}</span>}</td>
                                <td className="py-1.5">
                                  <div className="flex gap-1.5 justify-end">
                                    <button onClick={() => toggle(`l${l.id}`)} className="btn b-blue" title="展开逐批录入送达日">📬 录送达日 ({undelivered})</button>
                                    <button onClick={() => onLoss(g, l.id)} className="btn b-red" title="记录丢货补发（转入 Cancelled / Exception）">⚠ 丢货补发</button>
                                    <button onClick={() => onReopen(l.id, lk)} disabled={busy === lk} className="btn b-grey">↩ Reopen</button>
                                  </div>
                                </td>
                              </tr>
                              {lo && (
                                <tr><td></td><td colSpan={5} className="py-2">
                                  <BatchPanel batches={bs} lineQty={l.qty} busy={busy} today={today} onPatch={onPatchBatch} />
                                  <LineNotes line={l} busy={busy} onSave={onSaveNotes} />
                                </td></tr>
                              )}
                            </Fragment>
                          )
                        })}
                      </tbody>
                    </table>
                  </td>
                </tr>
              )}
            </Fragment>
          )
        })}
        {!groups.length && <tr><td colSpan={9} className="py-12 text-center text-gray-300">{poSearch ? `没有匹配「${poSearch}」的 PO` : '此阶段暂无记录 🎉'}</td></tr>}
      </tbody>
    </table>
  )
}

// ===== Delivered：按 PO # 归并，展开逐 SKU 逐批次追溯 =====
function DeliveredTable({ meta, rows, batchesByPo, open, toggle, poSearch, docCounts, onDocs, freight, onSaveFreight, busy, fxToEur, kaProps }: {
  meta: StageMeta; rows: OpsRow[]; batchesByPo: Map<number, Batch[]>; open: Set<string>; toggle: (k: string) => void; poSearch: string
  docCounts: Record<string, number>; onDocs: (po: string) => void; kaProps: KaProps
  freight: Record<string, { fee: number | null; currency: string | null }>
  onSaveFreight: (po: string, fee: number | null, currency: string | null, key: string) => void
  busy: string | null; fxToEur: Record<string, number>
}) {
  const groups = useMemo(() => {
    const gs = groupByPo(rows)
    return gs.map(g => {
      const all = g.lines.flatMap(l => batchesByPo.get(l.id) ?? [])
      const dels = all.map(b => b.delivery_date).filter(Boolean) as string[]
      const ships = all.map(b => b.ship_date).filter(Boolean) as string[]
      return {
        ...g,
        turnover: g.lines.reduce((s, l) => s + (l.turnover ?? 0), 0),
        currency: g.lines[0]?.currency ?? null,
        firstShip: ships.length ? ships.reduce((a, b) => a < b ? a : b) : null,
        lastDelivery: dels.length ? dels.reduce((a, b) => a > b ? a : b) : null,
        batchCount: all.length,
      }
    }).sort((a, z) => (z.lastDelivery ?? '').localeCompare(a.lastDelivery ?? ''))
  }, [rows, batchesByPo])

  const [viewCcy, setViewCcy] = useState('CNY')   // 运费列显示币种（纯前端换算，不改存储）

  return (
    <table className="w-full text-[12.5px]">
      <thead className="sticky top-0 z-10" style={{ background: meta.bg }}>
        <tr className="border-b border-gray-200">
          <Th> </Th><Th>PO #</Th><Th>Country</Th><KaTh {...kaProps} /><Th center>SKUs</Th>
          <Th right>Total Qty</Th><Th right>Total Value</Th><Th>PO Date</Th><Th>Shipped</Th><Th>Delivered</Th>
          <th className="px-3 py-2 text-right text-[11px] font-semibold text-gray-500 whitespace-nowrap">
            <span className="inline-flex items-center gap-1.5">
              Delivery fee
              <select value={viewCcy} onChange={e => setViewCcy(e.target.value)} title="显示币种（按汇率换算，仅显示）"
                className="text-[10px] font-medium text-gray-600 border border-gray-300 rounded px-1 py-0.5 bg-white outline-none">
                {FEE_CCYS.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </span>
          </th>
          <Th right>Avg / unit</Th>
        </tr>
      </thead>
      <tbody className="divide-y divide-gray-100">
        {groups.map(g => {
          const o = open.has(g.key)
          const multi = g.batchCount > g.lines.length
          return (
            <Fragment key={g.key}>
              <tr className="hover:bg-gray-50/60 cursor-pointer" onClick={() => toggle(g.key)}>
                <td className="pl-3 pr-1 py-2 w-6"><span className="inline-block text-gray-400 transition-transform" style={{ transform: o ? 'rotate(90deg)' : 'none' }}>▶</span></td>
                <td className="px-3 py-2 font-mono text-xs font-semibold text-gray-800 whitespace-nowrap">{g.po_number ?? <span className="text-gray-300">（无 PO #）</span>}<DocsBadge po={g.po_number} count={docCounts[g.po_number ?? ''] ?? 0} onDocs={onDocs} /></td>
                <td className="px-3 py-2 whitespace-nowrap"><span className="inline-block px-2 py-0.5 rounded text-xs bg-red-50 text-red-600">{g.country_flag} {g.country_code}</span></td>
                <td className="px-3 py-2"><span className="inline-block px-2 py-0.5 rounded text-xs bg-blue-50 text-blue-600">{g.ka_name ?? '-'}</span></td>
                <td className="px-3 py-2 text-center text-gray-500 tabular-nums">
                  {g.lines.length}
                  {multi && <span className="ml-1.5 px-1.5 py-0.5 rounded text-[10px] bg-amber-50 text-amber-700" title={`共 ${g.batchCount} 批发运`}>{g.batchCount} 批</span>}
                </td>
                <td className="px-3 py-2 text-right font-semibold tabular-nums">{fmtNum(g.qty)}</td>
                <td className="px-3 py-2 text-right font-semibold text-gray-800 tabular-nums whitespace-nowrap">{g.turnover ? fmtMoney(g.turnover, g.currency) : '–'}</td>
                <td className="px-3 py-2 font-mono text-xs text-gray-500 whitespace-nowrap">{g.po_date}</td>
                <td className="px-3 py-2 font-mono text-xs text-gray-500 whitespace-nowrap">{g.firstShip ?? '–'}</td>
                <td className="px-3 py-2 whitespace-nowrap"><span className="inline-block px-2 py-0.5 rounded text-xs bg-slate-100 text-slate-600">{g.lastDelivery ?? '–'}</span></td>
                <td className="px-3 py-2 text-right whitespace-nowrap" onClick={e => e.stopPropagation()}>
                  {g.po_number
                    ? <FreightCell po={g.po_number} rec={freight[g.po_number]} viewCcy={viewCcy} onSave={onSaveFreight} busy={busy} fxToEur={fxToEur} />
                    : <span className="text-gray-300">–</span>}
                </td>
                <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap text-gray-600">
                  {(() => {
                    const rec = g.po_number ? freight[g.po_number] : null
                    if (rec?.fee == null || g.qty <= 0) return <span className="text-gray-300">–</span>
                    const feeView = convertMoney(rec.fee, rec.currency || 'CNY', viewCcy, fxToEur)
                    return fmtMoney(feeView / g.qty, viewCcy)
                  })()}
                </td>
              </tr>
              {o && (
                <tr className="bg-slate-50/60">
                  <td></td>
                  <td colSpan={11} className="px-3 py-2.5">
                    <div className="text-[10px] font-semibold text-gray-400 uppercase tracking-wide mb-1.5">发货明细 · {g.lines.length} 个 SKU · {g.batchCount} 批发运</div>
                    <table className="w-full text-[12px]">
                      <thead><tr className="text-left text-[10.5px] text-gray-500 border-b border-gray-200">
                        <th className="py-1 pr-3 font-semibold">SKU</th><th className="py-1 pr-3 font-semibold">Product</th>
                        <th className="py-1 pr-3 font-semibold text-right">批次 Qty</th><th className="py-1 pr-3 font-semibold text-right">Unit Price</th>
                        <th className="py-1 pr-3 font-semibold">🚚 Ship Date</th><th className="py-1 pr-3 font-semibold">📬 Delivery Date</th>
                        <th className="py-1 font-semibold">Notes</th>
                      </tr></thead>
                      <tbody>
                        {g.lines.flatMap(l => {
                          const bs = batchesByPo.get(l.id) ?? []
                          const src: (Batch | null)[] = bs.length ? bs : [null]
                          return src.map((b, i) => (
                            <tr key={`${l.id}-${b?.id ?? 'x'}`} className="border-b border-gray-100 last:border-0">
                              <td className="py-1.5 pr-3 font-mono text-[11px] text-gray-700 whitespace-nowrap">{i === 0 ? l.sku_code : ''}</td>
                              <td className="py-1.5 pr-3 text-gray-600">{i === 0 ? (l.sku_name || '-') : <span className="text-gray-300 pl-2">↳ 第 {i + 1} 批</span>}</td>
                              <td className="py-1.5 pr-3 text-right tabular-nums font-medium">{fmtNum(b ? b.qty : l.qty)}</td>
                              <td className="py-1.5 pr-3 text-right tabular-nums text-gray-500 whitespace-nowrap">{i === 0 ? fmtMoney(l.fd_buying_price, l.currency) : ''}</td>
                              <td className="py-1.5 pr-3 font-mono text-[11px] text-gray-500 whitespace-nowrap">{(b ? b.ship_date : l.ship_date) ?? '–'}</td>
                              <td className="py-1.5 pr-3 font-mono text-[11px] text-emerald-700 whitespace-nowrap">{(b ? b.delivery_date : l.delivery_date) ?? '–'}</td>
                              <td className="py-1.5 text-[11px] text-gray-400">{(b?.notes) || (i === 0 ? l.notes : '') || '—'}</td>
                            </tr>
                          ))
                        })}
                      </tbody>
                    </table>
                  </td>
                </tr>
              )}
            </Fragment>
          )
        })}
        {!groups.length && <tr><td colSpan={12} className="py-12 text-center text-gray-300">{poSearch ? `没有匹配「${poSearch}」的 PO` : '没有记录'}</td></tr>}
      </tbody>
    </table>
  )
}

// 实际运费单元格：按表头选的 viewCcy 换算显示（纯前端，不改存储）。点击编辑=以 viewCcy 录入。
const FEE_CCYS = ['CNY', 'EUR', 'PLN']
function FreightCell({ po, rec, viewCcy, onSave, busy, fxToEur }: {
  po: string; rec?: { fee: number | null; currency: string | null }; viewCcy: string
  onSave: (po: string, fee: number | null, currency: string | null, key: string) => void
  busy: string | null; fxToEur: Record<string, number>
}) {
  const [editing, setEditing] = useState(false)
  const [val, setVal] = useState('')
  const key = `freight:${po}`
  // 存储值换算到当前显示币种
  const feeView = rec?.fee != null ? Math.round(convertMoney(rec.fee, rec.currency || 'CNY', viewCcy, fxToEur) * 100) / 100 : null
  useEffect(() => { if (!editing) setVal(feeView != null ? String(feeView) : '') }, [feeView, editing])
  const commit = () => {
    const next = val.trim() === '' ? null : Number(val)
    setEditing(false)
    if (next != null && !Number.isFinite(next)) return
    if (next !== (feeView ?? null)) onSave(po, next, viewCcy, key)   // 以显示币种录入并保存
  }
  if (editing) {
    return (
      <input autoFocus type="text" inputMode="decimal" value={val} disabled={busy === key}
        onChange={e => setVal(e.target.value.replace(/[^\d.]/g, ''))}
        onKeyDown={e => { if (e.key === 'Enter') commit(); else if (e.key === 'Escape') setEditing(false) }}
        onBlur={commit} placeholder="运费"
        className="w-24 text-right tabular-nums text-[12px] border border-blue-300 rounded px-1.5 py-0.5 outline-none focus:ring-2 focus:ring-blue-200" />
    )
  }
  return (
    <button onClick={() => setEditing(true)} title="点击录入实际运费"
      className="group inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-blue-50 transition-colors">
      {feeView != null
        ? <span className="tabular-nums text-gray-700">{fmtMoney(feeView, viewCcy)}</span>
        : <span className="text-gray-300">＋ 运费</span>}
      <span className="text-[10px] text-gray-300 opacity-0 group-hover:opacity-100">✎</span>
    </button>
  )
}

// ===== Export Excel: pick POs → one row per SKU, batches expanded across, unknown ETA left blank to fill =====
const STAGE_LABEL: Record<Stage, string> = { new: 'New PO', toship: 'To Ship', shipped: 'Shipped', delivered: 'Delivered', partial: 'Partial', cancelled: 'Cancelled / Exception' }

// 交期表每行的格位(slot)与默认值。SKU/PO 等为身份列，其余可覆盖。orange=待填 ETA。
type LtCell = { slot: string; def: string; num?: boolean; orange?: boolean }
function ltCells(l: OpsRow, bs: Batch[], maxB: number): LtCell[] {
  const delivered = bs.reduce((s, b) => s + b.qty, 0)
  const remaining = l.qty - delivered
  const cells: LtCell[] = [
    { slot: 'po_number', def: l.po_number ?? '' }, { slot: 'ka', def: l.ka_name ?? '' }, { slot: 'account', def: '' }, { slot: 'po_date', def: l.po_date ?? '' },
    { slot: 'sku_code', def: l.sku_code ?? '' }, { slot: 'product', def: l.sku_name ?? '' }, { slot: 'status', def: STAGE_LABEL[stageOf(l)] },
    { slot: 'ordered', def: String(l.qty), num: true }, { slot: 'shipped', def: String(delivered), num: true }, { slot: 'remaining', def: String(remaining), num: true },
  ]
  for (let i = 0; i < maxB; i++) {
    const b = bs[i]
    cells.push({ slot: `b${i}_qty`, def: b ? String(b.qty) : '', num: true })
    cells.push({ slot: `b${i}_ship`, def: b ? (b.ship_date ?? '') : '' })
    cells.push({ slot: `b${i}_eta`, def: b ? (b.delivery_date ?? '') : '', orange: !!b && !b.delivery_date })
  }
  cells.push({ slot: 'backorder_eta', def: '', orange: remaining > 0 })
  cells.push({ slot: 'notes', def: '' })   // Notes 默认留空(不再带出 channel_po.notes),需要时手填
  return cells
}

// 交期表 → 真·.xlsx（官方 Excel 直接打开）。valueOf(override ?? default) 与编辑器共用同一套取值。
const LT_STYLES: XlsxStyle[] = [
  { bold: true, color: 'FFFFFF', fill: '1F2937', align: 'center', border: true },  // 1 dark 表头
  { bold: true, color: 'FFFFFF', fill: '0F766E', align: 'center', border: true },  // 2 teal Batch 组
  { bold: true, color: 'FFFFFF', fill: '4B5563', align: 'center', border: true },  // 3 sub Qty/Ship/ETA
  { bold: true, color: 'FFFFFF', fill: 'B45309', align: 'center', border: true },  // 4 amber Second Batch
  { bold: true, size: 14 },                                                        // 5 title
  { border: true },                                                                // 6 文本格
  { border: true, align: 'right', numFmt: '#,##0' },                               // 7 数字格
  { fill: 'FFF7ED', border: true },                                                // 8 橙色待填
  { border: true, align: 'right', color: 'B45309', numFmt: '#,##0' },              // 9 Remaining 红字
  { bold: true, fill: 'E5E7EB', border: true },                                    // 10 Total 行标签
  { bold: true, fill: 'E5E7EB', border: true, align: 'right', numFmt: '#,##0' },   // 11 Total 行数字（=SUM 公式）
]
function buildLeadtimeXlsx(groups: Grp[], batchesByPo: Map<number, Batch[]>, today: string, valueOf: (lineId: number, slot: string, def: string) => string): Blob {
  let maxB = 1
  groups.forEach(g => g.lines.forEach(l => { maxB = Math.max(maxB, (batchesByPo.get(l.id) ?? []).length) }))
  const fixed = ['PO #', 'KA', 'Account', 'PO Date', 'SKU', 'Product', 'Status', 'Ordered', 'Shipped', 'Remaining']
  const nCol = fixed.length + maxB * 3 + 2
  const rows: XlsxCell[][] = []
  const merges: XlsxMerge[] = []
  const XLC = (i: number) => { let s = ''; i++; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26) } return s }  // 0-based 列号 → Excel 列字母

  // row0 标题（跨列）
  const title: XlsxCell[] = Array.from({ length: nCol }, () => ({ v: '' }))
  title[0] = { v: `INIU · PO Shipment Tracking — Exported ${today} · ${groups.length} POs · orange = ETA to fill`, s: 5 }
  rows.push(title); merges.push({ r1: 0, c1: 0, r2: 0, c2: nCol - 1 })

  // row1 分组抬头
  const gh: XlsxCell[] = Array.from({ length: nCol }, () => ({ v: '', s: 1 }))
  fixed.forEach((h, c) => { gh[c] = { v: h, s: 1 }; merges.push({ r1: 1, c1: c, r2: 2, c2: c }) })
  for (let i = 0; i < maxB; i++) { const c = fixed.length + i * 3; gh[c] = { v: `Batch ${i + 1}`, s: 2 }; gh[c + 1] = { v: '', s: 2 }; gh[c + 2] = { v: '', s: 2 }; merges.push({ r1: 1, c1: c, r2: 1, c2: c + 2 }) }
  const sbCol = fixed.length + maxB * 3
  gh[sbCol] = { v: 'Second Batch ETA', s: 4 }; merges.push({ r1: 1, c1: sbCol, r2: 2, c2: sbCol })
  gh[sbCol + 1] = { v: 'Notes', s: 1 }; merges.push({ r1: 1, c1: sbCol + 1, r2: 2, c2: sbCol + 1 })
  rows.push(gh)

  // row2 子表头（Qty/Ship Date/ETA）
  const sh: XlsxCell[] = Array.from({ length: nCol }, () => ({ v: '' }))
  for (let i = 0; i < maxB; i++) { const c = fixed.length + i * 3; sh[c] = { v: 'Qty', s: 3 }; sh[c + 1] = { v: 'Ship Date', s: 3 }; sh[c + 2] = { v: 'ETA', s: 3 } }
  rows.push(sh)

  // 数据行；同 PO 的前三列(PO#/KA/PO Date)纵向合并，只在首行留值
  groups.forEach(g => {
    const firstRow = rows.length   // 该 PO 首个数据行的行号
    g.lines.forEach((l, li) => {
      const bs = batchesByPo.get(l.id) ?? []
      rows.push(ltCells(l, bs, maxB).map((cc, ci) => {
        if (ci < 4 && li > 0) return { v: '', s: 6 }   // 合并身份列(PO#/KA/Account/PO Date)非首行 → 空
        const raw = valueOf(l.id, cc.slot, cc.def)
        const orange = cc.orange && !raw.trim()
        let s = 6
        if (cc.num) s = (cc.slot === 'remaining' && Number(cc.def) > 0) ? 9 : 7
        if (orange) s = 8
        if (cc.num && raw.trim() !== '' && !isNaN(Number(raw))) return { v: Number(raw), s }  // 纯数字 → 以数字写(可求和)
        return { v: raw, s }
      }))
    })
    if (g.lines.length > 1) for (let c = 0; c < 4; c++) merges.push({ r1: firstRow, c1: c, r2: firstRow + g.lines.length - 1, c2: c })
    // 每个 PO 末尾追加一行 Total —— 写入真·公式 =SUM(...)（官方 Excel 打开即算，改数字自动更新）
    const n = g.lines.length
    const shippedOf = (l: OpsRow) => (batchesByPo.get(l.id) ?? []).reduce((s, b) => s + b.qty, 0)
    const totalRow: XlsxCell[] = Array.from({ length: nCol }, () => ({ v: '', s: 10 }))
    totalRow[6] = { v: 'Total', s: 10 }   // 'Total' 放 Status 列，紧邻数字列
    const put = (c: number, cached: number) => { const col = XLC(c); totalRow[c] = { f: `SUM(${col}${firstRow + 1}:${col}${firstRow + n})`, v: cached, s: 11 } }
    put(7, g.lines.reduce((s, l) => s + l.qty, 0))                                  // Ordered
    put(8, g.lines.reduce((s, l) => s + shippedOf(l), 0))                           // Shipped
    put(9, g.lines.reduce((s, l) => s + (l.qty - shippedOf(l)), 0))                 // Remaining
    for (let i = 0; i < maxB; i++) put(fixed.length + i * 3, g.lines.reduce((s, l) => { const b = (batchesByPo.get(l.id) ?? [])[i]; return s + (b ? b.qty : 0) }, 0))  // 各 Batch Qty
    rows.push(totalRow)
  })

  const cols = [14, 12, 16, 11, 14, 24, 10, 9, 9, 10, ...Array.from({ length: maxB * 3 }, () => 11), 18, 28]
  return buildXlsx({ sheet: 'PO Tracking', rows, merges, cols, freezeRows: 3, styles: LT_STYLES })
}

function ExportModal({ rows, batchesByPo, today, onClose, onEdit }: {
  rows: OpsRow[]; batchesByPo: Map<number, Batch[]>; today: string; onClose: () => void
  onEdit: (picked: Grp[]) => void
}) {
  const groups = useMemo(() => groupByPo(rows), [rows])   // all POs, PO date desc
  const [sel, setSel] = useState<Set<string>>(new Set())
  const [q, setQ] = useState('')
  const [kaFilter, setKaFilter] = useState('')

  const kaOptions = useMemo(() =>
    Array.from(new Set(groups.map(g => g.ka_name).filter(Boolean) as string[])).sort(), [groups])

  const shown = useMemo(() => {
    const s = q.trim().toLowerCase()
    return groups.filter(g =>
      (!s || (g.po_number ?? '').toLowerCase().includes(s)) &&
      (!kaFilter || g.ka_name === kaFilter))
  }, [groups, q, kaFilter])

  const allShownSelected = shown.length > 0 && shown.every(g => sel.has(g.key))
  const toggle = (k: string) => setSel(s => { const n = new Set(s); n.has(k) ? n.delete(k) : n.add(k); return n })
  const toggleAll = () => setSel(s => {
    const n = new Set(s)
    if (allShownSelected) shown.forEach(g => n.delete(g.key))
    else shown.forEach(g => n.add(g.key))
    return n
  })

  const grpStage = (g: Grp) => {
    const set = new Set(g.lines.map(l => STAGE_LABEL[stageOf(l)]))
    return set.size === 1 ? [...set][0] : `Mixed (${set.size})`
  }
  const grpBatches = (g: Grp) => g.lines.reduce((s, l) => s + (batchesByPo.get(l.id) ?? []).length, 0)

  const openEditor = () => {
    const picked = groups.filter(g => sel.has(g.key))
    if (!picked.length) { alert('Please select at least one PO.'); return }
    onEdit(picked)
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-[820px] p-5 max-h-[88vh] flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-1">
          <div className="text-lg font-semibold text-gray-900">📋 Order Leadtime <span className="text-sm font-normal text-gray-400">· 导出交期表</span></div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-xl leading-none">×</button>
        </div>
        <div className="text-xs text-gray-400 mb-3">勾选要导出的 PO（按 PO 日期从近到远）。每 SKU 一行、发货批次横向展开；未发尾单与在途批次的 ETA 是 <span className="text-amber-600 font-medium">橙色空白格</span>——在 Excel 里手填到货日后即可发客户追踪交期。</div>

        <div className="flex items-center gap-2 mb-2">
          <div className="relative flex-1 max-w-[220px]">
            <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-xs pointer-events-none">🔍</span>
            <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search PO #…" className="fld pl-7 pr-3 w-full h-[32px] text-[13px]" />
          </div>
          <select value={kaFilter} onChange={e => setKaFilter(e.target.value)} className="fld h-[32px] text-[13px] py-0">
            <option value="">All KAs</option>
            {kaOptions.map(k => <option key={k} value={k}>{k}</option>)}
          </select>
          <button onClick={toggleAll} className="btn b-grey" style={{ padding: '6px 12px' }}>{allShownSelected ? 'Clear' : 'Select all'} ({shown.length})</button>
          <span className="ml-auto text-xs text-gray-500">Selected <strong className="text-gray-800">{sel.size}</strong></span>
        </div>

        <div className="flex-1 overflow-y-auto border border-gray-200 rounded-lg">
          <table className="w-full text-[12.5px]">
            <thead className="sticky top-0 z-10 bg-gray-50 border-b">
              <tr>
                <th className="px-3 py-2 w-8"><input type="checkbox" checked={allShownSelected} onChange={toggleAll} /></th>
                <Th>PO #</Th><Th>KA</Th><Th>PO Date</Th><Th center>SKUs</Th><Th right>Qty</Th><Th center>Batches</Th><Th>Status</Th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {shown.map(g => {
                const on = sel.has(g.key)
                return (
                  <tr key={g.key} className={`cursor-pointer ${on ? 'bg-emerald-50/50' : 'hover:bg-gray-50/60'}`} onClick={() => toggle(g.key)}>
                    <td className="px-3 py-2 text-center"><input type="checkbox" checked={on} onChange={() => toggle(g.key)} onClick={e => e.stopPropagation()} /></td>
                    <td className="px-3 py-2 font-mono text-xs font-semibold text-gray-800 whitespace-nowrap">{g.po_number ?? <span className="text-gray-300">(no PO#)</span>}</td>
                    <td className="px-3 py-2"><span className="inline-block px-2 py-0.5 rounded text-xs bg-blue-50 text-blue-600">{g.ka_name ?? '-'}</span></td>
                    <td className="px-3 py-2 font-mono text-xs text-gray-500 whitespace-nowrap">{g.po_date}</td>
                    <td className="px-3 py-2 text-center text-gray-500 tabular-nums">{g.lines.length}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmtNum(g.qty)}</td>
                    <td className="px-3 py-2 text-center text-gray-500 tabular-nums">{grpBatches(g)}</td>
                    <td className="px-3 py-2 text-xs text-gray-600">{grpStage(g)}</td>
                  </tr>
                )
              })}
              {!shown.length && <tr><td colSpan={8} className="py-10 text-center text-gray-300">No matching PO</td></tr>}
            </tbody>
          </table>
        </div>

        <div className="flex justify-between items-center mt-4">
          <span className="text-xs text-gray-400">下一步在 ERP 里填 / 改交期(自动存,可在上次基础上改),再导出 Excel。</span>
          <div className="flex gap-2">
            <button onClick={onClose} className="px-4 py-2 text-sm rounded-lg bg-gray-100 text-gray-600 hover:bg-gray-200">取消</button>
            <button onClick={openEditor} disabled={!sel.size}
              className="px-4 py-2 text-sm rounded-lg bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50">编辑交期 ({sel.size}) →</button>
          </div>
        </div>
      </div>
    </div>
  )
}

// ===== Order Leadtime 编辑器：选完 PO → 在 ERP 里以 Excel 同格式填/改交期(边改边存)，再导出 =====
function LeadtimeEditorModal({ groups, batchesByPo, today, supabase, onClose }: {
  groups: Grp[]; batchesByPo: Map<number, Batch[]>; today: string
  supabase: ReturnType<typeof createClient>; onClose: () => void
}) {
  const lines = useMemo(() => groups.flatMap(g => g.lines), [groups])
  const maxB = useMemo(() => Math.max(1, ...lines.map(l => (batchesByPo.get(l.id) ?? []).length)), [lines, batchesByPo])
  const [ov, setOv] = useState<Record<number, Record<string, string>>>({})
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let alive = true
    ;(async () => {
      const { data } = await supabase.from('po_leadtime').select('po_line_id, slot, value').in('po_line_id', lines.map(l => l.id))
      if (!alive) return
      const m: Record<number, Record<string, string>> = {}
      ;(data ?? []).forEach((r: any) => { (m[r.po_line_id] ??= {})[r.slot] = r.value ?? '' })
      setOv(m); setLoading(false)
    })()
    return () => { alive = false }
  }, [lines, supabase])

  const val = (lineId: number, slot: string, def: string) => (ov[lineId] && slot in ov[lineId]) ? ov[lineId][slot] : def
  const onChange = (lineId: number, slot: string, v: string) => setOv(prev => ({ ...prev, [lineId]: { ...(prev[lineId] ?? {}), [slot]: v } }))

  const persist = async (lineId: number, slot: string, def: string) => {
    const cur = ov[lineId]?.[slot]
    if (cur === undefined) return
    setSaving(true)
    if (cur.trim() === '' || cur === def) {   // 空 / 与默认相同 → 删覆盖，回落默认
      await supabase.from('po_leadtime').delete().eq('po_line_id', lineId).eq('slot', slot)
      setOv(prev => { const c = { ...(prev[lineId] ?? {}) }; delete c[slot]; return { ...prev, [lineId]: c } })
    } else {
      await supabase.from('po_leadtime').upsert({ po_line_id: lineId, slot, value: cur }, { onConflict: 'po_line_id,slot' })
    }
    setSaving(false)
  }

  const doExport = () => {
    const blob = buildLeadtimeXlsx(groups, batchesByPo, today, (lineId, slot, def) => val(lineId, slot, def))
    downloadXlsx(blob, `Order Leadtime-${today.replace(/-/g, '')}.xlsx`)
  }

  const FIXED = ['PO #', 'KA', 'Account', 'PO Date', 'SKU', 'Product', 'Status', 'Ordered', 'Shipped', 'Remaining']

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-[96vw] max-h-[92vh] flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="flex items-start justify-between p-4 pb-2">
          <div>
            <div className="text-lg font-semibold text-gray-900">📋 Order Leadtime · 填写 / 更新交期</div>
            <div className="text-xs text-gray-400 mt-0.5">和导出 Excel 同格式。<span className="text-amber-600 font-medium">橙色格</span>是待填 ETA；所有格可改、<b>边改边自动保存</b>，同一 PO 下次打开自动带出上次的值。{lines.length} 行 · {groups.length} PO</div>
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-xl leading-none">×</button>
        </div>
        <div className="flex-1 overflow-auto px-4">
          {loading ? <div className="py-16 text-center text-gray-400 text-sm">加载上次交期…</div> : (
            <table className="text-[12px] border-collapse whitespace-nowrap tabular-nums">
              <thead className="sticky top-0 z-10">
                <tr>
                  {FIXED.map(h => <th key={h} rowSpan={2} className="bg-gray-800 text-white border border-slate-400 px-2 py-1.5 font-semibold">{h}</th>)}
                  {Array.from({ length: maxB }, (_, i) => <th key={i} colSpan={3} className="bg-teal-700 text-white border border-slate-400 px-2 py-1.5 font-semibold">Batch {i + 1}</th>)}
                  <th rowSpan={2} className="bg-amber-700 text-white border border-slate-400 px-2 py-1.5 font-semibold">Second Batch ETA</th>
                  <th rowSpan={2} className="bg-gray-800 text-white border border-slate-400 px-2 py-1.5 font-semibold">Notes</th>
                </tr>
                <tr>
                  {Array.from({ length: maxB }, (_, i) => <Fragment key={i}>
                    <th className="bg-gray-600 text-white border border-slate-400 px-2 py-1 font-medium">Qty</th>
                    <th className="bg-gray-600 text-white border border-slate-400 px-2 py-1 font-medium">Ship Date</th>
                    <th className="bg-gray-600 text-white border border-slate-400 px-2 py-1 font-medium">ETA</th>
                  </Fragment>)}
                </tr>
              </thead>
              <tbody>
                {groups.map(g => {
                  const shippedOf = (l: OpsRow) => (batchesByPo.get(l.id) ?? []).reduce((s, b) => s + b.qty, 0)
                  // 每个 PO 末尾 Total 行的各列合计（Ordered/Shipped/Remaining + 各 Batch Qty）
                  const sumSlot = (slot: string): number | null => {
                    if (slot === 'ordered') return g.lines.reduce((s, l) => s + l.qty, 0)
                    if (slot === 'shipped') return g.lines.reduce((s, l) => s + shippedOf(l), 0)
                    if (slot === 'remaining') return g.lines.reduce((s, l) => s + (l.qty - shippedOf(l)), 0)
                    const m = slot.match(/^b(\d+)_qty$/)
                    if (m) { const bi = +m[1]; return g.lines.reduce((s, l) => { const b = (batchesByPo.get(l.id) ?? [])[bi]; return s + (b ? b.qty : 0) }, 0) }
                    return null
                  }
                  return (
                    <Fragment key={'g' + g.lines[0].id}>
                      {g.lines.map((l, li) => {
                        const bs = batchesByPo.get(l.id) ?? []
                        const first = li === 0                     // 同 PO 只在首行展示身份列，纵向合并
                        return (
                          <tr key={l.id} className="hover:bg-gray-50/40">
                            {ltCells(l, bs, maxB).map((c, ci) => {
                              const merged = ci < 4               // 前四列(PO#/KA/Account/PO Date) = 每 PO 相同的身份列
                              if (merged && !first) return null    // 非首行跳过（被 rowSpan 覆盖）
                              const v = val(l.id, c.slot, c.def)
                              const orange = c.orange && !v.trim()
                              const wide = c.slot === 'product' || c.slot === 'notes'
                              return (
                                <td key={c.slot} rowSpan={merged ? g.lines.length : undefined} className={`border border-slate-200 p-0 align-top ${orange ? 'bg-amber-50' : ''} ${merged ? 'bg-gray-50/40' : ''}`}>
                                  <input value={v} onChange={e => onChange(l.id, c.slot, e.target.value)} onBlur={() => persist(l.id, c.slot, c.def)}
                                    className={`w-full bg-transparent px-2 py-1 outline-none focus:bg-yellow-50 ${c.num ? 'text-right' : ''} ${wide ? 'min-w-[150px]' : 'min-w-[74px]'}`} />
                                </td>
                              )
                            })}
                          </tr>
                        )
                      })}
                      <tr className="bg-gray-100 font-semibold text-gray-800">
                        {ltCells(g.lines[0], batchesByPo.get(g.lines[0].id) ?? [], maxB).map(c => {
                          const sum = sumSlot(c.slot)
                          return (
                            <td key={c.slot} className={`border border-slate-200 px-2 py-1 ${c.num ? 'text-right tabular-nums' : ''}`}>
                              {c.slot === 'status' ? 'Total' : (sum != null ? fmtNum(sum) : '')}
                            </td>
                          )
                        })}
                      </tr>
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
          )}
        </div>
        <div className="flex justify-between items-center p-4 pt-3 border-t border-gray-100">
          <span className="text-xs text-gray-400">{saving ? '保存中…' : '✓ 已自动保存'} · 导出 <span className="font-mono text-gray-500">Order Leadtime-{today.replace(/-/g, '')}.xlsx</span> · 官方 Excel / WPS 直接打开</span>
          <div className="flex gap-2">
            <button onClick={onClose} className="px-4 py-2 text-sm rounded-lg bg-gray-100 text-gray-600 hover:bg-gray-200">关闭</button>
            <button onClick={doExport} className="px-4 py-2 text-sm rounded-lg bg-emerald-600 text-white hover:bg-emerald-700">📥 导出 Excel</button>
          </div>
        </div>
      </div>
    </div>
  )
}

// ===== PO Details 导出：选 PO → 导出为「线下零售渠道发货记录表 · PO Details」子表格式（可粘贴）=====
// 行2列头必须与母表逐列一致（col0..col45）。空字符串 = 母表里该列本就空。
const POD_HEADERS: string[] = [
  'Region', 'PO #', 'PO Date', 'Requested Ship Date', 'Requested Delivery Date', 'Customer', 'Seller', 'Part Number', 'UPC',
  'Qty. Ordered', '新数量', '箱数', 'Unit Cost', 'Subtotal', '沃尔玛/B&H预计打款金额', 'Currency', 'Payment Term', 'Ship to',
  'Shipping Label', '出库单号（国内直发）', 'Note', '', '出库单号（海外仓中转）', 'Invoice #', 'Invoice Amount', 'Check #',
  'Ship Date', 'ASN Sent Date', 'Delivery Date', 'Invoice Date', 'Due Date', 'Payment Method', 'Payment Receive Date',
  'Amount', '币种', 'Payment Status', '备注', '', '', '', '', '', '', '', '', '',
]
// 行1 分组抬头（col → 文本），逐列复刻母表
const POD_GROUP: Record<number, string> = { 0: '大客户运营--红方填写', 23: '大客户--朱江Shea填写', 31: '财务--钟小婷填写', 39: 'Walmart 接收&申诉情况' }

function buildPoDetailsXls(lines: OpsRow[], today: string): string {
  const esc2 = (v: any) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const N = POD_HEADERS.length
  const td = (v: any, opt: { num?: boolean } = {}) =>
    `<td style="border:0.5px solid #ccc;padding:3px 6px;${opt.num ? 'text-align:right;' : "mso-number-format:'\\@';"}">${esc2(v)}</td>`
  // 每行 PO 明细：只填指定列，其余留空
  const rowCells = (l: OpsRow): (string | number)[] => {
    const c = Array(N).fill('') as (string | number)[]
    c[0] = 'Europe'; c[1] = l.po_number ?? ''; c[2] = l.po_date ?? ''; c[5] = l.ka_name ?? ''; c[6] = 'INIU'
    c[7] = l.sku_code; c[8] = l.ean ?? ''; c[9] = l.qty
    c[12] = l.fd_buying_price ?? ''; c[15] = l.currency ?? ''
    return c
  }
  const numCols = new Set([9, 12])   // 数量/单价右对齐、按数字
  const groupRow = `<tr>${Array.from({ length: N }, (_, i) => `<th style="background:#fde68a;border:0.5px solid #ccc;padding:3px 6px;font-weight:600;">${esc2(POD_GROUP[i] ?? '')}</th>`).join('')}</tr>`
  const headRow = `<tr>${POD_HEADERS.map(h => `<th style="background:#f5b301;border:0.5px solid #b8860b;padding:4px 6px;font-weight:700;white-space:nowrap;">${esc2(h)}</th>`).join('')}</tr>`
  const body = lines.map(l => { const c = rowCells(l); return `<tr>${c.map((v, i) => td(v, { num: numCols.has(i) })).join('')}</tr>` }).join('')

  return `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta charset="utf-8">` +
    `<!--[if gte mso 9]><xml><x:ExcelWorkbook><x:ExcelWorksheets><x:ExcelWorksheet><x:Name>PO Details</x:Name>` +
    `<x:WorksheetOptions><x:DisplayGridlines/></x:WorksheetOptions></x:ExcelWorksheet></x:ExcelWorksheets></x:ExcelWorkbook></xml><![endif]--></head>` +
    `<body><table border="0" cellspacing="0" style="font-family:Arial,sans-serif;font-size:12px;">${groupRow}${headRow}${body}</table></body></html>`
}

function PoDetailsExportModal({ rows, today, onClose }: { rows: OpsRow[]; today: string; onClose: () => void }) {
  const groups = useMemo(() => groupByPo(rows), [rows])
  const [sel, setSel] = useState<Set<string>>(new Set())
  const [q, setQ] = useState('')
  const [kaFilter, setKaFilter] = useState('')
  const kaOptions = useMemo(() => Array.from(new Set(groups.map(g => g.ka_name).filter(Boolean) as string[])).sort(), [groups])
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase()
    return groups.filter(g => (!s || (g.po_number ?? '').toLowerCase().includes(s)) && (!kaFilter || g.ka_name === kaFilter))
  }, [groups, q, kaFilter])
  const allShownSelected = shown.length > 0 && shown.every(g => sel.has(g.key))
  const toggle = (k: string) => setSel(s => { const n = new Set(s); n.has(k) ? n.delete(k) : n.add(k); return n })
  const toggleAll = () => setSel(s => { const n = new Set(s); if (allShownSelected) shown.forEach(g => n.delete(g.key)); else shown.forEach(g => n.add(g.key)); return n })

  const doExport = () => {
    const picked = groups.filter(g => sel.has(g.key))
    if (!picked.length) { alert('请先勾选要导出的 PO。'); return }
    const lines = picked.flatMap(g => g.lines)
    const blob = new Blob(['﻿' + buildPoDetailsXls(lines, today)], { type: 'application/vnd.ms-excel;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a'); a.href = url; a.download = `PO Details-${today.replace(/-/g, '')}.xls`
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000)
    onClose()
  }

  const grpLines = (g: Grp) => g.lines.length

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-[820px] p-5 max-h-[88vh] flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-1">
          <div className="text-lg font-semibold text-gray-900">📄 PO Details <span className="text-sm font-normal text-gray-400">· 导出明细（粘贴回母表）</span></div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-xl leading-none">×</button>
        </div>
        <div className="text-xs text-gray-400 mb-3">勾选要导出的 PO，导出格式与「线下零售渠道发货记录表 · PO Details」子表**逐列一致**，可直接复制数据行粘贴回母表。已填：Region(Europe) / PO# / PO Date / Customer / Seller(INIU) / Part Number / UPC(有EAN才填) / Qty / Unit Cost / Currency；其余列留空。</div>

        <div className="flex items-center gap-2 mb-2">
          <div className="relative flex-1 max-w-[220px]">
            <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-xs pointer-events-none">🔍</span>
            <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search PO #…" className="fld pl-7 pr-3 w-full h-[32px] text-[13px]" />
          </div>
          <select value={kaFilter} onChange={e => setKaFilter(e.target.value)} className="fld h-[32px] text-[13px] py-0">
            <option value="">All KAs</option>
            {kaOptions.map(k => <option key={k} value={k}>{k}</option>)}
          </select>
          <button onClick={toggleAll} className="btn b-grey" style={{ padding: '6px 12px' }}>{allShownSelected ? 'Clear' : 'Select all'} ({shown.length})</button>
          <span className="ml-auto text-xs text-gray-500">已选 <strong className="text-gray-800">{sel.size}</strong></span>
        </div>

        <div className="flex-1 overflow-y-auto border border-gray-200 rounded-lg">
          <table className="w-full text-[12.5px]">
            <thead className="sticky top-0 z-10 bg-gray-50 border-b">
              <tr>
                <th className="px-3 py-2 w-8"><input type="checkbox" checked={allShownSelected} onChange={toggleAll} /></th>
                <Th>PO #</Th><Th>Country</Th><Th>KA</Th><Th center>SKU 行</Th><Th right>Qty</Th><Th>PO Date</Th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {shown.map(g => {
                const on = sel.has(g.key)
                return (
                  <tr key={g.key} className={`cursor-pointer ${on ? 'bg-sky-50/60' : 'hover:bg-gray-50/60'}`} onClick={() => toggle(g.key)}>
                    <td className="px-3 py-2 text-center"><input type="checkbox" checked={on} onChange={() => toggle(g.key)} onClick={e => e.stopPropagation()} /></td>
                    <td className="px-3 py-2 font-mono text-xs font-semibold text-gray-800 whitespace-nowrap">{g.po_number ?? <span className="text-gray-300">(no PO#)</span>}</td>
                    <td className="px-3 py-2 whitespace-nowrap"><span className="inline-block px-2 py-0.5 rounded text-xs bg-red-50 text-red-600">{g.country_flag} {g.country_code}</span></td>
                    <td className="px-3 py-2"><span className="inline-block px-2 py-0.5 rounded text-xs bg-blue-50 text-blue-600">{g.ka_name ?? '-'}</span></td>
                    <td className="px-3 py-2 text-center text-gray-500 tabular-nums">{grpLines(g)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmtNum(g.qty)}</td>
                    <td className="px-3 py-2 font-mono text-xs text-gray-500 whitespace-nowrap">{g.po_date}</td>
                  </tr>
                )
              })}
              {!shown.length && <tr><td colSpan={7} className="py-10 text-center text-gray-300">No matching PO</td></tr>}
            </tbody>
          </table>
        </div>

        <div className="flex justify-between items-center mt-4">
          <span className="text-xs text-gray-400">导出 <span className="font-mono text-gray-500">PO Details-{today.replace(/-/g, '')}.xls</span> · 与母表逐列对齐</span>
          <div className="flex gap-2">
            <button onClick={onClose} className="px-4 py-2 text-sm rounded-lg bg-gray-100 text-gray-600 hover:bg-gray-200">取消</button>
            <button onClick={doExport} disabled={!sel.size} className="px-4 py-2 text-sm rounded-lg bg-sky-600 text-white hover:bg-sky-700 disabled:opacity-50">📄 导出 ({sel.size})</button>
          </div>
        </div>
      </div>
    </div>
  )
}

// ===== 通用小件 =====
function RailNode({ meta, count, active, onClick }: { meta: StageMeta; count: number; active: boolean; onClick: () => void }) {
  return (
    <div onClick={onClick} className={`mainnode ${active ? 'active' : ''}`}
      style={{ ['--a' as any]: meta.a, ['--bg' as any]: meta.bg, ['--bd' as any]: meta.bd, ['--tx' as any]: meta.tx }}>
      <span className="ni">{meta.icon}</span><span className="nl">{meta.label}</span><span className="nc">{count}</span>
    </div>
  )
}
function RailBranch({ meta, count, active, onClick }: { meta: StageMeta; count: number; active: boolean; onClick: () => void }) {
  return (
    <div onClick={onClick} className={`branchnode ${active ? 'active' : ''}`}
      style={{ ['--a' as any]: meta.a, ['--bg' as any]: meta.bg, ['--bd' as any]: meta.bd, ['--tx' as any]: meta.tx }}>
      <span className="bi">{meta.icon}</span><span className="bl">{meta.label}</span><span className="bc">{count}</span>
    </div>
  )
}
function Th({ children, right, center, className = '' }: { children: React.ReactNode; right?: boolean; center?: boolean; className?: string }) {
  return <th className={`px-3 py-2.5 text-xs font-semibold text-gray-600 ${right ? 'text-right' : center ? 'text-center' : 'text-left'} ${className}`}>{children}</th>
}

// KA 列表头 + 筛选下拉（各车道通用）。选中即只显示该 KA；选 All KAs 清除。
type KaProps = { value: string; onChange: (v: string) => void; options: string[] }
function KaTh({ value, onChange, options }: KaProps) {
  return (
    <th className="px-3 py-2.5 text-xs font-semibold text-gray-600 text-left whitespace-nowrap">
      <span className="inline-flex items-center gap-1.5">
        KA
        <select value={value} onChange={e => onChange(e.target.value)} onClick={e => e.stopPropagation()} title="按 KA 筛选"
          className={`text-[10px] font-medium border rounded px-1 py-0.5 bg-white outline-none ${value ? 'text-blue-600 border-blue-300' : 'text-gray-500 border-gray-300'}`}>
          <option value="">All KAs</option>
          {options.map(k => <option key={k} value={k}>{k}</option>)}
        </select>
      </span>
    </th>
  )
}

// ===== 手动新建 PO（落 New PO；一张 PO 多个 SKU，每个 SKU 存一行）=====
type PoLine = { key: number; skuCode: string; qty: string; price: string; priceAuto?: boolean }
const CCY_FMT = (v: number, ccy: string) => (ccy === 'PLN' ? 'zł ' : '€') + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const lineTurnover = (l: PoLine): number | null => {
  const q = Number(l.qty), p = Number(l.price)
  if (!l.qty || !l.price || !Number.isFinite(q) || !Number.isFinite(p)) return null
  return Math.round(q * p * 100) / 100
}

// ===== 选择发货弹窗：勾选 PO 内的 SKU + 填发货数量，一次性提交（各行独立结算）=====
// ===== 丢货补发：按 PO 自选 SKU 与数量，原因默认「补发」，写入 po_exception（Cancelled / Exception 车道展示）=====
function LossModal({ grp, pre, today, busy, batchesByPo, excByLine, onClose, onSubmit }: {
  grp: Grp; pre: number | null; today: string; busy: string | null
  batchesByPo: Map<number, Batch[]>; excByLine: Map<number, PoException[]>
  onClose: () => void
  onSubmit: (items: { po_line_id: number; qty: number }[], reason: string, date: string, key: string) => void
}) {
  const gk = `loss:${grp.key}`
  // 可记丢货的上限 = 该行已发批次合计 − 已记丢货
  const cap = (l: OpsRow) => (batchesByPo.get(l.id) ?? []).reduce((s, b) => s + b.qty, 0) - (excByLine.get(l.id) ?? []).reduce((s, e) => s + e.qty, 0)
  const lines = grp.lines.filter(l => cap(l) > 0)
  const [date, setDate] = useState(today)
  const [reason, setReason] = useState('补发')
  const [pick, setPick] = useState<Record<number, { on: boolean; qty: number }>>(
    () => Object.fromEntries(lines.map(l => [l.id, { on: l.id === pre, qty: l.id === pre ? 1 : 0 }])))
  const setLine = (id: number, patch: Partial<{ on: boolean; qty: number }>) => setPick(p => ({ ...p, [id]: { ...p[id], ...patch } }))
  const selected = lines.filter(l => pick[l.id]?.on && (pick[l.id]?.qty ?? 0) > 0)
  const total = selected.reduce((s, l) => s + pick[l.id].qty, 0)
  const submit = () => onSubmit(selected.map(l => ({ po_line_id: l.id, qty: Math.min(Math.floor(pick[l.id].qty), cap(l)) })), reason, date, gk)

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-[760px] p-5 max-h-[90vh] flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-1">
          <div className="text-lg font-semibold text-gray-900">⚠ 丢货补发 · <span className="font-mono text-base">{grp.po_number ?? '（无 PO #）'}</span></div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-xl leading-none">×</button>
        </div>
        <div className="text-xs text-gray-400 mb-3">{grp.country_flag} {grp.country_code} · {grp.ka_name ?? '-'} · 勾选丢失的 SKU 并填数量。记录进入 <span className="text-rose-600">Cancelled / Exception</span>，不改 PO 数量与金额。</div>

        <div className="flex-1 overflow-y-auto border border-gray-200 rounded-xl">
          <table className="w-full text-[12.5px]">
            <thead className="sticky top-0 bg-gray-50">
              <tr className="text-left text-[11px] text-gray-500 border-b border-gray-200">
                <th className="py-1.5 px-3 font-semibold w-8"></th>
                <th className="py-1.5 px-2 font-semibold">SKU</th><th className="py-1.5 px-2 font-semibold">Product</th>
                <th className="py-1.5 px-2 font-semibold text-right">可记丢货</th><th className="py-1.5 px-2 font-semibold text-right">丢失数量</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {lines.map(l => {
                const c = cap(l); const p = pick[l.id]
                return (
                  <tr key={l.id} className={p?.on ? 'bg-rose-50/40' : ''}>
                    <td className="py-1.5 px-3"><input type="checkbox" checked={!!p?.on} onChange={e => setLine(l.id, { on: e.target.checked, qty: e.target.checked ? Math.max(p?.qty ?? 0, 1) : 0 })} /></td>
                    <td className="py-1.5 px-2 font-mono text-[11px] text-gray-700 whitespace-nowrap">{l.sku_code}</td>
                    <td className="py-1.5 px-2 text-gray-600">{l.sku_name || '-'}</td>
                    <td className="py-1.5 px-2 text-right tabular-nums text-gray-500">{fmtNum(c)}</td>
                    <td className="py-1.5 px-2 text-right">
                      <input type="number" min={0} max={c} disabled={!p?.on} value={p?.qty ?? 0}
                        onChange={e => setLine(l.id, { qty: Math.max(0, Math.min(Math.floor(Number(e.target.value) || 0), c)) })}
                        className="w-24 text-right border border-gray-300 rounded-md px-2 py-1 text-[12px] disabled:bg-gray-50 disabled:text-gray-300" />
                    </td>
                  </tr>
                )
              })}
              {!lines.length && <tr><td colSpan={5} className="py-8 text-center text-gray-300">这张 PO 没有可记录丢货的已发数量</td></tr>}
            </tbody>
          </table>
        </div>

        <div className="flex items-center gap-3 mt-3 flex-wrap">
          <label className="text-sm text-gray-500">原因</label>
          <input value={reason} onChange={e => setReason(e.target.value)} placeholder="补发 / 丢货情况说明"
            className="flex-1 min-w-[200px] border border-gray-300 rounded-md px-2 py-1.5 text-[13px]" />
          <input type="date" value={date} max={today} onChange={e => setDate(e.target.value)} className="border border-gray-300 rounded-md px-2 py-1 text-[13px]" />
        </div>
        <div className="flex items-center justify-end gap-3 mt-3">
          <span className="text-xs text-gray-500 tabular-nums">已选 <b className="text-gray-800">{selected.length}</b> SKU · <b className="text-gray-800">{fmtNum(total)}</b> 件</span>
          <button onClick={submit} disabled={busy === gk || !selected.length} className="btn b-red px-4 py-2 text-[13px]">{busy === gk ? '记录中…' : `⚠ 记录丢货补发 (${selected.length})`}</button>
        </div>
      </div>
    </div>
  )
}

function SavedShipmentPicker({poNumber,rows,batchesByPo,onClose,onPick}: {
  poNumber:string; rows:OpsRow[]; batchesByPo:Map<number,Batch[]>; onClose:()=>void
  onPick:(grp:Grp,saved:SavedShipmentRef[])=>void
}) {
  const candidates=groupByPo(rows.filter(l=>l.po_number===poNumber && !!officeProfile(l.ka_name)))
    .flatMap(grp=>grp.lines.flatMap(line=>(batchesByPo.get(line.id)||[]).flatMap(batch=>
      batch.ship_date&&batch.qty>0 ? [{grp,line,batch:{...batch,ship_date:batch.ship_date}}] : [])))
    .sort((a,b)=>b.batch.ship_date.localeCompare(a.batch.ship_date) || b.batch.id-a.batch.id)
  const [ids,setIds]=useState<number[]>([])
  const selected=candidates.filter(x=>ids.includes(x.batch.id))
  const first=selected[0]
  const valid=(x:typeof candidates[number])=>!first ||
    (x.grp.key===first.grp.key && x.batch.ship_date===first.batch.ship_date && !selected.some(y=>y.line.id===x.line.id&&y.batch.id!==x.batch.id))
  const next=()=>{
    if(!first||selected.some(x=>!valid(x)))return
    onPick({...first.grp,key:'docs:'+first.grp.key,lines:selected.map(x=>x.line),qty:selected.reduce((n,x)=>n+x.batch.qty,0)},selected.map(x=>x.batch))
  }
  return <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onClick={onClose}>
    <section className="w-full max-w-xl rounded-xl bg-white p-5 shadow" onClick={e=>e.stopPropagation()}>
      <h2 className="text-lg font-semibold">选择已发批次 · {poNumber}</h2>
      <p className="mt-1 text-xs text-gray-500">只补出资料，不会重新发货。可以选同一天同一张 PO 的多个 SKU；同一 SKU 不混合不同批次。</p>
      <div className="mt-3 max-h-72 space-y-1 overflow-auto">
        {candidates.map(x=><label key={x.batch.id} className="flex items-center gap-2 border-b py-2 text-sm">
          <input type="checkbox" checked={ids.includes(x.batch.id)} disabled={!valid(x)}
            onChange={e=>setIds(previous=>e.target.checked?[...previous,x.batch.id]:previous.filter(id=>id!==x.batch.id))} />
          {x.batch.ship_date} · {x.line.sku_code} · {fmtNum(x.batch.qty)} 件 · #{x.batch.id}
        </label>)}
        {!candidates.length && <p className="text-sm text-gray-500">没有可补出资料的已发批次。</p>}
      </div>
      <div className="mt-4 flex justify-end gap-2"><button className="btn b-grey" onClick={onClose}>关闭</button><button className="btn b-blue" disabled={!first} onClick={next}>填写资料</button></div>
    </section>
  </div>
}

function BulkShipModal({ grp, today, busy, saved, remainingMode, supabase, skuDict, onClose, onSubmit, onGenerate }: {
  supabase: ReturnType<typeof createClient>; skuDict: SkuDict
  grp: Grp; today: string; busy: string | null
  onClose: () => void
  saved: SavedShipmentRef[] | null
  remainingMode: {date:string; leaveOpen:boolean} | null
  onSubmit: (picks: ShipmentSelection[], ship_date: string, key: string) => void
  onGenerate: (picks: ShipmentPick[], ship_date: string, key: string) => Promise<void>
}) {
  const gk = `grp:${grp.key}`
  const shipping = busy===gk, generating=busy==='docs:'+gk
  const locked=shipping||generating
  const savedByLine=new Map(saved?.map(b=>[b.po_id,b]))
  const rem = (l: OpsRow) => shipmentQuantityLimit(l.qty,l.delivered_qty)
  const limit = (l: OpsRow) => shipmentQuantityLimit(l.qty,l.delivered_qty,remainingMode?.leaveOpen)
  const [date, setDate] = useState(saved?.[0]?.ship_date ?? remainingMode?.date ?? today)
  const shipDate=saved?.[0]?.ship_date || date
  const profile = officeProfile(grp.ka_name)
  type Original = {id:number; file_name:string; storage_path:string}
  const bigbenPo = profile==='Bigben' ? grp.po_number : null
  const [originals, setOriginals] = useState<Original[]>([])
  const [originalId, setOriginalId] = useState<number|null>(null)
  const [sourceStatus, setSourceStatus] = useState('')
  const [originalHs, setOriginalHs] = useState<Map<string,string>>(() => new Map())
  // Read only this PO's archived originals under the existing admin access.
  useEffect(() => {
    if (!bigbenPo) return
    let active=true
    setSourceStatus('正在查找本次 PO 原件…')
    void (async () => {
      try {
        const {data,error}=await supabase.from('po_document').select('id, file_name, storage_path, mime')
          .eq('po_number',bigbenPo).eq('doc_type','po_original').order('created_at',{ascending:false})
        if (error) throw error
        if (!active) return
        const pdfs=(data??[]).filter(d=>d.mime==='application/pdf'||/\.pdf$/i.test(d.file_name))
        setOriginals(pdfs)
        if(pdfs.length===1) setOriginalId(pdfs[0].id)
        setSourceStatus(pdfs.length>1 ? '有多份 PO 原件，请选择本次发货对应的版本。' : pdfs.length ? '正在读取本次 PO 原件…' : '未找到 PDF 原件，请按当次 Bigben PO 人工填写。')
      } catch {
        if(active) setSourceStatus('无法读取归档，请按当次 Bigben PO 人工填写。')
      }
    })()
    return () => { active=false }
  },[bigbenPo,supabase])

  useEffect(() => {
    const original = originals.find(d=>d.id===originalId)
    if (!bigbenPo || !original) return
    let active=true
    setSourceStatus('正在读取本次 PO 原件…')
    void (async () => {
      try {
        const {data,error} = await supabase.storage.from('po-docs').download(original.storage_path)
        if(error||!data||data.size>20*1024*1024) throw new Error('invalid PDF')
        if(!active) return
        const p = parsePo(await extractLines(await loadPdfjs(),new Uint8Array(await data.arrayBuffer())))
        if(!active) return
        const codes = bigbenHsBySku(bigbenPo,p,skuDict)
        setOriginalHs(codes)
        setSourceStatus(codes.size ? '已从所选 PO 带入能精确匹配的 SKU；留空项请核对原件。' : '未能核实这份原件中的编码，请按当次 Bigben PO 人工填写。')
      } catch {
        if(active) setSourceStatus('原件无法解析，请按当次 Bigben PO 人工填写。')
      }
    })()
    return () => { active=false }
  },[bigbenPo, originals, originalId, skuDict, supabase])
  const [docs, setDocs] = useState<Record<number, {description: string; reference?: string; units: string; cartons: string; kg: string; tailUnits: string; tailKg: string}>>(
    () => Object.fromEntries(grp.lines.map(l => [l.id, {description:l.sku_name || '', units:l.box_qty?.toString()||'', cartons:'', kg:l.carton_gross_kg?.toString()||'', tailUnits:'', tailKg:''}]))
  )
  const [docError, setDocError] = useState('')
  const referenceFor = (l: OpsRow) => docs[l.id].reference ?? (profile==='Bigben' ? originalHs.get(l.sku_code.toLowerCase()) : undefined) ?? ''
  const chooseOriginal = (id: number|null) => {
    setOriginalHs(new Map())
    setOriginalId(id)
    setSourceStatus(id ? '正在读取本次 PO 原件…' : '请选择对应版本，或按当次 Bigben PO 人工填写。')
    setDocs(prev=>Object.fromEntries(Object.entries(prev).map(([id,values])=>[id,{...values,reference:undefined}])))
    setDocError('')
  }
  // 每行：是否勾选 + 本次发货数量（默认全选、发满剩余量）
  const [pick, setPick] = useState<Record<number, { on: boolean; qty: number }>>(
    () => Object.fromEntries(grp.lines.map(l => [l.id, { on: limit(l) > 0, qty: remainingMode?.leaveOpen ? 0 : limit(l) }])),
  )
  const setLine = (id: number, patch: Partial<{ on: boolean; qty: number }>) =>
    setPick(p => ({ ...p, [id]: { ...p[id], ...patch } }))
  const allOn = grp.lines.filter(l=>limit(l)>0).every(l => pick[l.id]?.on)
  const toggleAll = (on: boolean) => setPick(Object.fromEntries(grp.lines.map(l => [l.id, { on: on && limit(l) > 0, qty: pick[l.id]?.qty ?? limit(l) }])))
  const fillAll = () => setPick(Object.fromEntries(grp.lines.map(l => [l.id, { on: limit(l) > 0, qty: limit(l) }])))

  const visibleLines = saved ? grp.lines.filter(l => savedByLine.has(l.id)) : grp.lines
  const selected = visibleLines.filter(l => saved || (pick[l.id]?.on && (pick[l.id]?.qty ?? 0) > 0))
  const qtyFor = (l: OpsRow) => saved ? Number(savedByLine.get(l.id)?.qty ?? 0) : Math.min(Math.floor(pick[l.id]?.qty || 0), limit(l))
  const totalUnits = selected.reduce((s, l) => s + qtyFor(l), 0)
  const partialCount = saved ? 0 : selected.filter(l => pick[l.id].qty < rem(l)).length

  const ship = () => {
    if (!date || locked || saved) return
    const picks=selected.map(l=>({po_id:l.id,qty:qtyFor(l)})).filter(p=>p.qty>0)
    if(picks.length)onSubmit(picks,date,gk)
  }
  const generate = async () => {
    if (!shipDate || locked || !profile) return
    setDocError('')
    try {
      const picks = selected.map(l => {
        const q = qtyFor(l)
        const f = docs[l.id]
        const packing: PackingGroup[] = []
        const plan = suggestedCartons(q, Number(f.units), f.cartons.trim() ? Number(f.cartons) : undefined)
        const tail = f.tailUnits.trim() ? Number(f.tailUnits) : (plan.tail ?? 0)
        if (profile && (!Number.isSafeInteger(plan.full) || plan.full < 0 || !Number.isSafeInteger(tail) || tail < 0))
          throw new Error(l.sku_code + '：实际整箱数和尾箱件数必须为非负整数。')
        if (plan.full > 0) packing.push({units:Number(f.units), cartons:plan.full, grossKg:Number(f.kg)})
        if (tail > 0) {
          if (profile && (!Number.isFinite(Number(f.tailKg)) || Number(f.tailKg) <= 0))
            throw new Error(l.sku_code + '：有尾箱，请输入尾箱实测毛重。')
          packing.push({units:tail, cartons:1, grossKg:Number(f.tailKg)})
        }
        if (profile && !f.description.trim()) throw new Error(l.sku_code + '：请填写原 PO 商品描述。')
        const reference=referenceFor(l).trim()
        if (profile==='Bigben' && !validBigbenHsCode(reference))
          throw new Error(l.sku_code + '：请核对并填写本次 Bigben PO 上该 SKU 的 HS Code。')
        if (profile==='ICP' && !reference)
          throw new Error(l.sku_code + '：请填写 ICP 客户货号。')
        if(profile && packing.reduce((n,g)=>n+g.units*g.cartons,0)!==q) throw new Error(l.sku_code + '：实际装箱总件数与发货量不一致。')
        return { po_id:l.id, qty:q, poDescription:f.description, reference, packing, shipment_id:savedByLine.get(l.id)?.id }
      }).filter(p => p.qty > 0)
      if (!picks.length) throw new Error('请至少勾选一个 SKU 并填写发货数量。')
      await onGenerate(validatedPicks(picks),shipDate,gk)
    } catch (e) { setDocError(e instanceof Error ? e.message : '发货资料核对失败。') }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onClick={locked ? undefined : onClose}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-[860px] p-5 max-h-[90vh] flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-1">
          <div className="text-lg font-semibold text-gray-900">{saved ? "补出发货资料" : remainingMode?.leaveOpen ? "◑ 余量再发一批" : remainingMode ? "◑ 选择发余量" : "◑ 选择发货"} · <span className="font-mono text-base">{grp.po_number ?? '（无 PO #）'}</span></div>
          <button disabled={locked} onClick={onClose} className="text-gray-400 hover:text-gray-600 text-xl leading-none">×</button>
        </div>
        <div className="text-xs text-gray-400 mb-3">{grp.country_flag} {grp.country_code} · {grp.ka_name ?? '-'} · {saved ? "此批次已保存。可以补录尾箱资料后生成文件，不会重新发货。" : "确认发货只保存本次 SKU 和数量；如资料未齐，可稍后补出。"}</div>

        {!saved && remainingMode?.leaveOpen && <p className="mb-2 text-xs text-gray-600">填写本批数量，至少留 1 件未发；要发完请用「发余量」。</p>}
        {!saved && !remainingMode?.leaveOpen && <div className="flex items-center gap-3 mb-2 text-xs">
          <label className="flex items-center gap-1.5 cursor-pointer"><input type="checkbox" checked={allOn} disabled={locked} onChange={e => toggleAll(e.target.checked)} /> 全选</label>
          <button disabled={locked} onClick={fillAll} className="text-blue-600 hover:underline">全部发满剩余量</button>
        </div>}

        <div className="flex-1 overflow-y-auto border border-gray-200 rounded-xl">
          <table className="w-full text-[12.5px]">
            <thead className="sticky top-0 bg-gray-50">
              <tr className="text-left text-[11px] text-gray-500 border-b border-gray-200">
                <th className="py-1.5 px-3 font-semibold w-8"></th>
                <th className="py-1.5 px-2 font-semibold">SKU</th>
                <th className="py-1.5 px-2 font-semibold">Product</th>
                <th className="py-1.5 px-2 font-semibold text-right">Ordered</th>
                <th className="py-1.5 px-2 font-semibold text-right">Remaining</th>
                <th className="py-1.5 px-2 font-semibold text-right">Ship qty</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {visibleLines.map(l => {
                const r = rem(l); const p = pick[l.id]; const done = !saved && limit(l) <= 0
                return (
                  <tr key={l.id} className={p?.on ? 'bg-sky-50/40' : done ? 'opacity-40' : ''}>
                    <td className="py-1.5 px-3"><input type="checkbox" checked={!!saved || !!p?.on} disabled={!!saved || locked || done} onChange={e => setLine(l.id, { on: e.target.checked })} /></td>
                    <td className="py-1.5 px-2 font-mono text-[11px] text-gray-700 whitespace-nowrap">{l.sku_code}</td>
                    <td className="py-1.5 px-2 text-gray-600">{l.sku_name || '-'}</td>
                    <td className="py-1.5 px-2 text-right tabular-nums text-gray-500">{fmtNum(l.qty)}</td>
                    <td className="py-1.5 px-2 text-right tabular-nums font-medium">{saved ? '–' : done ? <span className="text-emerald-600 text-[11px]">已发完</span> : fmtNum(r)}</td>
                    <td className="py-1.5 px-2 text-right">
                      <input type="number" min={0} max={saved ? qtyFor(l) : limit(l)} disabled={!!saved || locked || done || !p?.on} value={saved ? qtyFor(l) : p?.qty ?? 0}
                        onChange={e => setLine(l.id, { qty: Math.max(0, Math.min(Math.floor(Number(e.target.value) || 0), limit(l))) })}
                        className="w-20 text-right border border-gray-300 rounded-md px-2 py-1 text-[12px] disabled:bg-gray-50 disabled:text-gray-300" />
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>

        {profile ? <div className="mt-3 max-h-[37vh] overflow-y-auto rounded-xl border p-3">
          <p className="text-xs text-gray-600">仅点击「生成发货资料」时才检查下面的资料。已从 SKU Master Data 带入标准箱规，并按本次发货数量计算建议箱数。与实际装箱不符时可修改，尾箱实重需补填。</p>
          {bigbenPo && <div className="mt-2 rounded bg-blue-50 px-2 py-1.5 text-xs text-gray-700">
            <p>HS Code 以当次 Bigben PO 的 SKU 行为准，写入送货单和箱唛，不影响确认发货。</p>
            {originals.length>1 && <label className="mt-1 block">PO 原件版本
              <select className="ml-2 rounded border px-1" disabled={locked} value={originalId??''} onChange={e=>chooseOriginal(Number(e.target.value)||null)}>
                <option value="">请选择</option>
                {originals.map(d=><option key={d.id} value={d.id}>{d.file_name} · #{d.id}</option>)}
              </select>
            </label>}
            <p className="mt-1" role="status">{sourceStatus}</p>
          </div>}
          {selected.map(l => {
            const f = docs[l.id]
            const q = qtyFor(l)
            const plan = suggestedCartons(q, Number(f.units), f.cartons.trim() ? Number(f.cartons) : undefined)
            const inferred = { cartons: Number(f.units)>0 ? String(plan.full) : '', tailUnits: plan.tail==null ? '' : String(plan.tail) }
            const specs = [
              l.ean ? 'EAN '+l.ean : null,
              l.carton_dim_cm ? '箱尺寸 '+l.carton_dim_cm : null,
              l.cartons_per_pallet ? l.cartons_per_pallet+' 箱/托' : null,
              l.pallet_gross_kg ? '标准托重 '+l.pallet_gross_kg+' kg' : null,
              l.colorbox_dim_cm ? '彩盒 '+l.colorbox_dim_cm : null,
            ].filter(Boolean)
            return <fieldset key={l.id} disabled={locked} className="mt-2 grid grid-cols-2 gap-2 border-t pt-2 text-xs sm:grid-cols-4">
            <legend className="font-mono font-semibold">{l.sku_code}</legend>
            {specs.length>0 && <p className="col-span-full text-gray-500">{specs.join(' · ')}</p>}
            {([
              ['description','送货单商品描述（与 PO 不同时可改）'], ...(profile==='Bigben' ? [['reference','HS Code（本次 Bigben PO）']] : profile==='ICP' ? [['reference','ICP 客户货号']] : []),
              ['units','整箱件数'], ['cartons','整箱数（可改）'], ['kg','每整箱毛重 (kg)'], ['tailUnits','尾箱件数（如有）'], ['tailKg','尾箱实重 (kg)']
            ] as [keyof typeof docs[number], string][]).map(([field,label]) =>
              <label key={field} className={field==='description' ? 'col-span-2' : ''}>{label}
                <input value={field==='reference' ? referenceFor(l) : f[field]} placeholder={field==='cartons'||field==='tailUnits' ? inferred[field] : undefined} onChange={e=>setDocs(prev=>({...prev,[l.id]:{...prev[l.id],[field]:e.target.value}}))}
                  inputMode={field==='reference' && profile==='Bigben' ? 'numeric' : field==='description' || field==='reference' ? 'text' : 'decimal'} className="mt-0.5 w-full rounded border px-2 py-1" />
              </label>)}
          </fieldset>})}
          {docError && <p role="alert" className="mt-2 text-xs text-red-700">{docError}</p>}
        </div> : <p className="mt-2 text-xs text-amber-800">该客户尚无经验证的自动出单模板，确认将仅按原流程发货。</p>}

        <div className="flex items-center justify-between gap-3 mt-3 flex-wrap">
          <div className="flex items-center gap-2 text-sm">
            <span className="text-gray-500">发货日</span>
            <input type="date" value={shipDate} disabled={!!saved || locked} max={today} onChange={e => setDate(e.target.value)} className="border border-gray-300 rounded-md px-2 py-1 text-[13px]" />
          </div>
          <div className="flex items-center gap-3">
            <span className="text-xs text-gray-500 tabular-nums">已选 <b className="text-gray-800">{selected.length}</b> SKU · <b className="text-gray-800">{fmtNum(totalUnits)}</b> 件{partialCount > 0 && <> · <span className="text-sky-600">{partialCount} 行部分发</span></>}</span>
            {profile && <button onClick={generate} disabled={locked || !selected.length} className="btn b-blue px-4 py-2 text-[13px]">{generating?'生成中…':'生成发货资料'}</button>}
            {!saved && <button onClick={ship} disabled={locked || !selected.length} className="btn b-green px-4 py-2 text-[13px]">{shipping ? '发货中…' : `🚚 确认发货 (${selected.length})`}</button>}
          </div>
        </div>
      </div>
    </div>
  )
}

function AddPoModal({ today, skus, countries, kas, fdPrice, onClose, onDone, supabase }: {
  today: string; skus: SkuOpt[]; countries: CountryOpt[]; kas: KaOpt[]; fdPrice: FdPriceMap
  onClose: () => void; onDone: () => void; supabase: ReturnType<typeof createClient>
}) {
  const [countryId, setCountryId] = useState<number | ''>('')
  const [kaId, setKaId] = useState<number | ''>('')
  const [poNumber, setPoNumber] = useState('')
  const [poDate, setPoDate] = useState(today)
  const [currency, setCurrency] = useState('EUR')
  const [lines, setLines] = useState<PoLine[]>([{ key: 1, skuCode: '', qty: '', price: '', priceAuto: true }])
  const [saving, setSaving] = useState(false)
  const nextKey = useRef(2)

  const kaOptions = kas.filter(k => k.country_id === countryId)
  const skuByCode = useMemo(() => new Map(skus.map(s => [s.code.toLowerCase(), s])), [skus])
  const resolve = (code: string) => skuByCode.get(code.trim().toLowerCase())
  const kaFd = kas.find(k => k.id === kaId)?.fd ?? null   // 选中 KA 对应的分销商(FD)

  // 选完 国家×渠道(→FD)×SKU 后，自动带出该 SKU 的 FD 出货价（字符串；无则空）
  //   仅当 PO 币种 == 该 FD 出货价的币种(=该国本币)时才带价，避免把 PLN 价填进 EUR 单。
  const autoPrice = (skuCode: string, cid: number | '', fd: string | null, cur: string): string => {
    const sku = resolve(skuCode)
    if (!sku || !cid || !fd) return ''
    const priceCur = countries.find(c => c.id === cid)?.currency ?? 'EUR'
    if (priceCur !== cur) return ''
    const v = fdPrice[`${sku.id}|${cid}|${fd}`]
    return v != null ? String(v) : ''
  }
  // 重填所有「未手动改过价」的行（priceAuto !== false）
  const refillAuto = (cid: number | '', fd: string | null, cur: string) =>
    setLines(ls => ls.map(l => l.priceAuto === false ? l : { ...l, price: autoPrice(l.skuCode, cid, fd, cur), priceAuto: true }))

  const addLine = () => setLines(ls => [...ls, { key: nextKey.current++, skuCode: '', qty: '', price: '', priceAuto: true }])
  const delLine = (key: number) => setLines(ls => ls.length > 1 ? ls.filter(l => l.key !== key) : ls)
  const setLine = (key: number, patch: Partial<PoLine>) => setLines(ls => ls.map(l => l.key === key ? { ...l, ...patch } : l))
  const grandTotal = lines.reduce((s, l) => s + (lineTurnover(l) ?? 0), 0)

  const submit = async () => {
    if (!countryId || !poDate) { alert('请填写：国家、PO 日期。'); return }
    const rows: any[] = []
    for (const [i, l] of lines.entries()) {
      const sku = resolve(l.skuCode)
      const q = Math.floor(Number(l.qty))
      if (!sku) { alert(`第 ${i + 1} 行：SKU「${l.skuCode || '空'}」无法识别，请从下拉里选或输入完整 SKU code。`); return }
      if (!Number.isFinite(q) || q <= 0) { alert(`第 ${i + 1} 行（${sku.code}）：数量必须 > 0。`); return }
      rows.push({
        country_id: countryId, ka_id: kaId || null, sku_id: sku.id,
        po_number: poNumber.trim() || null, po_date: poDate, qty_ordered: q,
        currency, fd_buying_price: l.price ? Number(l.price) : null, turnover: lineTurnover(l),
        source_file: 'manual',
      })
    }
    const dup = rows.map(r => r.sku_id).filter((v, i, a) => a.indexOf(v) !== i)
    if (dup.length && !confirm('同一张 PO 里有重复 SKU，仍要创建吗？')) return
    setSaving(true)
    const { error } = await supabase.from('channel_po').insert(rows)
    setSaving(false)
    if (error) { alert(`新建失败: ${error.message}`); return }
    onDone()
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-[720px] p-5 max-h-[88vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-3">
          <div className="text-lg font-semibold text-gray-900">🆕 Add PO manually</div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-xl leading-none">×</button>
        </div>
        <div className="text-xs text-gray-400 mb-4">新建的 PO 落入 <span className="text-indigo-600 font-medium">New PO</span>，核对后 Confirm 进入待发。一张 PO 可含多个 SKU，每个 SKU 存为一行。</div>

        <datalist id="sku-options">{skus.map(s => <option key={s.id} value={s.code}>{s.name}</option>)}</datalist>

        <div className="grid grid-cols-2 gap-3">
          <Field label="Country *"><select value={countryId} onChange={e => {
            const cid = Number(e.target.value) || ''; setCountryId(cid); setKaId('')
            refillAuto(cid, null, currency)   // 币种默认 EUR 不随国家改；KA 已清空 → 自动价清空
          }} className="fld">
            <option value="">—</option>{countries.map(c => <option key={c.id} value={c.id}>{c.flag} {c.name}</option>)}</select></Field>
          <Field label="KA"><select value={kaId} onChange={e => {
            const id = Number(e.target.value) || ''; setKaId(id)
            refillAuto(countryId, kas.find(k => k.id === id)?.fd ?? null, currency)   // 按新 KA 的 FD 重填自动价
          }} disabled={!countryId} className="fld">
            <option value="">—</option>{kaOptions.map(k => <option key={k.id} value={k.id}>{k.name}{k.fd ? ` · ${k.fd}` : ''}</option>)}</select></Field>
          <Field label="PO #"><input value={poNumber} onChange={e => setPoNumber(e.target.value)} className="fld" placeholder="optional" /></Field>
          <Field label="PO Date *"><input type="date" value={poDate} max={today} onChange={e => setPoDate(e.target.value)} className="fld" /></Field>
          <Field label="Currency"><select value={currency} onChange={e => { const cur = e.target.value; setCurrency(cur); refillAuto(countryId, kaFd, cur) }} className="fld"><option>EUR</option><option>PLN</option></select></Field>
        </div>

        <div className="mt-5">
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-[11px] font-semibold text-gray-500 uppercase tracking-wide">Line items · {lines.length}</span>
            <button onClick={addLine} className="btn b-indigo" style={{ padding: '5px 12px' }}>＋ Add SKU</button>
          </div>
          <div className="grid gap-1.5" style={{ gridTemplateColumns: '1fr 92px 108px 118px 30px' }}>
            <span className="text-[11px] font-medium text-gray-500">SKU *（可输入过滤）</span>
            <span className="text-[11px] font-medium text-gray-500 text-right">Qty *</span>
            <span className="text-[11px] font-medium text-gray-500 text-right">Unit Price</span>
            <span className="text-[11px] font-medium text-gray-500 text-right">Turnover 🔒</span>
            <span />
            {lines.map(l => {
              const sku = resolve(l.skuCode)
              const t = lineTurnover(l)
              const bad = !!l.skuCode && !sku
              return (
                <Fragment key={l.key}>
                  <div className="min-w-0">
                    <input list="sku-options" value={l.skuCode} onChange={e => {
                      const v = e.target.value
                      // 未手动改价的行：随 SKU 自动带出 FD 出货价
                      setLine(l.key, l.priceAuto === false ? { skuCode: v } : { skuCode: v, price: autoPrice(v, countryId, kaFd, currency), priceAuto: true })
                    }}
                      placeholder="输入 PB / PX… 或点下拉" className={`fld w-full ${bad ? 'border-rose-400' : ''}`} />
                    <div className={`text-[10px] mt-0.5 truncate ${bad ? 'text-rose-500' : 'text-gray-400'}`}>{bad ? '⚠ 无法识别此 SKU' : sku ? sku.name : ' '}</div>
                  </div>
                  <input type="number" value={l.qty} onChange={e => setLine(l.key, { qty: e.target.value })} placeholder="0" className="fld text-right h-[35px]" />
                  <input type="number" value={l.price} title={l.priceAuto !== false && l.price ? 'FD 出货价自动带出，可改' : undefined}
                    onChange={e => setLine(l.key, { price: e.target.value, priceAuto: false })}
                    placeholder="optional" className={`fld text-right h-[35px] ${l.priceAuto !== false && l.price ? 'text-gray-400 italic' : ''}`} />
                  <div className="h-[35px] flex items-center justify-end px-2 rounded-lg bg-gray-50 border border-gray-200 text-[13px] tabular-nums text-gray-600">{t == null ? '–' : CCY_FMT(t, currency)}</div>
                  <button onClick={() => delLine(l.key)} disabled={lines.length === 1} title="删除此行"
                    className="h-[35px] rounded-lg text-gray-400 hover:text-rose-600 hover:bg-rose-50 disabled:opacity-30 disabled:hover:bg-transparent transition">×</button>
                </Fragment>
              )
            })}
          </div>
          <div className="flex justify-end mt-2.5 text-sm">
            <span className="text-gray-500 mr-3">Total</span>
            <span className="font-semibold tabular-nums text-gray-800">{CCY_FMT(grandTotal, currency)}</span>
          </div>
        </div>

        <div className="flex justify-end gap-2 mt-5">
          <button onClick={onClose} className="px-4 py-2 text-sm rounded-lg bg-gray-100 text-gray-600 hover:bg-gray-200">Cancel</button>
          <button onClick={submit} disabled={saving} className="px-4 py-2 text-sm rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-60">
            {saving ? 'Saving…' : `Create PO · ${lines.length} line${lines.length > 1 ? 's' : ''}`}
          </button>
        </div>
      </div>
    </div>
  )
}
function Field({ label, children, full }: { label: string; children: React.ReactNode; full?: boolean }) {
  return <label className={`flex flex-col gap-1 ${full ? 'col-span-2' : ''}`}><span className="text-[11px] font-medium text-gray-500">{label}</span>{children}</label>
}

function PosStyle() {
  return <style>{`
    .mainnode{cursor:pointer;display:flex;align-items:center;gap:9px;background:var(--bg);border:1.5px solid var(--bd);border-radius:12px;padding:11px 13px;transition:transform .14s,box-shadow .14s,border-color .14s}
    .mainnode:hover{transform:translateX(2px);box-shadow:0 4px 12px rgba(0,0,0,.07)}
    .mainnode.active{border-color:var(--a);box-shadow:0 0 0 3px color-mix(in srgb,var(--a) 20%,transparent)}
    .ni{font-size:19px}
    .nl{font-size:13.5px;font-weight:600;color:var(--tx);flex:1}
    .nc{font-size:17px;font-weight:700;color:var(--a);font-variant-numeric:tabular-nums}
    .conn{text-align:center;color:#d1d5db;font-size:13px;line-height:1;margin:3px 0}
    .branchwrap{margin:6px 0 6px 26px;padding-left:14px;border-left:1.5px dashed #e2c48f;display:flex;flex-direction:column;gap:6px}
    .branchnode{cursor:pointer;display:flex;align-items:center;gap:7px;background:var(--bg);border:1.5px solid var(--bd);border-radius:10px;padding:7px 10px;position:relative;transition:transform .14s,box-shadow .14s,border-color .14s}
    .branchnode::before{content:"";position:absolute;left:-15px;top:50%;width:13px;height:1.5px;background:#e2c48f}
    .branchnode:hover{transform:translateX(2px);box-shadow:0 3px 9px rgba(0,0,0,.06)}
    .branchnode.active{border-color:var(--a);box-shadow:0 0 0 3px color-mix(in srgb,var(--a) 20%,transparent)}
    .bi{font-size:14px}.bl{font-size:12px;font-weight:600;color:var(--tx);flex:1}.bc{font-size:13px;font-weight:700;color:var(--a)}
    .lg-date{background:rgba(120,120,128,.10);border:1px solid rgba(255,255,255,.6);box-shadow:inset 0 1px 1px rgba(255,255,255,.7);border-radius:10px;padding:5px 8px;font-size:11px;color:#374151;outline:none}
    .lg-date:focus{box-shadow:0 0 0 2px rgba(16,185,129,.25)}
    .btn{border-radius:10px;padding:6px 10px;font-size:12px;font-weight:600;cursor:pointer;border:1px solid transparent;transition:transform .12s,background .2s;white-space:nowrap;text-align:center}
    .btn:active{transform:scale(.97)}
    .btn:disabled{opacity:.5;cursor:default}
    .b-green{background:rgba(16,185,129,.20);border-color:rgba(16,185,129,.35);color:#065f46}.b-green:hover{background:rgba(16,185,129,.30)}
    .b-blue{background:rgba(120,120,128,.12);border-color:rgba(255,255,255,.55);color:#0369a1}.b-blue:hover{background:rgba(2,132,199,.15)}
    .b-red{background:rgba(120,120,128,.12);border-color:rgba(255,255,255,.55);color:#be123c}.b-red:hover{background:rgba(225,29,72,.14)}
    .b-grey{background:#f3f4f6;border-color:#e5e7eb;color:#4b5563}.b-grey:hover{background:#e5e7eb}
    .b-indigo{background:rgba(99,102,241,.16);border-color:rgba(99,102,241,.32);color:#3730a3}.b-indigo:hover{background:rgba(99,102,241,.26)}
    .fld{border:1px solid #d1d5db;border-radius:8px;padding:7px 9px;font-size:13px;outline:none;background:#fff}
    .fld:focus{box-shadow:0 0 0 2px rgba(99,102,241,.2);border-color:#a5b4fc}
  `}</style>
}
