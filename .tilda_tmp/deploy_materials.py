"""Deploy study materials to Tilda via MCP (project 3942077)."""
from __future__ import annotations

import base64
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

URL = "https://tilda.ru/api/mcp/"
MCP_JSON = Path(os.path.expanduser("~/.cursor/mcp.json"))
ROOT = Path(__file__).resolve().parents[1]
MATERIALS = ROOT / "tilda" / "materials"
PROJECT_ID = 3942077
CATALOG_PAGE_ID = 476460209
MANIFEST = json.loads((MATERIALS / "manifest.json").read_text(encoding="utf-8"))
PDF_URLS_PATH = MATERIALS / "pdf-urls.json"
_RID = 0


def load_pdf_url_overrides() -> dict[str, str]:
    if not PDF_URLS_PATH.is_file():
        return {}
    data = json.loads(PDF_URLS_PATH.read_text(encoding="utf-8"))
    return {k: v.strip() for k, v in data.items() if isinstance(v, str) and v.strip()}


def github_raw_pdf_urls(github_ref: str = "main") -> dict[str, str]:
    base = (
        "https://raw.githubusercontent.com/QuadDarv1ne/maestria-lms/"
        f"{github_ref}/tilda/materials/pdf/{{slug}}.pdf"
    )
    return {item["slug"]: base.format(slug=item["slug"]) for item in MANIFEST["items"]}


def load_token() -> str:
    data = json.loads(MCP_JSON.read_text(encoding="utf-8"))
    return data["mcpServers"]["tilda"]["headers"]["Authorization"].split(" ", 1)[1]


def mcp_call(token: str, payload: dict) -> dict:
    global _RID
    _RID += 1
    payload.setdefault("jsonrpc", "2.0")
    payload.setdefault("id", _RID)
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", suffix=".json", delete=False) as tf:
        tf.write(json.dumps(payload, ensure_ascii=False))
        tmp = tf.name
    try:
        cmd = [
            "curl.exe",
            "-sS",
            "-m",
            "120",
            "-X",
            "POST",
            URL,
            "-H",
            f"Authorization: Bearer {token}",
            "-H",
            "MCP-Protocol-Version: 2025-11-25",
            "-H",
            "Content-Type: application/json",
            "--data-binary",
            f"@{tmp}",
        ]
        out = subprocess.check_output(cmd, text=True, encoding="utf-8", errors="replace")
    finally:
        os.unlink(tmp)
    data = json.loads(out)
    if "error" in data:
        raise RuntimeError(json.dumps(data["error"], ensure_ascii=False))
    return data["result"]


def tool(token: str, name: str, arguments: dict):
    res = mcp_call(token, {"method": "tools/call", "params": {"name": name, "arguments": arguments}})
    if not res.get("content"):
        return res
    text = res["content"][0].get("text", "")
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return text


def upload_image(token: str, path: Path) -> str:
    b64 = base64.b64encode(path.read_bytes()).decode("ascii")
    ext = path.suffix.lower()
    mime = {
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
        ".pdf": "application/pdf",
    }.get(ext, "application/octet-stream")
    out = tool(
        token,
        "upload_image",
        {
            "projectid": PROJECT_ID,
            "images": [{"filename": path.name, "image_base64": b64, "mimetype": mime}],
        },
    )

    def find_url(obj) -> str | None:
        if isinstance(obj, str) and "tildacdn" in obj:
            return obj.strip()
        if isinstance(obj, dict):
            for key in ("url", "link", "cdnurl", "img", "path", "fileurl", "image_url"):
                val = obj.get(key)
                if isinstance(val, str) and "tildacdn" in val:
                    return val
            for val in obj.values():
                got = find_url(val)
                if got:
                    return got
        if isinstance(obj, list):
            for val in obj:
                got = find_url(val)
                if got:
                    return got
        return None

    url = find_url(out)
    if url:
        return url
    raise RuntimeError(f"upload_image: no CDN url in response for {path.name}: {out!r}")


def replace_js_array(html: str, var_name: str, items: list) -> str:
    pattern = rf"var {re.escape(var_name)} = \[[\s\S]*?\];"
    replacement = f"var {var_name} = {json.dumps(items, ensure_ascii=False, indent=2)};"
    if not re.search(pattern, html):
        raise ValueError(f"{var_name} array not found")
    return re.sub(pattern, replacement, html, count=1)


HTML_EMBED_TPLID = 131  # catalogue cod T123, not tplid 123 (SoundCloud)


