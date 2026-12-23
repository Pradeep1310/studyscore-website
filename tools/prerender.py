#!/usr/bin/env python3
"""Prerender StudyScore SPA routes as static folder/index.html for GitHub Pages.

Every sitemap URL (except home, already index.html, and the static guide)
gets a real file returning HTTP 200 with its own title/meta/canonical,
the correct route view active, and agent/city data in the HTML.
CSS/JS are extracted once to /assets/ so each route stays slim;
the SPA script still runs and takes over interactively.
No invented reviews/scores: profiles state no score until 10 verified
reviews (Early) / 25+ (full). Regenerate after editing index.html:
    python3 tools/prerender.py
"""
import hashlib, html, json, re, shutil
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parent.parent
SITE = "https://studyscore.in"
ACRONYMS = {"aecc": "AECC", "idp": "IDP", "kc": "KC", "uk": "UK", "usa": "USA",
            "y": "Y", "axis": "Axis", "canam": "Canam", "edwise": "Edwise"}
CITY_LABEL = {"national": "India-wide", "new-delhi": "New Delhi",
              "navi-mumbai": "Navi Mumbai", "gurugram": "Gurugram",
              "bengaluru": "Bengaluru"}

META = {
 "agents": ("Study Abroad Agents in India - Verified Student Reviews | StudyScore",
   "Check study abroad agents in India before you sign. Verified anonymous student reviews, no paid placements. Early scores publish at 10 verified reviews.", "view-agents"),
 "survey": ("Rate Your Study Abroad Agent - Anonymous, 3 Minutes | StudyScore",
   "Rate your study abroad agent anonymously in 3 minutes. You rate first; email only at the end to verify. Help future students check before they sign.", "view-survey"),
 "how-it-works": ("How StudyScore Works - Methodology | StudyScore",
   "How a StudyScore is produced: five weighted parameters, email verification, Early scores at 10 verified reviews, full scores at 25+.", "view-methodology"),
 "about": ("About StudyScore - Why We Exist | StudyScore",
   "StudyScore was founded to give Indian families independent data on study abroad agents. What we will never do: sell rankings or student data.", "view-about"),
 "for-agents": ("For Agents - Claim Your Free Profile | StudyScore",
   "Good agents deserve to be found. Claiming is free during launch. Agents pay for tools, never for scores, rankings, or review removal.", "view-for-agents"),
 "faq": ("FAQ - Anonymous Reviews, Scores and Independence | StudyScore",
   "Is it really anonymous? Why no score yet? Can agents pay for a better score? Answers for students, parents, and agents.", "view-faq"),
 "trust": ("Trust and Integrity - How StudyScore Protects the Score | StudyScore",
   "Verification, anti-gaming guards, disputes, grievance route, independence rules, thresholds and weights.", "view-trust"),
 "independence": ("Independence Policy - What Money Can't Buy | StudyScore",
   "How StudyScore makes money and what money can't buy. Agents pay for tools, never for scores. Student data is never sold.", "view-independence"),
 "safety-checklist": ("Free Safety Checklist - Before You Sign With an Agent | StudyScore",
   "Tick each item you have personally verified before signing or paying any fee. Free, ungated checklist and playbook.", "view-safety"),
 "privacy": ("Privacy Policy | StudyScore",
   "What StudyScore collects, why, and how reviewer identity is protected.", "view-privacy"),
 "terms": ("Terms of Use | StudyScore",
   "Terms for using StudyScore, provisional profiles, scores, and survey submissions.", "view-terms"),
}
WEIGHTS = ("Visa support 25%, offer quality 25%, fee transparency 20%, "
           "counselling quality 15%, post-admit support 15%.")

def city_label(slug):
    return CITY_LABEL.get(slug, slug.replace("-", " ").title())

def agent_name(slug):
    return " ".join(ACRONYMS.get(w, w.title()) for w in slug.split("-"))

def esc(s): return html.escape(s, quote=True)

def agent_list_html(agents):
    items = "".join(
        f'<article class="card pcard"><h3><a href="/agents/{a["city"]}/{a["slug"]}">'
        f'{esc(a["name"])}</a></h3><p>{esc(city_label(a["city"]))} &middot; '
        f'No score yet - Early band publishes at 10 verified reviews.</p>'
        f'<a class="view-link" href="/agents/{a["city"]}/{a["slug"]}">View profile &#8594;</a></article>'
        for a in agents)
    return f'<div class="agents-grid">{items}</div>'

def set_meta(doc, title, desc, path):
    url = SITE + path
    doc = re.sub(r"<title>.*?</title>", f"<title>{esc(title)}</title>", doc, count=1, flags=re.S)
    for pat, val in [
        (r'(<meta name="description" content=")[^"]*(")', desc),
        (r'(<meta property="og:title" content=")[^"]*(")', title),
        (r'(<meta property="og:description" content=")[^"]*(")', desc),
        (r'(<meta property="og:url" content=")[^"]*(")', url),
        (r'(<meta name="twitter:title" content=")[^"]*(")', title),
        (r'(<meta name="twitter:description" content=")[^"]*(")', desc),
        (r'(<link rel="canonical" href=")[^"]*(")', url)]:
        doc = re.sub(pat, lambda m: m.group(1) + esc(val) + m.group(2), doc, count=1)
    return doc

