/**
 * CDN cache policy for public, non-user-specific desk reads.
 * Cuts Vercel Fast Origin Transfer: one origin render per window per region instead of one per request.
 * Only successful (200) GET responses are cacheable. Errors, POSTs, and x402 payment paths stay no-store.
 */
export const PUBLIC_CACHE = "public, s-maxage=120, stale-while-revalidate=600";
export const NO_STORE = "no-store";

export function cacheControlFor(status: number): string {
  return status === 200 ? PUBLIC_CACHE : NO_STORE;
}
