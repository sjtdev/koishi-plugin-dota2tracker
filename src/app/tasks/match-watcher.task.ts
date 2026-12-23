import { Context, Service } from "koishi";
import { Config } from "../../config";
import { PendingMatchSubscriber, PlayerContext } from "./parse-polling.task";
import { dt_subscribed_players } from "../data/database";
import * as graphql from "../../@types/graphql-generated";
import { TemplateType } from "../common/types";
import { handleError } from "../common/error";
import { DateTime } from "luxon";
import { STEAM_ANONYMOUS_ACCOUNT_ID } from "../data/valve.api";
import { isEventMatch } from "../core/steam.adapter";

interface DiscoveredMatch {
  id: number;
  startDateTime: number;
  gameMode?: string | null;
  lobbyType?: string | null;
  steamLobbyType?: number | null;
  players: { steamAccount: { id: number } }[];
}

export class MatchWatcherTask extends Service<Config> {
  private skippedEventMatchIds = new Set<number>();

  constructor(ctx: Context) {
    super(ctx, "dota2tracker.match-watcher", true);
    this.config = ctx.config;
  }

  async discovery() {
    try {
      const activePlayers = await this.ctx.dota2tracker.database.getActiveSubscribedPlayers();
      if (activePlayers.length === 0) return;
      const uniqueSteamIds = activePlayers.map((player) => player.steamId).filter((steamId, index, self) => self.indexOf(steamId) === index);

      let stratzMatches: DiscoveredMatch[] = [];
      let playersData: graphql.PlayersLastmatchRankinfoQuery["players"] = [];

      // 主源 Stratz 始终每分钟轮询（负责主发现比赛与段位变动检测）
      try {
        playersData = (await this.ctx.dota2tracker.stratzAPI.queryPlayersLastMatchRankInfo({ steamAccountIds: uniqueSteamIds })).players;
        stratzMatches = playersData
          .map((player) => player.matches?.[0])
          .filter((match): match is NonNullable<typeof match> => Boolean(match && match.id))
          .map((match) => ({
            id: match.id,
            startDateTime: match.startDateTime,
            gameMode: match.gameMode,
            lobbyType: match.lobbyType,
            players: (match.players || []).map((p) => ({ steamAccount: { id: p.steamAccount.id } })),
          }));
      } catch (error) {
        // Stratz 单次失败时不阻断侧载 Steam 源发现新对局
        handleError(error, this.logger, this.ctx.dota2tracker.i18n, this.ctx.config);
      }

      // 侧载 Steam 源（开启后每分钟并行补充发现新比赛并缓存 match_seq_num，单次失败不影响主源）
      let steamMatches: DiscoveredMatch[] = [];
      if (this.ctx.dota2tracker.valveAPI.isSteamApiEnabled()) {
        steamMatches = await this.discoverViaSteam(uniqueSteamIds);
      }

      const mergedMatches = this.mergeDiscoveredMatches(stratzMatches, steamMatches);
      if (mergedMatches.length > 0) {
        await this.discoverNewMatches(mergedMatches, activePlayers);
      }

      if (this.config.rankBroadSwitch && playersData.length > 0) {
        await this.detectRankChanges(playersData, activePlayers);
      }
    } catch (error) {
      handleError(error, this.logger, this.ctx.dota2tracker.i18n, this.ctx.config);
    }
  }

  /**
   * 合并主源（Stratz）与侧载源（Steam）发现的对局，保留 lobbyType 并按 steamAccount.id 去重玩家列表
   */
  private mergeDiscoveredMatches(primary: DiscoveredMatch[], secondary: DiscoveredMatch[]): DiscoveredMatch[] {
    const merged = new Map<number, DiscoveredMatch>();
    for (const match of [...primary, ...secondary]) {
      if (!match?.id) continue;
      const existing = merged.get(match.id);
      if (!existing) {
        const seenPlayers = new Set<number>();
        const uniquePlayers = (match.players || []).filter((p) => {
          const id = p.steamAccount.id;
          if (seenPlayers.has(id)) return false;
          seenPlayers.add(id);
          return true;
        });
        merged.set(match.id, { ...match, players: uniquePlayers });
        continue;
      }
      const playerIds = new Set(existing.players.map((p) => p.steamAccount.id));
      for (const p of match.players || []) {
        if (!playerIds.has(p.steamAccount.id)) {
          playerIds.add(p.steamAccount.id);
          existing.players.push(p);
        }
      }
      if (!existing.gameMode && match.gameMode) {
        existing.gameMode = match.gameMode;
      }
      if (!existing.lobbyType && match.lobbyType) {
        existing.lobbyType = match.lobbyType;
      }
      if (existing.steamLobbyType == null && match.steamLobbyType != null) {
        existing.steamLobbyType = match.steamLobbyType;
      }
      if (!existing.startDateTime && match.startDateTime) {
        existing.startDateTime = match.startDateTime;
      }
    }
    return Array.from(merged.values());
  }

