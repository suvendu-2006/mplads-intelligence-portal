import { useStore } from '../store/useStore'

// Flag to ensure interceptor is only initialized once
let isInterceptorInitialized = false

interface CacheRecord {
  body: string
  status: number
  statusText: string
  headers: [string, string][]
  timestamp: number
}

// In-memory instant RAM cache for sub-millisecond responses (bounded to prevent leaks)
const MAX_MEMORY_CACHE_ENTRIES = 150
const memoryCache = new Map<string, CacheRecord>()

function setMemoryCache(key: string, record: CacheRecord) {
  if (memoryCache.size >= MAX_MEMORY_CACHE_ENTRIES) {
    const oldestKey = memoryCache.keys().next().value
    if (oldestKey) memoryCache.delete(oldestKey)
  }
  memoryCache.set(key, record)
}

// In-flight promise map to deduplicate identical concurrent GET requests safely
const inFlightRequests = new Map<string, Promise<CacheRecord | Response>>()
// Shared promise for token re-synchronization across concurrent 401/403 responses
let activeTokenSyncPromise: Promise<string | null> | null = null

const STALE_TTL_MS = 300000 // 5 minutes high-speed stale-while-revalidate window
const CACHE_VERSION = 'v6_20261223'
const SESSION_CACHE_PREFIX = `satark_swr_${CACHE_VERSION}_`

function isValidCacheRecord(obj: any): obj is CacheRecord {
  return (
    obj !== null &&
    typeof obj === 'object' &&
    typeof obj.body === 'string' &&
    typeof obj.status === 'number' &&
    typeof obj.statusText === 'string' &&
    Array.isArray(obj.headers) &&
    typeof obj.timestamp === 'number'
  )
}

/**
 * Clears the SWR API cache in RAM, sessionStorage, and synchronizes backend cache reset safely.
 */
export function clearApiCache(pattern?: string) {
  if (pattern) {
    for (const key of Array.from(memoryCache.keys())) {
      if (key.includes(pattern)) {
        memoryCache.delete(key)
      }
    }
    for (const key of Array.from(inFlightRequests.keys())) {
      if (key.includes(pattern)) {
        inFlightRequests.delete(key)
      }
    }
    const cleanStorage = (storage: Storage) => {
      try {
        const keysToRemove: string[] = []
        for (let i = 0; i < storage.length; i++) {
          const k = storage.key(i)
          if (k && (k.startsWith(SESSION_CACHE_PREFIX) || k.startsWith('satark_swr_') || k.startsWith('cached_')) && k.includes(pattern)) {
            keysToRemove.push(k)
          }
        }
        for (const k of keysToRemove) {
          storage.removeItem(k)
        }
      } catch {}
    }
    if (typeof window !== 'undefined') {
      if (window.sessionStorage) cleanStorage(sessionStorage)
      if (window.localStorage) cleanStorage(localStorage)
    }
  } else {
    memoryCache.clear()
    inFlightRequests.clear()
    const cleanAll = (storage: Storage) => {
      try {
        const keysToRemove: string[] = []
        for (let i = 0; i < storage.length; i++) {
          const k = storage.key(i)
          if (k && (k.startsWith('satark_') || k.startsWith('cached_'))) {
            keysToRemove.push(k)
          }
        }
        for (const k of keysToRemove) {
          storage.removeItem(k)
        }
      } catch {}
    }
    if (typeof window !== 'undefined') {
      if (window.sessionStorage) cleanAll(sessionStorage)
      if (window.localStorage) cleanAll(localStorage)
    }
  }
}

/**
 * Helper to execute a fresh network fetch and update the memory/session cache silently.
 */
