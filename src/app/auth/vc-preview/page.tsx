import { ValueChainView, type VcRow } from '@/app/(dashboard)/admin/value-chain/value-chain-view'
// 临时本地预览（样例数据），验证完即删
const mk = (ch: string, c: string, flag: string, sku: string, name: string, cat: string, vat: number, rrp: number|null, list: number|null, act: number|null, units: number, fr: number|null, est: boolean, bom: number|null, loc?: [number,string]): VcRow => ({ key: ch+sku, country: c, flag, channel: ch, sku, name, category: cat, vat, rrp, rrpLocal: loc?.[0] ?? rrp, rrpCcy: loc?.[1] ?? 'EUR', listPrice: list, actualPrice: act, units, freight: fr, freightEstimated: est, freightCoverage: est ? 0 : 0.7, bom })
const rows: VcRow[] = [
  mk('Bigben','FR','🇫🇷','P75-P1-Orange','MagPro Slim 5K - Orange','Power bank',0.2,49.99,19.33,20.27,7050,1.92,false,10.72),
  mk('Bigben','FR','🇫🇷','WAL11','Leopard Fold Charger 70W - EU','Charger',0.2,49.99,18.33,18.33,10836,2.1,true,7.63),
  mk('Bigben','FR','🇫🇷','WM301-Black','MagPro 2-in-1-Black','Wireless charger',0.2,69.99,25.66,22.0,2000,2.1,true,13.52),
  mk('Bigben','FR','🇫🇷','Bundle 2','Leopard Cable bundle','Bundle',0.2,null,null,9.0,3000,2.1,true,null),
  mk('Tech Linku','ES','🇪🇸','WAL131','Leopard Smart Charger 100W','Charger',0.21,54.99,24.34,25.11,500,5.46,false,11.14),
  mk('Komsa','PL','🇵🇱','PX51','MagPro Neo 10K Qi2.0','Power bank',0.23,34.5,15.99,16.33,7366,2.41,false,11.09,[149.99,'PLN']),
  mk('MEX','PL','🇵🇱','PX51','MagPro Neo 10K Qi2.0','Power bank',0.23,34.5,15.7,15.23,3300,57.2,false,11.09,[149.99,'PLN']),
  mk('Esprinet','ES','🇪🇸','P64-P1','Leopard Power 140W','Power bank',0.21,119.99,48.31,null,0,3.26,true,24.51),
]
export default function P() { return <ValueChainView rows={rows} year={2026} fx={{ PLN: 0.23, CNY: 0.13, SEK: 0.09 }} /> }
