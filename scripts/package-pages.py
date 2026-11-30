"""Stage and check the static GitHub Pages artifact using the standard library."""

import argparse
from html.parser import HTMLParser
import json
from pathlib import Path
import shutil
from urllib.parse import unquote, urljoin, urlsplit


SITE_URL = "https://blazenetic.github.io/complex-noise/"
HOSTED_PAGES = ("index.html", "docs/architecture-map.html")
SITE_FILES = (*HOSTED_PAGES, "manifest.json")
SITE_DIRECTORIES = ("css", "js", "icons")


class PageReferences(HTMLParser):
    """Collect links and resources, including every modulepreload."""

    def __init__(self):
        super().__init__()
        self.urls = []

    def handle_starttag(self, tag, attrs):
        self.urls.extend(value for name, value in attrs if name in ("href", "src") and value)


def check_reference(site, document, reference):
    url = urlsplit(urljoin(SITE_URL + document, reference))
    if (url.scheme, url.netloc) != ("https", "blazenetic.github.io"):
        return
    path = unquote(url.path)
    if not path.startswith("/complex-noise/"):
        raise ValueError(f"{document}: URL leaves the Pages project path: {reference}")
    relative = path.removeprefix("/complex-noise/")
    if path.endswith("/"):
        relative += "index.html"
    asset = (site / relative).resolve()
    if not asset.is_relative_to(site) or not asset.is_file():
        raise ValueError(f"{document}: missing artifact asset: {relative}")


def validate(site):
    for document in HOSTED_PAGES:
        parser = PageReferences()
        parser.feed((site / document).read_text(encoding="utf-8"))
        parser.close()
        for reference in parser.urls:
            check_reference(site, document, reference)

    manifest = json.loads((site / "manifest.json").read_text(encoding="utf-8"))
    for icon in manifest["icons"]:
        check_reference(site, "manifest.json", icon["src"])


def package(source, site):
    site.mkdir()
    for name in (*SITE_FILES, "sw.js"):
        path = source / name
        if name == "sw.js" and not path.exists() and not path.is_symlink():
            continue
        target = site / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, target, follow_symlinks=False)

    for name in SITE_DIRECTORIES:
        directory = source / name
        if directory.is_symlink():
            raise ValueError(f"Pages artifacts cannot contain symlinks: {name}")
        shutil.copytree(directory, site / name, symlinks=True, ignore=shutil.ignore_patterns(".*"))

    for path in site.rglob("*"):
        if path.is_symlink():
            raise ValueError(f"Pages artifacts cannot contain symlinks: {path.relative_to(site)}")

    validate(site)
    files = [path for path in site.rglob("*") if path.is_file()]
    size = sum(path.stat().st_size for path in files)
    print(f"Validated {len(files)} Pages files ({size:,} bytes) in {site}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="repository root")
    parser.add_argument("site", type=Path, help="new artifact directory")
    args = parser.parse_args()
    try:
        package(args.source.resolve(), args.site.resolve())
    except (OSError, ValueError, KeyError) as error:
        parser.exit(1, f"{error}\n")