async function fetchAndCache(
  input: RequestInfo | URL,
  init: RequestInit,
  cacheKey: string,
  originalFetch: typeof window.fetch
): Promise<CacheRecord | Response> {
  const response = await originalFetch(input, {
    ...init,
    cache: init.cache ?? 'no-cache',
  })
  if (response.ok) {
    try {
      const cloned = response.clone()
      const bodyText = await cloned.text()
      const headerEntries: [string, string][] = []
      cloned.headers.forEach((val, k) => headerEntries.push([k, val]))

      const record: CacheRecord = {
        body: bodyText,
        status: cloned.status,
        statusText: cloned.statusText,
        headers: headerEntries,
        timestamp: Date.now(),
      }

      setMemoryCache(cacheKey, record)

      try {
        sessionStorage.setItem(SESSION_CACHE_PREFIX + cacheKey, JSON.stringify(record))
        // Persist public GET payloads in localStorage so subsequent link clicks render in 0ms from disk
        if (cacheKey.startsWith('public:') || cacheKey.startsWith('user:')) {
          localStorage.setItem(SESSION_CACHE_PREFIX + cacheKey, JSON.stringify(record))
        }
      } catch {
        // Ignore quota limits
      }
      return record
    } catch (e) {
      if (import.meta.env.DEV) console.debug('[SATARK-CACHE] Failed to cache response:', e)
    }
  }
  return response
}

/**
 * Universal Fetch Interceptor
 * 1. Automatically injects authentication tokens and role context headers.
 * 2. Instant Stale-While-Revalidate (SWR) cache for <1ms page renders and tab switches.
 * 3. In-flight request deduplication to prevent redundant parallel network requests.
 * 4. Transparent auto-healing if the backend session expires or restarts.
 */
