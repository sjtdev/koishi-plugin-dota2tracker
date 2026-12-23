import { Context, Service } from "koishi";
import { MatchInfoEx } from "../data/types";
import { DateTime } from "luxon";
import { MatchExtensionData, dt_match_extension_biz, dt_subscribed_players } from "../data/database";
import { DailyReportViewModel, PlayerRowModel, SpotlightCardModel, SpotlightCardType } from "../presentation/view-models";
import { ImageType, ImageFormat } from "../common/types";
import * as graphql from "../../@types/graphql-generated";
import { isEventMatch } from "./steam.adapter";

type ActiveSpotlightType = Exclude<SpotlightCardType, "DEFAULT">;

interface SpotlightCandidate {
  matchId: number;
  primary: number;
  secondary: number;
}

interface SpotlightRuleConfig {
  type: ActiveSpotlightType;
  mode: "max" | "min";
  titleKey: string;
  themeColor: SpotlightCardModel["themeColor"];
  scoreLabelKey: string;
  formatScoreValue: (ctx: {
    self: graphql.PlayersMatchesForDailyQuery["players"][number]["matches"][number]["players"][number];
    match: graphql.PlayersMatchesForDailyQuery["players"][number]["matches"][number];
    mvpScore: number;
    utilityScore: number;
    damageReceived: number;
    killContribution: number;
  }) => string;
}

// 统一维护各高光卡片的展示顺序、排序方向与评分文案
const SPOTLIGHT_RULES: SpotlightRuleConfig[] = [
  {
    type: "MVP",
    mode: "max",
    titleKey: "dota2tracker.template.report.daily.spotlight.mvp_title",
    themeColor: "gold",
    scoreLabelKey: "dota2tracker.template.report.daily.spotlight.score_label",
    formatScoreValue: ({ mvpScore }) => (mvpScore ? mvpScore.toFixed(1) : "-"),
  },
  {
    type: "LVP",
    mode: "min",
    titleKey: "dota2tracker.template.report.daily.spotlight.lvp_title",
    themeColor: "red",
    scoreLabelKey: "dota2tracker.template.report.daily.spotlight.score_label",
    formatScoreValue: ({ mvpScore }) => (mvpScore ? mvpScore.toFixed(1) : "-"),
  },
  {
    type: "RICH",
    mode: "max",
    titleKey: "dota2tracker.template.report.daily.spotlight.rich_title",
    themeColor: "amber",
    scoreLabelKey: "dota2tracker.template.report.daily.spotlight.rich_score_label",
    formatScoreValue: ({ self }) => (self.networth != null ? self.networth.toLocaleString() : "-"),
  },
  {
    type: "NUKER",
    mode: "max",
    titleKey: "dota2tracker.template.report.daily.spotlight.nuker_title",
    themeColor: "magenta",
    scoreLabelKey: "dota2tracker.template.report.daily.spotlight.nuker_score_label",
    formatScoreValue: ({ self }) => (self.heroDamage != null ? self.heroDamage.toLocaleString() : "-"),
  },
  {
    type: "BREAKER",
    mode: "max",
    titleKey: "dota2tracker.template.report.daily.spotlight.breaker_title",
    themeColor: "crimson",
    scoreLabelKey: "dota2tracker.template.report.daily.spotlight.breaker_score_label",
    formatScoreValue: ({ self }) => (self.kills != null ? self.kills.toLocaleString() : "-"),
  },
  {
    type: "GHOST",
    mode: "max",
    titleKey: "dota2tracker.template.report.daily.spotlight.ghost_title",
    themeColor: "violet",
    scoreLabelKey: "dota2tracker.template.report.daily.spotlight.ghost_score_label",
    formatScoreValue: ({ self }) => (self.deaths != null ? self.deaths.toLocaleString() : "-"),
  },
  {
    type: "UTILITY",
    mode: "max",
    titleKey: "dota2tracker.template.report.daily.spotlight.utility_title",
    themeColor: "cyan",
    scoreLabelKey: "dota2tracker.template.report.daily.spotlight.utility_score_label",
    formatScoreValue: ({ utilityScore }) => (utilityScore ? utilityScore.toLocaleString() : "-"),
  },
  {
    type: "DEMOLISHER",
    mode: "max",
    titleKey: "dota2tracker.template.report.daily.spotlight.demolisher_title",
    themeColor: "orange",
    scoreLabelKey: "dota2tracker.template.report.daily.spotlight.demolisher_score_label",
    formatScoreValue: ({ self }) => (self.towerDamage != null ? self.towerDamage.toLocaleString() : "-"),
  },
  {
    type: "HEALER",
    mode: "max",
    titleKey: "dota2tracker.template.report.daily.spotlight.healer_title",
    themeColor: "green",
    scoreLabelKey: "dota2tracker.template.report.daily.spotlight.healer_score_label",
    formatScoreValue: ({ self }) => ((self as any).heroHealing != null ? ((self as any).heroHealing as number).toLocaleString() : "-"),
  },
  {
    type: "TANK",
    mode: "max",
    titleKey: "dota2tracker.template.report.daily.spotlight.tank_title",
    themeColor: "steel",
    scoreLabelKey: "dota2tracker.template.report.daily.spotlight.tank_score_label",
    formatScoreValue: ({ damageReceived }) => (damageReceived ? damageReceived.toLocaleString() : "-"),
  },
  {
    type: "IDLE",
    mode: "min",
    titleKey: "dota2tracker.template.report.daily.spotlight.idle_title",
    themeColor: "slate",
    scoreLabelKey: "dota2tracker.template.report.daily.spotlight.idle_score_label",
    formatScoreValue: ({ killContribution }) => `${(killContribution * 100).toFixed(1)}%`,
  },
];

