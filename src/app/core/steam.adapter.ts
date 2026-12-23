import { Context, Service } from "koishi";
import { MatchInfoQuery, MatchLaneType, MatchPlayerPositionType } from "../../@types/graphql-generated";
import { STEAM_ANONYMOUS_ACCOUNT_ID, SteamMatchDetail } from "../data/valve.api";
import { convertGameMode, convertLeaverStatus, convertLobbyType } from "./opendota.adapter";

/**
 * 统一判断比赛是否属于活动模式（如迷乱奇境等，对应 game_mode === 19 或 lobby_type === 12 或 GraphQL 枚举 EVENT）
 */
export function isEventMatch(match: {
  gameMode?: string | null;
  lobbyType?: string | null;
  game_mode?: number | null;
  lobby_type?: number | null;
}): boolean {
  if (!match) return false;
  return match.game_mode === 19 || match.lobby_type === 12 || match.gameMode === "EVENT" || match.lobbyType === "EVENT";
}

/**
 * 将 Steam GetMatchHistoryBySequenceNum 返回的基础比赛数据转换为插件统一的 MatchInfoQuery["match"] 结构
 */
export class SteamAdapter extends Service {
  constructor(ctx: Context) {
    super(ctx, "dota2tracker.steam-adapter", true);
  }

  transform(match: SteamMatchDetail, playerNames?: Map<number, string>): MatchInfoQuery["match"] {
    const dotaconstants = this.ctx.dota2tracker.dotaconstants;

    const players = (match.players || []).map((p) => {
      const heroMeta = dotaconstants.heroes[p.hero_id];
      const heroName = heroMeta?.name ?? `npc_dota_hero_unknown_${p.hero_id}`;
      const shortName = heroName.replace(/^npc_dota_hero_/, "");
      const isAnonymous = !p.account_id || p.account_id === STEAM_ANONYMOUS_ACCOUNT_ID;
      const displayName = isAnonymous ? "Anonymous" : playerNames?.get(p.account_id) || String(p.account_id);
      const isRadiant = (p.player_slot & 0x80) === 0;
      const additionalUnit = p.additional_units?.[0];

      return {
        steamAccountId: isAnonymous ? null : p.account_id,
        steamAccount: {
          name: displayName,
          seasonRank: null,
          seasonLeaderboardRank: null,
        },
        level: p.level ?? 0,
        hero: {
          id: p.hero_id,
          name: heroName,
          shortName,
        },
        variant: p.hero_variant ?? null,
        dotaPlus: null,
        leaverStatus: convertLeaverStatus(p.leaver_status),
        partyId: null,
        position: MatchPlayerPositionType.Unknown,
        playerSlot: p.player_slot,
        lane: MatchLaneType.Unknown,
        imp: 0,
        kills: p.kills ?? 0,
        deaths: p.deaths ?? 0,
        assists: p.assists ?? 0,
        isRadiant,
        networth: p.net_worth ?? p.gold ?? 0,
        item0Id: p.item_0 || null,
        item1Id: p.item_1 || null,
        item2Id: p.item_2 || null,
        item3Id: p.item_3 || null,
        item4Id: p.item_4 || null,
        item5Id: p.item_5 || null,
        backpack0Id: p.backpack_0 || null,
        backpack1Id: p.backpack_1 || null,
        backpack2Id: p.backpack_2 || null,
        neutral0Id: p.item_neutral || null,
        heroDamage: p.hero_damage ?? 0,
        towerDamage: p.tower_damage ?? 0,
        numLastHits: p.last_hits ?? 0,
        numDenies: p.denies ?? 0,
        goldPerMinute: p.gold_per_min ?? 0,
        experiencePerMinute: p.xp_per_min ?? 0,
        heroHealing: p.hero_healing ?? 0,
        isRandom: false,
        // 保持 stats 为非空对象，避免 MatchService.extendMatchData 访问 player.stats.matchPlayerBuffEvent 时报错
        stats: {
          matchPlayerBuffEvent: [],
          networthPerMinute: null,
          experiencePerMinute: null,
          killEvents: [],
          deathEvents: [],
          assistEvents: [],
          heroDamageReport: null,
          itemPurchases: [],
          campStack: null,
        },
        additionalUnit: additionalUnit
          ? {
              item0Id: additionalUnit.item_0 || null,
              item1Id: additionalUnit.item_1 || null,
              item2Id: additionalUnit.item_2 || null,
              item3Id: additionalUnit.item_3 || null,
              item4Id: additionalUnit.item_4 || null,
              item5Id: additionalUnit.item_5 || null,
              backpack0Id: additionalUnit.backpack_0 || null,
              backpack1Id: additionalUnit.backpack_1 || null,
              backpack2Id: additionalUnit.backpack_2 || null,
              neutral0Id: additionalUnit.item_neutral || null,
            }
          : null,
      };
    });

    return {
      id: match.match_id,
      didRadiantWin: match.radiant_win,
      lobbyType: convertLobbyType(match.lobby_type, dotaconstants),
      gameMode: convertGameMode(match.game_mode, dotaconstants),
      regionId: null,
      parsedDateTime: null,
      startDateTime: match.start_time,
      endDateTime: match.start_time + (match.duration ?? 0),
      actualRank: null,
      rank: null,
      averageRank: null,
      durationSeconds: match.duration ?? 0,
      topLaneOutcome: null,
      midLaneOutcome: null,
      bottomLaneOutcome: null,
      radiantKills: null,
      direKills: null,
      radiantNetworthLeads: null,
      radiantExperienceLeads: null,
      winRates: null,
      towerStatusRadiant: match.tower_status_radiant ?? null,
      towerStatusDire: match.tower_status_dire ?? null,
      barracksStatusRadiant: match.barracks_status_radiant ?? null,
      barracksStatusDire: match.barracks_status_dire ?? null,
      playbackData: null,
      players,
      pickBans: (match.picks_bans || []).map((pb) => ({
        isPick: pb.is_pick,
        heroId: pb.is_pick ? pb.hero_id : null,
        bannedHeroId: pb.is_pick ? null : pb.hero_id,
        order: pb.order,
      })),
    };
  }
}
