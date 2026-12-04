import { fetchJson } from '../utils/fetchJson'

const TEAM = 'STL'

// "now" resolves to the current season, so this doesn't need updating each fall.
const SCHEDULE_URL = `https://api-web.nhle.com/v1/club-schedule-season/${TEAM}/now`

export interface NHLGameIds {
  nhlLastId: number | null
  nhlLiveId: number | null
  nhlNextId: number | null
}

export const fetchNHLGamePks = async (): Promise<NHLGameIds> => {
  const data = await fetchJson(SCHEDULE_URL)

  // Copy before sorting so the response array isn't mutated.
  // startTimeUTC is exact; gameDate has no time and can tie.
  const games: any[] = [...(data.games ?? [])].sort(
    (a: any, b: any) =>
      new Date(a.startTimeUTC).getTime() - new Date(b.startTimeUTC).getTime()
  )

  let nhlLastId: number | null = null
  let nhlLiveId: number | null = null
  let nhlNextId: number | null = null

  for (const game of games) {
    switch (game.gameState) {
      // Finished. Games are oldest -> newest, so the last assignment wins.
      case 'FINAL':
      case 'OFF':
      case 'OVER':
        nhlLastId = game.id
        break

      // In progress. CRIT is a close game late in the 3rd or in OT.
      case 'LIVE':
      case 'CRIT':
        nhlLiveId = game.id
        break

      // Scheduled or in warmups. Take only the first one, and skip
      // postponed/cancelled games (gameScheduleState is "PPD", etc.).
      case 'FUT':
      case 'PRE':
        if (!nhlNextId && game.gameScheduleState === 'OK') {
          nhlNextId = game.id
        }
        break
    }
  }

  return { nhlLastId, nhlLiveId, nhlNextId }
}
