import { useEffect, useRef, useState, useCallback, type ReactNode } from "react"
import { ShieldCheck, AlertCircle, RefreshCw } from "lucide-react"
import { useTheme } from "@/components/theme-provider"
import popcornLogo from "@/assets/popcorn-svgrepo-com.svg"

interface TurnstileRenderOptions {
  sitekey: string
  action?: string
  theme?: "light" | "dark" | "auto"
  size?: "normal" | "compact" | "flexible"
  callback?: (token: string) => void
  "expired-callback"?: () => void
  "error-callback"?: (errorCode?: string) => void
  "timeout-callback"?: () => void
}

interface TurnstileAPI {
  render: (container: HTMLElement | string, options: TurnstileRenderOptions) => string
  reset: (widgetId?: string) => void
  remove: (widgetId?: string) => void
}

declare global {
  interface Window {
    turnstile?: TurnstileAPI
  }
}

const TURNSTILE_SCRIPT_ID = "cf-turnstile-api-script"
const TURNSTILE_SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
const TURNSTILE_ACTION = "site_access"

let scriptLoadPromise: Promise<TurnstileAPI> | null = null

function loadTurnstileScript(): Promise<TurnstileAPI> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("Turnstile can only run in the browser"))
  }

  if (window.turnstile) {
    return Promise.resolve(window.turnstile)
  }

  if (scriptLoadPromise) {
    return scriptLoadPromise
  }

  scriptLoadPromise = new Promise<TurnstileAPI>((resolve, reject) => {
    const existing = document.getElementById(TURNSTILE_SCRIPT_ID) as HTMLScriptElement | null

    const waitForGlobal = () => {
      if (window.turnstile) {
        resolve(window.turnstile)
      } else {
        scriptLoadPromise = null
        reject(new Error("Cloudflare Turnstile script loaded without exposing window.turnstile"))
      }
    }

    if (existing) {
      existing.addEventListener("load", waitForGlobal, { once: true })
      existing.addEventListener(
        "error",
        () => {
          scriptLoadPromise = null
          reject(new Error("Failed to load Cloudflare Turnstile script"))
        },
        { once: true }
      )
      return
    }

    const script = document.createElement("script")
    script.id = TURNSTILE_SCRIPT_ID
    script.src = TURNSTILE_SCRIPT_SRC
    script.async = true
    script.defer = true
    script.addEventListener("load", waitForGlobal, { once: true })
    script.addEventListener(
      "error",
      () => {
        scriptLoadPromise = null
        script.remove()
        reject(new Error("Failed to load Cloudflare Turnstile script"))
      },
      { once: true }
    )
    document.head.appendChild(script)
  })

  return scriptLoadPromise
}

interface TurnstileGateProps {
  children: ReactNode
}

type GateStatus = "checking" | "required" | "verifying" | "verified"

