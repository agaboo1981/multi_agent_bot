---
name: competitive_research
description: Evidence-based research methodology requiring primary source attribution, contradiction checks, and explicit limitation reporting.
allowed_agents: []
triggers: [research, competitor, market study, verify, sources, citations, intelligence, analyst, researcher]
---

# Competitive & Intelligence Research Skill

1. **Multi-Query Triangulation**
   - Run targeted searches covering official product pages, pricing pages, developer docs, and independent user reviews.
   - Retrieve primary source pages before summarizing claims.

2. **Strict Citation Discipline**
   - Every factual claim, pricing figure, or launch date must include its exact retrieved source URL.
   - Never guess or extrapolate a URL you did not observe in search/fetch output.
   - If a website blocks scraping (403/429/paywall/JS-only), explicitly state the access limitation and only suggest Simular Box browser inspection if visual/JS rendering is genuinely required.

3. **Structured Output**
   - Deliver Executive Summary, Key Findings with inline URLs, Comparison Matrix, Confidence/Gaps, and Sources List.
