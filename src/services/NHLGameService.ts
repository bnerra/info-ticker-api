import { fetchNHLGamePks } from '../constants/fetchNHLGames'
import { nhlEndpoints } from '../constants/nhlEndpoints'
import { fetchJson } from '../utils/fetchJson'

enum NHLViewStatus {
  In_Progress = 'inProgress',
  Upcoming = 'upcoming',
  Concluded = 'concluded'
}

// ---------------------------------------------------------------------------
// Types (the data contract the UI consumes)
// ---------------------------------------------------------------------------

export interface NHLTeamRecord {
  wins: number
  losses: number
  otLosses: number
}

export interface NHLTeam {
  teamId: number
  name: string
  city: string
  abbreviation: string
  score: number | null // null before the game starts
  sog: number | null   // null before the game starts
  record: NHLTeamRecord | null
}

export interface NHLGame {
  gameId: number
  gameDate: string
  startTime: string // UTC ISO string
  gameState: string // FUT | PRE | LIVE | CRIT | FINAL | OFF
  periodDescriptor: any
  clock: NHLClock | null            // null for upcoming games
  gameOutcome: NHLGameOutcome | null // only set once a game is final
  away: NHLTeam
  home: NHLTeam
}

export interface NHLClock {
  timeRemaining: string // "15:17"
  secondsRemaining: number
  running: boolean
  inIntermission: boolean
}

export interface NHLGameOutcome {
  lastPeriodType: string // REG | OT | SO
}

export interface DisplayLine {
  name: string
  summary: string
}

export interface SkaterLeader {
  name: string
  goals: number
  assists: number
  points: number
  sog: number
  toi: string
  headline: string
  summary: string
}

export interface GoalieLine {
  name: string
  goalsAgainst: number
  shotsAgainst: number
  saves: number
  savePctg: string
  toi: string
  summary: string
}

export interface TeamSplit<T> {
  away: T
  home: T
}

export interface ShootoutSummary {
  home: number
  away: number
  rounds: number
}

export interface PeriodByPeriod {
  type: string
  shootoutSummary?: ShootoutSummary
  home: { name: string; score: number[] }
  away: { name: string; score: number[] }
  labels: string[]
}

export interface GoalEvent {
  eventId: number
  teamAbbrev: string
  isHome: boolean
  scorer: string
  goalsToDate: number | null
  assists: { name: string; assistsToDate: number | null }[]
  periodLabel: string
  timeInPeriod: string | null // null for the shootout winner
  strength: string            // ev | pp | sh
  goalModifier: string
  shotType: string | null
  awayScore: number
  homeScore: number
  isShootoutWinner: boolean
}

export interface DivisionTeam {
  rank: number
  abbreviation: string
  points: number
  gamesPlayed: number
  wildcardSpot: number | null
}

export interface PowerPlay {
  teamAbbrev: string
  strength: string
  timeRemaining: string
  secondsRemaining: number
}

export interface NHLGamesCache {
  viewStatus: NHLViewStatus
  nhlCurrentGame: NHLGame | null
  nhlLastGame: NHLGame | null
  nhlNextGame: NHLGame | null
  forwardLeaders: TeamSplit<SkaterLeader[]> | null
  defenseLeaders: TeamSplit<SkaterLeader[]> | null
  goalieSummary: TeamSplit<GoalieLine[]> | null
  periodByPeriod: PeriodByPeriod | null
  hotSkaters: TeamSplit<DisplayLine[]> | null
  goalieMatchup: TeamSplit<DisplayLine[]> | null
  scoringSummary: TeamSplit<DisplayLine[]>[] | null
  liveGoals: GoalEvent[] | null
  centralStandings: DivisionTeam[] | null
  powerPlay: PowerPlay | null
}

// ---------------------------------------------------------------------------
// Pure helpers (no class state, easy to test on their own)
// ---------------------------------------------------------------------------

// Standings only change when games end, so don't re-download them every poll.
const STANDINGS_TTL_MS = 10 * 60 * 1000 // 10 minutes
const CATEGORY_LABELS: Record<string, string> = {
  points: 'PTS',
  goals: 'G',
  assists: 'A'
}
const GOALS_PER_PAGE = 3
const PERIOD_LABELS = ['1ST', '2ND', '3RD']
const DIVISION = 'C'

