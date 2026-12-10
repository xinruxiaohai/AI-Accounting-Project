"""v0.16.27 多币种：外部汇率边界 + 内置币种元数据（可被测试 mock 的唯一外网入口）。

设计要点（与 gold_service.py 同构，遵守「外部调用必须有超时/上限/降级」红线）：
  * 只有本文件直接访问 Frankfurter，database.py / app.py 不裸调 urllib；
  * 每次抓取硬超时 FETCH_TIMEOUT_SECONDS（默认 8s），读流有 MAX_BYTES 上限；
  * parse_rates() 是纯函数，负责把 v2 的 list 响应收敛成 {...}；
  * FETCH_STATS 暴露 attempts/successes/failures，隔离库验收据此对拍「二次查不发网络」；
  * 失败一律抛 ExchangeFetchError，由 database.get_exchange_rate() 降级为
    「最近成功缓存 + stale:true」或「内置 FALLBACK_RATES + source:'fallback'」。

币种元数据是**构建期**从 https://api.frankfurter.dev/v2/currencies 过滤
type == "currency" 得到的 161 种法定货币，运行期不依赖该接口返回结构（红线）。
"""

from __future__ import annotations

import datetime
import os
import urllib.error
import urllib.request
from decimal import Decimal, getcontext

getcontext().prec = 28

RATES_URL = (
    os.getenv("ZHZ_FX_RATES_URL")
    or "https://api.frankfurter.dev/v2/rates?base={base}&quotes={quotes}"
).strip()
SOURCE_NAME = "frankfurter"
FETCH_TIMEOUT_SECONDS = float(os.getenv("ZHZ_FX_FETCH_TIMEOUT", "8") or 8)
MAX_BYTES = 512 * 1024
USER_AGENT = "Mozilla/5.0 (compatible; ZhiHuiZhang/0.16.27; fx-sync)"

# 观测计数器：GIL 下 += 原子，验收可直接读 attempts 判断有没有打网络。
FETCH_STATS = {"attempts": 0, "successes": 0, "failures": 0}

DEFAULT_CURRENCY = "CNY"
BASE_CURRENCY = "CNY"

# 常用币种置顶顺序（产品决策第 5 条）
COMMON_CODES = (
    "CNY", "USD", "EUR", "JPY", "KRW", "RUB", "GBP",
    "HKD", "TWD", "SGD", "AUD", "CAD",
)

# 常用币种中文名（其余沿用上游英文名，前端可自行再做本地化）
_CN_NAMES = {
    "CNY": "人民币", "USD": "美元", "EUR": "欧元", "JPY": "日元",
    "KRW": "韩元", "RUB": "俄罗斯卢布", "GBP": "英镑", "HKD": "港元",
    "TWD": "新台币", "SGD": "新加坡元", "AUD": "澳大利亚元", "CAD": "加元",
    "CHF": "瑞士法郎", "NZD": "新西兰元", "THB": "泰铢", "MYR": "马来西亚林吉特",
}

# 惯例零小数位币种（契约举例 JPY / KRW 为 0 位；未知币种默认 2 位）
_ZERO_DECIMAL_CODES = frozenset({
    "BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW",
    "MGA", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF",
})

