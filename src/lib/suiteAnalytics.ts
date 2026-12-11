import { createAdminClient } from "@/lib/supabase/server"
import { normalizeTime } from "@/lib/utils"

const SESSION_PRICE_COP = 120000
const DEFAULT_SUITE_WEBHOOK_URL = "https://suite-soulmar.vercel.app/api/analytics/webhook"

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

function extractLegacyPatientName(rawReason?: string | null): string {
  const clean = typeof rawReason === "string" ? rawReason.trim() : ""
  if (clean.startsWith("[PACIENTE:")) {
    const match = clean.match(
      /^\[PACIENTE:\s*([\s\S]*?)\s*\|\s*TEL:\s*[\s\S]*?\s*\|\s*EMAIL:\s*[\s\S]*?\]/
    )
    if (match && match[1]) return match[1].trim()
  }
  return ""
}

function resolvePatientName(row: RawAppointmentRow): string {
  const joinedName = Array.isArray(row.patient)
    ? row.patient[0]?.name
    : row.patient?.name
  const raw = (row.patient_name || joinedName || extractLegacyPatientName(row.reason) || "").trim()
  return raw || "Paciente Soulmar"
}

interface RawAppointmentRow {
  appointment_date: string | null
  appointment_time: string | null
  status: string | null
  reason: string | null
  patient_name?: string | null
  patient?: { name?: string | null } | Array<{ name?: string | null }> | null
}

