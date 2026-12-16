'use client'

import { Fragment, useMemo, useState } from 'react'
import { fmtNum } from '@/lib/utils'

export type VcRow = {
  key: string
  country: string; flag: string; channel: string
  sku: string; name: string; category: string
  vat: number | null            // 0.20
  rrp: number | null            // EUR，含税
  rrpLocal: number | null; rrpCcy: string | null
  listPrice: number | null      // FD 采购价（价目表），EUR
  actualPrice: number | null    // 当年实际 PO 均价，EUR
  units: number                 // 当年实际件数
  freight: number | null        // EUR/件
  freightEstimated: boolean     // true = 该 SKU 无运费记录，用渠道平均代替
  freightCoverage: number       // 有运费记录的件数占比
  bom: number | null            // EUR/件
}

type Basis = 'actual' | 'list'
const GP_GOOD = 0.3, GP_WARN = 0.2      // 与 OP 一致
const PRICE_DEV = 0.02                  // 实际价偏离价目表 2% 以上标记

const e2 = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? '—' : `€${v.toFixed(2)}`)
const pc = (v: number | null | undefined, d = 1) => (v == null || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(d)}%`)

// 一行的价值链：price = 选定口径的出货价
function chain(r: VcRow, basis: Basis, o?: Partial<{ rrp: number; price: number; freight: number; bom: number }>) {
  const rrp = o?.rrp ?? r.rrp
  const rrpEx = rrp != null && r.vat != null ? rrp / (1 + r.vat) : null
  const price = o?.price ?? (basis === 'actual' ? (r.actualPrice ?? r.listPrice) : (r.listPrice ?? r.actualPrice))
  const freight = o?.freight ?? r.freight
  const bom = o?.bom ?? r.bom
  const channelMargin = rrpEx != null && price != null && rrpEx > 0 ? 1 - price / rrpEx : null
  const net = price != null ? price - (freight ?? 0) : null
  const gp = net != null && bom != null ? net - bom : null
  const gpPct = gp != null && net != null && net > 0 ? gp / net : null
  return { rrp, rrpEx, price, freight, bom, channelMargin, net, gp, gpPct }
}

const gpTone = (p: number | null) => p == null ? 'bg-gray-100 text-gray-400' : p >= GP_GOOD ? 'bg-emerald-100 text-emerald-700' : p >= GP_WARN ? 'bg-amber-100 text-amber-700' : 'bg-rose-100 text-rose-700'

export function ValueChainView({ rows, year, fx }: { rows: VcRow[]; year: number; fx: { PLN: number; CNY: number; SEK: number } }) {
  const [country, setCountry] = useState('ALL')
  const [channel, setChannel] = useState('ALL')
  const [category, setCategory] = useState('ALL')
  const [basis, setBasis] = useState<Basis>('actual')
  const [onlySold, setOnlySold] = useState(true)
  const [onlyIssue, setOnlyIssue] = useState(false)
  const [open, setOpen] = useState<string | null>(null)
  const [sort, setSort] = useState<{ k: 'gp' | 'units' | 'dev' | 'sku'; dir: 1 | -1 }>({ k: 'units', dir: -1 })

  const countries = useMemo(() => Array.from(new Map(rows.map(r => [r.country, r.flag])).entries()), [rows])
  const channels = useMemo(() => Array.from(new Set(rows.filter(r => country === 'ALL' || r.country === country).map(r => r.channel))), [rows, country])
  const categories = useMemo(() => Array.from(new Set(rows.map(r => r.category))).sort(), [rows])

  const calc = useMemo(() => rows.map(r => {
    const c = chain(r, basis)
    const dev = r.actualPrice != null && r.listPrice != null && r.listPrice > 0 ? r.actualPrice / r.listPrice - 1 : null
    const missing: string[] = []
    if (r.rrp == null) missing.push('RRP')
    if (r.listPrice == null) missing.push('价目表')
    if (r.bom == null) missing.push('BOM')
    if (r.freight == null) missing.push('运费')
    const issue = (c.gpPct != null && c.gpPct < GP_WARN) || (dev != null && Math.abs(dev) > PRICE_DEV) || missing.length > 0
    return { r, c, dev, missing, issue }
  }), [rows, basis])

  const shown = useMemo(() => {
    const f = calc.filter(x =>
      (country === 'ALL' || x.r.country === country) &&
      (channel === 'ALL' || x.r.channel === channel) &&
      (category === 'ALL' || x.r.category === category) &&
      (!onlySold || x.r.units > 0) &&
      (!onlyIssue || x.issue))
    const val = (x: typeof f[number]) => sort.k === 'gp' ? x.c.gpPct : sort.k === 'units' ? x.r.units : sort.k === 'dev' ? x.dev : null
    return [...f].sort((a, b) => {
      if (sort.k === 'sku') return a.r.sku.localeCompare(b.r.sku) * sort.dir
      const va = val(a), vb = val(b)
      if (va == null && vb == null) return 0
      if (va == null) return 1
      if (vb == null) return -1
      return (va - vb) * sort.dir
    })
  }, [calc, country, channel, category, onlySold, onlyIssue, sort])

  // 汇总（按实际件数加权）
  const kpi = useMemo(() => {
    let units = 0, rev = 0, net = 0, gp = 0, gpUnits = 0, low = 0, dev = 0, miss = 0, leak = 0
    shown.forEach(x => {
      const u = x.r.units
      units += u
      if (x.c.price != null) rev += x.c.price * u
      if (x.c.gp != null && x.c.net != null) { gp += x.c.gp * u; net += x.c.net * u; gpUnits += u }
      if (x.c.gpPct != null && x.c.gpPct < GP_WARN) low++
      if (x.dev != null && Math.abs(x.dev) > PRICE_DEV) { dev++; leak += (x.r.actualPrice! - x.r.listPrice!) * u }
      if (x.missing.length) miss++
    })
    return { units, rev, gpPct: net > 0 ? gp / net : null, gp, gpUnits, low, dev, miss, leak }
  }, [shown])

  const th = (label: string, k?: typeof sort.k, cls = 'text-right') => (
    <th className={`px-3 py-2 font-semibold whitespace-nowrap ${cls} ${k ? 'cursor-pointer select-none hover:text-gray-900' : ''}`}
      onClick={k ? () => setSort(s => s.k === k ? { k, dir: s.dir === -1 ? 1 : -1 } : { k, dir: -1 }) : undefined}>
      {label}{k && sort.k === k ? (sort.dir === -1 ? ' ↓' : ' ↑') : ''}
    </th>
  )
  const chip = (active: boolean) => `px-3 py-1.5 rounded-full text-sm border transition-colors ${active ? 'bg-[#0071e3] border-[#0071e3] text-white' : 'bg-white border-gray-200 text-gray-600 hover:bg-gray-50'}`

  return (
    <div className="p-6 max-w-[1500px]">
      <div className="flex items-baseline gap-3 mb-1 flex-wrap">
        <h1 className="text-2xl font-semibold text-gray-900">🔗 Value Chain 价值链</h1>
        <span className="text-[11px] font-bold uppercase tracking-wide px-2 py-0.5 rounded-full bg-amber-100 text-amber-700">Demo</span>
        <span className="ml-auto text-xs text-gray-400">{year} 年实际成交 · 不含取消 · 1 PLN = €{fx.PLN.toFixed(4)} · 1 CNY = €{fx.CNY.toFixed(4)}</span>
      </div>
      <p className="text-sm text-gray-500 mb-4">
        每行是一个 SKU 在一个出货渠道的单件价值链，全部折成 EUR：RRP → 不含税 → 渠道加价 → <b>出货价</b> → − 运费 → − BOM = <b>GP</b>。
        GP% = GP ÷ 到手价，阈值与 OP 一致（≥30% 良好，20–30% 预警，&lt;20% 危险）。点任意一行看瀑布图和假设测算。
      </p>

      {/* 筛选 */}
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <button className={chip(country === 'ALL')} onClick={() => { setCountry('ALL'); setChannel('ALL') }}>全部国家</button>
        {countries.map(([code, flag]) => (
          <button key={code} className={chip(country === code)} onClick={() => { setCountry(code); setChannel('ALL') }}>{flag} {code}</button>
        ))}
        <span className="w-px h-5 bg-gray-200 mx-1" />
        <select value={channel} onChange={e => setChannel(e.target.value)} className="border border-gray-200 rounded-lg px-2 py-1.5 text-sm bg-white">
          <option value="ALL">全部渠道</option>
          {channels.map(c => <option key={c} value={c}>{c}</option>)}
        </select>
        <select value={category} onChange={e => setCategory(e.target.value)} className="border border-gray-200 rounded-lg px-2 py-1.5 text-sm bg-white">
          <option value="ALL">全部品类</option>
          {categories.map(c => <option key={c} value={c}>{c}</option>)}
        </select>
        <span className="w-px h-5 bg-gray-200 mx-1" />
        <div className="inline-flex rounded-lg border border-gray-200 overflow-hidden text-sm">
          <button onClick={() => setBasis('actual')} className={`px-3 py-1.5 ${basis === 'actual' ? 'bg-gray-900 text-white' : 'bg-white text-gray-600'}`}>按实际成交价</button>
          <button onClick={() => setBasis('list')} className={`px-3 py-1.5 ${basis === 'list' ? 'bg-gray-900 text-white' : 'bg-white text-gray-600'}`}>按价目表</button>
        </div>
        <label className="flex items-center gap-1.5 text-sm text-gray-600 ml-2"><input type="checkbox" checked={onlySold} onChange={e => setOnlySold(e.target.checked)} />只看有成交</label>
        <label className="flex items-center gap-1.5 text-sm text-gray-600"><input type="checkbox" checked={onlyIssue} onChange={e => setOnlyIssue(e.target.checked)} />只看有问题</label>
      </div>

      {/* KPI */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3 mb-4">
        <Tile label="加权 GP%" value={pc(kpi.gpPct)} sub={`GP €${fmtNum(Math.round(kpi.gp))} · ${fmtNum(kpi.gpUnits)} 件`} tone={gpTone(kpi.gpPct)} />
        <Tile label="出货额" value={`€${fmtNum(Math.round(kpi.rev))}`} sub={`${fmtNum(kpi.units)} 件 · ${shown.length} 行`} />
        <Tile label="GP% 低于 20%" value={String(kpi.low)} sub="SKU × 渠道" tone={kpi.low ? 'bg-rose-100 text-rose-700' : undefined} />
        <Tile label="成交价偏离价目表" value={String(kpi.dev)} sub={`合计 ${kpi.leak >= 0 ? '+' : '−'}€${fmtNum(Math.abs(Math.round(kpi.leak)))}`} tone={kpi.dev ? 'bg-amber-100 text-amber-700' : undefined} />
        <Tile label="缺数据" value={String(kpi.miss)} sub="RRP / 价目表 / BOM / 运费" tone={kpi.miss ? 'bg-gray-200 text-gray-700' : undefined} />
      </div>

      <div className="overflow-x-auto border border-gray-200 rounded-xl bg-white">
        <table className="w-full text-sm border-collapse" style={{ minWidth: 1180 }}>
          <thead>
            <tr className="bg-gray-50 text-gray-600 border-b border-gray-200">
              {th('SKU', 'sku', 'text-left')}
              {th('渠道', undefined, 'text-left')}
              {th('RRP 含税')}
              {th('RRP 不含税')}
              {th('渠道加价')}
              {th('价目表价')}
              {th('实际均价', 'dev')}
              {th('件数', 'units')}
              {th('运费/件')}
              {th('BOM')}
              {th('GP/件')}
              {th('GP%', 'gp')}
            </tr>
          </thead>
          <tbody>
            {shown.map(({ r, c, dev, missing }) => (
              <Fragment key={r.key}>
                <tr onClick={() => setOpen(o => o === r.key ? null : r.key)}
                  className={`border-b border-gray-100 cursor-pointer hover:bg-blue-50/40 ${open === r.key ? 'bg-blue-50/60' : ''}`}>
                  <td className="px-3 py-2">
                    <div className="font-mono text-[13px] text-gray-900">{r.sku}</div>
                    <div className="text-xs text-gray-400 truncate max-w-[220px]">{r.name}</div>
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap">{r.flag} {r.channel}</td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {e2(c.rrp)}
                    {r.rrpCcy && r.rrpCcy !== 'EUR' && <div className="text-[11px] text-gray-400">{r.rrpLocal} {r.rrpCcy}</div>}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-gray-500">{e2(c.rrpEx)}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-gray-500">{pc(c.channelMargin)}</td>
                  <td className={`px-3 py-2 text-right tabular-nums ${basis === 'list' ? 'font-semibold text-gray-900' : 'text-gray-500'}`}>{e2(r.listPrice)}</td>
                  <td className={`px-3 py-2 text-right tabular-nums ${basis === 'actual' ? 'font-semibold text-gray-900' : 'text-gray-500'}`}>
                    {e2(r.actualPrice)}
                    {dev != null && Math.abs(dev) > 0.0005 && (
                      <div className={`text-[11px] ${Math.abs(dev) > PRICE_DEV ? (dev < 0 ? 'text-rose-600' : 'text-emerald-600') : 'text-gray-400'}`}>{dev > 0 ? '+' : ''}{pc(dev)}</div>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{r.units ? fmtNum(r.units) : '—'}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-gray-500" title={r.freightEstimated ? '该 SKU 无运费记录，用渠道平均运费估算' : `运费记录覆盖 ${pc(r.freightCoverage, 0)} 件数`}>
                    {e2(r.freight)}{r.freight != null && r.freightEstimated && <span className="text-[11px] text-gray-400"> 估</span>}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-gray-500">{e2(c.bom)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{e2(c.gp)}</td>
                  <td className="px-3 py-2 text-right">
                    <span className={`inline-block min-w-[56px] text-center px-2 py-0.5 rounded-full text-xs font-semibold tabular-nums ${gpTone(c.gpPct)}`}>{pc(c.gpPct)}</span>
                    {missing.length > 0 && <div className="text-[11px] text-gray-400 mt-0.5">缺 {missing.join(' / ')}</div>}
                  </td>
                </tr>
                {open === r.key && (
                  <tr className="border-b border-gray-200 bg-gray-50/70">
                    <td colSpan={12} className="px-4 py-4"><Detail r={r} basis={basis} /></td>
                  </tr>
                )}
              </Fragment>
            ))}
            {shown.length === 0 && <tr><td colSpan={12} className="px-3 py-10 text-center text-gray-400">没有符合条件的行</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function Tile({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: string }) {
  return (
    <div className="border border-gray-200 rounded-xl bg-white px-4 py-3">
      <div className="text-xs text-gray-500">{label}</div>
      <div className="mt-1"><span className={`text-xl font-semibold tabular-nums ${tone ? `px-2 py-0.5 rounded-lg ${tone}` : 'text-gray-900'}`}>{value}</span></div>
      {sub && <div className="text-[11px] text-gray-400 mt-1">{sub}</div>}
    </div>
  )
}

// 展开区：瀑布图 + 假设测算（改 RRP / 出货价 / 运费 / BOM，实时看 GP）
function Detail({ r, basis }: { r: VcRow; basis: Basis }) {
  const base = chain(r, basis)
  const [inp, setInp] = useState<{ rrp: string; price: string; freight: string; bom: string }>({
    rrp: base.rrp?.toFixed(2) ?? '', price: base.price?.toFixed(2) ?? '', freight: base.freight?.toFixed(2) ?? '', bom: base.bom?.toFixed(2) ?? '',
  })
  const num = (s: string) => (s.trim() === '' || !Number.isFinite(Number(s)) ? undefined : Number(s))
  const sim = chain(r, basis, { rrp: num(inp.rrp), price: num(inp.price), freight: num(inp.freight), bom: num(inp.bom) })
  const changed = sim.gp !== base.gp || sim.channelMargin !== base.channelMargin

  const top = sim.rrp ?? sim.rrpEx ?? sim.price ?? 0
  const vatAmt = sim.rrp != null && sim.rrpEx != null ? sim.rrp - sim.rrpEx : null
  const chAmt = sim.rrpEx != null && sim.price != null ? sim.rrpEx - sim.price : null
  // 瀑布：每段 [起点, 长度]，从 RRP 往下扣
  const steps: Array<{ label: string; from: number; len: number; kind: 'total' | 'cut' | 'gp'; value: number | null }> = []
  let cur = top
  if (sim.rrp != null) steps.push({ label: 'RRP 含税', from: 0, len: sim.rrp, kind: 'total', value: sim.rrp })
  if (vatAmt != null) { steps.push({ label: `VAT ${pc(r.vat, 0)}`, from: cur - vatAmt, len: vatAmt, kind: 'cut', value: -vatAmt }); cur -= vatAmt }
  if (chAmt != null) { steps.push({ label: `渠道加价 ${pc(sim.channelMargin)}`, from: cur - chAmt, len: chAmt, kind: 'cut', value: -chAmt }); cur -= chAmt }
  if (sim.price != null) { steps.push({ label: '出货价', from: 0, len: sim.price, kind: 'total', value: sim.price }); cur = sim.price }
  if (sim.freight != null) { steps.push({ label: '运费', from: cur - sim.freight, len: sim.freight, kind: 'cut', value: -sim.freight }); cur -= sim.freight }
  if (sim.bom != null) { steps.push({ label: 'BOM', from: cur - sim.bom, len: sim.bom, kind: 'cut', value: -sim.bom }); cur -= sim.bom }
  if (sim.gp != null) steps.push({ label: `GP ${pc(sim.gpPct)}`, from: 0, len: Math.max(sim.gp, 0), kind: 'gp', value: sim.gp })
  const w = (v: number) => `${top > 0 ? Math.max(0, Math.min(100, v / top * 100)) : 0}%`

  const field = (label: string, k: keyof typeof inp, hint?: string) => (
    <label className="block">
      <span className="text-xs text-gray-500">{label}</span>
      <div className="flex items-center gap-1 mt-0.5">
        <span className="text-gray-400 text-sm">€</span>
        <input value={inp[k]} onChange={e => setInp(s => ({ ...s, [k]: e.target.value }))} inputMode="decimal"
          className="w-24 border border-gray-200 rounded-lg px-2 py-1 text-sm tabular-nums bg-white focus:outline-none focus:border-[#0071e3]" />
      </div>
      {hint && <span className="text-[11px] text-gray-400">{hint}</span>}
    </label>
  )

  return (
    <div className="grid md:grid-cols-[1fr_320px] gap-6">
      <div>
        <div className="text-sm font-semibold text-gray-700 mb-2">{r.sku} · {r.flag} {r.channel} · 单件价值链（EUR）</div>
        <div className="space-y-1.5">
          {steps.map((s, i) => (
            <div key={i} className="grid grid-cols-[130px_1fr_80px] items-center gap-2 text-xs">
              <div className="text-gray-600 text-right">{s.label}</div>
              <div className="relative h-5 bg-white border border-gray-100 rounded">
                <div className={`absolute top-0 h-full rounded ${s.kind === 'total' ? 'bg-slate-500' : s.kind === 'gp' ? ((sim.gpPct ?? 0) >= GP_GOOD ? 'bg-emerald-500' : (sim.gpPct ?? 0) >= GP_WARN ? 'bg-amber-500' : 'bg-rose-500') : 'bg-slate-300'}`}
                  style={{ left: w(s.from), width: w(s.len) }} />
              </div>
              <div className={`tabular-nums ${s.kind === 'cut' ? 'text-gray-500' : 'font-semibold text-gray-900'}`}>{s.value == null ? '—' : `${s.value < 0 ? '−' : ''}€${Math.abs(s.value).toFixed(2)}`}</div>
            </div>
          ))}
        </div>
        <div className="text-[11px] text-gray-400 mt-2">
          深色条是价格节点，浅色条是被扣掉的部分。渠道加价是 KA 与 FD 合计（ERP 目前没有拆分两段 margin）。
          {r.freight != null && r.freightEstimated && ' 运费为渠道平均估算。'}
        </div>
      </div>
      <div className="border border-gray-200 rounded-xl bg-white p-4">
        <div className="text-sm font-semibold text-gray-700 mb-2">假设测算</div>
        <div className="grid grid-cols-2 gap-3">
          {field('RRP 含税', 'rrp')}
          {field('出货价', 'price', basis === 'actual' ? '默认=实际均价' : '默认=价目表')}
          {field('运费/件', 'freight')}
          {field('BOM', 'bom')}
        </div>
        <div className="mt-3 pt-3 border-t border-gray-100 text-sm space-y-1">
          <div className="flex justify-between"><span className="text-gray-500">渠道加价</span><span className="tabular-nums">{pc(sim.channelMargin)}{changed && base.channelMargin != null && <span className="text-gray-400"> （原 {pc(base.channelMargin)}）</span>}</span></div>
          <div className="flex justify-between"><span className="text-gray-500">GP / 件</span><span className="tabular-nums">{e2(sim.gp)}{changed && base.gp != null && <span className="text-gray-400"> （原 {e2(base.gp)}）</span>}</span></div>
          <div className="flex justify-between items-center"><span className="text-gray-500">GP%</span><span className={`px-2 py-0.5 rounded-full text-xs font-semibold tabular-nums ${gpTone(sim.gpPct)}`}>{pc(sim.gpPct)}</span></div>
          {r.units > 0 && sim.gp != null && base.gp != null && changed && (
            <div className="flex justify-between"><span className="text-gray-500">按 {fmtNum(r.units)} 件影响</span><span className="tabular-nums">{(sim.gp - base.gp) >= 0 ? '+' : '−'}€{fmtNum(Math.abs(Math.round((sim.gp - base.gp) * r.units)))}</span></div>
          )}
        </div>
        <div className="text-[11px] text-gray-400 mt-2">只在本页临时计算，不会保存。</div>
      </div>
    </div>
  )
}