  /**
   * 逐个调用 Steam GetMatchHistory 发现最新比赛，并缓存 match_id -> match_seq_num
   */
  private async discoverViaSteam(uniqueSteamIds: number[]): Promise<DiscoveredMatch[]> {
    const discovered: DiscoveredMatch[] = [];
    for (const steamId of uniqueSteamIds) {
      try {
        const history = await this.ctx.dota2tracker.valveAPI.queryMatchHistory(steamId, 1);
        if (history.isAnonymous) continue;
        const latestMatch = history.matches[0];
        if (!latestMatch?.match_id) continue;

        this.ctx.dota2tracker.cache.setMatchSeqNum(latestMatch.match_id, latestMatch.match_seq_num);
        discovered.push({
          id: latestMatch.match_id,
          startDateTime: latestMatch.start_time,
          steamLobbyType: latestMatch.lobby_type,
          players: (latestMatch.players || [])
            .filter((p) => p.account_id && p.account_id !== STEAM_ANONYMOUS_ACCOUNT_ID)
            .map((p) => ({ steamAccount: { id: p.account_id } })),
        });
      } catch (error) {
        // 单个玩家查询失败时记录日志，不阻断其余玩家的追踪
        handleError(error, this.logger, this.ctx.dota2tracker.i18n, this.ctx.config);
      }
    }
    return discovered;
  }

  private async discoverNewMatches(discoveredMatches: DiscoveredMatch[], activePlayers: dt_subscribed_players[]) {
    const sendedMatchIds = await this.ctx.dota2tracker.cache.getSendedMatchIds();
    const lastMatches = discoveredMatches
      .filter((match) => match && match.id)
      .filter((item, index, self) => index === self.findIndex((t) => t.id === item.id)) // 根据match.id去重
      .filter((match) => DateTime.fromSeconds(match.startDateTime) > DateTime.now().minus({ days: 1 })) // 排除1天以前的比赛，防止弃坑数年群友绑定时突然翻出上古战报
      .filter((match) => !this.ctx.dota2tracker.parsePolling.isPending(match.id)) // 判断是否已加入待发布列表
      .filter((match) => !sendedMatchIds.has(match.id)); // 过滤掉已经发布过的比赛
    for (const match of lastMatches) {
      // 活动模式暂不进入常规 PVP 战报渲染队列（避免模板与数据失真），仅记录一次日志
      if (isEventMatch({ gameMode: match.gameMode, lobbyType: match.lobbyType, lobby_type: match.steamLobbyType })) {
        if (!this.skippedEventMatchIds.has(match.id)) {
          this.skippedEventMatchIds.add(match.id);
          this.logger.info(`检测到活动模式比赛 ${match.id} (gameMode=${match.gameMode}, lobbyType=${match.lobbyType ?? match.steamLobbyType})，暂跳过常规战报推送。`);
        }
        continue;
      }
      // 1. 找出这场比赛里，有哪些是我们关心的“活跃玩家”
      const steamIdsInMatch = new Set(match.players.map((p) => p.steamAccount.id));
      const relevantActivePlayers = activePlayers.filter((p) => steamIdsInMatch.has(p.steamId));

      // 如果这场比赛里没有任何我们订阅的玩家，就直接跳过，处理下一场
      if (!relevantActivePlayers.length) {
        continue;
      }

      // 2. 将这些玩家【按他们所在的频道】进行分组
      const playersByGuild = new Map<string, { guildInfo: { platform: string; channelId: string }; players: PlayerContext[] }>();
      for (const player of relevantActivePlayers) {
        const guildKey = `${player.platform}:${player.channelId}`;
        if (!playersByGuild.has(guildKey)) {
          playersByGuild.set(guildKey, {
            guildInfo: { platform: player.platform, channelId: player.channelId },
            players: [],
          });
        }
        playersByGuild.get(guildKey).players.push({
          steamId: player.steamId,
          nickname: player.nickName,
        });
      }

      const messageToLogger: { platform: string; guildId: string; players: PlayerContext[] }[] = [];

      // 3. 为每个群组创建对应的 Subscriber 对象
      const subscribers: PendingMatchSubscriber[] = [];
      for (const [key, { guildInfo, players }] of playersByGuild.entries()) {
        const languageTag = await this.ctx.dota2tracker.i18n.getLanguageTag({ channelId: guildInfo.channelId });

        const subscriber = this.ctx.dota2tracker.parsePolling.createSubscriberByAutomatic({
          type: "GUILD",
          ...guildInfo,
          languageTag: languageTag,
          relevantPlayers: players,
        });

        messageToLogger.push({
          platform: guildInfo.platform,
          guildId: guildInfo.channelId,
          players,
        });

        subscribers.push(subscriber);
      }

      // 4. 如果确实生成了有效的订阅者，就调用 add
      if (subscribers.length > 0) {
        this.ctx.dota2tracker.parsePolling.add(match.id, subscribers);
        this.logger.info(this.ctx.dota2tracker.i18n.gt("dota2tracker.logger.match_tracked", { messageToLogger, match }));
      }
    }
  }