// 判定候选表现是否优于当前最优记录
function isBetterSpotlightCandidate(
  next: SpotlightCandidate & { avgKda?: number },
  current: (SpotlightCandidate & { avgKda?: number }) | null | undefined,
  mode: "max" | "min",
): boolean {
  if (!current) return true;
  if (next.primary !== current.primary) {
    return mode === "max" ? next.primary > current.primary : next.primary < current.primary;
  }
  if (next.secondary !== current.secondary) {
    return mode === "max" ? next.secondary > current.secondary : next.secondary < current.secondary;
  }
  const nextAvgKda = next.avgKda ?? 0;
  const currentAvgKda = current.avgKda ?? 0;
  return mode === "max" ? nextAvgKda > currentAvgKda : nextAvgKda < currentAvgKda;
}

export class DailyReportService extends Service {
  constructor(ctx: Context) {
    super(ctx, "dota2tracker.daily-report", true);
    this.config = ctx.config;
  }

  /**
   * 入口函数，返回报告数据
   */
  public async generateDailyReportBundles(options: { days: number } = { days: 1 }): Promise<{ channelId: string; platform: string; report: DailyReportViewModel }[]> {
    const today = DateTime.now().startOf("day");
    const targetDate = today.minus({ days: options.days });
    // Fetch data for 2x the duration to calculate trends (current period vs previous period)
    const dataStartDate = targetDate.minus({ days: options.days });

    // 获取所有有效用户
    const users = await this.ctx.dota2tracker.database.getActiveSubscribedPlayers();
    const steamIds = [...new Set(users.map((user) => user.steamId))];
    const data = await this.ctx.dota2tracker.stratzAPI.queryPlayersMatchesForDaily(steamIds, Math.floor(dataStartDate.toSeconds()));

    // 汇总所有比赛ID以便查询扩展数据
    const allMatchIds = [...new Set(data.players.flatMap((p) => (p.matches || []).map((m) => m.id)))].map((id) => Number(id));
    const extensions = await this.ctx.dota2tracker.database.getMatchExtension(allMatchIds);

    const getImageUrl = this.ctx.dota2tracker.view.getImageUrl.bind(this.ctx.dota2tracker.view);

    return await DailyReportService.formatDailyReportBundles(
      data,
      users,
      extensions,
      this.ctx.dota2tracker.dotaconstants,
      targetDate,
      async (platform, guildId) => {
        const lang = await this.ctx.dota2tracker.i18n.getLanguageTag({ channelId: guildId });
        return {
          t: (key, params) => this.ctx.i18n.render([lang], [key], params).join(""),
          locale: lang,
          getHeroName: (heroId) => this.ctx.dota2tracker.i18n.$t(lang, `dota2tracker.template.hero_names.${heroId}`),
        };
      },
      getImageUrl,
    );
  }