def ensure_html_embed(token: str, page_id: int, html: str, label: str) -> int:
    recs = tool(token, "get_page_records", {"projectid": PROJECT_ID, "pageid": page_id})
    recordid: int | None = None
    stale: list[int] = []
    if isinstance(recs, list):
        for r in recs:
            tpl = str(r.get("tplid"))
            rid = int(r["recordid"])
            if tpl == str(HTML_EMBED_TPLID):
                recordid = rid
            elif tpl == "123":
                stale.append(rid)
    for rid in stale:
        tool(
            token,
            "delete_record",
            {"projectid": PROJECT_ID, "pageid": page_id, "recordid": rid},
        )
        print(f"removed wrong SoundCloud block {rid} on {label}")
    if recordid is None:
        add = tool(
            token,
            "add_record",
            {"projectid": PROJECT_ID, "pageid": page_id, "tplid": HTML_EMBED_TPLID},
        )
        recordid = int(add.get("recordid") or add.get("id"))
        print(f"added Embed HTML (tpl {HTML_EMBED_TPLID}) on {label}: {recordid}")
    tool(
        token,
        "update_record",
        {
            "projectid": PROJECT_ID,
            "pageid": page_id,
            "recordid": recordid,
            "tab": "content",
            "fields": {"code": html},
        },
    )
    got = tool(
        token,
        "get_record_html",
        {"projectid": PROJECT_ID, "pageid": page_id, "recordid": recordid},
    )
    snippet = got.get("html", "") if isinstance(got, dict) else str(got)
    if "m7m-root" not in snippet and "m7v-root" not in snippet:
        raise RuntimeError(f"HTML embed on {label} ({recordid}) does not contain expected marker")
    print(f"updated HTML embed {recordid} on {label}")
    return recordid


def main() -> int:
    token = load_token()
    mcp_call(
        token,
        {
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": {"name": "maestria-deploy", "version": "1"},
            },
        },
    )

    pdf_overrides = load_pdf_url_overrides() or github_raw_pdf_urls()
    urls: dict[str, dict[str, str]] = {}
    for item in MANIFEST["items"]:
        slug = item["slug"]
        print(f"upload poster: {slug}")
        urls[slug] = {"posterUrl": upload_image(token, MATERIALS / item["posterFile"])}
        print(f"  {urls[slug]['posterUrl']}")
        if slug in pdf_overrides:
            urls[slug]["pdfUrl"] = pdf_overrides[slug]
            print(f"pdf from pdf-urls.json: {urls[slug]['pdfUrl']}")
            continue
        print(f"upload pdf: {slug}")
        try:
            urls[slug]["pdfUrl"] = upload_image(token, MATERIALS / item["pdfFile"])
            print(f"  {urls[slug]['pdfUrl']}")
        except Exception as exc:
            print(f"  pdf skip: {exc}")
            urls[slug]["pdfUrl"] = ""

    m7m_items = [
        {
            "slug": item["slug"],
            "kind": item["kind"],
            "title": item["title"],
            "posterUrl": urls[item["slug"]]["posterUrl"],
            "pdfUrl": urls[item["slug"]]["pdfUrl"],
        }
        for item in MANIFEST["items"]
    ]

    pages = tool(token, "get_pages", {"projectid": PROJECT_ID})
    viewer_id = None
    if isinstance(pages, list):
        for p in pages:
            if p.get("url") == "materials/viewer":
                viewer_id = int(p["id"])
    if viewer_id is None:
        created = tool(token, "add_blank_page", {"projectid": PROJECT_ID, "title": "Просмотр материала"})
        if isinstance(created, int):
            viewer_id = created
        else:
            viewer_id = int(created.get("pageid") or created.get("id"))
        tool(
            token,
            "update_page_settings",
            {
                "projectid": PROJECT_ID,
                "pageid": viewer_id,
                "title": "Просмотр учебного материала",
                "descr": "Чтение PDF онлайн",
                "url": "materials/viewer",
            },
        )
        print(f"created viewer page {viewer_id}")

    catalog_html = replace_js_array(
        (ROOT / "tilda" / "study-materials-catalog.html").read_text(encoding="utf-8"),
        "M7M_ITEMS",
        m7m_items,
    )
    viewer_html = replace_js_array(
        (ROOT / "tilda" / "study-materials-viewer.html").read_text(encoding="utf-8"),
        "DEFAULT_ITEMS",
        [
            {"slug": x["slug"], "kind": x["kind"], "title": x["title"], "pdfUrl": x["pdfUrl"]}
            for x in m7m_items
        ],
    )

    ensure_html_embed(token, CATALOG_PAGE_ID, catalog_html, "catalog")
    ensure_html_embed(token, viewer_id, viewer_html, "viewer")

    for page_id in (CATALOG_PAGE_ID, viewer_id):
        pub = tool(token, "publish_page", {"projectid": PROJECT_ID, "pageid": page_id})
        print(f"publish {page_id}: {pub}")

    print("DONE")
    return 0


if __name__ == "__main__":
    sys.exit(main())