import { NextRequest, NextResponse } from "next/server"
import { createHash, timingSafeEqual } from "crypto"
import { createAdminClient } from "@/lib/supabase/server"
import { normalizeTime } from "@/lib/utils"
import { rateLimit, getClientIp } from "@/lib/security/rateLimit"

const SESSION_PRICE_COP = 120000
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

function todayInBogota(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Bogota" }).format(new Date())
}

function parseYMD(ymd: string): { year: number; month: number; day: number } {
  const [y, m, d] = ymd.split("-").map((n) => parseInt(n, 10))
  return { year: y, month: m - 1, day: d }
}

function formatUTCDateYMD(date: Date): string {
  const y = date.getUTCFullYear()
  const m = String(date.getUTCMonth() + 1).padStart(2, "0")
  const d = String(date.getUTCDate()).padStart(2, "0")
  return `${y}-${m}-${d}`
}

function toDisplayTime(t?: string | null): string {
  const norm = normalizeTime(t)
  const m = norm.match(/^(\d{2}):(\d{2})$/)
  if (!m) return t || ""
  let h = parseInt(m[1], 10)
  const ampm = h >= 12 ? "PM" : "AM"
  if (h === 0) h = 12
  else if (h > 12) h -= 12
  return `${String(h).padStart(2, "0")}:${m[2]} ${ampm}`
}

/** Elimina cualquier encabezado heredado de PII embebido en reason */
function stripLegacyPatientPrefix(rawReason?: string | null): string {
  let clean = typeof rawReason === "string" ? rawReason.trim() : ""
  if (clean.startsWith("[PACIENTE:")) {
    const match = clean.match(
      /^\[PACIENTE:\s*[\s\S]*?\s*\|\s*TEL:\s*[\s\S]*?\s*\|\s*EMAIL:\s*[\s\S]*?\]\s*([\s\S]*)$/
    )
    clean = match ? (match[1] || "").trim() : ""
  }
  return clean
}

function getReasonCategory(rawReason?: string | null): string {
  const cleaned = stripLegacyPatientPrefix(rawReason)
  if (!cleaned) return "Consulta General"
  const r = cleaned
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
  if (r.includes("ansiedad")) return "Ansiedad"
  if (r.includes("estres")) return "Estrés"
  if (r.includes("depre")) return "Depresión"
  if (r.includes("pareja") || r.includes("relacion")) return "Terapia de Pareja"
  if (r.includes("autoestima")) return "Autoestima"
  if (r.includes("duelo")) return "Duelo"

  const safeText = cleaned.replace(/[\r\n]+/g, " ").slice(0, 80)
  return safeText.charAt(0).toUpperCase() + safeText.slice(1)
}

interface RawAppointmentRow {
  appointment_date: string | null
  appointment_time: string | null
  status: string | null
  reason: string | null
}

/**
 * GET /api/suite-analytics
 * Puente seguro servidor-a-servidor para Suite Soulmar.
 * - Autenticado por Bearer token criptográfico (timingSafeEqual, fail-closed).
 * - Minimización de datos: NO consulta ni expone PII de pacientes (nombres, correos, teléfonos).
 * - Devuelve únicamente métricas agregadas del Dashboard administrativo.
 */