export function initApiSync() {
  if (typeof window === 'undefined' || isInterceptorInitialized) return
  isInterceptorInitialized = true

  // Startup cache hygiene: if cache version differs or old un-versioned cache exists, purge all stale caches immediately
  try {
    const currentVersion = sessionStorage.getItem('satark_cache_version')
    if (currentVersion !== CACHE_VERSION) {
      clearApiCache()
      sessionStorage.setItem('satark_cache_version', CACHE_VERSION)
    }
  } catch {}

  const originalFetch = window.fetch

  window.fetch = async function (input: RequestInfo | URL, init?: RequestInit) {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = (init?.method || 'GET').toUpperCase()

    // Only intercept local /api routes
    const isApiRoute = urlStr.startsWith('/api') || urlStr.includes(':8000/api') || urlStr.includes(':5173/api')

    if (isApiRoute) {
      const { user, setUser } = useStore.getState()
      const headers = new Headers(init?.headers)

      // Set default JSON Content-Type for write requests
      if (!headers.has('Content-Type') && !(init?.body instanceof FormData) && method !== 'GET') {
        headers.set('Content-Type', 'application/json')
      }

      // Inject full authorization & persona context
      if (user?.sessionToken) headers.set('X-Session-Token', user.sessionToken)
      if (user?.role) headers.set('X-Role', user.role)
      if (user?.state) headers.set('X-State', user.state)
      if (user?.district) headers.set('X-District', user.district)
      if (user?.mpId) headers.set('X-MP-ID', user.mpId)
      if (user?.mpName) headers.set('X-MP-Name', user.mpName)

      const modifiedInit: RequestInit = {
        ...init,
        headers,
      }

      // Mutations (POST, PUT, DELETE, PATCH): Invalidate cache and execute directly
      if (method !== 'GET') {
        clearApiCache()
        let response: Response
        try {
          response = await originalFetch(input, modifiedInit)
        } catch (err) {
          if (import.meta.env.DEV) console.debug('[SATARK-SYNC] Network error contacting API:', err)
          throw err
        }
        return response
      }

      // Skip caching for stream downloads or raw exports
      const isExportOrStream = urlStr.includes('/export') || urlStr.includes('.csv')
      if (isExportOrStream) {
        return originalFetch(input, modifiedInit)
      }

      // Generate cache key scoped to current user role and normalized URL
      const cacheKey = `${user?.role || 'public'}:${urlStr}`

      // Check In-Memory RAM Cache first (0.01ms access)
      let cachedRecord = memoryCache.get(cacheKey)

      // Fallback to SessionStorage or LocalStorage if not in RAM
      if (!cachedRecord && typeof window !== 'undefined') {
        try {
          const raw = (window.sessionStorage && sessionStorage.getItem(SESSION_CACHE_PREFIX + cacheKey)) ||
                      (window.localStorage && localStorage.getItem(SESSION_CACHE_PREFIX + cacheKey))
          if (raw) {
            const parsed = JSON.parse(raw)
            if (isValidCacheRecord(parsed)) {
              cachedRecord = parsed
              setMemoryCache(cacheKey, cachedRecord)
            } else {
              // Discard corrupted or incompatible record from previous deploys
              if (window.sessionStorage) sessionStorage.removeItem(SESSION_CACHE_PREFIX + cacheKey)
              if (window.localStorage) localStorage.removeItem(SESSION_CACHE_PREFIX + cacheKey)
            }
          }
        } catch {
          try {
            if (window.sessionStorage) sessionStorage.removeItem(SESSION_CACHE_PREFIX + cacheKey)
            if (window.localStorage) localStorage.removeItem(SESSION_CACHE_PREFIX + cacheKey)
          } catch {}
        }
      }

      // If cached entry exists:
      if (cachedRecord) {
        const isStale = Date.now() - cachedRecord.timestamp > STALE_TTL_MS

        // If stale, silently revalidate in the background
        if (isStale && !inFlightRequests.has(cacheKey)) {
          const revalPromise = fetchAndCache(input, modifiedInit, cacheKey, originalFetch).finally(() => {
            inFlightRequests.delete(cacheKey)
          })
          inFlightRequests.set(cacheKey, revalPromise)
        }

        // Return synthetic response immediately for instantaneous rendering!
        return new Response(cachedRecord.body, {
          status: cachedRecord.status,
          statusText: cachedRecord.statusText,
          headers: new Headers(cachedRecord.headers),
        })
      }

      // Deduplicate concurrent in-flight requests for identical cacheKey safely
      if (inFlightRequests.has(cacheKey)) {
        try {
          const inFlightRes = await inFlightRequests.get(cacheKey)!
          if (inFlightRes && 'body' in inFlightRes && typeof inFlightRes.body === 'string') {
            return new Response(inFlightRes.body, {
              status: inFlightRes.status,
              statusText: inFlightRes.statusText,
              headers: new Headers(inFlightRes.headers),
            })
          }
        } catch {
          // If in-flight failed, continue with new attempt
        }
      }

      // Setup defensive network timeout if none provided (prevents hanging indefinitely)
      let timeoutId: any = null
      let execInit = modifiedInit
      if (!modifiedInit.signal && typeof AbortController !== 'undefined') {
        const controller = new AbortController()
        timeoutId = setTimeout(() => controller.abort(new Error('Network request timed out')), 25000)
        execInit = { ...modifiedInit, signal: controller.signal }
      }

      // Not cached: execute network request with safe in-flight deduplication
      const fetchPromise = (async () => {
        try {
          return await fetchAndCache(input, execInit, cacheKey, originalFetch)
        } finally {
          if (timeoutId) clearTimeout(timeoutId)
          inFlightRequests.delete(cacheKey)
        }
      })()

      inFlightRequests.set(cacheKey, fetchPromise)

      let result: CacheRecord | Response
      try {
        result = await fetchPromise
      } catch (networkErr) {
        if (import.meta.env.DEV) console.debug('[SATARK-SYNC] Network error contacting API:', networkErr)
        throw networkErr
      }

      let response: Response = (result && 'body' in result && typeof result.body === 'string')
        ? new Response(result.body, {
            status: result.status,
            statusText: result.statusText,
            headers: new Headers(result.headers),
          })
        : (result as Response)

      // Transparent Session Auto-Healing with Mutex Deduplication
      // If the backend restarted or session expired (HTTP 403 / 401), re-sync with /api/switch-role and retry
      if ((response.status === 403 || response.status === 401) && user?.role && user.role !== 'viewer') {
        if (import.meta.env.DEV) console.debug(`[SATARK-SYNC] Session invalid or server restarted. Auto-reconnecting role '${user.role}'...`)
        try {
          if (!activeTokenSyncPromise) {
            activeTokenSyncPromise = (async () => {
              try {
                const syncRes = await originalFetch('/api/switch-role', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    role: user.role,
                    state: user.state,
                    district: user.district,
                    mp_id: user.mpId,
                    mp_name: user.mpName,
                  }),
                })

                if (syncRes.ok) {
                  const syncJson = await syncRes.json()
                  const newToken = syncJson?.data?.session_token
                  if (newToken) {
                    setUser({
                      ...user,
                      sessionToken: newToken,
                      permissions: syncJson.data.permissions || user.permissions,
                    })
                    return newToken
                  }
                }
                return null
              } catch (reconnectErr) {
                console.error('[SATARK-SYNC] Auto-reconnect failed:', reconnectErr)
                return null
              } finally {
                activeTokenSyncPromise = null
              }
            })()
          }

          const newToken = await activeTokenSyncPromise
          if (newToken) {
            headers.set('X-Session-Token', newToken)
            const retryRes = await fetchAndCache(input, { ...init, headers }, cacheKey, originalFetch)
            response = (retryRes && 'body' in retryRes && typeof retryRes.body === 'string')
              ? new Response(retryRes.body, {
                  status: retryRes.status,
                  statusText: retryRes.statusText,
                  headers: new Headers(retryRes.headers),
                })
              : (retryRes as Response)
            if (import.meta.env.DEV) console.debug('[SATARK-SYNC] Session seamlessly re-synchronized with backend.')
          }
        } catch (reconnectErr) {
          console.error('[SATARK-SYNC] Auto-reconnect failed:', reconnectErr)
        }
      }

      return response
    }

    return originalFetch(input, init)
  }

  if (import.meta.env.DEV) console.debug('[SATARK-SYNC] Universal API Interceptor Active: 100% synchronized with SWR High-Speed Caching.')
}