# 构建期快照：Frankfurter /v2/currencies 中 type == "currency" 的 161 项。
# 格式：ISO code | symbol | 英文 name
_CURRENCY_TABLE_RAW = """
AED|د.إ|United Arab Emirates Dirham
AFN|؋|Afghan Afghani
ALL|L|Albanian Lek
AMD|֏|Armenian Dram
ANG|ƒ|Netherlands Antillean Guilder
AOA|Kz|Angolan Kwanza
ARS|$|Argentine Peso
AUD|$|Australian Dollar
AWG|ƒ|Aruban Florin
AZN|₼|Azerbaijani Manat
BAM|КМ|Bosnia and Herzegovina Convertible Mark
BBD|$|Barbadian Dollar
BDT|৳|Bangladeshi Taka
BHD|د.ب|Bahraini Dinar
BIF|Fr|Burundian Franc
BMD|$|Bermudian Dollar
BND|$|Brunei Dollar
BOB|Bs.|Bolivian Boliviano
BRL|R$|Brazilian Real
BSD|$|Bahamian Dollar
BTN|Nu.|Bhutanese Ngultrum
BWP|P|Botswana Pula
BYN|Br|Belarusian Ruble
BZD|$|Belize Dollar
CAD|$|Canadian Dollar
CDF|Fr|Congolese Franc
CHF|CHF|Swiss Franc
CLP|$|Chilean Peso
CMD||COMESA Dollar
CNH|¥|Chinese Renminbi Yuan Offshore
CNY|¥|Chinese Renminbi Yuan
COP|$|Colombian Peso
CRC|₡|Costa Rican Colón
CUP|$|Cuban Peso
CVE|$|Cape Verdean Escudo
CZK|Kč|Czech Koruna
DJF|Fdj|Djiboutian Franc
DKK|kr.|Danish Krone
DOP|$|Dominican Peso
DZD|د.ج|Algerian Dinar
EGP|ج.م|Egyptian Pound
ERN|Nfk|Eritrean Nakfa
ETB|Br|Ethiopian Birr
EUR|€|Euro
FJD|$|Fijian Dollar
FKP|£|Falkland Pound
GBP|£|British Pound
GEL|₾|Georgian Lari
GGP|£|Guernsey Pound
GHS|₵|Ghanaian Cedi
GIP|£|Gibraltar Pound
GMD|D|Gambian Dalasi
GNF|Fr|Guinean Franc
GTQ|Q|Guatemalan Quetzal
GYD|$|Guyanese Dollar
HKD|$|Hong Kong Dollar
HNL|L|Honduran Lempira
HTG|G|Haitian Gourde
HUF|Ft|Hungarian Forint
IDR|Rp|Indonesian Rupiah
ILS|₪|Israeli New Shekel
IMP|£|Isle of Man Pound
INR|₹|Indian Rupee
IQD|ع.د|Iraqi Dinar
IRR|﷼|Iranian Rial
ISK|kr.|Icelandic Króna
JEP|£|Jersey Pound
JMD|$|Jamaican Dollar
JOD|د.ا|Jordanian Dinar
JPY|¥|Japanese Yen
KES|KSh|Kenyan Shilling
KGS|som|Kyrgyzstani Som
KHR|៛|Cambodian Riel
KMF|Fr|Comorian Franc
KPW|₩|North Korean Won
KRW|₩|South Korean Won
KWD|د.ك|Kuwaiti Dinar
KYD|$|Cayman Islands Dollar
KZT|₸|Kazakhstani Tenge
LAK|₭|Lao Kip
LBP|ل.ل|Lebanese Pound
LKR|₨|Sri Lankan Rupee
LRD|$|Liberian Dollar
LSL|L|Lesotho Loti
LYD|ل.د|Libyan Dinar
MAD|د.م.|Moroccan Dirham
MDL|L|Moldovan Leu
MGA|Ar|Malagasy Ariary
MKD|ден|Macedonian Denar
MMK|K|Myanmar Kyat
MNT|₮|Mongolian Tögrög
MOP|P|Macanese Pataca
MRU|UM|Mauritanian Ouguiya
MUR|₨|Mauritian Rupee
MVR|MVR|Maldivian Rufiyaa
MWK|MK|Malawian Kwacha
MXN|$|Mexican Peso
MYR|RM|Malaysian Ringgit
MZN|MTn|Mozambican Metical
NAD|$|Namibian Dollar
NGN|₦|Nigerian Naira
NIO|C$|Nicaraguan Córdoba
NOK|kr|Norwegian Krone
NPR|Rs.|Nepalese Rupee
NZD|$|New Zealand Dollar
OMR|ر.ع.|Omani Rial
PAB|B/.|Panamanian Balboa
PEN|S/|Peruvian Sol
PGK|K|Papua New Guinean Kina
PHP|₱|Philippine Peso
PKR|₨|Pakistani Rupee
PLN|zł|Polish Złoty
PYG|₲|Paraguayan Guaraní
QAR|ر.ق|Qatari Riyal
RON|Lei|Romanian Leu
RSD|RSD|Serbian Dinar
RUB|₽|Russian Ruble
RWF|FRw|Rwandan Franc
SAR|ر.س|Saudi Riyal
SBD|$|Solomon Islands Dollar
SCR|₨|Seychellois Rupee
SDG|£|Sudanese Pound
SEK|kr|Swedish Krona
SGD|$|Singapore Dollar
SHP|£|Saint Helenian Pound
SLE|Le|New Leone
SOS|Sh|Somali Shilling
SRD|$|Surinamese Dollar
SSP|£|South Sudanese Pound
STN|Db|São Tomé and Príncipe Second Dobra
SVC|₡|Salvadoran Colón
SYP|£S|Syrian Pound
SZL|E|Swazi Lilangeni
THB|฿|Thai Baht
TJS|ЅМ|Tajikistani Somoni
TMT|m|Turkmenistani Manat
TND|د.ت|Tunisian Dinar
TOP|T$|Tongan Paʻanga
TRY|₺|Turkish Lira
TTD|$|Trinidad and Tobago Dollar
TWD|$|New Taiwan Dollar
TZS|Sh|Tanzanian Shilling
UAH|₴|Ukrainian Hryvnia
UGX|USh|Ugandan Shilling
USD|$|United States Dollar
UYU|$U|Uruguayan Peso
UZS|so'm|Uzbekistan Som
VES|Bs|Venezuelan Bolívar Soberano
VND|₫|Vietnamese Đồng
VUV|Vt|Vanuatu Vatu
WST|T|Samoan Tala
XAF|CFA|Central African CFA Franc
XCD|$|East Caribbean Dollar
XCG|Cg|Caribbean Guilder
XDR|SDR|Special Drawing Rights
XOF|Fr|West African CFA Franc
XPF|₣|CFP Franc
YER|﷼|Yemeni Rial
ZAR|R|South African Rand
ZMW|K|Zambian Kwacha
ZWG|ZiG|Zimbabwe Gold
"""


