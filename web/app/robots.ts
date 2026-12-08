import type { MetadataRoute } from "next";

/**
 * Keep crawlers off the heavy data routes (Vercel Fast Origin Transfer cost control).
 * Agent entry points (/api/x402, /api/mcp, /.well-known) and the landing/demo pages stay crawlable.
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: "*",
        allow: ["/", "/demo", "/api/x402", "/api/mcp", "/.well-known/"],
        disallow: ["/api/status", "/api/wall", "/api/missions", "/api/peers", "/api/inbound", "/wall", "/net", "/missions"],
      },
    ],
  };
}