  /**
   * 静态格式化函数，解耦数据获取与处理逻辑，方便测试与 HMR
   */
  public static async formatDailyReportBundles(
    data: graphql.PlayersMatchesForDailyQuery,
    users: dt_subscribed_players[],
    extensions: dt_match_extension_biz[],
    dotaconstants: any,
    targetDate: DateTime,
    getTranslator: (platform: string, guildId: string) => Promise<{ t: (key: string, params?: any) => string; locale: string; getHeroName: (heroId: number) => string }>,
    getImageUrl: (image: string, type?: ImageType, format?: ImageFormat) => string,
  ): Promise<{ channelId: string; platform: string; report: DailyReportViewModel }[]> {
    const bundles: { channelId: string; platform: string; report: DailyReportViewModel }[] = [];
    const groups = this.groupUsersByChannel(users);

    for (const [key, squadUsers] of groups.entries()) {
      const [platform, channelId] = key.split(":");
      const { t, locale, getHeroName } = await getTranslator(platform, channelId);

      const squadSteamIds = squadUsers.map((u) => u.steamId);
      // 过滤掉活动模式（如迷乱奇境等 PVE 对局），避免污染常规 PVP 日报统计与高光阈值
      const squadPlayerData = data.players
        .filter((p) => squadSteamIds.includes(p.steamAccount.id))
        .map((p) => ({
          ...p,
          matches: (p.matches || []).filter((m) => !isEventMatch(m)),
        }));

      if (squadPlayerData.length === 0) continue;

      const squadStats = this.calculateSquadStats(squadPlayerData, squadSteamIds, targetDate);
      if (squadStats.totalMatches === 0) continue;

      const playerRows: PlayerRowModel[] = [];
      const playerStats: {
        steamId: number;
        avgKda: number;
        spotlights: Partial<Record<ActiveSpotlightType, SpotlightCandidate>>;
      }[] = [];
      const impactData: any[] = [];

      for (const user of squadUsers) {
        const playerData = squadPlayerData.find((p) => p.steamAccount.id === user.steamId);
        if (!playerData || !playerData.matches || playerData.matches.length === 0) continue;

        const processed = this.processPlayer(user, playerData, dotaconstants, targetDate, extensions, getImageUrl);
        // Only include players who actually played/parsed in the current period
        if (processed.impact.matchCount === 0) continue;

        playerRows.push(processed.row);
        playerStats.push(processed.stats);
        impactData.push(processed.impact);
      }

      if (playerRows.length === 0) continue;

      this.calculateImpactPercentages(impactData);


      // Spotlight Cards: 按规则顺序遍历各项判定，通过门槛的均加入展示列表
      const cards: SpotlightCardModel[] = [];
      let mvpCard: SpotlightCardModel | null = null;
      let lvpSpotlight: SpotlightCardModel | null = null;

      for (const rule of SPOTLIGHT_RULES) {
        let bestEntry: { steamId: number; candidate: SpotlightCandidate & { avgKda: number } } | null = null;

        for (const stat of playerStats) {
          const candidate = stat.spotlights[rule.type];
          if (!candidate) continue;

          const enrichedCandidate = { ...candidate, avgKda: stat.avgKda };
          if (!bestEntry || isBetterSpotlightCandidate(enrichedCandidate, bestEntry.candidate, rule.mode)) {
            bestEntry = { steamId: stat.steamId, candidate: enrichedCandidate };
          }
        }

        if (!bestEntry) continue;

        const targetPlayerData = squadPlayerData.find((p) => p.steamAccount.id === bestEntry.steamId)!;
        const card = this.buildSpotlightCard(targetPlayerData, rule.type, bestEntry.candidate.matchId, extensions, dotaconstants, t, getHeroName, getImageUrl);
        cards.push(card);

        if (rule.type === "MVP") mvpCard = card;
        if (rule.type === "LVP") lvpSpotlight = card;
      }

      // 若当天没有任何高光卡片触发，则展示兜底卡片“平平无奇”
      if (cards.length === 0) {
        cards.push(this.buildDefaultSpotlightCard(t));
      }

      // Sort Rows by MVP Score (descending), then by KDA Ratio
      playerRows.sort((a, b) => parseFloat(b.mvpScore) - parseFloat(a.mvpScore) || parseFloat(b.kda.ratio) - parseFloat(a.kda.ratio));
      playerRows.forEach((row, i) => (row.rank = i + 1));

      const report: DailyReportViewModel = {
        meta: {
          date: targetDate.setLocale(locale).toFormat(t("dota2tracker.template.report.daily.meta.date_format")),
          summary: t("dota2tracker.template.report.daily.meta.summary", [channelId]),
          // footerId: t("dota2tracker.template.report.daily.meta.footer_format", [channelId.slice(-4).toUpperCase(), platform.toUpperCase()]),
          footerId: "koishi-plugin-@sjtdev/dota2tracker",
        },
        headerStats: {
          matches: { value: squadStats.totalMatches, subtext: t("dota2tracker.template.report.daily.stats.matches_subtext", [squadStats.totalWins, squadStats.totalMatches - squadStats.totalWins]) },
          winRate: {
            value: `${squadStats.winRate.toFixed(1)}%`,
            subtext: squadStats.hasPreviousMatches
              ? `${t("dota2tracker.template.report.daily.stats.vs_yesterday")} ${squadStats.winRateDiff >= 0 ? "▲" : "▼"} ${Math.abs(squadStats.winRateDiff).toFixed(1)}%`
              : "---",
            isPositive: squadStats.winRateDiff >= 0,
            isWinRateAbove50: squadStats.winRate >= 50,
            hasComparison: squadStats.hasPreviousMatches,
          },
          kills: { value: squadStats.totalKills.toLocaleString(), subtext: t("dota2tracker.template.report.daily.stats.kills_avg", [squadStats.avgKills.toFixed(1)]) },
          duration: { value: this.formatDuration(squadStats.totalDuration), subtext: `${t("dota2tracker.template.report.daily.stats.avg_time")} ${this.formatDuration(squadStats.avgDuration)}` },
        },
        spotlights: {
          cards,
          mvp: mvpCard ?? undefined,
          secondary: cards.length > 1 ? cards[1] : null,
          lvp: lvpSpotlight,
        },
        squad: playerRows,
      };

      bundles.push({ channelId, platform, report });
    }

    return bundles;
  }