export async function GET(request: NextRequest) {
  const rl = rateLimit("suite-analytics", getClientIp(request), 60, 60 * 1000)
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
    const supabase = await createAdminClient()

    // Data minimization: únicamente columnas necesarias para métricas agregadas (cero PII)
    const { data, error } = await supabase
      .from("appointments")
      .select("appointment_date, appointment_time, status, reason")

    if (error) {
      console.error("[API_SUITE_ANALYTICS] Supabase query error:", error.message)
      return NextResponse.json(
        { error: "Error al consultar métricas en la base de datos.", code: "DB_UNAVAILABLE" },
        { status: 503, headers: { "Cache-Control": "no-store, private" } }
      )
    }

    const appointments: RawAppointmentRow[] = Array.isArray(data) ? data : []

    const todayStr = todayInBogota()
    const { year: todayYear, month: todayMonth, day: todayDay } = parseYMD(todayStr)
    const todayUtcNoon = new Date(Date.UTC(todayYear, todayMonth, todayDay, 12, 0, 0))

    // 1. KPIs Principales
    const activeApps = appointments.filter((app) => app.status !== "cancelled")
    const confirmedApps = appointments.filter((app) => app.status === "confirmed")
    const pendingApps = appointments.filter((app) => app.status === "pending")
    const cancelledApps = appointments.filter(
      (app) => app.status === "cancelled" || app.status === "no_show"
    )
    const todayAppointments = appointments.filter(
      (app) => app.appointment_date === todayStr && app.status !== "cancelled"
    )

    const conversionRate =
      activeApps.length > 0
        ? ((confirmedApps.length / activeApps.length) * 100).toFixed(1)
        : "0.0"

    // 2. Volumen de Citas (Últimos 7 días)
    const chart7Days: Array<{ date: string; label: string; count: number }> = []
    for (let i = 6; i >= 0; i--) {
      const d = new Date(todayUtcNoon.getTime())
      d.setUTCDate(d.getUTCDate() - i)
      const dStr = formatUTCDateYMD(d)
      const count = appointments.filter((app) => app.appointment_date === dStr).length
      const dayLabel = new Intl.DateTimeFormat("es-ES", {
        weekday: "short",
        timeZone: "UTC",
      })
        .format(d)
        .replace(/\.$/, "")
      chart7Days.push({ date: dStr, label: dayLabel, count })
    }

    // 3. Estadísticas de Demanda
    const weekdays = [
      "Domingo",
      "Lunes",
      "Martes",
      "Miércoles",
      "Jueves",
      "Viernes",
      "Sábado",
    ]
    const dayCounts: Record<string, number> = {}
    let amCount = 0
    let pmCount = 0
    const hourCounts: Record<string, number> = {}
    const reasonCounts: Record<string, number> = {}

    activeApps.forEach((app) => {
      if (typeof app.appointment_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(app.appointment_date)) {
        const { year, month, day } = parseYMD(app.appointment_date)
        const dIndex = new Date(Date.UTC(year, month, day, 12, 0, 0)).getUTCDay()
        const dName = weekdays[dIndex]
        dayCounts[dName] = (dayCounts[dName] || 0) + 1
      }

      const displayTime = toDisplayTime(app.appointment_time).trim().toUpperCase()
      if (displayTime) {
        let isPM = false
        if (displayTime.includes("PM")) {
          isPM = true
        } else if (displayTime.includes("AM")) {
          isPM = false
        } else {
          const hourPart = parseInt(displayTime.split(":")[0], 10)
          isPM = hourPart >= 12
        }
        if (isPM) pmCount++
        else amCount++
        hourCounts[displayTime] = (hourCounts[displayTime] || 0) + 1
      }

      const category = getReasonCategory(app.reason)
      reasonCounts[category] = (reasonCounts[category] || 0) + 1
    })

    let topDay = "Sin Datos"
    let maxDayCount = 0
    let lowestDay = "Sin Datos"
    let minDayCount = Infinity

    Object.entries(dayCounts).forEach(([day, count]) => {
      if (count > maxDayCount) {
        maxDayCount = count
        topDay = day
      }
      if (count < minDayCount) {
        minDayCount = count
        lowestDay = day
      }
    })

    if (minDayCount === Infinity) minDayCount = 0
    const topDayPct = activeApps.length > 0 ? Math.round((maxDayCount / activeApps.length) * 100) : 0
    const lowestDayPct = activeApps.length > 0 ? Math.round((minDayCount / activeApps.length) * 100) : 0

    let peakHour = activeApps.length > 0 ? "Sin Datos" : "00:00"
    let maxHourCount = 0
    Object.entries(hourCounts).forEach(([hour, count]) => {
      if (count > maxHourCount) {
        maxHourCount = count
        peakHour = hour
      }
    })

    const peakPeriod =
      activeApps.length === 0
        ? "Sin Datos"
        : pmCount >= amCount
        ? "Jornada PM"
        : "Jornada AM"

    const topReasons = Object.entries(reasonCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([reason, count]) => ({
        reason,
        count,
        pct: activeApps.length > 0 ? Math.round((count / activeApps.length) * 100) : 0,
      }))

    const topReason = topReasons[0]?.reason || "Sin Datos"
    const topReasonCount = topReasons[0]?.count || 0

    // 4. Ingresos por Citas Confirmadas ($120.000 COP c/u)
    const currentMonthPrefix = `${todayYear}-${String(todayMonth + 1).padStart(2, "0")}`
    const currentMonthApps = confirmedApps.filter(
      (app) => typeof app.appointment_date === "string" && app.appointment_date.startsWith(currentMonthPrefix)
    )
    const currentMonthLabelRaw = new Intl.DateTimeFormat("es-ES", {
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    }).format(new Date(Date.UTC(todayYear, todayMonth, 1, 12, 0, 0)))
    const currentMonthLabel =
      currentMonthLabelRaw.charAt(0).toUpperCase() + currentMonthLabelRaw.slice(1)

    const weeklyData: Array<{ label: string; range: string; revenue: number; count: number }> = []
    for (let i = 0; i < 4; i++) {
      const start = new Date(todayUtcNoon.getTime())
      start.setUTCDate(start.getUTCDate() - i * 7 - 6)
      const end = new Date(todayUtcNoon.getTime())
      end.setUTCDate(end.getUTCDate() - i * 7)

      const startYmd = formatUTCDateYMD(start)
      const endYmd = formatUTCDateYMD(end)

      const apps = confirmedApps.filter(
        (app) =>
          typeof app.appointment_date === "string" &&
          app.appointment_date >= startYmd &&
          app.appointment_date <= endYmd
      )

      const label =
        i === 0 ? "Esta Semana" : `Hace ${i} ${i === 1 ? "semana" : "semanas"}`

      const startStr = new Intl.DateTimeFormat("es-ES", {
        day: "numeric",
        month: "short",
        timeZone: "UTC",
      }).format(start)
      const endStr = new Intl.DateTimeFormat("es-ES", {
        day: "numeric",
        month: "short",
        timeZone: "UTC",
      }).format(end)

      weeklyData.push({
        label,
        range: `${startStr} - ${endStr}`,
        revenue: apps.length * SESSION_PRICE_COP,
        count: apps.length,
      })
    }

    const monthlyData: Array<{ label: string; monthKey: string; revenue: number; count: number }> = []
    for (let i = 0; i < 12; i++) {
      const d = new Date(Date.UTC(todayYear, todayMonth - i, 1, 12, 0, 0))
      const y = d.getUTCFullYear()
      const m = d.getUTCMonth()
      const prefix = `${y}-${String(m + 1).padStart(2, "0")}`

      const apps = confirmedApps.filter(
        (app) => typeof app.appointment_date === "string" && app.appointment_date.startsWith(prefix)
      )

      const rawLabel = new Intl.DateTimeFormat("es-ES", {
        month: "long",
        year: "numeric",
        timeZone: "UTC",
      }).format(d)

      monthlyData.push({
        label: rawLabel.charAt(0).toUpperCase() + rawLabel.slice(1),
        monthKey: prefix,
        revenue: apps.length * SESSION_PRICE_COP,
        count: apps.length,
      })
    }

    const hasGoogleClientId = Boolean(process.env.GOOGLE_CLIENT_ID)
    const hasGoogleClientSecret = Boolean(process.env.GOOGLE_CLIENT_SECRET)
    const hasGoogleRefreshToken = Boolean(process.env.GOOGLE_REFRESH_TOKEN)

    return NextResponse.json(
      {
        ok: true,
        todayDate: todayStr,
        kpis: {
          todayCount: todayAppointments.length,
          conversionRate,
          totalActiveCount: activeApps.length,
          confirmedCount: confirmedApps.length,
          pendingCount: pendingApps.length,
          cancelledCount: cancelledApps.length,
          totalRecords: appointments.length,
        },
        chart7Days,
        demand: {
          topDay,
          topDayPct,
          lowestDay,
          lowestDayPct,
          peakHour,
          peakPeriod,
          amCount,
          pmCount,
          topReason,
          topReasonCount,
          topReasons,
        },
        revenue: {
          sessionPrice: SESSION_PRICE_COP,
          currentMonthRevenue: currentMonthApps.length * SESSION_PRICE_COP,
          currentMonthCount: currentMonthApps.length,
          currentMonthLabel,
          totalConfirmedRevenue: confirmedApps.length * SESSION_PRICE_COP,
          weeklyData,
          monthlyData,
        },
        connectivity: {
          supabaseConnected: true,
          googleCalendarConfigured:
            hasGoogleClientId && hasGoogleClientSecret && hasGoogleRefreshToken,
          hasGoogleClientId,
          hasGoogleClientSecret,
          hasGoogleRefreshToken,
          sourceUrl: "https://www.soulmar.org/admin",
          syncedAt: new Date().toISOString(),
        },
      },
      { status: 200, headers: { "Cache-Control": "no-store, private" } }
    )
  } catch (err) {
    console.error("[API_SUITE_ANALYTICS] Unexpected error:", err)
    return NextResponse.json(
      { error: "Error interno obteniendo analíticas.", code: "INTERNAL_ERROR" },
      { status: 500, headers: { "Cache-Control": "no-store, private" } }
    )
  }
}
