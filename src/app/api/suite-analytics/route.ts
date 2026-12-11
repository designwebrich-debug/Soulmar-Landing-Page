import { NextRequest, NextResponse } from "next/server"
import { createHash, timingSafeEqual } from "crypto"
import { rateLimit, getClientIp } from "@/lib/security/rateLimit"
import { computeSuiteAnalytics } from "@/lib/suiteAnalytics"

const MIN_SECRET_LENGTH = 32

function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest()
  const hb = createHash("sha256").update(b).digest()
  return timingSafeEqual(ha, hb)
}

function getAnalyticsSecret(): string | null {
  const raw = process.env.SOULMAR_SUITE_ANALYTICS_SECRET?.trim()
  if (!raw || raw.length < MIN_SECRET_LENGTH) return null
  return raw
}

/**
 * GET /api/suite-analytics
 * Puente seguro servidor-a-servidor para Suite Soulmar.
 * - Autenticado por Bearer token criptográfico (timingSafeEqual, fail-closed).
 * - Minimización de datos: NO consulta ni expone PII de pacientes.
 */
export async function GET(request: NextRequest) {
  const rl = rateLimit("suite-analytics", getClientIp(request), 120, 60 * 1000)
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Demasiadas solicitudes." },
      {
        status: 429,
        headers: {
          "Retry-After": String(rl.retryAfterSec),
          "Cache-Control": "no-store, private",
        },
      }
    )
  }

  const secret = getAnalyticsSecret()
  if (!secret) {
    return NextResponse.json(
      {
        error: "Integración de Analytics no configurada en soulmar.org.",
        code: "ANALYTICS_SECRET_MISSING",
      },
      { status: 503, headers: { "Cache-Control": "no-store, private" } }
    )
  }

  const authHeader = request.headers.get("authorization") || ""
  const match = authHeader.match(/^Bearer\s+(.+)$/i)
  const providedToken = match?.[1]?.trim() || ""

  if (!providedToken || !safeEqual(providedToken, secret)) {
    return NextResponse.json(
      { error: "No autorizado." },
      { status: 401, headers: { "Cache-Control": "no-store, private" } }
    )
  }

  try {
    const payload = await computeSuiteAnalytics()
    return NextResponse.json(payload, {
      status: 200,
      headers: { "Cache-Control": "no-store, private" },
    })
  } catch (err) {
    console.error("[API_SUITE_ANALYTICS] Error:", err)
    return NextResponse.json(
      { error: "Error al consultar métricas en la base de datos.", code: "DB_UNAVAILABLE" },
      { status: 503, headers: { "Cache-Control": "no-store, private" } }
    )
  }
}
