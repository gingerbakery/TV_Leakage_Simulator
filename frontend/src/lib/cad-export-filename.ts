export function cadExportFilename(cadName: string | undefined,
  extension: 'xlsx' | 'bitsam-report' | 'bitsam', date = new Date()): string {
  const year = String(date.getFullYear()).slice(-2)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const drawing = cadName?.split(/[\\/]/).at(-1)
    ?.replace(/\.(?:step|stp|iges|igs|stl|obj|brep|x_t|x_b|jt|sat|sldprt|sldasm)$/i, '')
    .replace(/[<>:"|?*\u0000-\u001f]/g, '_')
    .trim().replace(/[. ]+$/, '') || 'CAD'
  const prefix = extension === 'bitsam' ? '_' : '_Report-'
  return `${year}${month}${day}${prefix}${drawing}.${extension}`
}
