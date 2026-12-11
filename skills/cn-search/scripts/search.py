#!/usr/bin/env python3
"""Domestic (China) web search: Tencent Yuanbao WSA + Bocha, compact output.

Routing (engine=auto) is built per request from the options:
  * default            Tencent -> Bocha
  * multiple -s sites  Bocha (include list) -> Tencent (first site)   [Tencent: 1 site only]
  * >5 excludes        Bocha -> Tencent (first 5)                    [Tencent: max 5]
  * -i / --vertical    Tencent -> Bocha without them (Bocha lacks these filters)
  * --images           Tencent pics (have captions) + Bocha images
  * last resort        if -t was given and results are still short: Bocha without the
                       time filter (Bocha recommends noLimit; it rewrites time itself)
Stops as soon as there are >= --min-results unique results.
engine=both runs Tencent and Bocha in parallel and merges them.

Stdlib only. Keys: TENCENTCLOUD_WSA_APIKEY, BOCHA_API_KEY.
"""
import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta

TENCENT_URL = "https://api.wsa.cloud.tencent.com/SearchPro"
BOCHA_URL = "https://api.bocha.cn/v1/web-search"
TIMEOUT = 30

# Community/UGC sites that Bocha's include filter actually returns (verified 2026-11).
# zhihu.com / weibo.com are not indexed by either engine; putting zhihu.com in a Bocha
# include list makes the whole request return 0 results.
COMMUNITY_SITES = "bilibili.com,xiaohongshu.com,douban.com,hupu.com,nga.cn,chiphell.com,douyin.com,jianshu.com,v2ex.com"
TENCENT_MIN_SCORE = 0.4  # Tencent relevance 0-1; off-topic filler scores ~0.25, real hits ~0.75+

# Scene presets. Explicit command-line flags always override these.
SCENES = {
    "general":   {},
    "news":      {"time": "week"},
    "official":  {"industry": "gov"},
    "finance":   {"industry": "finance", "vertical": True},
    "live":      {"vertical": True, "count": 5, "max_chars": 400},
    "academic":  {"industry": "acad"},
    # Bocha restricted to UGC sites + Tencent unrestricted (it can only take one site), merged
    "community": {"site": COMMUNITY_SITES, "engine": "both", "tencent_nosite": True},
    "research":  {"engine": "both", "count": 15, "max_chars": 500},
    "image":     {"images": True, "count": 8},
}
DEFAULTS = {"engine": "auto", "count": 8, "max_chars": 300, "min_results": 3}

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass


class SearchError(Exception):
    pass


class OffTopic(SearchError):
    """Engine answered, but nothing relevant (e.g. strict time window on a niche query)."""