// chunk([a, b, c, d, e], 3) -> [[a, b, c], [d, e]]
function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size))
  }

  return chunks
}

// { number: 2, periodType: 'REG' } -> "2ND"
// { number: 4, periodType: 'OT' }  -> "OT"
// { number: 5, periodType: 'OT' }  -> "2OT" (playoffs)
// { number: 5, periodType: 'SO' }  -> "SO"
function formatPeriod (periodDescriptor: any): string {
  if (!periodDescriptor?.number) return ''

  const { number, periodType } = periodDescriptor

  if (periodType === 'SO') return 'SO'

  if (periodType === 'OT') {
    const overtimeNumber = number - 3
    return overtimeNumber > 1 ? `${overtimeNumber}OT` : 'OT'
  }

  return PERIOD_LABELS[number - 1] ?? `${number}TH`
}

function formatGoalLine(goal: any, periodLabel: string): DisplayLine {
  const tags: string[] = []

  if (goal.strength === 'pp') tags.push('PP')
  if (goal.strength === 'sh') tags.push('SH')
  if (goal.goalModifier?.includes('empty-net')) tags.push('EN')

  const total = goal.goalsToDate != null ? ` (${goal.goalsToDate})` : ''
  const time = periodLabel === 'SO' ? null : goal.timeInPeriod

  return {
    name: `${goal.name.default}${total}`,
    summary: [periodLabel, time, ...tags].filter(Boolean).join(' ')
  }
}

// "58:42" -> 3522
function toiToSeconds(toi?: string): number {
  if (!toi) return 0

  const [minutes, seconds] = toi.split(':').map(Number)

  return (minutes || 0) * 60 + (seconds || 0)
}

function formatSkaterHeadline(player: Omit<SkaterLeader, 'summary' | 'headline'>): string {
  return `${player.points} PTS`
}

function formatSkaterSummary(player: Omit<SkaterLeader, 'summary' | 'headline'>): string {
  return `${player.goals}G ${player.assists}A ${player.sog} SOG`
}