export default function TurnstileGate({ children }: TurnstileGateProps) {
  const { theme } = useTheme()
  const siteKey = (import.meta.env.VITE_TURNSTILE_SITE_KEY || "").trim()

  const [status, setStatus] = useState<GateStatus>("checking")
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [widgetReady, setWidgetReady] = useState(false)
  const [resetKey, setResetKey] = useState(0)

  const containerRef = useRef<HTMLDivElement | null>(null)
  const widgetIdRef = useRef<string | null>(null)
  const prevResetKeyRef = useRef<number>(0)

  const resolvedTheme: "light" | "dark" | "auto" =
    theme === "dark" ? "dark" : theme === "light" ? "light" : "auto"

  // Check if visitor already holds a valid verified session cookie
  useEffect(() => {
    let cancelled = false

    fetch("/api/verify-turnstile", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
    })
      .then(async (res) => {
        if (cancelled) return
        if (!res.ok) {
          let errText = `Verification endpoint returned HTTP ${res.status}.`
          const contentType = res.headers.get("content-type") || ""
          if (contentType.includes("application/json")) {
            try {
              const payload = (await res.json()) as { error?: string }
              if (payload.error) errText = payload.error
            } catch {
              // ignore JSON parse error
            }
          }
          setErrorMessage(errText)
          setStatus("required")
          return
        }
        const contentType = res.headers.get("content-type") || ""
        if (!contentType.includes("application/json")) {
          setErrorMessage(
            "Verification endpoint /api/verify-turnstile is not deployed (returned non-JSON response)."
          )
          setStatus("required")
          return
        }
        const payload = (await res.json()) as { verified?: boolean }
        setStatus(payload.verified ? "verified" : "required")
      })
      .catch(() => {
        if (!cancelled) {
          setStatus("required")
        }
      })

    return () => {
      cancelled = true
    }
  }, [])

  const submitToken = useCallback(async (token: string) => {
    setStatus("verifying")
    setErrorMessage(null)

    try {
      const response = await fetch("/api/verify-turnstile", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ "cf-turnstile-response": token }),
      })

      let payload: { verified?: boolean; error?: string } = {}
      let isJson = false
      const contentType = response.headers.get("content-type") || ""
      if (contentType.includes("application/json")) {
        try {
          payload = (await response.json()) as { verified?: boolean; error?: string }
          isJson = true
        } catch {
          // ignore JSON parse error
        }
      }

      if (response.ok && isJson && payload.verified) {
        setStatus("verified")
        return
      }

      if (!isJson) {
        setErrorMessage(
          `Verification endpoint /api/verify-turnstile returned HTTP ${response.status} (expected JSON). Make sure the server function is deployed.`
        )
        setStatus("required")
        return
      }

      setErrorMessage(payload.error || `Verification failed (HTTP ${response.status}). Please retry.`)
      setStatus("required")
      // Do not auto-reset on server config errors (5xx) to prevent infinite challenge loops
      if (response.status >= 400 && response.status < 500) {
        setResetKey((k) => k + 1)
      }
    } catch {
      setErrorMessage("Unable to contact verification server. Please retry.")
      setStatus("required")
      setResetKey((k) => k + 1)
    }
  }, [])

  const submitTokenRef = useRef(submitToken)
  useEffect(() => {
    submitTokenRef.current = submitToken
  }, [submitToken])

  const shouldShowWidget = status === "required" || status === "verifying"

  // Render explicit Turnstile widget when verification is required
  useEffect(() => {
    if (!shouldShowWidget || !siteKey) return

    let cancelled = false

    loadTurnstileScript()
      .then((turnstile) => {
        if (cancelled || !containerRef.current) return

        if (widgetIdRef.current) {
          try {
            turnstile.remove(widgetIdRef.current)
          } catch {
            // ignore cleanup errors
          }
          widgetIdRef.current = null
        }

        const id = turnstile.render(containerRef.current, {
          sitekey: siteKey,
          action: TURNSTILE_ACTION,
          theme: resolvedTheme,
          size: "flexible",
          callback: (token: string) => {
            if (!cancelled) {
              void submitTokenRef.current(token)
            }
          },
          "expired-callback": () => {
            if (!cancelled) {
              setErrorMessage("Verification expired. Please complete the check again.")
            }
          },
          "timeout-callback": () => {
            if (!cancelled) {
              setErrorMessage("Verification timed out. Please retry.")
            }
          },
          "error-callback": () => {
            if (!cancelled) {
              setErrorMessage("Verification widget encountered an error. Please retry.")
            }
          },
        })

        widgetIdRef.current = id
        setWidgetReady(true)
      })
      .catch(() => {
        if (!cancelled) {
          setErrorMessage("Unable to load bot verification. Check your connection or ad blocker.")
          setWidgetReady(false)
        }
      })

    return () => {
      cancelled = true
      if (widgetIdRef.current && window.turnstile) {
        try {
          window.turnstile.remove(widgetIdRef.current)
        } catch {
          // ignore cleanup errors
        }
        widgetIdRef.current = null
      }
      setWidgetReady(false)
    }
  }, [shouldShowWidget, siteKey, resolvedTheme])

  // Reset single-use token whenever resetKey increments
  useEffect(() => {
    if (resetKey !== prevResetKeyRef.current) {
      prevResetKeyRef.current = resetKey
      if (widgetIdRef.current && window.turnstile) {
        try {
          window.turnstile.reset(widgetIdRef.current)
        } catch {
          // ignore reset errors
        }
      }
    }
  }, [resetKey])

  const handleManualRetry = () => {
    setErrorMessage(null)
    if (widgetIdRef.current && window.turnstile) {
      try {
        window.turnstile.reset(widgetIdRef.current)
      } catch {
        setResetKey((k) => k + 1)
      }
    } else {
      setResetKey((k) => k + 1)
    }
  }

  if (status === "verified") {
    return <>{children}</>
  }

  const visibleError = !siteKey
    ? "Turnstile site key is not configured (VITE_TURNSTILE_SITE_KEY)."
    : errorMessage

  return (
    <div className="min-h-screen w-full bg-background text-foreground flex flex-col items-center justify-center p-4 sm:p-6">
      <div className="w-full max-w-md rounded-3xl border border-border bg-card text-card-foreground shadow-2xl p-6 sm:p-8 space-y-6">
        {/* Brand Header */}
        <div className="flex flex-col items-center text-center space-y-3">
          <div className="flex size-12 items-center justify-center rounded-2xl bg-muted border border-border shadow-sm">
            <img src={popcornLogo} alt="Streaming UI" className="h-7 w-auto" />
          </div>
          <div className="space-y-1">
            <h1 className="text-xl font-bold tracking-tight text-foreground">
              Streaming <span className="text-muted-foreground font-medium">UI</span>
            </h1>
            <p className="text-xs sm:text-sm text-muted-foreground">
              Quick security check before you start watching
            </p>
          </div>
        </div>

        {/* Verification Box */}
        <div className="rounded-2xl border border-border bg-muted/30 p-4 space-y-3">
          <div className="flex items-center justify-between text-xs font-semibold text-foreground">
            <span className="flex items-center gap-1.5">
              <ShieldCheck className="size-4 text-primary" />
              <span>Verify you are human</span>
            </span>
            {(status === "checking" || status === "verifying") && (
              <span className="flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                <RefreshCw className="size-3 animate-spin" />
                <span>{status === "checking" ? "Checking session..." : "Verifying..."}</span>
              </span>
            )}
          </div>

          {status === "checking" ? (
            <div className="h-[65px] w-full rounded-xl bg-muted/60 animate-pulse" />
          ) : (
            <div ref={containerRef} className="min-h-[65px] w-full flex items-center justify-center" />
          )}

          {visibleError && (
            <div className="flex items-start justify-between gap-2 rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-[11px] text-red-700 dark:text-red-300">
              <span className="flex items-start gap-1.5">
                <AlertCircle className="size-3.5 shrink-0 mt-0.5" />
                <span>{visibleError}</span>
              </span>
              {siteKey && widgetReady && (
                <button
                  type="button"
                  onClick={handleManualRetry}
                  className="shrink-0 font-semibold underline hover:opacity-80 cursor-pointer"
                >
                  Retry
                </button>
              )}
            </div>
          )}
        </div>

        <p className="text-center text-[11px] text-muted-foreground">
          Protected by Cloudflare Turnstile
        </p>
      </div>
    </div>
  )
}
