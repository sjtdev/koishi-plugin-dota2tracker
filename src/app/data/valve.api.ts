import axios, { AxiosInstance, AxiosRequestConfig } from "axios";
import { Context, Service } from "koishi";
import { HttpsProxyAgent } from "https-proxy-agent";
import { processFetchError } from "../common/error";
import { MiniQueue } from "../common/miniqueue";
import { Config, ProxyTarget } from "../../config";

// Steam 匿名玩家的固定 32 位 account_id 占位值
export const STEAM_ANONYMOUS_ACCOUNT_ID = 4294967295;
const STEAM_ID_64_BASE = 76561197960265728n;

export interface SteamMatchHistoryPlayer {
  account_id: number;
  player_slot: number;
  team_number?: number;
  team_slot?: number;
  hero_id: number;
}

export interface SteamMatchHistoryMatch {
  match_id: number;
  match_seq_num: number;
  start_time: number;
  lobby_type: number;
  radiant_team_id?: number;
  dire_team_id?: number;
  players: SteamMatchHistoryPlayer[];
}

export interface SteamMatchHistoryResult {
  status: number;
  isAnonymous: boolean;
  matches: SteamMatchHistoryMatch[];
}

export interface SteamAdditionalUnit {
  unitname?: string;
  item_0: number;
  item_1: number;
  item_2: number;
  item_3: number;
  item_4: number;
  item_5: number;
  backpack_0: number;
  backpack_1: number;
  backpack_2: number;
  item_neutral?: number;
}

export interface SteamMatchDetailPlayer {
  account_id: number;
  player_slot: number;
  team_number?: number;
  team_slot?: number;
  hero_id: number;
  hero_variant?: number;
  item_0: number;
  item_1: number;
  item_2: number;
  item_3: number;
  item_4: number;
  item_5: number;
  backpack_0: number;
  backpack_1: number;
  backpack_2: number;
  item_neutral?: number;
  item_neutral2?: number;
  kills: number;
  deaths: number;
  assists: number;
  leaver_status: number;
  last_hits: number;
  denies: number;
  gold_per_min: number;
  xp_per_min: number;
  level: number;
  net_worth?: number;
  hero_damage?: number;
  tower_damage?: number;
  hero_healing?: number;
  gold?: number;
  gold_spent?: number;
  scaled_hero_damage?: number;
  scaled_tower_damage?: number;
  scaled_hero_healing?: number;
  custom_game?: { team: number; winner: boolean };
  additional_units?: SteamAdditionalUnit[];
}

export interface SteamMatchDetail {
  match_id: number;
  match_seq_num: number;
  radiant_win: boolean;
  duration: number;
  pre_game_duration?: number;
  start_time: number;
  tower_status_radiant?: number;
  tower_status_dire?: number;
  barracks_status_radiant?: number;
  barracks_status_dire?: number;
  cluster?: number;
  first_blood_time?: number;
  lobby_type: number;
  human_players?: number;
  leagueid?: number;
  game_mode: number;
  radiant_score?: number;
  dire_score?: number;
  picks_bans?: { is_pick: boolean; hero_id: number; team: number; order: number }[];
  players: SteamMatchDetailPlayer[];
}

export class ValveAPI extends Service<Config> {
  private readonly baseURL: string = "https://www.dota2.com/datafeed";
  private readonly steamBaseURL: string = "https://api.steampowered.com";
  private readonly queue: MiniQueue;
  private readonly http: AxiosInstance;
  private readonly steamHttp: AxiosInstance;
  private readonly abortController = new AbortController();

  constructor(ctx: Context) {
    super(ctx, "dota2tracker.valve-api", true);
    // 实例化 config
    this.config = ctx.config;
    this.queue = new MiniQueue(ctx, { interval: 200 });
    this.http = axios.create({ timeout: 15000, signal: this.abortController.signal, baseURL: this.baseURL });
    this.steamHttp = axios.create({ timeout: 15000, signal: this.abortController.signal, baseURL: this.steamBaseURL });
    ctx.on("dispose", () => this.dispose());
  }

  dispose() {
    this.queue.dispose();
    this.abortController.abort();
  }

  /**
   * 判断是否已开启 Steam Web API 源并配置了非空 API Key
   */
  public isSteamApiEnabled(): boolean {
    return Boolean(this.config.enableSteamApiSource && this.config.STEAM_API_KEY?.trim());
  }

  // 构建通用 axios 代理配置（按数据源区分是否应用代理）
  private buildAxiosConfig(target: ProxyTarget, params: Record<string, any> = {}): AxiosRequestConfig {
    const config: AxiosRequestConfig = {
      headers: {},
      httpAgent: undefined,
      httpsAgent: undefined,
      params,
    };
    const useProxy = Boolean(this.config.proxyAddress) && (this.config.proxyTargets == null || this.config.proxyTargets.includes(target));
    if (useProxy) {
      config.httpsAgent = new HttpsProxyAgent(this.config.proxyAddress);
      config.httpAgent = new HttpsProxyAgent(this.config.proxyAddress);
    }
    return config;
  }

