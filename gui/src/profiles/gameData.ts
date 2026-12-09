// Generated from public Splatoon 3 data; do not edit by hand.
// Regenerate with: cd gui && npm run generate:game-data
//
// Sources:
// - Stages, rules, bosses: https://splatoon3.ink/data/locale/{zh-CN,en-US,ja-JP}.json
//   keyed by SplatNet IDs (base64 of "VsStage-<n>" / "VsRule-<n>" / "CoopEnemy-<n>").
// - Weapons: Leanny/splat3 WeaponInfoMain (v1200) + CNzh/USen/JPja language
//   files; the numeric SplatNet weapon id maps through the Japanese label/codename.
//
// Keys are the stable IDs found in exported battle JSON, so the UI can show
// localized names even when the export was written in another language.
// Unknown IDs fall back to the name stored in the export.

export type GameNames = {
  zh: string;
  en: string;
  ja: string;
};

export const STAGE_NAMES: Record<string, GameNames> = {
  "Q29vcFN0YWdlLS0x": {
    "zh": "各地同时发生",
    "en": "各地同时发生",
    "ja": "各地で同時発生"
  },
  "Q29vcFN0YWdlLTE=": {
    "zh": "鲑坝",
    "en": "Spawning Grounds",
    "ja": "シェケナダム"
  },
  "Q29vcFN0YWdlLTEwMA==": {
    "zh": "醋饭海洋世界",
    "en": "醋饭海洋世界",
    "ja": "スメーシーワールド"
  },
  "Q29vcFN0YWdlLTEwMg==": {
    "zh": "海女美术大学",
    "en": "Inkblot Art Academy",
    "ja": "海女美術大学"
  },
  "Q29vcFN0YWdlLTEwMw==": {
    "zh": "竹蛏疏洪道",
    "en": "竹蛏疏洪道",
    "ja": "マテガイ放水路"
  },
  "Q29vcFN0YWdlLTEwNA==": {
    "zh": "鱼露遗迹",
    "en": "鱼露遗迹",
    "ja": "ナンプラー遺跡"
  },
  "Q29vcFN0YWdlLTEwNQ==": {
    "zh": "塔拉波特购物公园",
    "en": "塔拉波特购物公园",
    "ja": "タラポートショッピングパーク"
  },
  "Q29vcFN0YWdlLTEwNg==": {
    "zh": "鳗鲶区",
    "en": "鳗鲶区",
    "ja": "ゴンズイ地区"
  },
  "Q29vcFN0YWdlLTEwNw==": {
    "zh": "蛮颓大巨蛋",
    "en": "蛮颓大巨蛋",
    "ja": "蛮颓大巨蛋"
  },
  "Q29vcFN0YWdlLTI=": {
    "zh": "新卷堡",
    "en": "Sockeye Station",
    "ja": "アラマキ砦"
  },
  "Q29vcFN0YWdlLTQ=": {
    "zh": "时不知鲑烟熏工房",
    "en": "Salmonid Smokeyard",
    "ja": "トキシラズいぶし工房"
  },
  "Q29vcFN0YWdlLTY=": {
    "zh": "漂浮落难船",
    "en": "Marooner's Bay",
    "ja": "難破船ドン・ブラコ"
  },
  "Q29vcFN0YWdlLTc=": {
    "zh": "麦年海洋发电所",
    "en": "Gone Fission Hydroplant",
    "ja": "ムニ・エール海洋発電所"
  },
  "Q29vcFN0YWdlLTg=": {
    "zh": "生筋子系统交流道遗址",
    "en": "Jammin' Salmon Junction",
    "ja": "すじこジャンクション跡"
  },
  "Q29vcFN0YWdlLTk=": {
    "zh": "鲑鱼心脏斗技场",
    "en": "Bonerattle Arena",
    "ja": "どんぴこ闘技場"
  },
  "VnNTdGFnZS00": {
    "zh": "竹蛏疏洪道",
    "en": "Undertow Spillway",
    "ja": "マテガイ放水路"
  },
  "VnNTdGFnZS01": {
    "zh": "鱼露遗迹",
    "en": "Um'ami Ruins",
    "ja": "ナンプラー遺跡"
  },
  "VnNTdGFnZS02": {
    "zh": "鱼肉碎金属",
    "en": "Mincemeat Metalworks",
    "ja": "ナメロウ金属"
  },
  "VnNTdGFnZS03": {
    "zh": "臭鱼干温泉",
    "en": "Brinewater Springs",
    "ja": "クサヤ温泉"
  },
  "VnNTdGFnZS04": {
    "zh": "塔拉波特购物公园",
    "en": "Barnacle & Dime",
    "ja": "タラポートショッピングパーク"
  },
  "VnNTdGFnZS05": {
    "zh": "比目鱼住宅区",
    "en": "Flounder Heights",
    "ja": "ヒラメが丘団地"
  },
  "VnNTdGFnZS0x": {
    "zh": "温泉花大峡谷",
    "en": "Scorch Gorge",
    "ja": "ユノハナ大渓谷"
  },
  "VnNTdGFnZS0xMA==": {
    "zh": "真鲭跨海大桥",
    "en": "Hammerhead Bridge",
    "ja": "マサバ海峡大橋"
  },
  "VnNTdGFnZS0xMQ==": {
    "zh": "金眼鲷美术馆",
    "en": "Museum d'Alfonsino",
    "ja": "キンメダイ美術館"
  },
  "VnNTdGFnZS0xMg==": {
    "zh": "鬼头刀SPA度假区",
    "en": "Mahi-Mahi Resort",
    "ja": "マヒマヒリゾート＆スパ"
  },
  "VnNTdGFnZS0xMw==": {
    "zh": "海女美术大学",
    "en": "Inkblot Art Academy",
    "ja": "海女美術大学"
  },
  "VnNTdGFnZS0xNA==": {
    "zh": "鲟鱼造船厂",
    "en": "Sturgeon Shipyard",
    "ja": "チョウザメ造船"
  },
  "VnNTdGFnZS0xNQ==": {
    "zh": "座头购物中心",
    "en": "MakoMart",
    "ja": "ザトウマーケット"
  },
  "VnNTdGFnZS0xNg==": {
    "zh": "醋饭海洋世界",
    "en": "Wahoo World",
    "ja": "スメーシーワールド"
  },
  "VnNTdGFnZS0xNw==": {
    "zh": "昆布赛道",
    "en": "Humpback Pump Track",
    "ja": "コンブトラック"
  },
  "VnNTdGFnZS0xOA==": {
    "zh": "鬼蝠鲼玛利亚号",
    "en": "Manta Maria",
    "ja": "マンタマリア号"
  },
  "VnNTdGFnZS0xOQ==": {
    "zh": "高脚经济特区",
    "en": "Crableg Capital",
    "ja": "タカアシ経済特区"
  },
  "VnNTdGFnZS0y": {
    "zh": "鳗鲶区",
    "en": "Eeltail Alley",
    "ja": "ゴンズイ地区"
  },
  "VnNTdGFnZS0yMA==": {
    "zh": "大比目鱼海运中心",
    "en": "Shipshape Cargo Co.",
    "ja": "オヒョウ海運"
  },
  "VnNTdGFnZS0yMQ==": {
    "zh": "贝见亭",
    "en": "Robo ROM-en",
    "ja": "バイガイ亭"
  },
  "VnNTdGFnZS0yMg==": {
    "zh": "葱鲔鱼煤矿场",
    "en": "Bluefin Depot",
    "ja": "ネギトロ炭鉱"
  },
  "VnNTdGFnZS0yMw==": {
    "zh": "旗鱼机场",
    "en": "Marlin Airport",
    "ja": "カジキ空港"
  },
  "VnNTdGFnZS0yNA==": {
    "zh": "龙宫转运站",
    "en": "Lemuria Hub",
    "ja": "リュウグウターミナル"
  },
  "VnNTdGFnZS0yNg==": {
    "zh": "十路通高架桥下",
    "en": "Urchin Underpass",
    "ja": "デカライン高架下"
  },
  "VnNTdGFnZS0z": {
    "zh": "烟管鱼市场",
    "en": "Hagglefish Market",
    "ja": "ヤガラ市場"
  }
};

