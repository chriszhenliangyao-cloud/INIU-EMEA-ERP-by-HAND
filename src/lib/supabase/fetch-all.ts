type PageResult = {
  data: unknown[] | null
  error: { message: string } | null
  count: number | null
}

/**
 * 分页读完一个查询的所有行。
 *
 * PostgREST 的 max-rows 会悄悄截断结果（不报错），单次 range(0, 49999) 不能保证读全。
 * 这里每次按实际返回的行数往后移，直到读满 count，所以不依赖 max-rows 的具体数值。
 *
 * page 必须带 `count: 'exact'`，并按能唯一确定一行的列排序，否则翻页时可能重复或漏行。
 */
export async function fetchAllRows<T = any>(
  page: (from: number, to: number) => PromiseLike<PageResult>,
  pageSize = 10000,
): Promise<T[]> {
  const rows: T[] = []
  for (;;) {
    const { data, error, count } = await page(rows.length, rows.length + pageSize - 1)
    if (error) throw new Error(error.message)
    if (count === null) throw new Error("fetchAllRows: query must select with count: 'exact'")
    rows.push(...((data ?? []) as T[]))
    if (rows.length >= count) return rows
    if (!data?.length) throw new Error(`fetchAllRows: got ${rows.length} of ${count} rows`)
  }
}
