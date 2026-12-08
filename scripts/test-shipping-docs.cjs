/* Synthetic smoke test; no network, database, or filesystem output. */
const assert=require('node:assert/strict')
const fs=require('node:fs')
const ts=require('typescript')
const ExcelJS=require('exceljs')
const JSZip=require('jszip')
require.extensions['.ts']=(mod,file)=>mod._compile(ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText,file)
const {generateShipmentZip}=require('../src/lib/shipping-docs/generate.ts')
const {validatedPicks,officeProfile,suggestedCartons,matchesSavedShipments,shipmentQuantityLimit,validBigbenHsCode,bigbenHsBySku}=require('../src/lib/shipping-docs/selection.ts')
const {extractLines,parsePo}=require('../src/lib/po-parse.ts')
const selection={po_id:1,qty:95,poDescription:'Test PO description',reference:'8507600090',packing:[{units:40,cartons:2,grossKg:8},{units:15,cartons:1,grossKg:3.4}]}
assert.equal(officeProfile('Tech Linku'),'LINKU')
assert.equal(officeProfile('Coolblue'),null)
const historical=validatedPicks([{...selection,shipment_id:44}])
assert.ok(matchesSavedShipments(historical,[{id:44,po_id:1,qty:95,ship_date:'2026-12-08'}],'2026-12-08'))
assert.ok(!matchesSavedShipments(historical,[{id:44,po_id:1,qty:94,ship_date:'2026-12-08'}],'2026-12-08'))
assert.ok(!matchesSavedShipments(historical,[{id:44,po_id:1,qty:95,ship_date:'2026-12-09'}],'2026-12-08'))
assert.throws(()=>validatedPicks([{...selection,shipment_id:44},{...selection,po_id:2}]),/混用/)