def _build_currency_meta():
    meta = {}
    for line in _CURRENCY_TABLE_RAW.strip().splitlines():
        parts = line.split("|", 2)
        if len(parts) != 3:
            continue
        code, symbol, name = parts[0].strip(), parts[1].strip(), parts[2].strip()
        if len(code) != 3:
            continue
        meta[code] = {
            "code": code,
            "symbol": symbol or code,
            "name": _CN_NAMES.get(code, name),
            "digits": 0 if code in _ZERO_DECIMAL_CODES else 2,
        }
    return meta


# 运行期常量：161 种法定货币，启动即就绪，不依赖网络
CURRENCY_META = _build_currency_meta()

# 兜底汇率（CNY -> X）快照：2026-12-09 Frankfurter v2 实测值。
# 只在「断网 + 无历史缓存」时使用，响应标记 source="fallback" / stale=true。
FALLBACK_RATES = {
    "CNY": 1.0,
    "USD": 0.15003,
    "EUR": 0.13821,
    "JPY": 24.129,
    "KRW": 197.95,
    "RUB": 12.4588,
    "GBP": 0.11532,
}
FALLBACK_DATE = "2026-12-09"


class ExchangeFetchError(RuntimeError):
    """上游不可达 / 响应结构变了 / 解析不出汇率，统一异常类型。"""


def normalize_code(value):
    """币种入参归一：3 位字母大写；非法一律返回 None（调用方转 400）。"""
    if not isinstance(value, str):
        return None
    text = value.strip().upper()
    if len(text) != 3 or not text.isalpha() or not text.isascii():
        return None
    return text


def is_supported(code):
    return isinstance(code, str) and code in CURRENCY_META


def get_currency(code):
    """单币种元数据；未知返回 None。"""
    normalized = normalize_code(code)
    if normalized is None or normalized not in CURRENCY_META:
        return None
    return dict(CURRENCY_META[normalized])


def list_currencies():
    """返回 (全量 161 种, 常用置顶 12 种)，元素均为独立副本，调用方改不脏常量。"""
    all_items = [dict(CURRENCY_META[code]) for code in sorted(CURRENCY_META)]
    common = [dict(CURRENCY_META[code]) for code in COMMON_CODES if code in CURRENCY_META]
    return all_items, common