function formatGoalieSummary(player: Omit<GoalieLine, 'summary'>): string {
  return `${player.saves}/${player.shotsAgainst} ${player.goalsAgainst}GA ${player.savePctg}(SV%)`
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class NHLGameService {
  private nhlGameCache: NHLGamesCache = {
    viewStatus: NHLViewStatus.Concluded,
    nhlCurrentGame: null,
    nhlLastGame: null,
    nhlNextGame: null,
    forwardLeaders: null,
    defenseLeaders: null,
    goalieSummary: null,
    periodByPeriod: null,
    hotSkaters: null,
    goalieMatchup: null,
    scoringSummary: null,
    liveGoals: null,
    centralStandings: null,
    powerPlay: null
  }

  private standingsCache: { data: any[]; fetchedAt: number } | null = null

  async getStandings(): Promise<any[]> {
    const now = Date.now()

    if (this.standingsCache && now - this.standingsCache.fetchedAt < STANDINGS_TTL_MS) {
      return this.standingsCache.data
    }

    const response = await fetchJson(nhlEndpoints.standings())

    this.standingsCache = { data: response.standings ?? [], fetchedAt: now }

    return this.standingsCache.data
  }

  findTeamRecord(standings: any[], abbrev: string): NHLTeamRecord | null {
    const teamData = standings.find((team: any) => team.teamAbbrev?.default === abbrev)

    if (!teamData) return null

    return {
      wins: teamData.wins,
      losses: teamData.losses,
      otLosses: teamData.otLosses
    }
  }

  mapTeam(team: any, standings: any[]): NHLTeam {
    return {
      teamId: team.id,
      name: team.commonName.default,
      city: team.placeName.default,
      abbreviation: team.abbrev,
      score: team.score ?? null,
      sog: team.sog ?? null,
      record: this.findTeamRecord(standings, team.abbrev)
    }
  }

  // Works with boxscore OR landing data, for any game state. Both have the
  // same top-level game and team fields; only gameState (and missing scores
  // before puck drop) differ.
  buildGame(gameData: any, standings: any[]): NHLGame {
    return {
      gameId: gameData.id,
      gameDate: gameData.gameDate,
      startTime: gameData.startTimeUTC,
      gameState: gameData.gameState,
      periodDescriptor: { ...gameData.periodDescriptor },
      clock: gameData.clock ?? null,
      gameOutcome: gameData.gameOutcome ?? null,
      away: this.mapTeam(gameData.awayTeam, standings),
      home: this.mapTeam(gameData.homeTeam, standings)
    }
  }

  // Forwards and defense share one ranking. blockedShots is the last
  // tiebreaker, which effectively only ever matters for defensemen.
  getSkaterLeaders(skaters: any[] = []): SkaterLeader[] {
    return [...skaters]
      .sort((a: any, b: any) => (
        (b.points ?? 0) - (a.points ?? 0) ||
        (b.goals ?? 0) - (a.goals ?? 0) ||
        (b.assists ?? 0) - (a.assists ?? 0) ||
        (b.sog ?? 0) - (a.sog ?? 0) ||
        (b.blockedShots ?? 0) - (a.blockedShots ?? 0)
      ))
      .slice(0, 3)
      .map((player: any) => {
        const leader = {
          name: player.name.default,
          goals: player.goals ?? 0,
          assists: player.assists ?? 0,
          points: player.points ?? 0,
          sog: player.sog ?? 0,
          toi: player.toi ?? '00:00'
        }

        return { ...leader, headline: formatSkaterHeadline(leader), summary: formatSkaterSummary(leader) }
      })
  }

  getHotSkaters(matchup: any): TeamSplit<DisplayLine[]> | null {
    const leaders: any[] = matchup?.skaterComparison?.leaders ?? []

    if (!leaders.length) return null

    const toLine = (player: any, category: string): DisplayLine => ({
      name: player.name.default,
      summary: `${player.value} ${CATEGORY_LABELS[category] ?? category} (L5)`
    })

    return {
      away: leaders.map((leader: any) => toLine(leader.awayLeader, leader.category)),
      home: leaders.map((leader: any) => toLine(leader.homeLeader, leader.category))
    }
  }

  getGoalieMatchup(matchup: any): TeamSplit<DisplayLine[]> | null {
    const comparison = matchup?.goalieComparison

    if (!comparison) return null

    const toLine = (player: any): DisplayLine => ({
      name: player.name.default,
      summary: `${player.record} ${player.gaa.toFixed(2)} GAA ${player.savePctg.toFixed(3).replace(/^0/, '')} SV%`
    })

    return {
      away: (comparison.awayTeam?.leaders ?? []).map(toLine),
      home: (comparison.homeTeam?.leaders ?? []).map(toLine)
    }
  }

  getGoalieSummary(goalies: any[] = []): GoalieLine[] {
    return [...goalies]
      .filter((player: any) => toiToSeconds(player.toi) > 0)
      .sort((a: any, b: any) => (
        (a.goalsAgainst ?? 0) - (b.goalsAgainst ?? 0) ||
        (b.savePctg ?? 0) - (a.savePctg ?? 0) ||
        (b.shotsAgainst ?? 0) - (a.shotsAgainst ?? 0) ||
        toiToSeconds(b.toi) - toiToSeconds(a.toi)
      ))
      .map((player: any) => {
        const line = {
          name: player.name.default,
          goalsAgainst: player.goalsAgainst ?? 0,
          shotsAgainst: player.shotsAgainst ?? 0,
          saves: player.saves ?? 0,
          savePctg: typeof player.savePctg === 'number' ? player.savePctg.toFixed(3) : '0.000',
          toi: player.toi ?? '00:00'
        }

        return { ...line, summary: formatGoalieSummary(line) }
      })
  }

  getPeriodScoringSummary(summary: any, awayName: string, homeName: string): PeriodByPeriod | null {
    const scoring: any[] = summary?.scoring ?? []
    const lastPeriod = scoring.at(-1)

    if (!lastPeriod) return null

    const homeScore: number[] = []
    const awayScore: number[] = []
    const labels: string[] = []

    for (const period of scoring) {
      let homeGoals = 0
      let awayGoals = 0

      labels.push(
        period.periodDescriptor.periodType === 'REG'
          ? String(period.periodDescriptor.number)
          : formatPeriod(period.periodDescriptor)
      )

      for (const goal of period.goals ?? []) {
        if (goal.isHome) {
          homeGoals++
        } else {
          awayGoals++
        }
      }

      homeScore.push(homeGoals)
      awayScore.push(awayGoals)
    }

    const shootout = summary.shootout
    const shootoutSummary: ShootoutSummary | undefined = shootout?.liveScore
      ? {
          home: shootout.liveScore.home,
          away: shootout.liveScore.away,
          // A shootout can end mid-round, so round up.
          rounds: Math.ceil((shootout.events?.length ?? 0) / 2)
        }
      : undefined

    return {
      type: lastPeriod.periodDescriptor.periodType,
      ...(shootoutSummary && { shootoutSummary }),
      home: { name: homeName, score: homeScore },
      away: { name: awayName, score: awayScore },
      labels
    }
  }

  getScoringSummary(summary: any): TeamSplit<DisplayLine[]>[] | null {
    const away: DisplayLine[] = []
    const home: DisplayLine[] = []

    for (const period of summary?.scoring ?? []) {
      const label = formatPeriod(period.periodDescriptor)

      for (const goal of period.goals ?? []) {
        const line = formatGoalLine(goal, label)

        if (goal.isHome) {
          home.push(line)
        } else {
          away.push(line)
        }
      }
    }

    if (!away.length && !home.length) return null

    const awayPages = chunk(away, GOALS_PER_PAGE)
    const homePages = chunk(home, GOALS_PER_PAGE)
    const pageCount = Math.max(awayPages.length, homePages.length)

    const pages: TeamSplit<DisplayLine[]>[] = []

    for (let i = 0; i < pageCount; i++) {
      pages.push({
        away: awayPages[i] ?? awayPages.at(-1) ?? [],
        home: homePages[i] ?? homePages.at(-1) ?? []
      })
    }

    return pages
  }

  getLiveGoals(summary: any): GoalEvent[] {
    const goalList: GoalEvent[] = []

    for (const period of summary?.scoring ?? []) {
      const label = formatPeriod(period.periodDescriptor)
      const isShootout = period.periodDescriptor.periodType === 'SO'

      for (const goal of period.goals ?? []) {
        const goalEvent: GoalEvent = {
          eventId: goal.eventId,
          teamAbbrev: goal.teamAbbrev.default,
          isHome: goal.isHome,
          scorer: goal.name.default,
          goalsToDate: goal.goalsToDate ?? null,
          assists: (goal.assists ?? []).map((assist: any) => ({name: assist.name.default, assistsToDate: assist.assistsToDate ?? null})),
          periodLabel: label,
          timeInPeriod: isShootout ? null : goal.timeInPeriod,
          strength: goal.strength,
          goalModifier: goal.goalModifier,
          shotType: goal.shotType ?? null,
          awayScore: goal.awayScore,
          homeScore: goal.homeScore,
          isShootoutWinner: isShootout,
        }

        goalList.push(goalEvent)
      }
    }

    return goalList
  }

  getDivisionStandings(standings: any[]): DivisionTeam[] | null {
    const centralDivisionTeams = [...standings].filter((team) => team.divisionAbbrev === DIVISION)
    const sortedTeams = centralDivisionTeams.sort((a, b) => a.divisionSequence - b.divisionSequence)

    if (!sortedTeams.length) return null

    return sortedTeams.map((team) => ({
      rank: team.divisionSequence,
      abbreviation: team.teamAbbrev.default,
      points: team.points,
      gamesPlayed: team.gamesPlayed,
      wildcardSpot:
        team.divisionSequence > 3 && [1, 2].includes(team.wildcardSequence)
          ? team.wildcardSequence
          : null,
    }))
  }

  getPowerPlay(situation: any): PowerPlay | null {
  if (!situation) return null

  const { homeTeam, awayTeam } = situation
  const homeOnPP = homeTeam?.situationDescriptions?.includes('PP')
  const awayOnPP = awayTeam?.situationDescriptions?.includes('PP')

  if (!homeOnPP && !awayOnPP) return null

  const pp = homeOnPP ? homeTeam : awayTeam
  const other = homeOnPP ? awayTeam : homeTeam

  return {
    teamAbbrev: pp.abbrev,
    strength: `${pp.strength}v${other.strength}`,
    timeRemaining: situation.timeRemaining,
    secondsRemaining: situation.secondsRemaining
  }
}

//   const standingsSample = [
//   {
//     "teamAbbrev": { "default": "STL" },
//     "teamName": { "default": "St. Louis Blues", "fr": "Blues de St. Louis" },
//     "conferenceAbbrev": "W",
//     "divisionAbbrev": "C",
//     "divisionName": "Central",
//     "divisionSequence": 5,
//     "wildcardSequence": 2,
//     "gamesPlayed": 39,
//     "points": 46,
//     "wins": 21,
//     "losses": 14,
//     "otLosses": 4,
//     "streakCode": "W",
//     "streakCount": 4
//   },
//   {
//     "teamAbbrev": { "default": "MIN" },
//     "divisionAbbrev": "C",
//     "divisionSequence": 1,
//     "wildcardSequence": 0,
//     "gamesPlayed": 39,
//     "points": 55
//   },
//   {
//     "teamAbbrev": { "default": "TOR" },
//     "divisionAbbrev": "A",
//     "divisionSequence": 2,
//     "wildcardSequence": 0,
//     "gamesPlayed": 38,
//     "points": 50
//   },
//   {
//     "teamAbbrev": { "default": "NSH" },
//     "divisionAbbrev": "C",
//     "divisionSequence": 4,
//     "wildcardSequence": 1,
//     "gamesPlayed": 37,
//     "points": 46
//   },
//   {
//     "teamAbbrev": { "default": "CHI" },
//     "divisionAbbrev": "C",
//     "divisionSequence": 8,
//     "wildcardSequence": 9,
//     "gamesPlayed": 36,
//     "points": 28
//   }
// ]

//   const sample = {
//   "scoring": [
//     {
//       "periodDescriptor": { "number": 1, "periodType": "REG", "maxRegulationPeriods": 3 },
//       "goals": [
//         {
//           "eventId": 151,
//           "isHome": false,
//           "name": { "default": "A. Example" },
//           "teamAbbrev": { "default": "BOS" },
//           "goalsToDate": 9,
//           "timeInPeriod": "06:14",
//           "strength": "pp",
//           "goalModifier": "none",
//           "shotType": "wrist",
//           "assists": [],
//           "awayScore": 1,
//           "homeScore": 0
//         }
//       ]
//     },
//     {
//       "periodDescriptor": { "number": 2, "periodType": "REG", "maxRegulationPeriods": 3 },
//       "goals": [
//         {
//           "eventId": 798,
//           "isHome": true,
//           "name": { "default": "J. Snuggerud" },
//           "teamAbbrev": { "default": "STL" },
//           "goalsToDate": 18,
//           "timeInPeriod": "19:52",
//           "strength": "ev",
//           "goalModifier": "none",
//           "shotType": "snap",
//           "assists": [
//             { "name": { "default": "R. Thomas" }, "assistsToDate": 29, "sweaterNumber": 18 }
//           ],
//           "awayScore": 2,
//           "homeScore": 4
//         }
//       ]
//     },
//     {
//       "periodDescriptor": { "number": 3, "periodType": "REG", "maxRegulationPeriods": 3 },
//       "goals": [
//         {
//           "eventId": 1012,
//           "isHome": true,
//           "name": { "default": "B. Example" },
//           "teamAbbrev": { "default": "STL" },
//           "goalsToDate": 4,
//           "timeInPeriod": "18:47",
//           "strength": "ev",
//           "goalModifier": "empty-net",
//           "shotType": "wrist",
//           "assists": [],
//           "awayScore": 2,
//           "homeScore": 5
//         }
//       ]
//     }
//   ],
//   "penalties": [ "..." ],
//   "shootout": [ "..." ]
// }

  // Fills the secondary-module data (leaders, goalies, period scoring) from
  // one game. Called with the live game when one is on, otherwise the last game.
  updateGameStats(boxscore: any, landing: any) {
    const stats = boxscore.playerByGameStats

    if (stats) {
      this.nhlGameCache.forwardLeaders = {
        away: this.getSkaterLeaders(stats.awayTeam.forwards),
        home: this.getSkaterLeaders(stats.homeTeam.forwards)
      }

      this.nhlGameCache.defenseLeaders = {
        away: this.getSkaterLeaders(stats.awayTeam.defense),
        home: this.getSkaterLeaders(stats.homeTeam.defense)
      }

      this.nhlGameCache.goalieSummary = {
        away: this.getGoalieSummary(stats.awayTeam.goalies),
        home: this.getGoalieSummary(stats.homeTeam.goalies)
      }
    } else {
      this.nhlGameCache.forwardLeaders = null
      this.nhlGameCache.defenseLeaders = null
      this.nhlGameCache.goalieSummary = null
    }

    this.nhlGameCache.periodByPeriod = this.getPeriodScoringSummary(
      landing.summary,
      landing.awayTeam.abbrev,
      landing.homeTeam.abbrev
    )

    this.nhlGameCache.scoringSummary = this.getScoringSummary(landing.summary)
  }

  async NHLRefresh(): Promise<NHLGamesCache> {
    try {
      const { nhlLastId, nhlLiveId, nhlNextId } = await fetchNHLGamePks()
      const standings = await this.getStandings()
      this.nhlGameCache.centralStandings = this.getDivisionStandings(standings)

      // Live game: takes over the primary view and drives the secondary stats.
      if (nhlLiveId) {
        const [boxscore, landing] = await Promise.all([
          fetchJson(nhlEndpoints.boxscore(nhlLiveId)),
          fetchJson(nhlEndpoints.landing(nhlLiveId))
        ])

        this.nhlGameCache.nhlCurrentGame = this.buildGame(boxscore, standings)
        this.nhlGameCache.viewStatus = NHLViewStatus.In_Progress
        this.updateGameStats(boxscore, landing)
        this.nhlGameCache.liveGoals = this.getLiveGoals(landing.summary)
        this.nhlGameCache.powerPlay = this.getPowerPlay(landing.situation)
      } else {
        // Clear it explicitly. The cache persists between refreshes, so
        // without this the finished game would stay "current" forever.
        this.nhlGameCache.nhlCurrentGame = null
        this.nhlGameCache.viewStatus = NHLViewStatus.Concluded
        this.nhlGameCache.liveGoals = null
      }

      // Last completed game. Only drives the stats when nothing is live.
      if (nhlLastId) {
        const [boxscore, landing] = await Promise.all([
          fetchJson(nhlEndpoints.boxscore(nhlLastId)),
          fetchJson(nhlEndpoints.landing(nhlLastId))
        ])

        this.nhlGameCache.nhlLastGame = this.buildGame(boxscore, standings)

        if (!nhlLiveId) {
          this.updateGameStats(boxscore, landing)
        }
      } else {
        this.nhlGameCache.nhlLastGame = null
      }

      // Next game. Landing has venue, broadcasts, and matchup data for the
      // Upcoming view, plus everything buildGame needs.
      if (nhlNextId) {
        const landing = await fetchJson(nhlEndpoints.landing(nhlNextId))

        this.nhlGameCache.nhlNextGame = this.buildGame(landing, standings)
        this.nhlGameCache.hotSkaters = this.getHotSkaters(landing.matchup)
        this.nhlGameCache.goalieMatchup = this.getGoalieMatchup(landing.matchup)
      } else {
        this.nhlGameCache.nhlNextGame = null
        this.nhlGameCache.hotSkaters = null
        this.nhlGameCache.goalieMatchup = null
      }
    } catch (err) {
      // Keep serving the last good data rather than crashing the refresh loop.
      console.error('NHL refresh failed:', err)
    }

    return this.nhlGameCache
  }
}