  private async detectRankChanges(playersData: graphql.PlayersLastmatchRankinfoQuery["players"], activePlayers: dt_subscribed_players[]) {
    // 创建最新的 steamId -> rank 的 Map
    const rankMap = new Map<number, { rank: number; leader: number }>();
    for (const player of playersData) {
      rankMap.set(player.steamAccount.id, {
        rank: player.steamAccount.seasonRank,
        leader: player.steamAccount.seasonLeaderboardRank,
      });
    }

    // 遍历已绑定玩家列表，判断段位是否变动
    for (let subPlayer of activePlayers) {
      if (subPlayer.rank.rank !== rankMap.get(subPlayer.steamId)?.rank || subPlayer.rank.leader !== rankMap.get(subPlayer.steamId)?.leader) {
        // 此条判断语句为旧版本dotatracker准备，旧版升到新版后subPlayer.rank为空对象，此时为第一次绑定段位信息，所以不进行播报
        if (Object.keys(subPlayer.rank).length != 0) {
          const ranks = ["prevRank", "currRank"].reduce((acc, key) => {
            const source = key === "prevRank" ? subPlayer.rank : rankMap.get(subPlayer.steamId);
            acc[key] = {
              medal: parseInt(source.rank?.toString().split("")[0] ?? "0"),
              star: parseInt(source.rank?.toString().split("")[1] ?? "0"),
              leader: source.leader,
              inTop100: source.leader ? (source.leader <= 10 ? "8c" : source.leader <= 100 ? "8b" : undefined) : undefined,
            };
            return acc;
          }, {});
          const prevRank = ranks["prevRank"];
          const currRank = ranks["currRank"];
          if (prevRank.medal !== currRank.medal || (prevRank.star !== currRank.star && this.config.rankBroadStar) || (prevRank.leader !== currRank.leader && this.config.rankBroadLeader)) {
            let guildMember;
            try {
              // 被封禁/退出的群会抛出异常，此处捕获以避免中断整个段位变动检测循环
              guildMember = await this.ctx.bots.find((bot) => bot.platform == subPlayer.platform)?.getGuildMember?.(subPlayer.channelId, subPlayer.userId);
            } catch (error) {
              this.logger.warn(this.ctx.dota2tracker.i18n.gt("dota2tracker.logger.fetch_guilds_failed") + error);
            }
            const name = subPlayer.nickName ?? guildMember?.nick ?? playersData.find((player) => player.steamAccount.id == subPlayer.steamId)?.steamAccount.name ?? String(subPlayer.steamId);
            const languageTag = await this.ctx.dota2tracker.i18n.getLanguageTag({ channelId: subPlayer.channelId });
            if (this.config.rankBroadFun === true) {
              // 整活播报
              const img = await this.ctx.dota2tracker.view.renderToImageByFile(
                {
                  name,
                  avatar: guildMember?.avatar ?? playersData.find((player) => subPlayer.steamId == player.steamAccount.id).steamAccount.avatar,
                  isRising:
                    rankMap.get(subPlayer.steamId).rank > subPlayer.rank.rank ||
                    (rankMap.get(subPlayer.steamId).rank == subPlayer.rank.rank && rankMap.get(subPlayer.steamId).leader < subPlayer.rank.leader) ||
                    (rankMap.get(subPlayer.steamId).leader > 0 && subPlayer.rank.leader == null),
                  prevRank,
                  currRank,
                  date: DateTime.now().toFormat(languageTag === "zh-CN" ? "yyyy/MM/dd HH时mm分" : "yyyy/MM/dd HH:mm"),
                },
                "rank_fun",
                TemplateType.Rank,
                languageTag,
              );
              await this.ctx.broadcast([`${subPlayer.platform}:${subPlayer.channelId}`], img);
            } else {
              // 常规播报
              // const message = `群友 ${name} 段位变动：${$t(languageTag, "dota2tracker.template.ranks." + prevRank.medal)}${prevRank.star} → ${$t(languageTag, "dota2tracker.template.ranks." + currRank.medal)}${currRank.star} `;
              const message = this.ctx.dota2tracker.messageBuilder.buildRankChangedMessage(languageTag, name, prevRank, currRank);
              await this.ctx.broadcast([`${subPlayer.platform}:${subPlayer.channelId}`], message);
            }
            // 更新玩家的数据记录
            this.ctx.dota2tracker.database.setPlayerRank(subPlayer.id, rankMap.get(subPlayer.steamId));
            this.logger.info(this.ctx.dota2tracker.i18n.gt("dota2tracker.logger.rank_sent", { platform: subPlayer.platform, guildId: subPlayer.channelId, player: { nickName: subPlayer.nickName, steamId: subPlayer.steamId } }));
          }
        } else {
          this.ctx.dota2tracker.database.setPlayerRank(subPlayer.id, rankMap.get(subPlayer.steamId));
        }
      }
    }
  }
}
