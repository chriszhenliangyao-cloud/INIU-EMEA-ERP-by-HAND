import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { OfficeProfile, ShipmentDocLine } from './selection'

const config = {
  Bigben: { prefix: 'BBC', dn: 14, dnEnd: 'G', pl: 8, plEnd: 'J', header: ['D9','D10','D11'] },
  Komsa: { prefix: 'KOMSA', dn: 14, dnEnd: 'G', pl: 8, plEnd: 'J', header: ['D9','D10','D11'] },
  ICP: { prefix: 'ICP', dn: 12, dnEnd: 'H', pl: 7, plEnd: 'M', header: ['F7','F8','F9'] },
  LINKU: { prefix: 'LINKU', dn: 15, dnEnd: 'G', pl: 8, plEnd: 'K', header: ['D10','D11','D12'] },
}
type Job = { profile: OfficeProfile; po: string; date: string; lines: ShipmentDocLine[] }
const xml = (v: string | number) => String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
const base = () => path.join(process.cwd(), 'src/lib/shipping-docs/templates')
const template = (p: OfficeProfile, file: string) => path.join(base(), p, file)
const pageBreak = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'
export const shipmentZipName = (po: string, date: string) => `Shipment-${po.replace(/[^a-zA-Z0-9_-]+/g,'-').slice(0,70) || 'PO'}-${date}.zip`
function replaceLabels(table: string, entries: [RegExp,string | number][]) {
  const found = new Set<number>()
  const result = table.replace(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g, p => {
    const texts = [...p.matchAll(/(<w:t(?:\s[^>]*)?>)([\s\S]*?)<\/w:t>/g)]
    const value = texts.map(t=>t[2]).join('').trim()
    const index = entries.findIndex(([r])=>r.test(value))
    if (index < 0) return p
    found.add(index)
    let first = true
    return p.replace(/(<w:t(?:\s[^>]*)?>)[\s\S]*?<\/w:t>/g, (_s, open:string) => {
      const next = first ? xml(entries[index][1]) : ''; first = false
      return open + next + '</w:t>'
    })
  })
  if (![0,1,2,3].every(i=>found.has(i))) throw new Error('Carton label template is incomplete')
  return result
}
function setRows(ws: ExcelJS.Worksheet, start: number, lastCol: string, rows: ExcelJS.CellValue[][]) {
  const right = ws.getColumn(lastCol).number
  const styles = Array.from({length:right-1},(_,i)=>({...ws.getCell(start,i+2).style}))
  ws.eachRow((row,index)=>{
    if(index>=start)row.eachCell((cell,col)=>{if(col>=2 && col<=right && !cell.isMerged)cell.value=null})
  })
  rows.forEach((values,i)=>{
    const row=ws.getRow(start+i); row.height=34
    values.forEach((value,j)=>{
      const c=row.getCell(j+2)
      if(c.isMerged) throw new Error('Unexpected merge in shipment template data rows')
      c.style={...styles[j],alignment:{horizontal:'center',vertical:'middle',wrapText:true},border:{top:{style:'thin'},left:{style:'thin'},bottom:{style:'thin'},right:{style:'thin'}}}
      c.value=value
      if(typeof value==='string') c.numFmt='@'
    })
  })
  ws.pageSetup={...ws.pageSetup,paperSize:9,orientation:'landscape',fitToPage:true,fitToHeight:1,fitToWidth:1,printArea:`A1:${lastCol}${start+rows.length-1}`}
}
async function worksheet(profile:OfficeProfile,file:string){
  const workbook=new ExcelJS.Workbook()
  await workbook.xlsx.readFile(template(profile,file))
  const appointment=workbook.getWorksheet('Make Appointment'); if(appointment)workbook.removeWorksheet(appointment.id)
  return {workbook,ws:workbook.worksheets[0]}
}
const formula=(a:string,b:string,row:number,result:number):ExcelJS.CellValue=>({formula:`${a}${row}*${b}${row}`,result})
export async function generateShipmentZip(job: Job): Promise<Buffer> {
  const {profile,po,date,lines}=job, c=config[profile]
  const [{workbook:dn,ws:d},{workbook:pl,ws:p},word]=await Promise.all([
    worksheet(profile,'dn.xlsx'),worksheet(profile,'pl.xlsx'),readFile(template(profile,'carton.docx'))])
  c.header.forEach(cell=>{d.getCell(cell).value=null})
  d.getRow(c.dn-1).height=Math.max(d.getRow(c.dn-1).height||0,31)
  setRows(d,c.dn,c.dnEnd,lines.map(l=>profile==='ICP'
    ? [po,l.sku,l.ean,l.reference||'',l.poDescription,l.ordered,l.qty]
    : [po,l.poDescription,profile==='Bigben'?l.reference||'':l.ean,l.sku,l.ordered,l.qty]))
  p.getCell('D3').value=date
  p.getCell('D4').value=lines.reduce((n,l)=>n+l.qty,0)
  if(profile==='ICP'){
    p.getCell('I2').value='No. PL'+po.replace(/-/g,'')
    p.getCell('K6').value='Gross Weight (KG) Per Carton';p.getCell('L6').value='Carton Size';p.getCell('M6').value='Total Gross Weight (KG)'
    for(const letter of ['K','L','M']){p.getColumn(letter).width=16;p.getCell(letter+'6').alignment={wrapText:true,vertical:'middle'}}
    p.getRow(6).height=Math.max(p.getRow(6).height||0,46)
  }
  const packing=lines.flatMap(l=>l.packing.map(g=>({l,...g})))
  setRows(p,c.pl,c.plEnd,packing.map(({l,units,cartons,grossKg},i)=>{
    const r=c.pl+i, sent=units*cartons, kg=Math.round(grossKg*cartons*1000)/1000
    if(profile==='ICP')return [po,'',l.sku,l.ean,l.reference||'',l.name,units,cartons,formula('H','I',r,sent),grossKg,units===l.standardCartonUnits ? l.standardCartonSize||null : null,formula('K','I',r,kg)]
    if(profile==='LINKU')return [po,'',l.sku,l.ean,l.name,units,grossKg,cartons,formula('G','I',r,sent),formula('H','I',r,kg)]
    return [po,'',l.sku,l.name,units,grossKg,cartons,formula('F','H',r,sent),formula('G','H',r,kg)]
  }))
  const doc=await JSZip.loadAsync(word)
  const item=doc.file('word/document.xml')
  if(!item)throw new Error('Invalid Word template')
  const markup=await item.async('string')
  const tbl=markup.match(/<w:tbl(?:\s[^>]*)?>[\s\S]*?<\/w:tbl>/)?.[0]
  if(!tbl)throw new Error('Missing carton template table')
  const totalBySku=new Map<string,number>(), countBySku=new Map<string,number>()
  for(const l of lines)totalBySku.set(l.sku,(totalBySku.get(l.sku)||0)+l.packing.reduce((s,g)=>s+g.cartons,0))
  const labels=packing.flatMap(({l,units,cartons})=>Array.from({length:cartons},()=>{
    const index=(countBySku.get(l.sku)||0)+1;countBySku.set(l.sku,index)
    return replaceLabels(tbl,[
      [/^PO\s+No\./i,'PO No. '+po],[/^DESCRIPTION\b/i,'DESCRIPTION: '+l.name],
      [/^Model Name\b/i,'Model Name: '+l.sku],[/^QTY\b/i,'QTY: '+units],
      [/^Box NO\./i,'Box NO.: '+index],[/^Box\s/i,`Box ${index} of ${totalBySku.get(l.sku)}`],
      [/^EAN\b/i,'EAN: '+l.ean],[/^ICP Ref\./i,'ICP Ref.: '+(l.reference||'')],[/^HS Code\b/i,'HS Code: '+(l.reference||'')],
    ])
  }))
  // The body's own section properties are the last ones in the file. Earlier ones belong to the template's
  // sample pages (the LINKU template has 42) and must go with them, or old labels and broken XML reach the output.
  const bodyOpen=markup.match(/<w:body(?:\s[^>]*)?>/), section=markup.lastIndexOf('<w:sectPr')
  if(!bodyOpen||bodyOpen.index===undefined||section<0)throw new Error('Unable to finalize Word page layout')
  const body=markup.slice(0,bodyOpen.index+bodyOpen[0].length)+labels.join(pageBreak)+markup.slice(section)
  doc.file('word/document.xml',body)
  const zip=new JSZip(), name=c.prefix+'-'+shipmentZipName(po,date).slice(9,-4)
  zip.file(name+'-DeliveryNote.xlsx',Buffer.from(await dn.xlsx.writeBuffer() as ArrayBuffer))
  zip.file(name+'-PackingList.xlsx',Buffer.from(await pl.xlsx.writeBuffer() as ArrayBuffer))
  zip.file(name+'-CartonLabel.docx',await doc.generateAsync({type:'nodebuffer'}))
  return zip.generateAsync({type:'nodebuffer',compression:'DEFLATE'})
}

