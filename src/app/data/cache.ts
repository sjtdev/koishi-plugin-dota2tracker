import {} from "@koishijs/cache";
import * as graphql from "../../@types/graphql-generated";
import { ItemList, WeeklyHeroMeta } from "./types";
import { DAYS_30 } from "../common/constants";
import { Context, Service } from "koishi";
import { DateTime } from "luxon";
import { Config } from "../../config";

declare module "@koishijs/cache" {
  interface Tables {
    dt_itemlist_constants: { itemList: ItemList; gameVersion: string };
    dt_previous_query_results: { data: graphql.MatchInfoQuery; pluginVersion: string };
    dt_sended_match_id: undefined;
    dt_match_seq_num: number;
    dt_weekly_metadata: WeeklyHeroMeta;
    dt_opendota_api_request_log: { count: number; request: string };
    dt_patch_notes: any;
  }
}

export class CacheService extends Service<Config> {
  constructor(ctx: Context) {
    super(ctx, "dota2tracker.cache", true);
    this.config = ctx.config;
  }

  private get msUntilUTCEndOfDay() {
    const now = DateTime.utc();
    const endOfDay = now.endOf("day");
    const ttl = endOfDay.diff(now).toMillis();
    return ttl;
  }

  addOpendotaAPIRequestLog(request: string, count: number = 1) {
    this.ctx.cache.set("dt_opendota_api_request_log", String(Date.now()), { count, request }, this.msUntilUTCEndOfDay);
    // if (this.config.enableConsole) this.ctx.console.services["apiCount"].refresh();
  }

  async getTodayOpendotaAPIRequestCount() {
    let count = 0;
    for await (const value of this.ctx.cache.values("dt_opendota_api_request_log")) {
      count += value.count;
    }
    return count;
  }

  setWweeklyMetaCache(key: string, value: WeeklyHeroMeta) {
    this.ctx.cache.set("dt_weekly_metadata", key, value, this.msUntilUTCEndOfDay);
  }

  async getWeeklyMetaCache(key: string): Promise<WeeklyHeroMeta> {
    return this.ctx.cache.get("dt_weekly_metadata", key);
  }

  setPatchNoteCache(key: string, value: any) {
    this.ctx.cache.set("dt_patch_notes", key, value, 3600 * 1000 * 6); // 6小时缓存
  }

  async getPatchNoteCache(key: string): Promise<any> {
    return this.ctx.cache.get("dt_patch_notes", key);
  }

  cacheItemListConstants(languageTag: string, itemList: ItemList, gameVersion: string) {
    this.ctx.cache.set("dt_itemlist_constants", languageTag, {
      gameVersion,
      itemList,
    });
  }

  async getItemListConstants(languageTag: string) {
    return this.ctx.cache.get("dt_itemlist_constants", languageTag);
  }

  async getMatchCache(matchId: string | number) {
    return this.ctx.cache.get("dt_previous_query_results", String(matchId));
  }

  setMatchCache(matchId: string | number, matchQuery: any, pluginVersion: string) {
    this.ctx.cache.set("dt_previous_query_results", String(matchQuery.match.id), { data: matchQuery, pluginVersion }, DAYS_30);
  }

  markMatchAsSended(matchId: string | number) {
    this.ctx.cache.set("dt_sended_match_id", String(matchId), undefined, DAYS_30);
  }

  deleteMatchCache(matchId: string | number) {
    this.ctx.cache.delete("dt_previous_query_results", String(matchId));
  }

  /**
   * 缓存 matchId -> match_seq_num 映射，用于后续通过 Steam GetMatchHistoryBySequenceNum 拉取基础战报
   */
  setMatchSeqNum(matchId: string | number, matchSeqNum: number) {
    if (!matchId || !matchSeqNum) return;
    this.ctx.cache.set("dt_match_seq_num", String(matchId), Number(matchSeqNum), DAYS_30);
  }

  async getMatchSeqNum(matchId: string | number): Promise<number | undefined> {
    return this.ctx.cache.get("dt_match_seq_num", String(matchId));
  }
  /**
   * 获取所有近期已发送过的比赛ID。
   * @returns 返回一个包含所有已发送ID的 Set，便于高效查询。
   */
  public async getSendedMatchIds(): Promise<Set<number>> {
    const sendedIds = new Set<number>();
    // 迭代所有符合前缀的 key
    for await (const key of this.ctx.cache.keys("dt_sended_match_id")) {
      sendedIds.add(Number(key));
    }
    return sendedIds;
  }

}
