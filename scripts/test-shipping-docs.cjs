/* Synthetic smoke test; no network, database, or filesystem output. */
const assert=require('node:assert/strict')
const fs=require('node:fs')
const ts=require('typescript')
const ExcelJS=require('exceljs')
const JSZip=require('jszip')
require.extensions['.ts']=(mod,file)=>mod._compile(ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText,file)
const {generateShipmentZip}=require('../src/lib/shipping-docs/generate.ts')
const {validatedPicks,officeProfile,suggestedCartons,matchesSavedShipments}=require('../src/lib/shipping-docs/selection.ts')
const selection={po_id:1,qty:95,poDescription:'Test PO description',reference:'8507600090',packing:[{units:40,cartons:2,grossKg:8},{units:15,cartons:1,grossKg:3.4}]}
assert.equal(officeProfile('Tech Linku'),'LINKU')
assert.equal(officeProfile('Coolblue'),null)
const historical=validatedPicks([{...selection,shipment_id:44}])
assert.ok(matchesSavedShipments(historical,[{id:44,po_id:1,qty:95,ship_date:'2026-12-08'}],'2026-12-08'))
assert.ok(!matchesSavedShipments(historical,[{id:44,po_id:1,qty:94,ship_date:'2026-12-08'}],'2026-12-08'))
assert.ok(!matchesSavedShipments(historical,[{id:44,po_id:1,qty:95,ship_date:'2026-12-09'}],'2026-12-08'))
assert.throws(()=>validatedPicks([{...selection,shipment_id:44},{...selection,po_id:2}]),/混用/)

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
;(async()=>{
 for(const profile of ['Bigben','Komsa','ICP','LINKU']){
   const po='DEMO-DO-NOT-SHIP'
   const lines=[{...selection,sku:'TEST-BLACK',name:'Test & safe external name',ean:'0000000000000',ordered:150,standardCartonUnits:40,standardCartonSize:'32 x 30 x 34 cm'}]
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
   assert.ok(!xml.includes('undefined'))
   console.log(profile+': 3 Office files; ordered 150, shipped 95, 3 matching labels')
 }
})().catch(err=>{console.error(err);process.exitCode=1})

