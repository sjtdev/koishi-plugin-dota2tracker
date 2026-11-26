# 总结模板展示

## 日报

<ImageViewer src="generated/daily.png" />

日报中的高光卡片类似于 [模板#称号系统](./template#称号系统-match-1-match-2)，每张高光卡片对应一项称号，根据下方表格列举项从当日战报数据中进行筛选，所有卡片均需要满足条件才会进行展示；若当日没有任何高光卡片满足条件，则展示兜底卡片`平平无奇`。

| 卡片 | 对应称号 | 条件 |
| :---: | :---: | :--- |
|<span style="color: #e8bc56;">全场最佳</span>|<span style="color: #FFA500;">MVP</span>|胜场且单场 MVP 分数 > 当场 10 名玩家 MVP 平均分 × 1，取最高场次|
|<span style="color: #ff3c3c;">头号战犯</span>|-|败场且单场 MVP 分数 < 当场 10 名玩家 MVP 平均分的 25%，取占比最低场次|
|<span style="color: #FFD700;">家里有矿</span>|<span style="color: #FFD700;">富</span>|单场总财产 > 30000，取最高场次|
|<span style="color: #ec4899;">暴力输出</span>|<span style="color: #CC0088;">爆</span>|单场英雄伤害 > 40000，取最高场次|
|<span style="color: #f43f5e;">斩敌无数</span>|<span style="color: #DD0000;">破</span>|单场击杀数 >= 14，取最高场次（相同时取英雄伤害最高）|
|<span style="color: #a78bfa;">灰色头像</span>|<span style="color: #CCCCCC;">鬼</span>|单场死亡数 >= 13，取最高场次（相同时取总财产最低）|
|<span style="color: #00e5ff;">无私奉献</span>|<span style="color: #20B2AA;">辅</span>|单场辅助分数 > 1800，取最高场次|
|<span style="color: #f97316;">拆迁队长</span>|<span style="color: #FEDCBA;">拆</span>|单场建筑伤害 > 12000，取最高场次|
|<span style="color: #0bda5b;">救死扶伤</span>|<span style="color: #00FF00;">奶</span>|单场治疗量 > 10000，取最高场次|
|<span style="color: #84a1c7;">叹息之墙</span>|<span style="color: #84A1C7;">耐</span>|单场承受伤害 > 42000，取最高场次|
|<span style="color: #94a3b8;">查无此人</span>|<span style="color: #DDDDDD;">摸</span>|对局时长超过 15 分钟且单场参战率 < 35%，取最低场次（相同时取击杀+助攻与英雄伤害最低）|

MVP分数、辅助分数算法请见 [模板#称号系统](./template#称号系统-match-1-match-2)
