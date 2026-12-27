import datetime
import json
import os
import requests

HEADERS = {
    "User-Agent": "Mozilla/5.0 (compatible; PortfolioBot/1.0)"
}
CONFIG_PATH = "data/tickers.json"
OUTPUT_PATH = "data/market-data.json"


def fetch_chart(symbol: str, range_str: str = "1y", interval: str = "1d"):
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{symbol}"
    params = {
        "range": range_str,
        "interval": interval,
        "events": "div",
    }
    resp = requests.get(url, params=params, headers=HEADERS, timeout=15)
    resp.raise_for_status()
    data = resp.json()
    result = data.get("chart", {}).get("result")
    if not result:
        return None
    return result[0]


def parse_ticker(symbol: str):
    chart = fetch_chart(symbol)
    if not chart:
        return None

    meta = chart.get("meta", {})
    price = meta.get("regularMarketPrice")
    prev_close = meta.get("chartPreviousClose") or meta.get("previousClose")
    currency = meta.get("currency", "CAD")
    name = meta.get("longName") or meta.get("shortName") or symbol

    change = None
    change_pct = None
    if price is not None and prev_close not in (None, 0):
        change = round(price - prev_close, 4)
        change_pct = round((change / prev_close) * 100, 2)

    divs = chart.get("events", {}).get("dividends", {}) or {}
    cutoff = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=366)).timestamp()
    trailing_div = sum(
        float(d.get("amount", 0))
        for d in divs.values()
        if d.get("date", 0) >= cutoff
    )
    annual_dividend = round(trailing_div, 4) if trailing_div > 0 else None
    dividend_yield = None
    if annual_dividend and price not in (None, 0):
        dividend_yield = round((annual_dividend / price) * 100, 2)

    timestamps = chart.get("timestamp") or []
    closes = (chart.get("indicators", {}).get("quote") or [{}])[0].get("close") or []
    history = []
    for ts, close in zip(timestamps, closes):
        if close is None:
            continue
        date_str = datetime.datetime.fromtimestamp(ts, tz=datetime.timezone.utc).strftime("%Y-%m-%d")
        history.append({"date": date_str, "close": round(float(close), 4)})

    return {
        "symbol": symbol,
        "name": name,
        "currency": currency,
        "price": round(float(price), 4) if price is not None else None,
        "previousClose": round(float(prev_close), 4) if prev_close is not None else None,
        "change": change,
        "changePct": change_pct,
        "annualDividend": annual_dividend,
        "dividendYield": dividend_yield,
        "history": history[-260:],
    }


def main():
    with open(CONFIG_PATH, "r", encoding="utf-8") as f:
        config = json.load(f)

    fx_symbol = config.get("fxSymbol", "USDCAD=X")
    tickers = config.get("tickers", [])

    fx_rate = None
    try:
        fx_chart = fetch_chart(fx_symbol, range_str="5d", interval="1d")
        if fx_chart:
            fx_rate = fx_chart.get("meta", {}).get("regularMarketPrice")
    except Exception as exc:
        print(f"Avertissement FX ({fx_symbol}): {exc}")

    output = {
        "updatedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "baseCurrency": config.get("currency", "CAD"),
        "usdCad": round(float(fx_rate), 4) if fx_rate is not None else None,
        "tickers": {},
    }

    for symbol in tickers:
        try:
            entry = parse_ticker(symbol)
            if entry:
                output["tickers"][symbol] = entry
                print(f"OK {symbol}: {entry['price']} {entry['currency']}")
            else:
                print(f"Aucune donnée pour {symbol}")
        except Exception as exc:
            print(f"Erreur sur {symbol}: {exc}")

    os.makedirs(os.path.dirname(OUTPUT_PATH), exist_ok=True)
    with open(OUTPUT_PATH, "w", encoding="utf-8") as f:
        json.dump(output, f, indent=2, ensure_ascii=False)
        f.write("\n")


if __name__ == "__main__":
    main()