def _post(url, key, body):
    req = urllib.request.Request(
        url, data=json.dumps(body).encode("utf-8"),
        headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
            raw = r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            j = json.loads(raw)
            msg = j.get("message") or j.get("msg") or (j.get("Response") or {}).get("Error", {}).get("Message")
        except Exception:
            msg = raw[:200]
        raise SearchError(f"HTTP {e.code}: {msg}")
    except Exception as e:
        raise SearchError(f"network: {e}")
    try:
        return json.loads(raw)
    except Exception:
        raise SearchError(f"bad JSON: {raw[:200]}")


def _clean(text):
    return re.sub(r"\s+", " ", text or "").strip()


def _sites(s):
    return [x.strip() for x in re.split(r"[,|]", s or "") if x.strip()]


# ---------- time range normalisation ----------
# Accepts: day|week|month|year, Nd (1-30), Nm (1-12), Ny (1-5),
#          YYYY-MM-DD, YYYY-MM-DD..YYYY-MM-DD
def _tencent_fresh(t):
    m = {"day": "d1", "week": "d7", "month": "m1", "year": "y1"}
    if t in m:
        return m[t]
    if re.fullmatch(r"\d+[dmy]", t):
        return t[-1] + t[:-1]
    return t.replace("..", ",")


def _bocha_fresh(t):
    m = {"day": "oneDay", "week": "oneWeek", "month": "oneMonth", "year": "oneYear"}
    if t in m:
        return m[t]
    mm = re.fullmatch(r"(\d+)([dmy])", t)
    if mm:
        days = int(mm.group(1)) * {"d": 1, "m": 30, "y": 365}[mm.group(2)]
        today = date.today()
        return f"{(today - timedelta(days=days - 1)).isoformat()}..{today.isoformat()}"
    return t


# ---------- engines ----------
# Each engine takes a dict of request options and returns (pages, images).
def tencent(o):
    key = os.environ.get("TENCENTCLOUD_WSA_APIKEY")
    if not key:
        raise SearchError("TENCENTCLOUD_WSA_APIKEY not set")
    n = o["count"]
    body = {"Query": o["query"], "Cnt": 10 if n <= 10 else min(50, -(-n // 10) * 10)}
    long_text = o["max_chars"] > 600
    if not long_text:
        body["Switch"] = "open_summary"  # query-focused short summary (flagship)
    if o.get("time"):
        body["Freshness"] = _tencent_fresh(o["time"])
    sites = [] if o.get("tencent_nosite") else _sites(o.get("site"))
    excl = _sites(o.get("exclude"))
    if sites:
        body["Site"] = sites[0]
    elif excl:
        body["Site"] = "exclude:" + "|".join(excl[:5])
    if o.get("industry"):
        body["Industry"] = o["industry"]
    if o.get("vertical"):
        body["Mode"] = 2
    res = _post(TENCENT_URL, key, body).get("Response") or {}
    if res.get("Error"):
        e = res["Error"]
        raise SearchError(f"{e.get('Code')}: {e.get('Message')}")
    pages, images, dropped = [], [], 0
    for p in res.get("Pages") or []:
        try:
            d = json.loads(p)
        except Exception:
            continue
        disp = d.get("display") if isinstance(d.get("display"), dict) else {}
        title = _clean(disp.get("title") or d.get("title"))
        url = fix_url(disp.get("url") or d.get("url"))
        site = d.get("site") or ""
        passage, content = _clean(d.get("passage")), _clean(d.get("content"))
        text = max(passage, content, key=len) if long_text else (passage or content)
        if not text and disp:
            text = _clean(json.dumps(disp, ensure_ascii=False))  # vertical card
        if not title and not text:
            continue
        score = d.get("score")
        if score is not None and score < TENCENT_MIN_SCORE and not d.get("vr"):
            dropped += 1
            continue
        if title and text.startswith(title):  # passages often echo "<title> <site>｡"
            text = text[len(title):].lstrip()
            if site and text.startswith(site):
                text = text[len(site):]
            text = text.lstrip("｡。.:： ")
        pages.append({
            "title": title[:100] + ("…" if len(title) > 100 else ""), "url": url, "site": site,
            "date": (d.get("date") or "")[:10].replace("/", "-"),
            "auth": d.get("authority_level"), "text": text, "src": "T", "card": bool(d.get("vr")),
        })
        for pic in d.get("pics") or []:
            if pic.get("origin_url"):
                images.append({"caption": _clean(pic.get("caption")), "url": pic["origin_url"],
                               "page": url, "size": "", "src": "T"})
    if not pages and dropped:
        raise OffTopic(f"{dropped} results, all below relevance {TENCENT_MIN_SCORE}")
    return pages, images


def bocha(o):
    key = os.environ.get("BOCHA_API_KEY")
    if not key:
        raise SearchError("BOCHA_API_KEY not set")
    body = {"query": o["query"], "count": min(50, o["count"]), "summary": True}
    if o.get("time"):
        body["freshness"] = _bocha_fresh(o["time"])
    if o.get("site"):
        body["include"] = "|".join(_sites(o["site"])[:100])
    if o.get("exclude"):
        body["exclude"] = "|".join(_sites(o["exclude"])[:100])
    j = _post(BOCHA_URL, key, body)
    if str(j.get("code")) not in ("200", "None"):
        raise SearchError(f"{j.get('code')}: {j.get('msg') or j.get('message')}")
    data = j.get("data") or {}
    pages = []
    for w in (data.get("webPages") or {}).get("value") or []:
        pages.append({
            "title": _clean(w.get("name"))[:100], "url": fix_url(w.get("url")),
            "site": w.get("siteName") or "", "date": (w.get("datePublished") or "")[:10],
            "auth": None, "text": _clean(w.get("summary") or w.get("snippet")), "src": "B",
        })
    images = []
    for im in (data.get("images") or {}).get("value") or []:
        if im.get("contentUrl"):
            w, h = im.get("width") or 0, im.get("height") or 0
            images.append({"caption": _clean(im.get("name")), "url": im["contentUrl"],
                           "page": im.get("hostPageUrl") or "", "size": f"{w}x{h}" if w and h else "",
                           "src": "B"})
    return pages, images


ENGINES = {"tencent": tencent, "bocha": bocha}


# ---------- routing ----------
def plan(o):
    """Ordered list of (engine, option overrides, note)."""
    sites, excl = _sites(o.get("site")), _sites(o.get("exclude"))
    tencent_only = o.get("industry") or o.get("vertical")
    drop_t = {"industry": None, "vertical": False}
    if o["engine"] in ENGINES:
        steps = [(o["engine"], {}, "")]
    elif len(sites) > 1 or len(excl) > 5:
        steps = [("bocha", {}, ""),
                 ("tencent", {}, "" if o.get("tencent_nosite") else "tencent limited to first site / 5 excludes")]
    elif tencent_only:
        steps = [("tencent", {}, ""),
                 ("bocha", drop_t, "bocha has no industry/vertical filter")]
    else:
        steps = [("tencent", {}, ""), ("bocha", {}, "")]
    if o.get("time") and o["engine"] != "tencent":
        steps.append(("bocha", {"time": None, **drop_t},
                      "TIME FILTER RELAXED: results may fall outside the requested range"))
    return steps


def fix_url(u):
    """Drop junk userinfo some engines prepend (e.g. https://%40%40%40@host/...)."""
    return re.sub(r"^(https?://)[^/@]*@", r"\1", (u or "").strip())


def norm_url(u):
    return re.sub(r"^https?://(www\.|m\.)?", "", u or "").rstrip("/")


def dedupe(items, key):
    seen, out = set(), []
    for it in items:
        k = key(it)
        if k and k in seen:
            continue
        seen.add(k)
        out.append(it)
    return out


def page_key(it):
    return norm_url(it["url"]) or re.sub(r"[\W_]+", "", it["title"].lower())[:40]


def interleave(a, b):
    out = []
    for i in range(max(len(a), len(b))):
        out += a[i:i + 1] + b[i:i + 1]
    return out


def run(o):
    used, notes, pages, images = [], [], [], []

    offtopic = []

    def attempt(name, over, note):
        try:
            p, im = ENGINES[name]({**o, **over})
        except OffTopic as e:
            offtopic.append(name)
            notes.append(f"{name}: no relevant results ({e})")
            return None
        except SearchError as e:
            notes.append(f"{name} failed: {e}")
            return None
        used.append(name + (" (no time filter)" if "time" in over else ""))
        if note and p:
            notes.append(note)
        return p, im

    def enough():
        if o["images"]:
            return len(dedupe(images, lambda x: x["url"])) >= o["count"]
        return len(dedupe(pages, page_key)) >= o["min_results"]

    steps = plan(o)
    if o["engine"] == "both":
        firsts = {}
        for name, over, note in steps:
            firsts.setdefault(name, (over, note))
        with ThreadPoolExecutor(2) as ex:
            futs = [ex.submit(attempt, n, *firsts[n]) for n in ("tencent", "bocha")]
        r = [f.result() or ([], []) for f in futs]
        pages, images = interleave(r[0][0], r[1][0]), r[0][1] + r[1][1]
        steps = [s for s in steps if "time" in s[1]]  # only the relax step remains
    for name, over, note in steps:
        if (pages or images) and enough():
            break
        # Tencent found nothing relevant inside the time window: a time-restricted Bocha
        # call tends to return unranked filler, so go straight to the relaxed step.
        if o.get("time") and "tencent" in offtopic and name == "bocha" and "time" not in over:
            continue
        r = attempt(name, over, note)
        if r:
            pages += r[0]
            images += r[1]
    return used, notes, dedupe(pages, page_key), dedupe(images, lambda x: x["url"])


# ---------- output ----------
def render(o, used, notes, pages, images):
    n, maxc = o["count"], o["max_chars"]
    multi = len({u.split()[0] for u in used}) > 1
    if o["json"]:
        print(json.dumps({"query": o["query"], "engines": used, "notes": notes,
                          "results": pages[:n], "images": images[:n] if o["images"] else []},
                         ensure_ascii=False))
        return
    if o["images"]:
        # captioned (Tencent) images first: they are describable without viewing
        images = sorted(images, key=lambda x: not x["caption"])[:n]
        print(f"## {o['query']} — {len(images)} images via {', '.join(used) or 'none'}")
        for x in notes:
            print(f"> {x}")
        for i, im in enumerate(images, 1):
            meta = " | ".join(v for v in [im["size"], f"page: {im['page']}" if im["page"] else ""] if v)
            print(f"{i}. {im['caption'] or '(no caption)'} — {im['url']}" + (f"\n   {meta}" if meta else ""))
        return
    if o.get("vertical"):  # live data cards (stock/gold/weather) first
        pages = sorted(pages, key=lambda x: not x.get("card"))
    pages = pages[:n]
    print(f"## {o['query']} — {len(pages)} results via {', '.join(used) or 'none'}")
    for x in notes:
        print(f"> {x}")
    for i, it in enumerate(pages, 1):
        meta = " | ".join(v for v in [
            "card" if it.get("card") else "", it["site"], it["date"],
            f"auth {it['auth']}" if it.get("auth") is not None else "",
            it["src"] if multi else "",
        ] if v)
        text = it["text"]
        if len(text) > maxc:
            text = text[:maxc].rstrip() + "…"
        print(f"{i}. [{it['title']}]({it['url']})\n   {meta}\n   {text}")


def main():
    ap = argparse.ArgumentParser(description="Domestic web search (Tencent WSA + Bocha)")
    ap.add_argument("query")
    ap.add_argument("-p", "--scene", choices=list(SCENES), default="general", help="preset (default general)")
    ap.add_argument("-e", "--engine", choices=["auto", "tencent", "bocha", "both"])
    ap.add_argument("-n", "--count", type=int, help="results to output (default 8)")
    ap.add_argument("-t", "--time", help="day|week|month|year|Nd|Nm|Ny|YYYY-MM-DD|YYYY-MM-DD..YYYY-MM-DD; 'any' clears a preset")
    ap.add_argument("-s", "--site", help="restrict to domain(s), comma-separated")
    ap.add_argument("-x", "--exclude", help="exclude domain(s), comma-separated")
    ap.add_argument("-i", "--industry", choices=["gov", "news", "acad", "finance", "none"], help="Tencent vertical filter")
    ap.add_argument("--vertical", action="store_true", default=None, help="include live cards (weather/stock/gold)")
    ap.add_argument("--images", action="store_true", default=None, help="return images instead of pages")
    ap.add_argument("-c", "--max-chars", type=int, help="max text chars per result (default 300; >600 = long text)")
    ap.add_argument("--min-results", type=int, help="fall through to next engine below this (default 3)")
    ap.add_argument("--json", action="store_true")
    a = vars(ap.parse_args())
    if not a["query"].strip():
        sys.exit("empty query")

    o = {**DEFAULTS, **SCENES[a.pop("scene")]}
    o.update({k: v for k, v in a.items() if v is not None})
    if o.get("time") == "any":
        o["time"] = None
    if o.get("industry") == "none":
        o["industry"] = None
    o.setdefault("images", False)
    o["count"] = max(1, min(50, o["count"]))

    used, notes, pages, images = run(o)
    render(o, used, notes, pages, images)
    if not (images if o["images"] else pages) and any("failed" in x for x in notes):
        sys.exit(2)


if __name__ == "__main__":
    main()
