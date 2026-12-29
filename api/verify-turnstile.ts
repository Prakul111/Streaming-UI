import { createHmac, timingSafeEqual } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify"
const EXPECTED_ACTION = "site_access"
const SESSION_COOKIE_NAME = "cf_turnstile_verified"
const SESSION_TTL_SECONDS = 60 * 60 * 24 // 24 hours

interface VercelLikeRequest extends IncomingMessage {
  body?: unknown
}

interface SiteverifyResult {
  success?: boolean
  action?: string
  hostname?: string
  "error-codes"?: string[]
}

export interface TurnstileEnv {
  TURNSTILE_SECRET?: string
  TURNSTILE_HOSTNAMES?: string
  TURNSTILE_SESSION_SECRET?: string
  VERCEL?: string
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  res.statusCode = statusCode
  res.setHeader("Content-Type", "application/json; charset=utf-8")
  res.setHeader("Cache-Control", "no-store")
  res.end(JSON.stringify(payload))
}

function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {}
  if (!header) return cookies

  for (const part of header.split(";")) {
    const idx = part.indexOf("=")
    if (idx === -1) continue
    const key = part.slice(0, idx).trim()
    const val = part.slice(idx + 1).trim()
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val)
      } catch {
        cookies[key] = val
      }
    }
  }
  return cookies
}

function signSession(expiryUnix: number, signingKey: string): string {
  const payload = `${expiryUnix}`
  const sig = createHmac("sha256", signingKey).update(payload).digest("base64url")
  return `${payload}.${sig}`
}

function verifySession(cookieValue: string | undefined, signingKey: string): boolean {
  if (!cookieValue || !signingKey) return false
  const parts = cookieValue.split(".")
  if (parts.length !== 2) return false

  const [expiryStr, providedSig] = parts
  if (!/^\d+$/.test(expiryStr) || !providedSig) return false

  const expiryUnix = Number(expiryStr)
  if (!Number.isFinite(expiryUnix) || expiryUnix <= Math.floor(Date.now() / 1000)) {
    return false
  }

  const expectedSig = createHmac("sha256", signingKey).update(expiryStr).digest("base64url")
  const a = Buffer.from(providedSig, "utf-8")
  const b = Buffer.from(expectedSig, "utf-8")
  if (a.length !== b.length) return false

  return timingSafeEqual(a, b)
}

function isSecureRequest(req: IncomingMessage, env: TurnstileEnv): boolean {
  if (env.VERCEL === "1") return true
  const proto = req.headers["x-forwarded-proto"]
  if (typeof proto === "string" && proto.split(",")[0].trim().toLowerCase() === "https") {
    return true
  }
  return Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted)
}

async function readJsonBody(req: VercelLikeRequest): Promise<Record<string, unknown> | null> {
  if (req.body && typeof req.body === "object") {
    return req.body as Record<string, unknown>
  }

  if (typeof req.body === "string") {
    try {
      const parsed = JSON.parse(req.body)
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null
    } catch {
      return null
    }
  }

  const chunks: Buffer[] = []
  let totalBytes = 0
  const maxBytes = 16 * 1024 // 16 KB limit

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    totalBytes += buf.length
    if (totalBytes > maxBytes) {
      return null
    }
    chunks.push(buf)
  }

  if (chunks.length === 0) return null

  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf-8"))
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function getClientIp(req: IncomingMessage): string {
  const forwarded = req.headers["x-forwarded-for"]
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim()
  }
  const realIp = req.headers["x-real-ip"]
  if (typeof realIp === "string" && realIp.trim()) {
    return realIp.trim()
  }
  return req.socket?.remoteAddress || ""
}

export async function handleVerifyTurnstile(
  req: VercelLikeRequest,
  res: ServerResponse,
  env: TurnstileEnv = process.env
): Promise<void> {
  const turnstileSecret = (env.TURNSTILE_SECRET ?? "").trim()
  const signingKey = (env.TURNSTILE_SESSION_SECRET || turnstileSecret).trim()

  if (req.method === "GET") {
    if (!signingKey) {
      sendJson(res, 500, {
        verified: false,
        configured: false,
        error: "Server verification is not configured (missing TURNSTILE_SECRET).",
      })
      return
    }

    const cookies = parseCookies(req.headers.cookie)
    const verified = verifySession(cookies[SESSION_COOKIE_NAME], signingKey)
    sendJson(res, 200, { verified, configured: true })
    return
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST")
    sendJson(res, 405, { verified: false, error: "Method not allowed." })
    return
  }

  if (!turnstileSecret) {
    sendJson(res, 500, {
      verified: false,
      error: "Server verification is not configured (missing TURNSTILE_SECRET).",
    })
    return
  }

  const expectedHostnames = new Set(
    (env.TURNSTILE_HOSTNAMES ?? "")
      .split(",")
      .map((hostname) => hostname.trim().toLowerCase())
      .filter(Boolean)
  )

  if (expectedHostnames.size === 0) {
    sendJson(res, 500, {
      verified: false,
      error: "Server verification is not configured (missing TURNSTILE_HOSTNAMES).",
    })
    return
  }

  const body = await readJsonBody(req)
  if (!body) {
    sendJson(res, 400, { verified: false, error: "Invalid JSON request body." })
    return
  }

  const token = body["cf-turnstile-response"]
  if (typeof token !== "string" || token.length === 0 || token.length > 2048) {
    sendJson(res, 403, { verified: false, error: "Missing or invalid Turnstile token." })
    return
  }

  const clientIp = getClientIp(req)
  const formData = new URLSearchParams({
    secret: turnstileSecret,
    response: token,
  })
  if (clientIp) {
    formData.set("remoteip", clientIp)
  }

  let verifyResult: SiteverifyResult
  try {
    const verifyResponse = await fetch(SITEVERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(10_000),
      body: formData,
    })

    if (!verifyResponse.ok) {
      sendJson(res, 403, {
        verified: false,
        error: "Verification service rejected the request. Please try again.",
      })
      return
    }

    verifyResult = (await verifyResponse.json()) as SiteverifyResult
  } catch {
    sendJson(res, 403, {
      verified: false,
      error: "Unable to reach the verification service. Please try again.",
    })
    return
  }

  const verifiedHostname =
    typeof verifyResult.hostname === "string" ? verifyResult.hostname.toLowerCase() : ""

  if (
    !verifyResult.success ||
    verifyResult.action !== EXPECTED_ACTION ||
    !expectedHostnames.has(verifiedHostname)
  ) {
    sendJson(res, 403, {
      verified: false,
      error: "Verification failed or expired. Please try again.",
    })
    return
  }

  const expiryUnix = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS
  const cookieValue = signSession(expiryUnix, signingKey)
  const secureFlag = isSecureRequest(req, env) ? "; Secure" : ""

  res.setHeader(
    "Set-Cookie",
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(cookieValue)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}${secureFlag}`
  )

  sendJson(res, 200, { verified: true })
}

export default async function handler(req: VercelLikeRequest, res: ServerResponse): Promise<void> {
  await handleVerifyTurnstile(req, res, process.env)
}