  private static groupUsersByChannel(users: dt_subscribed_players[]) {
    const groups = new Map<string, dt_subscribed_players[]>();
    for (const user of users) {
      const key = `${user.platform}:${user.channelId}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(user);
    }
    return groups;
  }

  private static calculateSquadStats(squadPlayerData: graphql.PlayersMatchesForDailyQuery["players"], squadSteamIds: number[], targetDate: DateTime) {
    const targetSeconds = targetDate.toSeconds();

    // Flatten all matches ensuring uniqueness and separating by period
    const currentMatches = new Map<number, graphql.PlayersMatchesForDailyQuery["players"][number]["matches"][number]>();
    const previousMatches = new Map<number, graphql.PlayersMatchesForDailyQuery["players"][number]["matches"][number]>();

    for (const player of squadPlayerData) {
      for (const match of player.matches || []) {
        if (match.startDateTime >= targetSeconds) {
          currentMatches.set(match.id, match);
        } else {
          previousMatches.set(match.id, match);
        }
      }
    }

    const calcStats = (matchesMap: Map<number, graphql.PlayersMatchesForDailyQuery["players"][number]["matches"][number]>) => {
      const matchesArray = Array.from(matchesMap.values());
      const totalMatches = matchesArray.length;
      let totalWins = 0;
      let totalKills = 0;
      let totalDuration = 0;

      for (const match of matchesArray) {
        totalDuration += match.durationSeconds;
        const squadMembersInMatch = match.players.filter((p) => squadSteamIds.includes(p.steamAccount?.id));
        if (squadMembersInMatch.some((p) => p.isRadiant === match.didRadiantWin)) {
          totalWins += 1;
        }
        totalKills += squadMembersInMatch.reduce((sum, p) => sum + (p.kills || 0), 0);
      }

      return {
        totalMatches,
        totalWins,
        totalKills,
        totalDuration,
        winRate: totalMatches > 0 ? (totalWins / totalMatches) * 100 : 0,
        avgKills: totalMatches > 0 ? totalKills / totalMatches : 0,
        avgDuration: totalMatches > 0 ? totalDuration / totalMatches : 0,
      };
    };

    const currentStats = calcStats(currentMatches);
    const previousStats = calcStats(previousMatches);
    const hasPreviousMatches = previousStats.totalMatches > 0;

    return {
      ...currentStats,
      hasPreviousMatches,
      winRateDiff: hasPreviousMatches ? currentStats.winRate - previousStats.winRate : 0,
    };
  }

  private static processPlayer(
    user: dt_subscribed_players,
    playerData: graphql.PlayersMatchesForDailyQuery["players"][number],
    dotaconstants: any,
    targetDate: DateTime,
    extensions: dt_match_extension_biz[],
    getImageUrl: (image: string, type?: ImageType, format?: ImageFormat) => string,
  ) {
    const targetSeconds = targetDate.toSeconds();

    let pWins = 0,
      pKills = 0,
      pDeaths = 0,
      pAssists = 0;
    let pHeroDamage = 0,
      pTowerDamage = 0,
      pNetworth = 0;
    let kdaSum = 0,
      mvpScoreSum = 0;

    const spotlights: Partial<Record<ActiveSpotlightType, SpotlightCandidate>> = {};
    const recordCandidate = (type: ActiveSpotlightType, mode: "max" | "min", matchId: number, primary: number, secondary: number) => {
      const next: SpotlightCandidate = { matchId, primary, secondary };
      if (isBetterSpotlightCandidate(next, spotlights[type], mode)) {
        spotlights[type] = next;
      }
    };

    const playedHeroes = new Map<number, { count: number; wins: number }>();
    let processedMatchCount = 0;

    for (const m of playerData.matches || []) {
      if (m.startDateTime < targetSeconds) continue; // Filter out previous period matches

      processedMatchCount++;
      const self = m.players.find((p) => p.steamAccount?.id === user.steamId)!;
      if (self.isRadiant === m.didRadiantWin) pWins++;
      pKills += self.kills || 0;
      pDeaths += self.deaths || 0;
      pAssists += self.assists || 0;
      pHeroDamage += self.heroDamage || 0;
      pTowerDamage += self.towerDamage || 0;
      pNetworth += self.networth || 0;

      const matchKda = ((self.kills || 0) + (self.assists || 0)) / Math.max(1, self.deaths || 0);
      kdaSum += matchKda;

      // 提取扩展评分与承伤数据
      const extension = extensions.find((e) => Number(e.matchId) === Number(m.id));
      const playerExtension = extension?.data?.players?.find((p) => p.steamAccountId === user.steamId);
      const mvpScore = playerExtension?.mvpScore || 0;
      const utilityScore = playerExtension?.utilityScore || 0;
      const damageReceived = playerExtension?.damageReceived || 0;
      const heroHealing = (self as any).heroHealing || 0;
      const towerDamage = self.towerDamage || 0;
      const heroDamage = self.heroDamage || 0;
      const networth = self.networth || 0;
      const kills = self.kills || 0;
      const deaths = self.deaths || 0;
      const assists = self.assists || 0;
      mvpScoreSum += mvpScore;

      const isWonMatch = self.isRadiant === m.didRadiantWin;
      const isLostMatch = !isWonMatch;
      const matchPlayers = extension?.data?.players || [];
      const avgMatchMvpScore = matchPlayers.length > 0 ? matchPlayers.reduce((sum, p) => sum + (p.mvpScore || 0), 0) / matchPlayers.length : 0;
      const scoreRatio = avgMatchMvpScore > 0 ? mvpScore / avgMatchMvpScore : 1;

      // 1. MVP (全场最佳：胜局且个人得分 > 当场 10 名玩家平均得分 * 1)
      if (isWonMatch && avgMatchMvpScore > 0 && mvpScore > avgMatchMvpScore) {
        recordCandidate("MVP", "max", m.id, mvpScore, matchKda);
      }

      // 2. LVP (头号战犯：败局且个人得分 < 当场 10 名玩家平均得分的 25%，取对当场均分占比最低者)
      if (isLostMatch && avgMatchMvpScore > 0 && scoreRatio < 0.25) {
        recordCandidate("LVP", "min", m.id, scoreRatio, matchKda);
      }

      // 3. RICH (家里有矿：总财产 > 30000)
      if (networth > 30000) {
        recordCandidate("RICH", "max", m.id, networth, matchKda);
      }

      // 4. NUKER (暴力输出：英雄伤害 > 40000)
      if (heroDamage > 40000) {
        recordCandidate("NUKER", "max", m.id, heroDamage, matchKda);
      }

      // 5. BREAKER (斩敌无数：击杀 >= 14，相同时比较英雄伤害)
      if (kills >= 14) {
        recordCandidate("BREAKER", "max", m.id, kills, heroDamage);
      }

      // 6. GHOST (灰色头像：死亡 >= 13，相同时取总财产更低者)
      if (deaths >= 13) {
        recordCandidate("GHOST", "max", m.id, deaths, -networth);
      }

      // 7. UTILITY (无私奉献：辅助分数 > 1800)
      if (utilityScore > 1800) {
        recordCandidate("UTILITY", "max", m.id, utilityScore, matchKda);
      }

      // 8. DEMOLISHER (拆迁队长：建筑伤害 > 12000)
      if (towerDamage > 12000) {
        recordCandidate("DEMOLISHER", "max", m.id, towerDamage, matchKda);
      }

      // 9. HEALER (救死扶伤：治疗量 > 10000)
      if (heroHealing > 10000) {
        recordCandidate("HEALER", "max", m.id, heroHealing, matchKda);
      }

      // 10. TANK (叹息之墙：承受伤害 > 42000)
      if (damageReceived > 42000) {
        recordCandidate("TANK", "max", m.id, damageReceived, matchKda);
      }

      // 11. IDLE (查无此人：时长超过 15 分钟且参战率 < 35%，相同时取击杀+助攻与伤害最低者)
      if ((m.durationSeconds || 0) > 900) {
        const teamKills = m.players.filter((p) => p.isRadiant === self.isRadiant).reduce((sum, p) => sum + (p.kills || 0), 0);
        const killContribution = teamKills > 0 ? (kills + assists) / teamKills : 0;
        if (killContribution < 0.35) {
          recordCandidate("IDLE", "min", m.id, killContribution, (kills + assists) * 1e9 + heroDamage);
        }
      }

      const current = playedHeroes.get(self.heroId) || { count: 0, wins: 0 };
      current.count++;
      if (self.isRadiant === m.didRadiantWin) current.wins++;
      playedHeroes.set(self.heroId, current);
    }

    const matchCount = processedMatchCount;
    // Sort by wins (desc), then by total count (asc) => higher win rate preferred
    const sortedHeroes = Array.from(playedHeroes.entries()).sort((a, b) => b[1].wins - a[1].wins || a[1].count - b[1].count);

    const row: PlayerRowModel = {
      rank: 0,
      player: {
        name: user.nickName || playerData.steamAccount.name || "Unknown",
        avatarUrl: playerData.steamAccount.avatar || "",
        winCount: pWins,
        loseCount: matchCount - pWins,
      },
      heroes: sortedHeroes.slice(0, 3).map(([heroId, stats]) => {
        const hero = dotaconstants.heroes[heroId];
        return {
          url: hero ? getImageUrl(hero.name.replace("npc_dota_hero_", ""), ImageType.Heroes) : "",
          wins: stats.wins,
          losses: stats.count - stats.wins,
        };
      }),
      plusHeroesCount: Math.max(0, sortedHeroes.length - 3),
      kda: {
        ratio: pKills + pAssists === 0 ? "0.0" : ((pKills + pAssists) / Math.max(1, pDeaths)).toFixed(1),
        detail: matchCount > 0 ? `${(pKills / matchCount).toFixed(1)} / ${(pDeaths / matchCount).toFixed(1)} / ${(pAssists / matchCount).toFixed(1)}` : "0.0 / 0.0 / 0.0",
      },
      mvpScore: matchCount > 0 ? (mvpScoreSum / matchCount).toFixed(1) : "0.0",
      impact: {
        damage: { heroPercent: 0, buildingsPercent: 0 },
        networth: { percent: 0 },
      },
    };

    return {
      row,
      stats: {
        steamId: user.steamId,
        avgKda: matchCount > 0 ? kdaSum / matchCount : 0,
        spotlights,
      },
      impact: { heroDamage: pHeroDamage, towerDamage: pTowerDamage, networth: pNetworth, matchCount, row },
    };
  }

  private static calculateImpactPercentages(impactData: any[]) {
    let maxAvgTotalDamage = 0;
    let maxAvgNetworth = 0;

    for (const data of impactData) {
      const avgTotalDamage = (data.heroDamage + data.towerDamage) / data.matchCount;
      const avgNetworth = data.networth / data.matchCount;
      if (avgTotalDamage > maxAvgTotalDamage) maxAvgTotalDamage = avgTotalDamage;
      if (avgNetworth > maxAvgNetworth) maxAvgNetworth = avgNetworth;
    }

    for (const data of impactData) {
      const avgHeroDamage = data.heroDamage / data.matchCount;
      const avgTowerDamage = data.towerDamage / data.matchCount;
      const avgNetworth = data.networth / data.matchCount;

      const heroPercent = maxAvgTotalDamage > 0 ? Math.round((avgHeroDamage / maxAvgTotalDamage) * 100) : 0;
      const buildingsPercent = maxAvgTotalDamage > 0 ? Math.round((avgTowerDamage / maxAvgTotalDamage) * 100) : 0;

      data.row.impact.damage.heroPercent = Math.min(100, heroPercent);
      data.row.impact.damage.buildingsPercent = Math.min(100 - data.row.impact.damage.heroPercent, buildingsPercent);

      data.row.impact.networth.percent = maxAvgNetworth > 0 ? Math.round((avgNetworth / maxAvgNetworth) * 100) : 0;
    }
  }

  public static formatDuration(seconds: number): string {
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, "0")}`;
  }

  public static buildSpotlightCard(
    playerData: graphql.PlayersMatchesForDailyQuery["players"][number],
    type: ActiveSpotlightType | string,
    matchId: number,
    extensions: dt_match_extension_biz[],
    dotaconstants: any,
    t: (key: string) => string,
    getHeroName: (heroId: number) => string,
    getImageUrl: (image: string, type?: ImageType, format?: ImageFormat) => string,
  ): SpotlightCardModel {
    const match = (playerData.matches || []).find((m) => m.id === matchId)!;
    const self = match.players.find((p) => p.steamAccount?.id === playerData.steamAccount.id)!;

    // 从扩展数据中获取 titles, mvpScore, utilityScore, damageReceived
    const extension = extensions.find((e) => Number(e.matchId) === Number(matchId));
    const playerExtension = extension?.data?.players?.find((p) => p.steamAccountId === playerData.steamAccount.id);
    const badgeKeys = playerExtension?.titles || [];
    const mvpScore = playerExtension?.mvpScore || 0;
    const utilityScore = playerExtension?.utilityScore || 0;
    const damageReceived = playerExtension?.damageReceived || 0;

    const teamKills = match.players.filter((p) => p.isRadiant === self.isRadiant).reduce((sum, p) => sum + (p.kills || 0), 0);
    const killContribution = teamKills > 0 ? ((self.kills || 0) + (self.assists || 0)) / teamKills : 0;

    const matchKda = ((self.kills || 0) + (self.assists || 0)) / Math.max(1, self.deaths || 0);

    const rule = SPOTLIGHT_RULES.find((r) => r.type === type) || SPOTLIGHT_RULES[0];
    const title = t(rule.titleKey);
    const themeColor = rule.themeColor;
    const scoreLabel = t(rule.scoreLabelKey);
    const scoreValue = rule.formatScoreValue({
      self,
      match,
      mvpScore,
      utilityScore,
      damageReceived,
      killContribution,
    });

    return {
      type,
      title,
      themeColor,
      player: {
        name: playerData.steamAccount.name || "Unknown",
        heroName: getHeroName(self.heroId),
        kda: `${self.kills || 0}/${self.deaths || 0}/${self.assists || 0} (${matchKda.toFixed(1)})`,
        heroBannerUrl: dotaconstants.heroes[self.heroId] ? getImageUrl(dotaconstants.heroes[self.heroId].name.replace("npc_dota_hero_", ""), ImageType.Heroes, ImageFormat.png) : "",
        avatarUrl: playerData.steamAccount.avatar || "",
      },
      score: {
        value: scoreValue,
        label: scoreLabel,
      },
      badges: badgeKeys.map((key) => {
        const translated = t(key);
        const [text, hexColor] = translated.split("-#");
        return { text: text || key, hexColor: hexColor ? `#${hexColor}` : "#FFA500" };
      }),
    };
  }

  public static buildDefaultSpotlightCard(t: (key: string) => string): SpotlightCardModel {
    return {
      type: "DEFAULT",
      title: t("dota2tracker.template.report.daily.spotlight.default_title"),
      themeColor: "gray",
      player: {
        name: "",
        heroName: "",
        kda: "",
        heroBannerUrl: "",
        avatarUrl: "",
      },
      score: {
        value: "-",
        label: t("dota2tracker.template.report.daily.spotlight.default_label"),
      },
      badges: [],
    };
  }
}