/**
 * Pre-warms core portal data gently during browser idle time so subsequent tab switches are instantaneous.
 */
export function warmupApiCache() {
  if (typeof window === 'undefined') return

  const runWarmup = () => {
    // Stagger secondary cache warmups well after initial front-page animations settle
    const endpoints = [
      '/api/states?sort=red_pct&order=desc',
      '/api/national/analytics',
      '/api/mps?page=1&page_size=50&sort=allocated&order=desc',
      '/api/districts?page=1&page_size=50&sort=total_works&order=desc',
    ]
    endpoints.forEach((url, idx) => {
      setTimeout(() => {
        if ('requestIdleCallback' in window) {
          (window as any).requestIdleCallback(() => fetch(url).catch(() => {}), { timeout: 3000 })
        } else {
          fetch(url).catch(() => {})
        }
      }, 1800 + idx * 450)
    })
  }

  if (document.readyState === 'complete') {
    setTimeout(runWarmup, 1200)
  } else {
    window.addEventListener('load', () => setTimeout(runWarmup, 1200), { once: true })
  }
}

/**
 * Standard typed JSON wrapper around fetch
 */
export async function apiFetch<T = any>(endpoint: string, options?: RequestInit): Promise<T> {
  const response = await fetch(endpoint, options)

  if (!response.ok) {
    const errorBody = await response.text()
    throw new Error(`HTTP ${response.status}: ${errorBody || response.statusText}`)
  }

  return response.json()
}

/**
 * Checks live backend connectivity and latency
 */
export async function pingBackend(): Promise<{ online: boolean; latencyMs: number }> {
  const t0 = performance.now()
  try {
    const res = await fetch('/api/national?v=20261223', { method: 'GET' })
    const latencyMs = Math.round(performance.now() - t0)
    return { online: res.ok, latencyMs }
  } catch {
    return { online: false, latencyMs: 0 }
  }
}