  // 提取通用的 datafeed 请求方法
  private async fetchData(path: string, languageTag?: string) {
    return this.queue.add(async () => {
      const params: Record<string, any> = {};
      if (languageTag) {
        params.language = this.ctx.dota2tracker.i18n.getValveLanguageTag(languageTag);
      }
      const config = this.buildAxiosConfig("valve", params);

      try {
        const response = await this.http.get(path, config);
        return response.data;
      } catch (error) {
        processFetchError(error, this.name, path);
      }
    });
  }

  // 请求 Steam Web API（自动附加 key 参数并复用限流队列与代理配置）
  private async fetchSteamApi(path: string, params: Record<string, any> = {}) {
    const apiKey = this.config.STEAM_API_KEY?.trim();
    if (!apiKey) {
      throw new Error("Steam Web API Key is not configured.");
    }
    return this.queue.add(async () => {
      const config = this.buildAxiosConfig("steam", { ...params, key: apiKey });
      try {
        const response = await this.steamHttp.get(path, config);
        return response.data;
      } catch (error) {
        processFetchError(error, "SteamAPI", path);
      }
    });
  }

  /**
   * 通过 Steam GetMatchHistory 获取玩家最近比赛列表（含 match_seq_num）
   * status === 15 表示该玩家关闭了公开比赛数据
   */
  async queryMatchHistory(accountId: number, matchesRequested = 1): Promise<SteamMatchHistoryResult> {
    const data = await this.fetchSteamApi("/IDOTA2Match_570/GetMatchHistory/v1/", {
      account_id: accountId,
      matches_requested: matchesRequested,
    });
    const result = data?.result;
    if (!result) {
      return { status: 0, isAnonymous: false, matches: [] };
    }
    if (result.status === 15) {
      return { status: 15, isAnonymous: true, matches: [] };
    }
    return {
      status: result.status ?? 0,
      isAnonymous: false,
      matches: Array.isArray(result.matches) ? result.matches : [],
    };
  }

  /**
   * 通过 match_seq_num 调用 Steam GetMatchHistoryBySequenceNum 获取基础比赛结算数据
   * 若传入 targetMatchId，则会校验返回对局 ID 是否一致
   */
  async queryMatchBySequenceNum(matchSeqNum: number, targetMatchId?: number): Promise<SteamMatchDetail | undefined> {
    const data = await this.fetchSteamApi("/IDOTA2Match_570/GetMatchHistoryBySequenceNum/v1/", {
      start_at_match_seq_num: matchSeqNum,
      matches_requested: 1,
    });
    const matches: SteamMatchDetail[] = Array.isArray(data?.result?.matches) ? data.result.matches : [];
    if (matches.length === 0) return undefined;
    if (targetMatchId != null) {
      return matches.find((m) => Number(m.match_id) === Number(targetMatchId));
    }
    return matches[0];
  }

  /**
   * 批量通过 ISteamUser/GetPlayerSummaries 获取玩家当前 Steam 昵称映射（account_id -> personaname）
   */
  async queryPlayerSummaries(accountIds: number[]): Promise<Map<number, string>> {
    const nameMap = new Map<number, string>();
    const validIds = [...new Set(accountIds.filter((id) => Number.isInteger(id) && id > 0 && id !== STEAM_ANONYMOUS_ACCOUNT_ID))];
    if (validIds.length === 0) return nameMap;

    const chunkSize = 100;
    for (let i = 0; i < validIds.length; i += chunkSize) {
      const chunk = validIds.slice(i, i + chunkSize);
      const steamIds64 = chunk.map((id) => (BigInt(id) + STEAM_ID_64_BASE).toString()).join(",");
      const data = await this.fetchSteamApi("/ISteamUser/GetPlayerSummaries/v2/", { steamids: steamIds64 });
      const players: { steamid: string; personaname?: string }[] = data?.response?.players ?? [];
      for (const p of players) {
        if (!p.steamid || !p.personaname) continue;
        const accountId = Number(BigInt(p.steamid) - STEAM_ID_64_BASE);
        nameMap.set(accountId, p.personaname);
      }
    }
    return nameMap;
  }

  async queryHeroDetailsFromValve(heroId: number, languageTag = "zh-CN") {
    // 路径中不再拼接 language
    const data = await this.fetchData(`/herodata?hero_id=${heroId}`, languageTag);
    return data.result.data.heroes[0];
  }

  async queryItemListFromValve(languageTag = "zh-CN"): Promise<any[]> {
    const data = await this.fetchData(`/itemlist`, languageTag);
    return data.result.data.itemabilities;
  }

  async queryItemDetailsFromValve(itemId: number, languageTag = "zh-CN") {
    const data = await this.fetchData(`/itemdata?item_id=${itemId}`, languageTag);
    return data.result.data.items[0];
  }

  async queryPatchList(): Promise<any[]> {
    const data = await this.fetchData("/patchnoteslist", undefined);
    return data.patches;
  }

  async queryPatchNotes(version: string, languageTag = "zh-CN"): Promise<any> {
    const data = await this.fetchData(`/patchnotes?version=${version}`, languageTag);
    return data;
  }

  async queryLastPatchNumber(): Promise<string> {
    const patches = await this.queryPatchList();
    return patches.at(-1).patch_number;
  }
}
