import type { QueryClient } from '@tanstack/react-query'
import type { WSMessage } from '@/@types/websocket'

// ── Cache en mémoire pour les valeurs env reçues via WS ──────
// Clé : zone, valeur : { temperature?, humidity?, updatedAt }
// Utilisé par Overview.tsx via getLatestEnvValues()
const envCache: Record<string, { temperature?: number; humidity?: number; updatedAt: string }> = {}

export function getLatestEnvValues(): Record<string, { temperature?: number; humidity?: number }> {
  return envCache
}

/**
 * Applies a WebSocket payload to the React Query cache: invalidates affected queries
 * so open views refetch fresh KPI / readings / alerts without a full reload.
 */
export function applyWSMessage(queryClient: QueryClient, message: WSMessage): void {
  if (message.type === 'kpi_update') {
    void queryClient.invalidateQueries({ queryKey: ['kpi', 'summary'] })
    void queryClient.invalidateQueries({ queryKey: ['readings'] })
    return
  }

  if (message.type === 'alert') {
    void queryClient.invalidateQueries({ queryKey: ['alerts'] })
    return
  }

  if (message.type === 'report_update') {
    void queryClient.invalidateQueries({ queryKey: ['reports'] })
    return
  }

  // ── Données environnementales (TEMPERATURE / HUMIDITY) ──────
  // Broadcast direct du backend — pas stockées en MongoDB.
  // On met à jour le cache local et on invalide les readings pour
  // que le composant Overview se re-render immédiatement.
  if (message.type === 'env_update') {
    const d = (message as unknown as { data: { zone: string; type: string; value: number } }).data
    if (!d?.zone || !d?.type) return
    const zone = d.zone
    if (!envCache[zone]) envCache[zone] = { updatedAt: new Date().toISOString() }
    if (d.type === 'TEMPERATURE') envCache[zone].temperature = d.value
    if (d.type === 'HUMIDITY')    envCache[zone].humidity    = d.value
    envCache[zone].updatedAt = new Date().toISOString()
    // Invalide readings pour déclencher un re-render de la barre env
    void queryClient.invalidateQueries({ queryKey: ['readings', 'latest'] })
  }
}
