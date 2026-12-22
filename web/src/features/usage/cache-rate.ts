/** Integer percentage of prompt tokens served from cache; null for missing or inconsistent counts. */
export function cacheHitRate(cached: bigint, prompt: bigint): number | null {
  if (cached <= 0n || prompt <= 0n || cached > prompt) return null
  return Number((cached * 100n + prompt / 2n) / prompt)
}
