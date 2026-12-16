import { redirect } from 'next/navigation'
import { getCurrentUser } from '@/lib/auth/current-user'

/**
 * /admin/value-chain/table — 价值链总表（admin only）
 *
 * 各渠道（国家 × 零售商）各型号的 RRP、KA buying / FD / KA front / KA back 毛利率，
 * 以及 After VAT → Landing → Net price → Net landing → Margin rebate 每一步的公式和代入数字。
 * 两种看法：按渠道看全部型号、按型号看全部渠道。可直接改数，改动存为覆盖值（可恢复）。
 *
 * 与 /admin/value-chain 的分工：那一页是用真实 PO、运费做事后对照；这一页是毛利率主数据本身。
 *
 * 实现：与 PSI 看板同样的做法 —— iframe 嵌入 public/value-chain-table.html。
 * 静态页面不含任何数据，全部通过 /api/value-chain/state（读）、/api/value-chain/sync（写）访问数据库，接口与 RLS 均仅 admin。
 *
 * 数据表：vc_channel（渠道，ka_id 映射到 ERP 的 KA）、vc_margin（导入的毛利率）、vc_margin_override（手改）、
 *        vc_rrp_override（与 ERP 价格表不同的 RRP）、vc_model（型号清单）、视图 sku_model（SKU → 型号）。
 *        RRP 基准直接读 sku_country_pricing，不另存一份。
 */
export default async function ValueChainTablePage() {
  const me = await getCurrentUser()
  if (!me.isAdmin) redirect('/po')

  const buildId = process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 8) || process.env.NEXT_PUBLIC_BUILD_ID || 'dev'
  return (
    <iframe
      src={`/value-chain-table.html?v=${buildId}`}
      title="价值链总表"
      className="w-full h-full border-0 block bg-[#f4f6f9]"
    />
  )
}
