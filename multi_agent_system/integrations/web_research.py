"""Independent web research adapter (search, page fetch, content extraction, source attribution)."""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any
from urllib.parse import quote_plus, unquote, urljoin, urlparse

import httpx
from bs4 import BeautifulSoup

from multi_agent_system.core.permissions import PermissionManager
from multi_agent_system.core.secure_execution import validate_public_http_url

logger = logging.getLogger(__name__)

USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36"
)


@dataclass
class SearchResult:
    """Single search hit with explicit URL attribution."""

    title: str
    url: str
    snippet: str
    source_engine: str


@dataclass
class FetchedPage:
    """Extracted webpage content or explicit access failure."""

    url: str
    status_code: int | None
    title: str
    text_content: str
    wrapped_content: str
    accessible: bool
    error: str | None = None
    fetched_at: str = field(
        default_factory=lambda: datetime.now(timezone.utc).isoformat()
    )


class WebResearchAdapter:
    """Performs web search and page extraction separately from LLM providers."""

    def __init__(
        self,
        search_api_key: str | None = None,
        exa_api_key: str | None = None,
        timeout: float = 20.0,
        max_chars_per_page: int = 12000,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.search_api_key = search_api_key
        self.exa_api_key = exa_api_key
        self.timeout = timeout
        self.max_chars_per_page = max_chars_per_page
        self._transport = transport

    async def search(self, query: str, max_results: int = 6) -> dict[str, Any]:
        """Run web search and return structured results with source URLs."""
        clean_query = query.strip()
        if not clean_query:
            return {"query": query, "results": [], "limitations": ["Empty query."]}

        limitations: list[str] = []
        results: list[SearchResult] = []

        # 1. Exa Neural/Web Search API if EXA_API_KEY is configured
        if self.exa_api_key:
            try:
                results = await self._search_exa(clean_query, max_results)
                if results:
                    return self._format_search_output(clean_query, results, limitations)
            except Exception as exc:
                limitations.append(f"Exa search failed: {exc}")

        # 2. Optional Serper API if configured
        if self.search_api_key:
            try:
                results = await self._search_serper(clean_query, max_results)
                if results:
                    return self._format_search_output(clean_query, results, limitations)
            except Exception as exc:
                limitations.append(f"Configured SEARCH_API_KEY search failed: {exc}")

        # 2. DuckDuckGo HTML endpoint
        try:
            results = await self._search_duckduckgo(clean_query, max_results)
        except Exception as exc:
            limitations.append(f"DuckDuckGo search error: {exc}")

        # 3. Wikipedia fallback if DDG returned nothing
        if not results:
            try:
                wiki_results = await self._search_wikipedia(clean_query, max_results)
                results.extend(wiki_results)
            except Exception as exc:
                limitations.append(f"Wikipedia fallback search error: {exc}")

        if not results and not limitations:
            limitations.append("No search results returned by upstream engines.")

        return self._format_search_output(clean_query, results, limitations)

    def _format_search_output(
        self,
        query: str,
        results: list[SearchResult],
        limitations: list[str],
    ) -> dict[str, Any]:
        payload_items = [
            {
                "title": r.title,
                "url": r.url,
                "snippet": r.snippet,
                "engine": r.source_engine,
            }
            for r in results
        ]
        summary_lines = [
            f"- [{r.title}]({r.url}) — {r.snippet}" for r in results
        ]
        wrapped = PermissionManager.wrap_untrusted_data(
            f"web_search:{query}",
            "\n".join(summary_lines) if summary_lines else "No results.",
        )
        return {
            "query": query,
            "count": len(results),
            "results": payload_items,
            "wrapped_summary": wrapped,
            "limitations": limitations,
        }

    async def _search_exa(self, query: str, max_results: int) -> list[SearchResult]:
        async with httpx.AsyncClient(timeout=self.timeout) as client:
            resp = await client.post(
                "https://api.exa.ai/search",
                headers={
                    "x-api-key": self.exa_api_key or "",
                    "Content-Type": "application/json",
                },
                json={
                    "query": query,
                    "numResults": max_results,
                    "contents": {"text": {"maxCharacters": 800}},
                },
            )
            resp.raise_for_status()
            data = resp.json()
            hits: list[SearchResult] = []
            for item in data.get("results", [])[:max_results]:
                text = (item.get("text") or "").replace("\n", " ").strip()
                hits.append(
                    SearchResult(
                        title=item.get("title") or item.get("url") or "Untitled",
                        url=item.get("url", ""),
                        snippet=text[:400],
                        source_engine="exa",
                    )
                )
            return hits

    async def _search_serper(self, query: str, max_results: int) -> list[SearchResult]:
        async with httpx.AsyncClient(timeout=self.timeout) as client:
            resp = await client.post(
                "https://google.serper.dev/search",
                headers={"X-API-KEY": self.search_api_key or "", "Content-Type": "application/json"},
                json={"q": query, "num": max_results},
            )
            resp.raise_for_status()
            data = resp.json()
            hits: list[SearchResult] = []
            for item in data.get("organic", [])[:max_results]:
                hits.append(
                    SearchResult(
                        title=item.get("title", ""),
                        url=item.get("link", ""),
                        snippet=item.get("snippet", ""),
                        source_engine="serper",
                    )
                )
            return hits

    async def _search_duckduckgo(self, query: str, max_results: int) -> list[SearchResult]:
        url = f"https://html.duckduckgo.com/html/?q={quote_plus(query)}"
        async with httpx.AsyncClient(
            timeout=self.timeout,
            follow_redirects=True,
            headers={"User-Agent": USER_AGENT},
        ) as client:
            resp = await client.get(url)
            resp.raise_for_status()
            soup = BeautifulSoup(resp.text, "html.parser")
            hits: list[SearchResult] = []
            for res in soup.select(".result")[:max_results]:
                a_tag = res.select_one("a.result__a")
                snip_tag = res.select_one(".result__snippet")
                if not a_tag:
                    continue
                href = str(a_tag.get("href") or "")
                # Unwrap DDG redirect links if present
                if "uddg=" in href:
                    m = re.search(r"uddg=([^&]+)", href)
                    if m:
                        href = unquote(m.group(1))
                if not href.startswith("http"):
                    continue
                hits.append(
                    SearchResult(
                        title=a_tag.get_text(" ", strip=True),
                        url=href,
                        snippet=snip_tag.get_text(" ", strip=True) if snip_tag else "",
                        source_engine="duckduckgo",
                    )
                )
            return hits

    async def _search_wikipedia(self, query: str, max_results: int) -> list[SearchResult]:
        url = (
            "https://en.wikipedia.org/w/api.php?"
            f"action=opensearch&search={quote_plus(query)}&limit={max_results}&namespace=0&format=json"
        )
        async with httpx.AsyncClient(
            timeout=self.timeout,
            headers={"User-Agent": USER_AGENT},
        ) as client:
            resp = await client.get(url)
            resp.raise_for_status()
            data = resp.json()
            titles = data[1] if len(data) > 1 else []
            descs = data[2] if len(data) > 2 else []
            urls = data[3] if len(data) > 3 else []
            hits: list[SearchResult] = []
            for t, d, u in zip(titles, descs, urls):
                hits.append(
                    SearchResult(
                        title=str(t),
                        url=str(u),
                        snippet=str(d),
                        source_engine="wikipedia",
                    )
                )
            return hits

    async def fetch_page(self, url: str) -> FetchedPage:
        """Fetch a webpage, extract readable text, or report access limitations explicitly."""
        current_url = (url or "").strip()
        ok, reason = validate_public_http_url(current_url)
        if not ok:
            return FetchedPage(
                url=url,
                status_code=None,
                title="",
                text_content="",
                wrapped_content="",
                accessible=False,
                error=f"Blocked unsafe URL: {reason}",
            )

        client_kwargs: dict[str, Any] = {
            "timeout": self.timeout,
            "follow_redirects": False,
            "headers": {"User-Agent": USER_AGENT},
        }
        if self._transport is not None:
            client_kwargs["transport"] = self._transport

        try:
            max_redirects = 3
            async with httpx.AsyncClient(**client_kwargs) as client:
                resp = await client.get(current_url)
                redirects_followed = 0
                while resp.status_code in (301, 302, 303, 307, 308):
                    location = resp.headers.get("location", "").strip()
                    if not location:
                        break
                    if redirects_followed >= max_redirects:
                        return FetchedPage(
                            url=current_url,
                            status_code=resp.status_code,
                            title="",
                            text_content="",
                            wrapped_content="",
                            accessible=False,
                            error="Too many redirects (maximum 3).",
                        )
                    next_url = urljoin(str(resp.url), location)
                    ok_next, reason_next = validate_public_http_url(next_url)
                    if not ok_next:
                        return FetchedPage(
                            url=next_url,
                            status_code=resp.status_code,
                            title="",
                            text_content="",
                            wrapped_content="",
                            accessible=False,
                            error=f"Blocked unsafe URL: {reason_next}",
                        )
                    current_url = next_url
                    resp = await client.get(current_url)
                    redirects_followed += 1

                if resp.status_code >= 400:
                    return FetchedPage(
                        url=str(resp.url),
                        status_code=resp.status_code,
                        title="",
                        text_content="",
                        wrapped_content="",
                        accessible=False,
                        error=f"Source inaccessible: HTTP {resp.status_code}",
                    )
                ctype = resp.headers.get("content-type", "").lower()
                if "html" not in ctype and "text" not in ctype and "json" not in ctype:
                    return FetchedPage(
                        url=str(resp.url),
                        status_code=resp.status_code,
                        title="",
                        text_content="",
                        wrapped_content="",
                        accessible=False,
                        error=f"Unsupported binary content-type '{ctype}'.",
                    )

                soup = BeautifulSoup(resp.text, "html.parser")
                for tag in soup(["script", "style", "noscript", "svg", "nav", "footer"]):
                    tag.decompose()
                title = soup.title.get_text(" ", strip=True) if soup.title else ""
                text = soup.get_text("\n", strip=True)
                lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
                cleaned = "\n".join(lines)[: self.max_chars_per_page]
                wrapped = PermissionManager.wrap_untrusted_data(str(resp.url), cleaned)
                return FetchedPage(
                    url=str(resp.url),
                    status_code=resp.status_code,
                    title=title,
                    text_content=cleaned,
                    wrapped_content=wrapped,
                    accessible=True,
                )
        except Exception as exc:
            return FetchedPage(
                url=url,
                status_code=None,
                title="",
                text_content="",
                wrapped_content="",
                accessible=False,
                error=f"Failed to retrieve page: {exc}",
            )
