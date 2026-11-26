const pdfMagic = new TextEncoder().encode('%PDF-')
export const maxPdfBytes = 10 * 1024 * 1024

export function hasPdfMagic(bytes: Uint8Array): boolean {
  return pdfMagic.every((byte, index) => bytes[index] === byte)
}

type ReviewProgressValue = {
  reviewState: 'pending' | 'approved' | 'corrected'
  carriedOver: boolean
}

export function countProgress(values: readonly ReviewProgressValue[]) {
  const counts = { pending: 0, approved: 0, corrected: 0, carriedOver: 0 }
  for (const value of values) {
    counts[value.carriedOver ? 'carriedOver' : value.reviewState]++
  }
  return counts
}