def activate(doc, view_id):
    doc = doc.replace('class="route-view active"', 'class="route-view"', 1)
    doc = re.sub(r'(<main id="' + view_id + r'" class="route-view[^"]*)(")',
                 lambda m: m.group(1) + " active" + m.group(2), doc, count=1)
    return doc

def replace_inner(doc, el_id, inner):
    """Replace inner HTML of element with id, balancing nested same-tag."""
    m = re.search(r'<(\w+)[^>]* id="' + el_id + r'"[^>]*>', doc)
    if not m: return doc
    tag, start, depth = m.group(1), m.end(), 1
    for t in re.finditer(r'</?' + tag + r'(?:\s[^>]*)?>', doc[start:]):
        depth += -1 if t.group(0).startswith("</") else 1
        if depth == 0:
            return doc[:start] + inner + doc[start + t.start():]
    return doc

def main():
    index = (ROOT / "index.html").read_text()
    sitemap = (ROOT / "sitemap.xml").read_text()
    routes = [urlparse(u).path for u in re.findall(r"<loc>([^<]+)</loc>", sitemap)]

    agents, cities = [], {}
    for r in routes:
        parts = [p for p in r.split("/") if p]
        if len(parts) == 3 and parts[0] == "agents":
            a = {"city": parts[1], "slug": parts[2], "name": agent_name(parts[2])}
            agents.append(a); cities.setdefault(parts[1], []).append(a)
    agents.sort(key=lambda a: (a["city"], a["name"]))

    # Extract shared assets once; routes link to them.
    css = re.search(r"<style>(.*?)</style>", index, re.S).group(1)
    js = re.search(r"<script>\n(.*?)</script>", index, re.S).group(1)
    (ROOT / "assets").mkdir(exist_ok=True)
    (ROOT / "assets/site.css").write_text(css)
    (ROOT / "assets/site.js").write_text(js)
    # Cache-bust: GitHub Pages serves max-age=600 and browsers paired
    # stale site.css with fresh HTML after PR #17 (masthead invisible,
    # translucent nav, overflow). Versioned URLs force matching assets.
    css_v = hashlib.sha256(css.encode()).hexdigest()[:10]
    js_v = hashlib.sha256(js.encode()).hexdigest()[:10]
    shell = re.sub(r"<style>.*?</style>",
                   f'<link rel="stylesheet" href="/assets/site.css?v={css_v}">',
                   index, count=1, flags=re.S)
    shell = re.sub(r"<script>\n.*?</script>",
                   f'<script src="/assets/site.js?v={js_v}"></script>',
                   shell, count=1, flags=re.S)

    manifest_path = ROOT / "tools/prerender-manifest.json"
    if manifest_path.exists():  # clean previously generated route dirs
        for rel in json.loads(manifest_path.read_text()):
            shutil.rmtree(ROOT / rel, ignore_errors=True)

    generated = []
    for route in routes:
        if route in ("/", "") or route.endswith(".html"):
            continue  # home + static guide already return 200
        parts = [p for p in route.split("/") if p]
        doc = shell
        if len(parts) == 1 and parts[0] in META:
            title, desc, view = META[parts[0]]
            doc = activate(doc, view)
            if parts[0] == "agents":
                doc = replace_inner(doc, "dirGrid", agent_list_html(agents))
                doc = replace_inner(doc, "dirCount",
                    f"{len(agents)} agents listed across {len(cities)} cities &middot; "
                    "Early scores publish at 10 verified reviews per agent")
        elif len(parts) == 2 and parts[0] == "agents":
            city, lst = parts[1], cities.get(parts[1], [])
            label = city_label(city)
            national = city == "national"
            title = (f"{'National Study Abroad Agents in India' if national else 'Study Abroad Agents in ' + label}"
                     " - Verified Student Reviews | StudyScore")
            desc = (f"Study abroad agents in {label}: {len(lst)} listed on StudyScore. "
                    "Verified anonymous student reviews, no paid placements. "
                    "Scores publish at 10 verified reviews per agent.")
            doc = activate(doc, "view-city")
            doc = replace_inner(doc, "cityTitle",
                "National study abroad agents in India" if national
                else f"Study abroad agents in {label}")
            doc = replace_inner(doc, "cityLede",
                f"{len(lst)} agents listed in {label}. Verified student reviews. "
                "No paid placements. Early scores publish at 10 verified reviews "
                "per agent; full scores at 25+.")
            doc = replace_inner(doc, "cityCount",
                f"{len(lst)} agents listed in {label} &middot; Early scores publish "
                "at 10 verified reviews per agent")
            doc = replace_inner(doc, "cityGrid", agent_list_html(lst))
        elif len(parts) == 3 and parts[0] == "agents":
            city, slug = parts[1], parts[2]
            name, label = agent_name(slug), city_label(city)
            title = f"{name}, {label} - Reviews & Score Progress | StudyScore"
            desc = (f"Check {name} in {label} before you sign. No score yet: "
                    "StudyScore publishes an Early score at 10 verified student "
                    "reviews and a full score at 25+. No paid placements.")
            doc = activate(doc, "view-profile")
            profile = (
                f'<div class="page-head"><div class="kicker">Agent profile &middot; {esc(label)}</div>'
                f'<h1>{esc(name)}</h1>'
                f'<p class="lede">Study abroad agent listed in {esc(label)} on StudyScore, '
                "India's independent, student-powered rating system for study abroad agents.</p></div>"
                '<section class="card decision-card"><div class="kicker">Decide in 30 seconds</div>'
                '<h2>Not yet rated</h2>'
                '<div class="decision-grid">'
                '<div><div class="kicker">Strongest</div><p>Unknown yet</p></div>'
                '<div><div class="kicker">Weakest</div><p>Unknown yet</p></div>'
                '<div><div class="kicker">Fee transparency</div><p>Unknown yet: ask for every fee in writing</p></div></div>'
                '<h3>Ask before you pay</h3><ul class="ask-list">'
                '<li>What is your total fee, in writing, and what does it exclude?</li>'
                '<li>Which universities will you apply to for me, and why those?</li>'
                '<li>What happens to my money if the visa is refused?</li>'
                '<li>Who exactly will handle my case, and how do I reach them?</li></ul>'
                f'<p><a href="/safety-checklist">Full seven-question checklist</a> &middot; '
                '<a href="/trust">How scores are protected</a></p></section>'
                '<section class="card"><h2>No score yet</h2>'
                "<p>This profile has no published score. StudyScore never publishes "
                "estimated or invented figures: an <b>Early score</b> publishes at "
                "<b>10 verified student reviews</b> and a full StudyScore at <b>25+</b>, "
                "with the review count always shown.</p>"
                f"<p>Scores weight {WEIGHTS}</p>"
                f'<p><a href="/survey?agent={slug}">Were you a student here? Rate them anonymously</a>'
                f' &middot; <a href="/agents/{city}">More agents in {esc(label)}</a>'
                ' &middot; <a href="/for-agents">Is this your agency? Claim your profile</a></p>'
                "</section>")
            doc = replace_inner(doc, "profileWrap", profile)
            crumbs = {"@context": "https://schema.org", "@type": "BreadcrumbList",
                      "itemListElement": [
                        {"@type": "ListItem", "position": 1, "name": "Agents", "item": SITE + "/agents"},
                        {"@type": "ListItem", "position": 2, "name": label, "item": f"{SITE}/agents/{city}"},
                        {"@type": "ListItem", "position": 3, "name": name, "item": SITE + route}]}
            doc = doc.replace("</head>",
                f'<script type="application/ld+json">{json.dumps(crumbs)}</script>\n</head>', 1)
        else:
            print("skip unknown route", route); continue
        doc = set_meta(doc, title, desc, route)
        out = ROOT / route.strip("/") / "index.html"
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(doc)
        generated.append(route.strip("/"))

    manifest_path.write_text(json.dumps(generated, indent=1))

    city_lines = "\n".join(
        f"- [{city_label(c)}]({SITE}/agents/{c}): {len(v)} agents listed"
        for c, v in sorted(cities.items()))
    (ROOT / "llms.txt").write_text(f"""# StudyScore

> Independent rating registry for study abroad agents and overseas
> education consultants in India. Tagline: Trust Before You Sign.
> Verified, anonymous student reviews. No paid rankings, ever.

## How scoring works
- Five parameters: {WEIGHTS}
- Early score publishes at 10 verified reviews; full StudyScore at 25+.
  Below 10, no score is shown - only honest progress. Review count is
  always shown beside any score.
- Agents may pay for tools (claimed profile, analytics), never for score,
  rank, reviews, or review removal. Reviewer identities are never shared
  with agents; student data is never sold.
- Methodology: {SITE}/how-it-works
- Independence policy: {SITE}/independence
- Trust and integrity: {SITE}/trust

## Directory
- {len(agents)} agents listed across {len(cities)} cities: {SITE}/agents
{city_lines}

## Key pages
- Check an agent: {SITE}/agents
- Rate your agent (anonymous, 3 minutes): {SITE}/survey
- Safety checklist before you sign: {SITE}/safety-checklist
- For agents (claim/add your agency, free during launch): {SITE}/for-agents
- FAQ: {SITE}/faq
- About: {SITE}/about
- Guide: how to check if a study abroad agent is genuine:
  {SITE}/blog-how-to-check-study-abroad-agent-genuine.html
- Contact: pradeep@studyscore.in
""")
    print(f"agents={len(agents)} cities={len(cities)} routes_generated={len(generated)}")

if __name__ == "__main__":
    main()
