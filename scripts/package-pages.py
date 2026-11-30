"""Stage and check the static GitHub Pages artifact using the standard library."""

import argparse
from html.parser import HTMLParser
import json
from pathlib import Path
import re
import shutil
import subprocess
from urllib.parse import unquote, urljoin, urlsplit


SITE_URL = "https://blazenetic.github.io/complex-noise/"
HOSTED_PAGES = ("index.html", "docs/architecture-map.html")
SITE_FILES = (*HOSTED_PAGES, "manifest.json")
SITE_DIRECTORIES = ("css", "js", "icons")
OPTIONAL_SITE_FILES = ("sw.js",)

# Match literal module references in the project's plain ES modules. Consume
# comments and unrelated strings so examples in the source listing are ignored.
JS_REFERENCES = re.compile(
    r"""//[^\r\n]*|/\*[\s\S]*?\*/|
    (?<![\w$.])(?:
        import\s*(?:\(\s*|(?:[\w$*,\s]*\{[^}]*\}|[\w$*,\s]+)\s+from\s*)?
        |export\s+(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?)\s+from\s*
    )(?P<quote>['"])(?P<url>\.{1,2}/[^'"\r\n]+)(?P=quote)|
    '(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\x60(?:\\.|[^\x60\\])*\x60""",
    re.VERBOSE,
)
CSS_REFERENCES = re.compile(
    r"""/\*[\s\S]*?\*/|
    (?<![\w-])url\(\s*(?:"(?P<double>(?:\\.|[^"\\])*)"
        |'(?P<single>(?:\\.|[^'\\])*)'|(?P<unquoted>[^'"\s)][^\s)]*))\s*\)|
    '(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*" """,
    re.VERBOSE | re.IGNORECASE,
)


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

    for module in (site / "js").rglob("*.js"):
        for match in JS_REFERENCES.finditer(module.read_text(encoding="utf-8")):
            if match["url"]:
                check_reference(site, module.relative_to(site).as_posix(), match["url"])

    for stylesheet in (site / "css").rglob("*.css"):
        for match in CSS_REFERENCES.finditer(stylesheet.read_text(encoding="utf-8")):
            reference = match["double"] or match["single"] or match["unquoted"]
            if reference:
                check_reference(site, stylesheet.relative_to(site).as_posix(), reference)


def affects_site(path):
    parts = path.split("/")
    return (
        path in (*SITE_FILES, *OPTIONAL_SITE_FILES, "scripts/package-pages.py")
        or (parts[0] in SITE_DIRECTORIES and all(not part.startswith(".") for part in parts))
    )


def deploy_decision(comparison):
    status = comparison.get("status")
    files = comparison.get("files")
    if status not in ("ahead", "identical"):
        return False, "Pages deployment skipped: the tested commit is outside the current main history."
    # GitHub returns at most 300 paths, on the first page of the comparison.
    if not isinstance(files, list) or len(files) >= 300:
        return False, "Pages deployment skipped: the main comparison has an incomplete file list."
    for change in files:
        for path in (change["filename"], change.get("previous_filename", "")):
            if affects_site(path):
                return False, f"Pages deployment skipped: main has a newer site change ({path})."
    return True, "Pages deployment can proceed: main has no newer site changes."


def package(source, site):
    site.mkdir()
    for name in (*SITE_FILES, *OPTIONAL_SITE_FILES):
        path = source / name
        if name in OPTIONAL_SITE_FILES and not path.exists() and not path.is_symlink():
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
    if (site / "sw.js").is_file():
        version_check = Path(__file__).with_name("sw-version.mjs")
        subprocess.run(["node", str(version_check), "--check", "--root", str(site)], check=True)
    files = [path for path in site.rglob("*") if path.is_file()]
    size = sum(path.stat().st_size for path in files)
    print(f"Validated {len(files)} Pages files ({size:,} bytes) in {site}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, nargs="?", help="repository root")
    parser.add_argument("site", type=Path, nargs="?", help="new artifact directory")
    parser.add_argument("--compare", type=Path, help="GitHub compare response to check before deploy")
    args = parser.parse_args()
    try:
        if args.compare is not None and args.source is None:
            allowed, reason = deploy_decision(json.loads(args.compare.read_text(encoding="utf-8")))
            print(json.dumps({"deploy": allowed, "reason": reason}))
        elif args.compare is None and args.source is not None and args.site is not None:
            package(args.source.resolve(), args.site.resolve())
        else:
            parser.error("provide source and site, or a --compare response")
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")
