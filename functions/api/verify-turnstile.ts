const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify"
const EXPECTED_ACTION = "site_access"
const SESSION_COOKIE_NAME = "cf_turnstile_verified"
const SESSION_TTL_SECONDS = 60 * 60 * 24 // 24 hours

interface Env {
  TURNSTILE_SECRET?: string
  TURNSTILE_HOSTNAMES?: string
  TURNSTILE_SESSION_SECRET?: string
}

interface PagesContext {
  request: Request
  env: Env
}

interface SiteverifyResult {
  success?: boolean
  action?: string
  hostname?: string
  "error-codes"?: string[]
}

function jsonResponse(payload: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  })
}

function parseCookies(header: string | null): Record<string, string> {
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

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ""
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")
}

async function hmacSha256(message: string, secret: string): Promise<string> {
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  )
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(message))
  return bytesToBase64Url(new Uint8Array(signature))
}

function timingSafeEqualString(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

async function signSession(expiryUnix: number, signingKey: string): Promise<string> {
  const payload = `${expiryUnix}`
  const sig = await hmacSha256(payload, signingKey)
  return `${payload}.${sig}`
}

async function verifySession(cookieValue: string | undefined, signingKey: string): Promise<boolean> {
  if (!cookieValue || !signingKey) return false
  const parts = cookieValue.split(".")
  if (parts.length !== 2) return false

  const [expiryStr, providedSig] = parts
  if (!/^\d+$/.test(expiryStr) || !providedSig) return false

  const expiryUnix = Number(expiryStr)
  if (!Number.isFinite(expiryUnix) || expiryUnix <= Math.floor(Date.now() / 1000)) {
    return false
  }

  const expectedSig = await hmacSha256(expiryStr, signingKey)
  return timingSafeEqualString(providedSig, expectedSig)
}

export async function onRequestGet({ request, env }: PagesContext): Promise<Response> {
  const turnstileSecret = (env.TURNSTILE_SECRET ?? "").trim()
  const signingKey = (env.TURNSTILE_SESSION_SECRET || turnstileSecret).trim()

  if (!signingKey) {
    return jsonResponse(
      {
        verified: false,
        configured: false,
        error: "Server verification is not configured (missing TURNSTILE_SECRET).",
      },
      500
    )
  }

  const cookies = parseCookies(request.headers.get("Cookie"))
  const verified = await verifySession(cookies[SESSION_COOKIE_NAME], signingKey)
  return jsonResponse({ verified, configured: true }, 200)
}

export async function onRequestPost({ request, env }: PagesContext): Promise<Response> {
  const turnstileSecret = (env.TURNSTILE_SECRET ?? "").trim()
  const signingKey = (env.TURNSTILE_SESSION_SECRET || turnstileSecret).trim()

  if (!turnstileSecret) {
    return jsonResponse(
      {
        verified: false,
        error: "Server verification is not configured (missing TURNSTILE_SECRET).",
      },
      500
    )
  }

  const expectedHostnames = new Set(
    (env.TURNSTILE_HOSTNAMES ?? "")
      .split(",")
      .map((hostname) => hostname.trim().toLowerCase())
      .filter(Boolean)
  )

  if (expectedHostnames.size === 0) {
    return jsonResponse(
      {
        verified: false,
        error: "Server verification is not configured (missing TURNSTILE_HOSTNAMES).",
      },
      500
    )
  }

  let body: Record<string, unknown>
  try {
    const parsed = await request.json()
    if (!parsed || typeof parsed !== "object") {
      return jsonResponse({ verified: false, error: "Invalid JSON request body." }, 400)
    }
    body = parsed as Record<string, unknown>
  } catch {
    return jsonResponse({ verified: false, error: "Invalid JSON request body." }, 400)
  }

  const token = body["cf-turnstile-response"]
  if (typeof token !== "string" || token.length === 0 || token.length > 2048) {
    return jsonResponse({ verified: false, error: "Missing or invalid Turnstile token." }, 403)
  }

  const clientIp =
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
    ""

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
      body: formData,
    })

    if (!verifyResponse.ok) {
      return jsonResponse(
        {
          verified: false,
          error: "Verification service rejected the request. Please try again.",
        },
        403
      )
    }

    verifyResult = (await verifyResponse.json()) as SiteverifyResult
  } catch {
    return jsonResponse(
      {
        verified: false,
        error: "Unable to reach the verification service. Please try again.",
      },
      403
    )
  }

  const verifiedHostname =
    typeof verifyResult.hostname === "string" ? verifyResult.hostname.toLowerCase() : ""

  if (
    !verifyResult.success ||
    verifyResult.action !== EXPECTED_ACTION ||
    !expectedHostnames.has(verifiedHostname)
  ) {
    return jsonResponse(
      {
        verified: false,
        error: "Verification failed or expired. Please try again.",
      },
      403
    )
  }

  const expiryUnix = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS
  const cookieValue = await signSession(expiryUnix, signingKey)
  const isHttps = new URL(request.url).protocol === "https:"
  const secureFlag = isHttps ? "; Secure" : ""

  return jsonResponse(
    { verified: true },
    200,
    {
      "Set-Cookie": `${SESSION_COOKIE_NAME}=${encodeURIComponent(cookieValue)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}${secureFlag}`,
    }
  )
}