export const RULE_NAMES: Record<string, GameNames> = {
  "VnNSdWxlLTA=": {
    "zh": "占地对战",
    "en": "Turf War",
    "ja": "ナワバリバトル"
  },
  "VnNSdWxlLTE=": {
    "zh": "真格区域",
    "en": "Splat Zones",
    "ja": "ガチエリア"
  },
  "VnNSdWxlLTI=": {
    "zh": "真格塔楼",
    "en": "Tower Control",
    "ja": "ガチヤグラ"
  },
  "VnNSdWxlLTM=": {
    "zh": "真格鱼虎对战",
    "en": "Rainmaker",
    "ja": "ガチホコバトル"
  },
  "VnNSdWxlLTQ=": {
    "zh": "真格蛤蜊",
    "en": "Clam Blitz",
    "ja": "ガチアサリ"
  }
};

export const BOSS_NAMES: Record<string, GameNames> = {
  "Q29vcEVuZW15LTI0": {
    "zh": "辰龙",
    "en": "Horrorboros",
    "ja": "タツ"
  },
  "Q29vcEVuZW15LTI1": {
    "zh": "巨颚",
    "en": "Megalodontia",
    "ja": "ジョー"
  },
  "Q29vcEVuZW15LTIz": {
    "zh": "横纲",
    "en": "Cohozuna",
    "ja": "ヨコヅナ"
  },
  "Q29vcEVuZW15LTMw": {
    "zh": "头目联合",
    "en": "Triumvirate",
    "ja": "オカシラ連合"
  },
  "Q29vcEVuZW15LTMx": {
    "zh": "头目：随机",
    "en": "头目：随机",
    "ja": "头目：随机"
  }
};

