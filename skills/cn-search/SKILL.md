---
name: cn-search
description: "Chinese-language web search (Tencent Yuanbao Search + Bocha) with compact, token-efficient output. Use for anything best answered from Chinese sources: news, facts, how-tos and tech articles, policy and regulations, companies, finance and live data (stocks, gold, weather), product reviews and community opinions, images. Not for English-only or overseas topics."
allowed-tools: Bash
---

# cn-search

```bash
python3 -I ~/.claude/skills/cn-search/scripts/search.py "<query>" [-p scene] [options]
```

Output is compact Markdown: title, link, site, date, `auth 0–5` (Tencent's authority score), and about 300 characters of text per result. The script handles engine order and fallback itself, so one call is normally enough.

## Pick a scene (`-p`)

| Scene | Use for | What it does |
|---|---|---|
| `general` (default) | Facts, explanations, how-tos, tech questions, anything without a time element | Tencent → Bocha, no time filter |
| `news` | Recent events, "latest", "this week" | Time window = last week (override with `-t`) |
| `official` | Laws, regulations, policy documents, government notices | Tencent government-source filter → Bocha |
| `finance` | Companies, earnings, markets | Tencent finance filter + live data cards |
| `live` | Stock quotes, gold prices, FX rates, weather | Live data cards first, 5 results |
| `community` | Reviews, recommendations, user experience, opinions | Bocha restricted to UGC sites (Bilibili, Xiaohongshu, Douban, Hupu, NGA, Chiphell, Douyin…) + Tencent, merged |
| `research` | Overviews, comparisons, cross-checking contested claims | Both engines in parallel, 15 results, 500 characters each |
| `image` | Finding pictures, diagrams, logos | Image URLs; captioned ones first |
| `academic` | Scholarly material | Tencent academic filter. **Weak**: for papers, prefer arXiv or English tools |

## Options (override the scene)

| Flag | Meaning |
|---|---|
| `-t` | `day` `week` `month` `year` `Nd` `Nm` `Ny` `YYYY-MM-DD` `YYYY-MM-DD..YYYY-MM-DD`; `any` clears a scene default |
| `-n` | Number of results (default 8) |
| `-c` | Characters per result (default 300). Over 600 switches to long-text mode for reading details |
| `-s` | Only these domains, comma-separated. 2+ domains → Bocha first (Tencent accepts 1) |
| `-x` | Exclude domains, comma-separated |
| `-i` | Tencent filter `gov` `news` `acad` `finance`; `none` clears a scene default |
| `-e` | Force `tencent` / `bocha` / `both` |
| `--vertical` / `--images` / `--json` | Live data cards / images / JSON output |

## How it routes (no need to repeat these steps manually)

- Tencent goes first (best sources, authority scores); Bocha fills in if Tencent errors or returns fewer than 3 relevant results.
- Tencent results scoring below 0.4 relevance are dropped as off-topic.
- If nothing relevant exists inside the `-t` window, it reruns without the time filter and prints `TIME FILTER RELAXED`. Tell the user the results may fall outside the requested range.

## Tips

- Write queries as keywords: core entities + intent (`智谱 GLM-5.4 发布`, `生成式人工智能 管理办法`), not full sentences.
- Only pass `-t` when time matters. For evergreen questions, a time filter just loses good results.
- When results conflict, trust `auth 4–5` and official domains first. Cite URLs.
- Live cards (`card`) can be stale. Check the update time inside the card text before quoting prices.
- Neither engine indexes zhihu.com or weibo.com. Don't add them to `-s`.
- Exit code 2 with `failed:` lines means both engines failed. Report the error; never make up results.

## Errors

- `... not set`: ask the user to set `TENCENTCLOUD_WSA_APIKEY` / `BOCHA_API_KEY`.
- Tencent: `UnauthorizedOperation` (bad key), `ResourceNotFound` (service not enabled), `ResourceUnavailable` (account in arrears), `RequestLimitExceeded` (rate limit).
- Bocha: `401` (bad key), `403` (out of balance), `429` (rate limit).
