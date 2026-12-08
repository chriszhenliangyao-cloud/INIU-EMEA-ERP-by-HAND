'use client'

export async function loadPdfjs(): Promise<any> {
  const m: any = await import('pdfjs-dist')
  const lib = m.default?.getDocument ? m.default : m
  lib.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.js'   // public/ 下的同版本 worker(pdfjs-dist 3.11.174)
  return lib
}