export const WEAPON_NAMES: Record<string, GameNames> = {
  "0": {
    "zh": "广域标记枪",
    "en": "Sploosh-o-matic",
    "ja": "ボールドマーカー"
  },
  "1": {
    "zh": "广域标记枪 新型",
    "en": "Neo Sploosh-o-matic",
    "ja": "ボールドマーカーネオ"
  },
  "10": {
    "zh": "新叶射击枪",
    "en": "Splattershot Jr.",
    "ja": "わかばシューター"
  },
  "11": {
    "zh": "枫叶射击枪",
    "en": "Custom Splattershot Jr.",
    "ja": "もみじシューター"
  },
  "20": {
    "zh": "窄域标记枪",
    "en": "Splash-o-matic",
    "ja": "シャープマーカー"
  },
  "21": {
    "zh": "窄域标记枪 新型",
    "en": "Neo Splash-o-matic",
    "ja": "シャープマーカーネオ"
  },
  "22": {
    "zh": "窄域标记枪GECK",
    "en": "Splash-o-matic GCK-O",
    "ja": "シャープマーカーGECK"
  },
  "30": {
    "zh": "专业模型枪MG",
    "en": "Aerospray MG",
    "ja": "プロモデラーMG"
  },
  "31": {
    "zh": "专业模型枪RG",
    "en": "Aerospray RG",
    "ja": "プロモデラーRG"
  },
  "32": {
    "zh": "专业模型枪 彩",
    "en": "Colorz Aerospray",
    "ja": "プロモデラー彩"
  },
  "40": {
    "zh": "斯普拉射击枪",
    "en": "Splattershot",
    "ja": "スプラシューター"
  },
  "41": {
    "zh": "斯普拉射击枪 联名",
    "en": "Tentatek Splattershot",
    "ja": "スプラシューターコラボ"
  },
  "42": {
    "zh": "斯普拉射击枪 煌",
    "en": "Glamorz Splattershot",
    "ja": "スプラシューター煌"
  },
  "45": {
    "zh": "英雄射击枪 复制",
    "en": "Hero Shot Replica",
    "ja": "ヒーローシューター レプリカ"
  },
  "46": {
    "zh": "章鱼射击枪 复制",
    "en": "Octo Shot Replica",
    "ja": "オクタシューター レプリカ"
  },
  "47": {
    "zh": "秩序射击枪 复制",
    "en": "Order Shot Replica",
    "ja": "オーダーシューター レプリカ"
  },
  "48": {
    "zh": "塑料瓶射击枪 复制",
    "en": "Plastic-Bottle Shot Replica",
    "ja": "PETシューター レプリカ"
  },
  "50": {
    "zh": ".52加仑",
    "en": ".52 Gal",
    "ja": ".52ガロン"
  },
  "51": {
    "zh": ".52加仑 装饰",
    "en": ".52 Gal Deco",
    "ja": ".52ガロンデコ"
  },
  "60": {
    "zh": "N-ZAP85",
    "en": "N-ZAP '85",
    "ja": "N-ZAP85"
  },
  "61": {
    "zh": "N-ZAP89",
    "en": "N-ZAP '89",
    "ja": "N-ZAP89"
  },
  "70": {
    "zh": "顶尖射击枪",
    "en": "Splattershot Pro",
    "ja": "プライムシューター"
  },
  "71": {
    "zh": "顶尖射击枪 联名",
    "en": "Forge Splattershot Pro",
    "ja": "プライムシューターコラボ"
  },
  "72": {
    "zh": "顶尖射击枪FRZN",
    "en": "Splattershot Pro FRZ-N",
    "ja": "プライムシューターFRZN"
  },
  "80": {
    "zh": ".96加仑",
    "en": ".96 Gal",
    "ja": ".96ガロン"
  },
  "81": {
    "zh": ".96加仑 装饰",
    "en": ".96 Gal Deco",
    "ja": ".96ガロンデコ"
  },
  "82": {
    "zh": ".96加仑 爪",
    "en": "Clawz .96 Gal",
    "ja": ".96ガロン爪"
  },
  "90": {
    "zh": "喷射清洁枪",
    "en": "Jet Squelcher",
    "ja": "ジェットスイーパー"
  },
  "91": {
    "zh": "喷射清洁枪 改装",
    "en": "Custom Jet Squelcher",
    "ja": "ジェットスイーパーカスタム"
  },
  "92": {
    "zh": "喷射清洁枪COBR",
    "en": "Jet Squelcher COB-R",
    "ja": "ジェットスイーパーCOBR"
  },
  "100": {
    "zh": "太空射击枪",
    "en": "Splattershot Nova",
    "ja": "スペースシューター"
  },
  "101": {
    "zh": "太空射击枪 联名",
    "en": "Annaki Splattershot Nova",
    "ja": "スペースシューターコラボ"
  },
  "200": {
    "zh": "新星爆破枪",
    "en": "Luna Blaster",
    "ja": "ノヴァブラスター"
  },
  "201": {
    "zh": "新星爆破枪 新型",
    "en": "Luna Blaster Neo",
    "ja": "ノヴァブラスターネオ"
  },
  "205": {
    "zh": "秩序爆破枪 复制",
    "en": "Order Blaster Replica",
    "ja": "オーダーブラスター レプリカ"
  },
  "210": {
    "zh": "火热爆破枪",
    "en": "Blaster",
    "ja": "ホットブラスター"
  },
  "211": {
    "zh": "火热爆破枪 改装",
    "en": "Custom Blaster",
    "ja": "ホットブラスターカスタム"
  },
  "212": {
    "zh": "火热爆破枪 艳",
    "en": "Gleamz Blaster",
    "ja": "ホットブラスター艶"
  },
  "220": {
    "zh": "远距爆破枪",
    "en": "Range Blaster",
    "ja": "ロングブラスター"
  },
  "221": {
    "zh": "远距爆破枪 改装",
    "en": "Custom Range Blaster",
    "ja": "ロングブラスターカスタム"
  },
  "230": {
    "zh": "冲涂爆破枪",
    "en": "Clash Blaster",
    "ja": "クラッシュブラスター"
  },
  "231": {
    "zh": "冲涂爆破枪 新型",
    "en": "Clash Blaster Neo",
    "ja": "クラッシュブラスターネオ"
  },
  "240": {
    "zh": "快速爆破枪",
    "en": "Rapid Blaster",
    "ja": "ラピッドブラスター"
  },
  "241": {
    "zh": "快速爆破枪 装饰",
    "en": "Rapid Blaster Deco",
    "ja": "ラピッドブラスターデコ"
  },
  "250": {
    "zh": "快速爆破枪 精英",
    "en": "Rapid Blaster Pro",
    "ja": "Rブラスターエリート"
  },
  "251": {
    "zh": "快速爆破枪 精英装饰",
    "en": "Rapid Blaster Pro Deco",
    "ja": "Rブラスターエリートデコ"
  },
  "252": {
    "zh": "快速爆破枪 精英WNTR",
    "en": "Rapid Blaster Pro WNT-R",
    "ja": "RブラスターエリートWNTR"
  },
  "260": {
    "zh": "S-BLAST92",
    "en": "S-BLAST '92",
    "ja": "S-BLAST92"
  },
  "261": {
    "zh": "S-BLAST91",
    "en": "S-BLAST '91",
    "ja": "S-BLAST91"
  },
  "300": {
    "zh": "L3卷管枪",
    "en": "L-3 Nozzlenose",
    "ja": "L3リールガン"
  },
  "301": {
    "zh": "L3卷管枪D",
    "en": "L-3 Nozzlenose D",
    "ja": "L3リールガンD"
  },
  "302": {
    "zh": "L3卷管枪 箔",
    "en": "Glitterz L-3 Nozzlenose",
    "ja": "L3リールガン箔"
  },
  "310": {
    "zh": "H3卷管枪",
    "en": "H-3 Nozzlenose",
    "ja": "H3リールガン"
  },
  "311": {
    "zh": "H3卷管枪D",
    "en": "H-3 Nozzlenose D",
    "ja": "H3リールガンD"
  },
  "312": {
    "zh": "H3卷管枪SNAK",
    "en": "H-3 Nozzlenose VIP-R",
    "ja": "H3リールガンSNAK"
  },
  "400": {
    "zh": "开瓶喷泉枪",
    "en": "Squeezer",
    "ja": "ボトルガイザー"
  },
  "401": {
    "zh": "开瓶喷泉枪 金属箔",
    "en": "Foil Squeezer",
    "ja": "ボトルガイザーフォイル"
  },
  "1000": {
    "zh": "碳纤维滚筒",
    "en": "Carbon Roller",
    "ja": "カーボンローラー"
  },
  "1001": {
    "zh": "碳纤维滚筒 装饰",
    "en": "Carbon Roller Deco",
    "ja": "カーボンローラーデコ"
  },
  "1002": {
    "zh": "碳纤维滚筒ANGL",
    "en": "Carbon Roller ANG-L",
    "ja": "カーボンローラーANGL"
  },
  "1010": {
    "zh": "斯普拉滚筒",
    "en": "Splat Roller",
    "ja": "スプラローラー"
  },
  "1011": {
    "zh": "斯普拉滚筒 联名",
    "en": "Krak-On Splat Roller",
    "ja": "スプラローラーコラボ"
  },
  "1015": {
    "zh": "秩序滚筒 复制",
    "en": "Order Roller Replica",
    "ja": "オーダーローラー レプリカ"
  },
  "1020": {
    "zh": "电动马达滚筒",
    "en": "Dynamo Roller",
    "ja": "ダイナモローラー"
  },
  "1021": {
    "zh": "电动马达滚筒 高磁波",
    "en": "Gold Dynamo Roller",
    "ja": "ダイナモローラーテスラ"
  },
  "1022": {
    "zh": "电动马达滚筒 冥",
    "en": "Starz Dynamo Roller",
    "ja": "ダイナモローラー冥"
  },
  "1030": {
    "zh": "可变式滚筒",
    "en": "Flingza Roller",
    "ja": "ヴァリアブルローラー"
  },
  "1031": {
    "zh": "可变式滚筒 金属箔",
    "en": "Foil Flingza Roller",
    "ja": "ヴァリアブルローラーフォイル"
  },
  "1040": {
    "zh": "宽滚筒",
    "en": "Big Swig Roller",
    "ja": "ワイドローラー"
  },
  "1041": {
    "zh": "宽滚筒 联名",
    "en": "Big Swig Roller Express",
    "ja": "ワイドローラーコラボ"
  },
  "1042": {
    "zh": "宽滚筒 惑",
    "en": "Planetz Big Swig Roller",
    "ja": "ワイドローラー惑"
  },
  "1100": {
    "zh": "巴勃罗",
    "en": "Inkbrush",
    "ja": "パブロ"
  },
  "1101": {
    "zh": "巴勃罗·新艺术",
    "en": "Inkbrush Nouveau",
    "ja": "パブロ・ヒュー"
  },
  "1110": {
    "zh": "北斋",
    "en": "Octobrush",
    "ja": "ホクサイ"
  },
  "1111": {
    "zh": "北斋·新艺术",
    "en": "Octobrush Nouveau",
    "ja": "ホクサイ・ヒュー"
  },
  "1112": {
    "zh": "北斋 彗",
    "en": "Cometz Octobrush",
    "ja": "ホクサイ彗"
  },
  "1115": {
    "zh": "秩序排刷 复制",
    "en": "Orderbrush Replica",
    "ja": "オーダーブラシ レプリカ"
  },
  "1120": {
    "zh": "文森",
    "en": "Painbrush",
    "ja": "フィンセント"
  },
  "1121": {
    "zh": "文森·新艺术",
    "en": "Painbrush Nouveau",
    "ja": "フィンセント・ヒュー"
  },
  "1122": {
    "zh": "文森BRNZ",
    "en": "Painbrush BRN-Z",
    "ja": "フィンセントBRNZ"
  },
  "2000": {
    "zh": "鱿快洁α",
    "en": "Classic Squiffer",
    "ja": "スクイックリンα"
  },
  "2001": {
    "zh": "鱿快洁β",
    "en": "New Squiffer",
    "ja": "スクイックリンβ"
  },
  "2010": {
    "zh": "斯普拉蓄力狙击枪",
    "en": "Splat Charger",
    "ja": "スプラチャージャー"
  },
  "2011": {
    "zh": "斯普拉蓄力狙击枪 联名",
    "en": "Z+F Splat Charger",
    "ja": "スプラチャージャーコラボ"
  },
  "2012": {
    "zh": "斯普拉蓄力狙击枪FRST",
    "en": "Splat Charger CAM-O",
    "ja": "スプラチャージャーFRST"
  },
  "2015": {
    "zh": "秩序蓄力狙击枪 复制",
    "en": "Order Charger Replica",
    "ja": "オーダーチャージャー レプリカ"
  },
  "2020": {
    "zh": "斯普拉准星枪",
    "en": "Splatterscope",
    "ja": "スプラスコープ"
  },
  "2021": {
    "zh": "斯普拉准星枪 联名",
    "en": "Z+F Splatterscope",
    "ja": "スプラスコープコラボ"
  },
  "2022": {
    "zh": "斯普拉准星枪FRST",
    "en": "Splatterscope CAM-O",
    "ja": "スプラスコープFRST"
  },
  "2030": {
    "zh": "公升4K",
    "en": "E-liter 4K",
    "ja": "リッター4K"
  },
  "2031": {
    "zh": "公升4K 改装",
    "en": "Custom E-liter 4K",
    "ja": "リッター4Kカスタム"
  },
  "2040": {
    "zh": "4K准星枪",
    "en": "E-liter 4K Scope",
    "ja": "4Kスコープ"
  },
  "2041": {
    "zh": "4K准星枪 改装",
    "en": "Custom E-liter 4K Scope",
    "ja": "4Kスコープカスタム"
  },
  "2050": {
    "zh": "14式竹筒枪·甲",
    "en": "Bamboozler 14 Mk I",
    "ja": "14式竹筒銃・甲"
  },
  "2051": {
    "zh": "14式竹筒枪·乙",
    "en": "Bamboozler 14 Mk II",
    "ja": "14式竹筒銃・乙"
  },
  "2060": {
    "zh": "高压油管枪",
    "en": "Goo Tuber",
    "ja": "ソイチューバー"
  },
  "2061": {
    "zh": "高压油管枪 改装",
    "en": "Custom Goo Tuber",
    "ja": "ソイチューバーカスタム"
  },
  "2070": {
    "zh": "R-PEN/5H",
    "en": "Snipewriter 5H",
    "ja": "R-PEN/5H"
  },
  "2071": {
    "zh": "R-PEN/5B",
    "en": "Snipewriter 5B",
    "ja": "R-PEN/5B"
  },
  "3000": {
    "zh": "飞溅泼桶",
    "en": "Slosher",
    "ja": "バケットスロッシャー"
  },
  "3001": {
    "zh": "飞溅泼桶 装饰",
    "en": "Slosher Deco",
    "ja": "バケットスロッシャーデコ"
  },
  "3005": {
    "zh": "秩序泼桶 复制",
    "en": "Order Slosher Replica",
    "ja": "オーダースロッシャー レプリカ"
  },
  "3010": {
    "zh": "洗笔桶",
    "en": "Tri-Slosher",
    "ja": "ヒッセン"
  },
  "3011": {
    "zh": "洗笔桶·新艺术",
    "en": "Tri-Slosher Nouveau",
    "ja": "ヒッセン・ヒュー"
  },
  "3012": {
    "zh": "洗笔桶ASH",
    "en": "Tri-Slosher ASH-N",
    "ja": "ヒッセンASH"
  },
  "3020": {
    "zh": "回旋泼桶",
    "en": "Sloshing Machine",
    "ja": "スクリュースロッシャー"
  },
  "3021": {
    "zh": "回旋泼桶 新型",
    "en": "Sloshing Machine Neo",
    "ja": "スクリュースロッシャーネオ"
  },
  "3030": {
    "zh": "满溢泡澡泼桶",
    "en": "Bloblobber",
    "ja": "オーバーフロッシャー"
  },
  "3031": {
    "zh": "满溢泡澡泼桶 装饰",
    "en": "Bloblobber Deco",
    "ja": "オーバーフロッシャーデコ"
  },
  "3040": {
    "zh": "爆炸泼桶",
    "en": "Explosher",
    "ja": "エクスプロッシャー"
  },
  "3041": {
    "zh": "爆炸泼桶 改装",
    "en": "Custom Explosher",
    "ja": "エクスプロッシャーカスタム"
  },
  "3050": {
    "zh": "墨瀑淋",
    "en": "Dread Wringer",
    "ja": "モップリン"
  },
  "3051": {
    "zh": "墨瀑淋D",
    "en": "Dread Wringer D",
    "ja": "モップリンD"
  },
  "3052": {
    "zh": "墨瀑淋 角",
    "en": "Hornz Dread Wringer",
    "ja": "モップリン角"
  },
  "4000": {
    "zh": "斯普拉旋转枪",
    "en": "Mini Splatling",
    "ja": "スプラスピナー"
  },
  "4001": {
    "zh": "斯普拉旋转枪 联名",
    "en": "Zink Mini Splatling",
    "ja": "スプラスピナーコラボ"
  },
  "4002": {
    "zh": "斯普拉旋转枪PYTN",
    "en": "Mini Splatling RTL-R",
    "ja": "スプラスピナーPYTN"
  },
  "4010": {
    "zh": "桶装旋转枪",
    "en": "Heavy Splatling",
    "ja": "バレルスピナー"
  },
  "4011": {
    "zh": "桶装旋转枪 装饰",
    "en": "Heavy Splatling Deco",
    "ja": "バレルスピナーデコ"
  },
  "4015": {
    "zh": "秩序旋转枪 复制",
    "en": "Order Splatling Replica",
    "ja": "オーダースピナー レプリカ"
  },
  "4020": {
    "zh": "消防栓旋转枪",
    "en": "Hydra Splatling",
    "ja": "ハイドラント"
  },
  "4021": {
    "zh": "消防栓旋转枪 改装",
    "en": "Custom Hydra Splatling",
    "ja": "ハイドラントカスタム"
  },
  "4022": {
    "zh": "消防栓旋转枪 压",
    "en": "Torrentz Hydra Splatling",
    "ja": "ハイドラント圧"
  },
  "4030": {
    "zh": "圆珠笔",
    "en": "Ballpoint Splatling",
    "ja": "クーゲルシュライバー"
  },
  "4031": {
    "zh": "圆珠笔·新艺术",
    "en": "Ballpoint Splatling Nouveau",
    "ja": "クーゲルシュライバー・ヒュー"
  },
  "4040": {
    "zh": "鹦鹉螺号47",
    "en": "Nautilus 47",
    "ja": "ノーチラス47"
  },
  "4041": {
    "zh": "鹦鹉螺号79",
    "en": "Nautilus 79",
    "ja": "ノーチラス79"
  },
  "4050": {
    "zh": "审查者",
    "en": "Heavy Edit Splatling",
    "ja": "イグザミナー"
  },
  "4051": {
    "zh": "审查者·新艺术",
    "en": "Heavy Edit Splatling Nouveau",
    "ja": "イグザミナー・ヒュー"
  },
  "5000": {
    "zh": "溅镀枪",
    "en": "Dapple Dualies",
    "ja": "スパッタリー"
  },
  "5001": {
    "zh": "溅镀枪·新艺术",
    "en": "Dapple Dualies Nouveau",
    "ja": "スパッタリー・ヒュー"
  },
  "5002": {
    "zh": "溅镀枪OWL",
    "en": "Dapple Dualies NOC-T",
    "ja": "スパッタリーOWL"
  },
  "5010": {
    "zh": "斯普拉机动枪",
    "en": "Splat Dualies",
    "ja": "スプラマニューバー"
  },
  "5011": {
    "zh": "斯普拉机动枪 联名",
    "en": "Enperry Splat Dualies",
    "ja": "スプラマニューバーコラボ"
  },
  "5012": {
    "zh": "斯普拉机动枪 耀",
    "en": "Twinklez Splat Dualies",
    "ja": "スプラマニューバー耀"
  },
  "5015": {
    "zh": "秩序机动枪 复制",
    "en": "Order Dualie Replicas",
    "ja": "オーダーマニューバー レプリカ"
  },
  "5020": {
    "zh": "开尔文525",
    "en": "Glooga Dualies",
    "ja": "ケルビン525"
  },
  "5021": {
    "zh": "开尔文525 装饰",
    "en": "Glooga Dualies Deco",
    "ja": "ケルビン525デコ"
  },
  "5030": {
    "zh": "双重清洁枪",
    "en": "Dualie Squelchers",
    "ja": "デュアルスイーパー"
  },
  "5031": {
    "zh": "双重清洁枪 改装",
    "en": "Custom Dualie Squelchers",
    "ja": "デュアルスイーパーカスタム"
  },
  "5032": {
    "zh": "双重清洁枪 蹄",
    "en": "Hoofz Dualie Squelchers",
    "ja": "デュアルスイーパー蹄"
  },
  "5040": {
    "zh": "四重弹跳手枪 黑",
    "en": "Dark Tetra Dualies",
    "ja": "クアッドホッパーブラック"
  },
  "5041": {
    "zh": "四重弹跳手枪 白",
    "en": "Light Tetra Dualies",
    "ja": "クアッドホッパーホワイト"
  },
  "5050": {
    "zh": "灭熄FF",
    "en": "Douser Dualies FF",
    "ja": "ガエンFF"
  },
  "5051": {
    "zh": "灭熄FF 改装",
    "en": "Custom Douser Dualies FF",
    "ja": "ガエンFFカスタム"
  },
  "6000": {
    "zh": "遮阳防空伞",
    "en": "Splat Brella",
    "ja": "パラシェルター"
  },
  "6001": {
    "zh": "遮阳防空伞 姐妹",
    "en": "Sorella Brella",
    "ja": "パラシェルターソレーラ"
  },
  "6005": {
    "zh": "秩序防空伞 复制",
    "en": "Order Brella Replica",
    "ja": "オーダーシェルター レプリカ"
  },
  "6010": {
    "zh": "露营防空伞",
    "en": "Tenta Brella",
    "ja": "キャンピングシェルター"
  },
  "6011": {
    "zh": "露营防空伞 姐妹",
    "en": "Tenta Sorella Brella",
    "ja": "キャンピングシェルターソレーラ"
  },
  "6012": {
    "zh": "露营防空伞CREM",
    "en": "Tenta Brella CRE-M",
    "ja": "キャンピングシェルターCREM"
  },
  "6020": {
    "zh": "特工配件",
    "en": "Undercover Brella",
    "ja": "スパイガジェット"
  },
  "6021": {
    "zh": "特工配件 姐妹",
    "en": "Undercover Sorella Brella",
    "ja": "スパイガジェットソレーラ"
  },
  "6022": {
    "zh": "特工配件 缭",
    "en": "Patternz Undercover Brella",
    "ja": "スパイガジェット繚"
  },
  "6030": {
    "zh": "24式可替换伞·甲",
    "en": "Recycled Brella 24 Mk I",
    "ja": "24式張替傘・甲"
  },
  "6031": {
    "zh": "24式可替换伞·乙",
    "en": "Recycled Brella 24 Mk II",
    "ja": "24式張替傘・乙"
  },
  "7010": {
    "zh": "三发猎鱼弓",
    "en": "Tri-Stringer",
    "ja": "トライストリンガー"
  },
  "7011": {
    "zh": "三发猎鱼弓 联名",
    "en": "Inkline Tri-Stringer",
    "ja": "トライストリンガーコラボ"
  },
  "7012": {
    "zh": "三发猎鱼弓 灯",
    "en": "Bulbz Tri-Stringer",
    "ja": "トライストリンガー燈"
  },
  "7015": {
    "zh": "秩序猎鱼弓 复制",
    "en": "Order Stringer Replica",
    "ja": "オーダーストリンガー レプリカ"
  },
  "7020": {
    "zh": "LACT-450",
    "en": "REEF-LUX 450",
    "ja": "LACT-450"
  },
  "7021": {
    "zh": "LACT-450 装饰",
    "en": "REEF-LUX 450 Deco",
    "ja": "LACT-450デコ"
  },
  "7022": {
    "zh": "LACT-450MILK",
    "en": "REEF-LUX 450 MIL-K",
    "ja": "LACT-450MILK"
  },
  "7030": {
    "zh": "邦普V",
    "en": "Wellstring V",
    "ja": "フルイドV"
  },
  "7031": {
    "zh": "邦普V 改装",
    "en": "Custom Wellstring V",
    "ja": "フルイドVカスタム"
  },
  "8000": {
    "zh": "工作刮水刀",
    "en": "Splatana Stamper",
    "ja": "ジムワイパー"
  },
  "8001": {
    "zh": "工作刮水刀·新艺术",
    "en": "Splatana Stamper Nouveau",
    "ja": "ジムワイパー・ヒュー"
  },
  "8002": {
    "zh": "工作刮水刀 封",
    "en": "Stickerz Splatana Stamper",
    "ja": "ジムワイパー封"
  },
  "8005": {
    "zh": "秩序刮水刀 复制",
    "en": "Order Splatana Replica",
    "ja": "オーダーワイパー レプリカ"
  },
  "8010": {
    "zh": "雨刷刮水刀",
    "en": "Splatana Wiper",
    "ja": "ドライブワイパー"
  },
  "8011": {
    "zh": "雨刷刮水刀 装饰",
    "en": "Splatana Wiper Deco",
    "ja": "ドライブワイパーデコ"
  },
  "8012": {
    "zh": "雨刷刮水刀RUST",
    "en": "Splatana Wiper RUS-T",
    "ja": "ドライブワイパーRUST"
  },
  "8020": {
    "zh": "巨齿刮水刀 薄荷",
    "en": "Mint Decavitator",
    "ja": "デンタルワイパーミント"
  },
  "8021": {
    "zh": "巨齿刮水刀 墨黑",
    "en": "Charcoal Decavitator",
    "ja": "デンタルワイパースミ"
  },
  "10900": {
    "zh": "ヒーローシューターLv1",
    "en": "ヒーローシューターLv1",
    "ja": "ヒーローシューターLv1"
  },
  "10910": {
    "zh": "ヒーローシューターLv2",
    "en": "ヒーローシューターLv2",
    "ja": "ヒーローシューターLv2"
  },
  "10920": {
    "zh": "ヒーローシューターLv3",
    "en": "ヒーローシューターLv3",
    "ja": "ヒーローシューターLv3"
  },
  "20900": {
    "zh": "熊先生印章爆破枪",
    "en": "Grizzco Blaster",
    "ja": "クマサン印のブラスター"
  },
  "21900": {
    "zh": "熊先生印章滚筒",
    "en": "Grizzco Roller",
    "ja": "クマサン印のローラー"
  },
  "22900": {
    "zh": "熊先生印章狙击枪",
    "en": "Grizzco Charger",
    "ja": "クマサン印のチャージャー"
  },
  "23900": {
    "zh": "熊先生印章泼桶",
    "en": "Grizzco Slosher",
    "ja": "クマサン印のスロッシャー"
  },
  "25900": {
    "zh": "熊先生印章机动枪",
    "en": "Grizzco Dualies",
    "ja": "クマサン印のマニューバー"
  },
  "26900": {
    "zh": "熊先生印章防空伞",
    "en": "Grizzco Brella",
    "ja": "クマサン印のシェルター"
  },
  "27900": {
    "zh": "熊先生印章猎鱼弓",
    "en": "Grizzco Stringer",
    "ja": "クマサン印のストリンガー"
  },
  "28900": {
    "zh": "熊先生印章刮水刀",
    "en": "Grizzco Splatana",
    "ja": "クマサン印のワイパー"
  }
};

