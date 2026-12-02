// Политика длительности прогона DSH.
//
// 0 (и отсутствие TIMEOUT_MS) означает «нет лимита длительности».
// Это не отключает heartbeat, сетевые таймауты коротких запросов и
// возможность ручной остановки: оператор по-прежнему может послать SIGTERM.
export const DEFAULT_TIMEOUT_MS = 0
export const DEFAULT_KILL_GRACE_MS = 10_000

export function parseTimeoutMs(raw, fallback = DEFAULT_TIMEOUT_MS) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`TIMEOUT_MS must be a finite number >= 0, got ${JSON.stringify(raw)}`)
  }
  return Math.floor(value)
}

/**
 * Сторож длительности. При timeoutMs=0 таймер не создаётся вообще.
 * По истечении срока сначала SIGTERM; SIGKILL — только через graceMs,
 * чтобы процесс успел записать финальное состояние.
 */
export function createTimeoutGuard({ timeoutMs, kill, graceMs = DEFAULT_KILL_GRACE_MS, timers = { set: setTimeout, clear: clearTimeout } }) {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('timeoutMs must be >= 0')
  if (timeoutMs === 0) {
    return { timedOut: false, disarm() {}, get active() { return false } }
  }
  let timedOut = false
  let killTimer = null
  const timer = timers.set(() => {
    timedOut = true
    kill('SIGTERM')
    killTimer = timers.set(() => kill('SIGKILL'), graceMs)
  }, timeoutMs)
  return {
    get timedOut() { return timedOut },
    get active() { return true },
    disarm() {
      timers.clear(timer)
      if (killTimer) timers.clear(killTimer)
    },
  }
}