def parse_rates(payload, expected_base=BASE_CURRENCY):
    """纯函数：解析 Frankfurter v2 list 响应 -> {date, base, rates:{quote: rate}}。

    v2 形如：
      [{"date":"2026-12-09","base":"CNY","quote":"USD","rate":0.15003}, ...]
    任何结构异常 / 非正数汇率都抛 ExchangeFetchError，绝不把 0 当成功值落表。
    """
    if not isinstance(payload, list) or not payload:
        raise ExchangeFetchError("汇率源返回空数据")

    date_text = ""
    rates = {}
    for item in payload:
        if not isinstance(item, dict):
            raise ExchangeFetchError("汇率源响应结构异常")
        base = str(item.get("base") or "").upper()
        quote = normalize_code(item.get("quote"))
        if base != expected_base or quote is None or quote == expected_base:
            continue
        try:
            rate = float(item.get("rate"))
        except (TypeError, ValueError):
            raise ExchangeFetchError("汇率源返回非法汇率：%s" % quote)
        if not (rate > 0 and rate < 1e12):
            raise ExchangeFetchError("汇率源返回非法汇率：%s" % quote)
        date_text = date_text or str(item.get("date") or "")
        rates[quote] = rate

    if not rates:
        raise ExchangeFetchError("汇率源未返回任何可用汇率")
    if not date_text:
        date_text = datetime.date.today().isoformat()
    return {"date": date_text, "base": expected_base, "rates": rates}


def fetch_rates(quotes, base=BASE_CURRENCY, url=None, timeout=None):
    """抓一次上游；成功返回 {date, base, rates}，失败抛 ExchangeFetchError。

    本函数只做「单次抓取 + 解析」；缓存 / 降级 / 落表在 database.get_exchange_rate()。
    """
    global FETCH_STATS
    FETCH_STATS["attempts"] += 1
    codes = []
    for code in quotes or ():
        normalized = normalize_code(code)
        if normalized and normalized != base and normalized not in codes:
            codes.append(normalized)
    if not codes:
        FETCH_STATS["failures"] += 1
        raise ExchangeFetchError("没有需要抓取的币种")

    target = (url or RATES_URL).format(base=base, quotes=",".join(codes))
    if not target.startswith(("http://", "https://")):
        FETCH_STATS["failures"] += 1
        raise ExchangeFetchError("非法汇率源地址")
    limit = float(timeout if timeout is not None else FETCH_TIMEOUT_SECONDS)

    import json

    request = urllib.request.Request(target, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(request, timeout=limit) as response:
            raw = response.read(MAX_BYTES)
    except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, OSError) as exc:
        FETCH_STATS["failures"] += 1
        raise ExchangeFetchError("汇率源不可达：%s" % str(exc)[:120]) from exc

    try:
        result = parse_rates(json.loads(raw.decode("utf-8", "ignore")), expected_base=base)
    except ExchangeFetchError:
        FETCH_STATS["failures"] += 1
        raise
    except (ValueError, TypeError) as exc:
        FETCH_STATS["failures"] += 1
        raise ExchangeFetchError("汇率源响应不是合法 JSON：%s" % str(exc)[:120]) from exc

    FETCH_STATS["successes"] += 1
    return result


def cross_rate(base, quote, cny_rates):
    """由 CNY 锚定汇率算任意币种对：rate(from=base, to=quote)。

    cny_rates: {code: 1 CNY 可兑换的 code 数量}。用 Decimal 避免浮点误差累积。
    返回 Decimal；缺币种 / 非正数抛 ExchangeFetchError。
    """
    if base == quote:
        return Decimal(1)
    try:
        if base == BASE_CURRENCY:
            value = Decimal(str(cny_rates[quote]))
        elif quote == BASE_CURRENCY:
            value = Decimal(1) / Decimal(str(cny_rates[base]))
        else:
            value = Decimal(str(cny_rates[quote])) / Decimal(str(cny_rates[base]))
    except (KeyError, TypeError, ValueError, ArithmeticError) as exc:
        raise ExchangeFetchError("缺少 %s → %s 的汇率" % (base, quote)) from exc
    if value <= 0:
        raise ExchangeFetchError("汇率非正数：%s → %s" % (base, quote))
    return value


__all__ = [
    "BASE_CURRENCY",
    "COMMON_CODES",
    "CURRENCY_META",
    "DEFAULT_CURRENCY",
    "FALLBACK_DATE",
    "FALLBACK_RATES",
    "FETCH_STATS",
    "ExchangeFetchError",
    "cross_rate",
    "fetch_rates",
    "get_currency",
    "is_supported",
    "list_currencies",
    "normalize_code",
    "parse_rates",
]