export async function computeSuiteAnalytics() {
  const supabase = await createAdminClient()

  // Minimización de datos: solo campos necesarios para el panel (nunca correo, teléfono ni enlaces)
  let rawRows: RawAppointmentRow[] | null = null
  const { data, error } = await supabase
    .from("appointments")
    .select("appointment_date, appointment_time, status, reason, patient_name, patient:patient_id(name)")

  if (error) {
    const { data: fallbackData, error: fallbackError } = await supabase
      .from("appointments")
      .select("appointment_date, appointment_time, status, reason, patient_name")
    if (fallbackError) {
      throw new Error(`Supabase query failed: ${fallbackError.message}`)
    }
    rawRows = (fallbackData || []) as RawAppointmentRow[]
  } else {
    rawRows = (data || []) as RawAppointmentRow[]
  }

  const appointments: RawAppointmentRow[] = Array.isArray(rawRows) ? rawRows : []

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

  // 2. Volumen de Citas (Últimos 7 días) con desglose por estado
  const chart7Days: Array<{
    date: string
    label: string
    count: number
    confirmed: number
    pending: number
  }> = []
  for (let i = 6; i >= 0; i--) {
    const d = new Date(todayUtcNoon.getTime())
    d.setUTCDate(d.getUTCDate() - i)
    const dStr = formatUTCDateYMD(d)
    const dayApps = appointments.filter((app) => app.appointment_date === dStr)
    const dayLabel = new Intl.DateTimeFormat("es-ES", {
      weekday: "short",
      timeZone: "UTC",
    })
      .format(d)
      .replace(/\.$/, "")
    chart7Days.push({
      date: dStr,
      label: dayLabel,
      count: dayApps.length,
      confirmed: dayApps.filter((a) => a.status === "confirmed").length,
      pending: dayApps.filter((a) => a.status === "pending").length,
    })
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
    if (
      typeof app.appointment_date === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(app.appointment_date)
    ) {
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
  const lowestDayPct =
    activeApps.length > 0 ? Math.round((minDayCount / activeApps.length) * 100) : 0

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
    .slice(0, 6)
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
    (app) =>
      typeof app.appointment_date === "string" &&
      app.appointment_date.startsWith(currentMonthPrefix)
  )
  const currentMonthLabelRaw = new Intl.DateTimeFormat("es-ES", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(todayYear, todayMonth, 1, 12, 0, 0)))
  const currentMonthLabel =
    currentMonthLabelRaw.charAt(0).toUpperCase() + currentMonthLabelRaw.slice(1)

  const weeklyData: Array<{
    label: string
    range: string
    revenue: number
    count: number
    totalCount: number
    pendingCount: number
  }> = []
  for (let i = 0; i < 4; i++) {
    const start = new Date(todayUtcNoon.getTime())
    start.setUTCDate(start.getUTCDate() - i * 7 - 6)
    const end = new Date(todayUtcNoon.getTime())
    end.setUTCDate(end.getUTCDate() - i * 7)

    const startYmd = formatUTCDateYMD(start)
    const endYmd = formatUTCDateYMD(end)

    const weekAppsAll = appointments.filter(
      (app) =>
        typeof app.appointment_date === "string" &&
        app.appointment_date >= startYmd &&
        app.appointment_date <= endYmd
    )
    const apps = weekAppsAll.filter((a) => a.status === "confirmed")
    const pend = weekAppsAll.filter((a) => a.status === "pending")

    const label =
      i === 0 ? "Esta semana" : `Hace ${i} ${i === 1 ? "semana" : "semanas"}`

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
      range: `${startStr} – ${endStr}`,
      revenue: apps.length * SESSION_PRICE_COP,
      count: apps.length,
      totalCount: weekAppsAll.length,
      pendingCount: pend.length,
    })
  }

  const monthlyData: Array<{
    label: string
    shortLabel: string
    monthKey: string
    revenue: number
    count: number
    totalCount: number
    pendingCount: number
  }> = []
  for (let i = 0; i < 12; i++) {
    const d = new Date(Date.UTC(todayYear, todayMonth - i, 1, 12, 0, 0))
    const y = d.getUTCFullYear()
    const m = d.getUTCMonth()
    const prefix = `${y}-${String(m + 1).padStart(2, "0")}`

    const monthAll = appointments.filter(
      (app) =>
        typeof app.appointment_date === "string" && app.appointment_date.startsWith(prefix)
    )
    const apps = monthAll.filter((a) => a.status === "confirmed")
    const pend = monthAll.filter((a) => a.status === "pending")

    const rawLabel = new Intl.DateTimeFormat("es-ES", {
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    }).format(d)

    const shortLabel = new Intl.DateTimeFormat("es-ES", {
      month: "short",
      timeZone: "UTC",
    })
      .format(d)
      .replace(/\.$/, "")

    monthlyData.push({
      label: rawLabel.charAt(0).toUpperCase() + rawLabel.slice(1),
      shortLabel: shortLabel.toUpperCase(),
      monthKey: prefix,
      revenue: apps.length * SESSION_PRICE_COP,
      count: apps.length,
      totalCount: monthAll.length,
      pendingCount: pend.length,
    })
  }

  // 5. Línea de tiempo de citas (solo fecha, hora, estado, motivo y nombre del paciente)
  const timelineItems = appointments
    .filter(
      (app) =>
        typeof app.appointment_date === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(app.appointment_date)
    )
    .map((app) => ({
      date: app.appointment_date as string,
      time: toDisplayTime(app.appointment_time),
      status: (app.status || "pending") as "pending" | "confirmed" | "cancelled" | "no_show",
      reason: getReasonCategory(app.reason),
      patientName: resolvePatientName(app),
    }))
    .sort((a, b) => {
      const dateCmp = b.date.localeCompare(a.date)
      return dateCmp !== 0 ? dateCmp : a.time.localeCompare(b.time)
    })

  const hasGoogleClientId = Boolean(process.env.GOOGLE_CLIENT_ID)
  const hasGoogleClientSecret = Boolean(process.env.GOOGLE_CLIENT_SECRET)
  const hasGoogleRefreshToken = Boolean(process.env.GOOGLE_REFRESH_TOKEN)

  return {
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
    timelineItems,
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
  }
}

/**
 * Push instantáneo servidor-a-servidor hacia Suite Soulmar tras cualquier
 * cambio de citas (POST/PATCH/DELETE) para actualización en milisegundos.
 */
export async function pushSuiteAnalyticsUpdate(): Promise<void> {
  const secret = process.env.SOULMAR_SUITE_ANALYTICS_SECRET?.trim()
  if (!secret || secret.length < 32) return

  const webhookUrl =
    process.env.SUITE_SOULMAR_ANALYTICS_WEBHOOK_URL?.trim() || DEFAULT_SUITE_WEBHOOK_URL

  try {
    const payload = await computeSuiteAnalytics()
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/json",
        "User-Agent": "Soulmar-Web-Push/1.0",
      },
      body: JSON.stringify(payload),
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    })
    if (!res.ok) {
      console.warn(`[SUITE_ANALYTICS_PUSH] Webhook responded HTTP ${res.status}`)
    }
  } catch (err) {
    console.warn(
      "[SUITE_ANALYTICS_PUSH] Push failed (non-blocking):",
      err instanceof Error ? err.message : err
    )
  }
}
