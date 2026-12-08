import axios from 'axios'
import { getFirebaseToken } from '@/lib/store/authStore'
import { triggerUpgradeModal } from '@/lib/upgradeHandler'

// Use the hosted backend directly from the browser. The API allows the local
// frontend origin, and this avoids requiring the Next.js dev server to make
// outbound network requests just to proxy ordinary API calls.
const configuredApiUrl = process.env.NEXT_PUBLIC_API_URL || process.env.NEXT_PUBLIC_BACKEND_URL
const normalizedApiUrl = configuredApiUrl?.trim().replace(/\/+$/, '')
const API_BASE_URL = normalizedApiUrl
  ? /\/api$/i.test(normalizedApiUrl) ? normalizedApiUrl : `${normalizedApiUrl}/api`
  : 'https://studyhelp-zyqw.onrender.com/api'

export const apiClient = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    'Content-Type': 'application/json',
  },
  // 55 s matches the backend proxy's default ceiling (50 s) plus a small buffer,
  // ensuring the proxy always returns a clean JSON error before axios times out.
  timeout: 55000,
})

export type StudyPathFunnelEvent = 'first_path_popup_shown' | 'sample_path_clicked' | 'upload_started' | 'upload_completed' | 'upload_failed'

export const logStudyPathFunnelEvent = (event: StudyPathFunnelEvent, meta?: { errorCode?: string }) => {
  try {
    void apiClient.post('/study-path/funnel-event', { event, ...(meta ? { meta } : {}) }).catch(() => {})
  } catch {
    // Funnel logging must never interrupt the study flow.
  }
}

// Async request interceptor — fetches a fresh Firebase ID token each time
apiClient.interceptors.request.use(
  async (config) => {
    // 1. Wait for Firebase to be ready and get token
    const token = await getFirebaseToken()
    
    // 2. Attach token if available
    if (token) {
      config.headers.Authorization = `Bearer ${token}`
    } else {
      // If we're on a dashboard route, we expect a token.
      // If none found after waitForAuth (8s delay), then we are truly unauthenticated.
      const isPublicRoute = config.url?.includes('/public/') || config.url?.includes('/auth/')
      if (!isPublicRoute && typeof window !== 'undefined' && !window.location.pathname.includes('/auth/')) {
         console.warn(`[apiClient] No token for protected route: ${config.url}. Request may fail with 401.`)
      }
    }

    // For FormData, strip Content-Type so the runtime sets multipart/form-data with boundary.
    if (config.data instanceof FormData) {
      const h = config.headers
      if (h && typeof (h as { delete?: (k: string, rewrite?: boolean) => void }).delete === 'function') {
        ;(h as { delete: (k: string, rewrite?: boolean) => void }).delete('Content-Type', true)
      } else {
        delete (h as Record<string, unknown>)['Content-Type']
      }
    }

    const url = config.url || ''
    if (
      url.includes('/ai/') ||
      url.includes('/pdf-cbt/') ||
      url.includes('/teacher') ||
      url.includes('/teacher-tools') ||
      url.includes('/generate-topic-questions') ||
      url.includes('/challenge') ||
      url.includes('/community/upload-image')
    ) {
      config.timeout = 120000 // 2 minutes
    }
    return config
  },
  (error) => Promise.reject(error)
)

apiClient.interceptors.response.use(
  (response) => response,
  async (error) => {
    const originalRequest = error.config

    // ─── 1. Handle 502/503/504 and Network Timeouts (Cold starts / Intermittent) ───
    const isTimeout = (error.code === 'ECONNABORTED' || error.message?.toLowerCase().includes('timeout'))
    const isRetryableError = (
      (error.response && [502, 503, 504].includes(error.response.status)) ||
      (isTimeout && !originalRequest.url?.includes('/ai/')) // Don't auto-retry long AI calls twice
    )

    if (isRetryableError && (!originalRequest._retryCount || originalRequest._retryCount < 2)) {
      originalRequest._retryCount = (originalRequest._retryCount || 0) + 1
      const delayMs = originalRequest._retryCount * 2500
      console.warn(`[apiClient] Retryable error (${error.response?.status || 'TIMEOUT'}). Attempt ${originalRequest._retryCount}/2. Retrying in ${delayMs}ms...`)
      await new Promise((resolve) => setTimeout(resolve, delayMs))
      return apiClient(originalRequest)
    }

    // ─── 2. Handle 401 (Unauthorized / Expired Token) ────────────────────────
    if (error.response?.status === 401 && !originalRequest._retry) {
      originalRequest._retry = true

      console.warn('[apiClient] 401 detected. Attempting token refresh and retry...')

      try {
        const { auth } = await import('@/lib/firebase')
        const user = auth.currentUser
        
        if (!user) {
          console.error('[apiClient] 401: No currentUser found during refresh attempt')
          throw new Error('No user for refresh')
        }

        // Force refresh the token (ignore cache)
        const newToken = await user.getIdToken(true)
        
        if (newToken) {
          originalRequest.headers.Authorization = `Bearer ${newToken}`
          apiClient.defaults.headers.common.Authorization = `Bearer ${newToken}`
          
          return apiClient(originalRequest)
        } else {
          console.error('[apiClient] 401 refresh: getIdToken returned null')
        }
      } catch (refreshErr) {
        console.error('[apiClient] 401 refresh failed:', refreshErr)
      }

      // If we failed to get a new token, redirect to login
      if (typeof window !== 'undefined' && !window.location.pathname.includes('/auth/')) {
        // Double check: if Firebase thinks we are logged out, redirect.
        // If Firebase still says we are logged in, maybe it's a server-side config issue.
        try {
          const { auth } = await import('@/lib/firebase')
          if (!auth.currentUser) {
            console.error('[apiClient] No session found. Redirecting to login.')
            window.location.href = '/auth/login'
          }
        } catch {
          window.location.href = '/auth/login'
        }
      }
    }

    // Auto-show upgrade modal on 403 paywall responses
    if (error.response?.status === 403) {
      const data = error.response?.data
      if (data?.showUpgrade || data?.upgradeRequired || data?.code || data?.error === 'PAYWALL_TRIGGERED') {
        triggerUpgradeModal(data?.code || data?.error || 'default')
        return Promise.reject(error)
      }
    }

    if (error.response?.data?.message) {
      error.message = error.response.data.message
    }

    if (process.env.NODE_ENV === 'development') {
      console.error('API Error:', {
        // HTTP-level details (undefined when no response was received)
        status: error.response?.status,
        data: error.response?.data,
        // Network/axios-level details (always present)
        message: error.message,
        code: error.code,          // e.g. 'ECONNABORTED' for timeout, 'ERR_NETWORK' for CORS/offline
        url: error.config?.url,
        method: error.config?.method?.toUpperCase(),
      })
    }

    return Promise.reject(error)
  }
)