assert.equal(shipmentQuantityLimit(4446,4314),132)
assert.equal(shipmentQuantityLimit(4446,4314,true),131)
assert.equal(shipmentQuantityLimit(1530,1480),50)
assert.equal(shipmentQuantityLimit(1530,1530),0)
assert.equal(shipmentQuantityLimit(1530,1529,true),0)
assert.deepEqual(suggestedCartons(shipmentQuantityLimit(4446,4314),114),{full:1,tail:18})
assert.deepEqual(suggestedCartons(114,114),{full:1,tail:0})
assert.deepEqual(suggestedCartons(144,72),{full:2,tail:0})
assert.deepEqual(suggestedCartons(95,40),{full:2,tail:15})
assert.deepEqual(suggestedCartons(15,40),{full:0,tail:15})
assert.deepEqual(suggestedCartons(15,0),{full:0,tail:null})
assert.deepEqual(suggestedCartons(95,40,1),{full:1,tail:55})
assert.deepEqual(validatedPicks([selection]),[selection])
assert.throws(()=>validatedPicks([selection,selection]),/重复/)
assert.throws(()=>validatedPicks([{...selection,qty:96}]),/装箱总件数/)
assert.throws(()=>validatedPicks([{...selection,packing:[]}]),/装箱信息/)
assert.throws(()=>validatedPicks([{...selection,packing:[{...selection.packing[0],grossKg:0}]}]),/正数/)
// Minimal, real text PDF in the same Bigben column layout; no private PO fixture.
function bigbenPdf(po) {
  const line=(y,cells)=>cells.map(([x,value])=>'BT /F1 10 Tf '+x+' '+y+' Td ('+value+') Tj ET').join('\n')
  const stream=[
    line(720,[[20,'Bigben Connected']]),
    line(700,[[20,'COMMANDE N. '+po+' 08/12/2026']]),
    line(650,[[20,'PB-A'],[105,'Bank'],[192,'2'],[235,'12,00'],[295,'0507600090'],[365,'24,00'],[420,'12/12/2026'],[500,'Route']]),
    line(644,[[105,'EAN : 6978018650248']]),
    line(630,[[20,'CUSTOMER B'],[105,'Cable'],[192,'3'],[235,'4,00'],[295,'8544429090'],[365,'12,00'],[420,'12/12/2026'],[500,'Route']]),
    line(590,[[20,'Nombre total de pieces : 5']]),
    line(577,[[20,'Total HT 36,00']]),
  ].join('\n')
  const objs=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length '+Buffer.byteLength(stream)+' >>\nstream\n'+stream+'\nendstream']
  let pdf='%PDF-1.4\n'; const offsets=[]
  for(const [i,obj] of objs.entries()){offsets.push(Buffer.byteLength(pdf));pdf+=(i+1)+' 0 obj\n'+obj+'\nendobj\n'}
  const start=Buffer.byteLength(pdf)
  pdf+='xref\n0 6\n0000000000 65535 f \n'+offsets.map(x=>String(x).padStart(10,'0')+' 00000 n \n').join('')+'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n'+start+'\n%%EOF\n'
  return new Uint8Array(Buffer.from(pdf))
}
const dict={skus:[{code:'PB-A-Black',name:'Test bank',ean:'6978018650248'},{code:'CB-B',name:'Test cable'},{code:'CB-Black',name:'Black variant'}],alias:{'customer b':'CB-B'}}
assert.ok(validBigbenHsCode('0507600090'))
assert.ok(validBigbenHsCode('85076000')) // SOP does not prescribe exactly ten for manual fallback.
assert.ok(!validBigbenHsCode('8507 600090'))
assert.ok(!validBigbenHsCode(''))
;(async()=>{
 const pdfjs=require('pdfjs-dist/legacy/build/pdf.js')
 const parsed=parsePo(await extractLines(pdfjs,bigbenPdf('74649')))
 assert.equal(parsed.ok,true,JSON.stringify(parsed.checks))
 assert.equal(parsed.lines[0].ean,'6978018650248')
 assert.equal(parsed.lines[0].raw_desc,'Bank')
 const codes=bigbenHsBySku('74649',parsed,dict)
 assert.deepEqual([...codes],[['pb-a-black','0507600090'],['cb-b','8544429090']])
 assert.equal(bigbenHsBySku('wrong-po',parsed,dict).size,0)
 assert.equal(bigbenHsBySku('74649',{...parsed,ok:false},dict).size,0)
 assert.equal(bigbenHsBySku('74649',{...parsed,template:'icp'},dict).size,0)
 const swapped={...parsed.lines[0],extra:{hs_code:'8507600001'}}
 const variant={...parsed.lines[1],raw_code:'CB',raw_desc:'Black'}
 const others=bigbenHsBySku('74649',{...parsed,lines:[...parsed.lines,swapped,variant]},dict)
 assert.ok(!others.has('pb-a-black'))
 assert.ok(!others.has('cb-black'))
 console.log('Bigben: real PDF extraction, exact and approved alias matching, PO and conflict rejection')
 for(const profile of ['Bigben','Komsa','ICP','LINKU']){
   const po='DEMO-DO-NOT-SHIP'
   const lines=[{...selection,reference:profile==='Bigben' ? codes.get('pb-a-black') : selection.reference,sku:'TEST-BLACK',name:'Test & safe external name',ean:'0000000000000',ordered:150,standardCartonUnits:40,standardCartonSize:'32 x 30 x 34 cm'}]
   const zip=await JSZip.loadAsync(await generateShipmentZip({profile,po,date:'2026-12-08',lines}),{checkCRC32:true})
   const names=Object.keys(zip.files).filter(x=>!zip.files[x].dir)
   assert.equal(names.length,3);assert.ok(names.every(x=>x.endsWith('.xlsx')||x.endsWith('.docx')))
   const read=async suffix=>{
     const wb=new ExcelJS.Workbook()
     await wb.xlsx.load(await zip.file(names.find(n=>n.endsWith(suffix))).async('nodebuffer'))
     return wb.worksheets[0]
   }
   const dn=await read('DeliveryNote.xlsx'), pl=await read('PackingList.xlsx')
   const dr={ICP:12,LINKU:15}[profile]||14, pr=profile==='ICP'?7:8
   assert.equal(dn.getCell(dr,2).value,po)
   assert.equal(dn.getCell(dr,profile==='ICP'?8:7).value,95)
   assert.equal(dn.getCell(dr,profile==='ICP'?7:6).value,150)
   assert.equal(dn.getCell(dr,profile==='ICP'?6:3).value,'Test PO description')
   assert.equal(dn.getCell(dr+1,2).value,null)
   if(profile==='Bigben') assert.equal(dn.getCell(dr,4).value,'0507600090')
   assert.equal(pl.getCell('D4').value,95)
   const qtycol={ICP:10,LINKU:10}[profile]||9
   assert.equal(pl.getCell(pr,qtycol).value.result,80)
   assert.equal(pl.getCell(pr+1,qtycol).value.result,15)
   if(profile==='ICP'){assert.equal(pl.getCell('L7').value,'32 x 30 x 34 cm');assert.equal(pl.getCell('L8').value,null)}
   const word=await JSZip.loadAsync(await zip.file(names.find(n=>n.endsWith('.docx'))).async('nodebuffer'),{checkCRC32:true})
   const xml=await word.file('word/document.xml').async('string')
   assert.deepEqual([...xml.matchAll(/QTY: (\d+)/g)].map(m=>Number(m[1])),[40,40,15])
   assert.equal((xml.match(/w:type="page"/g)||[]).length,2)
   assert.ok(xml.includes('Test &amp; safe external name'))
   if(profile==='Bigben') assert.equal((xml.match(/HS Code: 0507600090/g)||[]).length,3)
   else assert.ok(!xml.includes('HS Code: 0507600090'))
   assert.ok(!xml.includes('undefined'))
   console.log(profile+': 3 Office files; ordered 150, shipped 95, 3 matching labels')
 }
 const tail={...selection,qty:132,shipment_id:7,packing:[{units:114,cartons:1,grossKg:19.2},{units:18,cartons:1,grossKg:3.4}]}
 const remainder=validatedPicks([tail])
 assert.ok(matchesSavedShipments(remainder,[{id:7,po_id:1,qty:132,ship_date:'2026-12-08'}],'2026-12-08'))
 assert.ok(!matchesSavedShipments(remainder,[{id:6,po_id:1,qty:4314,ship_date:'2026-12-08'}],'2026-12-08'))
 const tailZip=await JSZip.loadAsync(await generateShipmentZip({profile:'Komsa',po:'DEMO-REMAINDER',date:'2026-12-08',lines:[{
   ...remainder[0],sku:'TEST-SKU',ean:'0000000000000',name:'Test remainder',ordered:4446,standardCartonUnits:114,
 }]}))
 const tailDn=new ExcelJS.Workbook()
 await tailDn.xlsx.load(await tailZip.file(Object.keys(tailZip.files).find(n=>n.endsWith('DeliveryNote.xlsx'))).async('nodebuffer'))
 assert.equal(tailDn.worksheets[0].getCell(14,6).value,4446)
 assert.equal(tailDn.worksheets[0].getCell(14,7).value,132)
 console.log('Partial: 4,446 ordered / 4,314 previously sent / 132 on this batch’s delivery note only')

})().catch(err=>{console.error(err);process.exitCode=1})

