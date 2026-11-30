"""Local fixtures for the Pages release guard and asset check."""

from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest


packaging = runpy.run_path(Path(__file__).with_name("package-pages.py"))
deploy_decision = packaging["deploy_decision"]
package_site = packaging["package"]


class DeployDecisionTests(unittest.TestCase):
    def test_identical_and_docs_only_tips_can_deploy(self):
        self.assertTrue(deploy_decision({"status": "identical", "files": []})[0])
        self.assertTrue(deploy_decision({
            "status": "ahead",
            "files": [{"filename": "README.md"}, {"filename": "docs/info-layer.md"}],
        })[0])

    def test_newer_site_paths_skip_deploy(self):
        for path in (
            "index.html", "js/audio.js", "css/styles.css", "icons/mark.svg",
            "manifest.json", "sw.js", "docs/architecture-map.html", "scripts/package-pages.py",
        ):
            with self.subTest(path=path):
                allowed, reason = deploy_decision({"status": "ahead", "files": [{"filename": path}]})
                self.assertFalse(allowed)
                self.assertIn(path, reason)

    def test_rename_out_of_artifact_skips_deploy(self):
        allowed, _ = deploy_decision({
            "status": "ahead",
            "files": [{"filename": "docs/old-map.html", "previous_filename": "docs/architecture-map.html"}],
        })
        self.assertFalse(allowed)

    def test_uncertain_comparisons_skip_deploy(self):
        for response in (
            {"status": "diverged", "files": []},
            {"status": "ahead"},
            {"status": "ahead", "files": [{"filename": f"docs/{i}.md"} for i in range(300)]},
        ):
            with self.subTest(status=response["status"], paths=len(response.get("files", []))):
                self.assertFalse(deploy_decision(response)[0])


class PackagingTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.source = self.root / "source"
        self.write("index.html", '<link rel="modulepreload" href="js/app.js">')
        self.write("docs/architecture-map.html", "")
        self.write("manifest.json", '{"icons":[{"src":"icons/mark.svg"}]}')
        self.write("icons/mark.svg", "")
        self.write("css/styles.css", "")
        self.write("js/app.js", "")

    def write(self, name, content):
        file = self.source / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(content, encoding="utf-8")

    def add_worker(self):
        paths = ["css/styles.css", "icons/mark.svg", "index.html", "js/app.js", "manifest.json"]
        if (self.source / "js/leaf.js").exists():
            paths.append("js/leaf.js")
        entries = "\n".join(f"  '{path}'," for path in paths)
        self.write("sw.js", f"const VERSION = 'fixture';\nconst assets = [\n{entries}\n].map(path => path);\n")
        version = Path(__file__).with_name("sw-version.mjs")
        subprocess.run(["node", str(version), "--write", "--root", str(self.source)], check=True)

    def test_missing_relative_module_forms_fail_packaging(self):
        for index, statement in enumerate((
            "import './missing.js';",
            "import { foo,\n bar } from './missing.js';",
            "export * as test from './missing.js';",
            "const load = () => import('./missing.js');",
        )):
            with self.subTest(statement=statement):
                self.write("js/app.js", statement)
                with self.assertRaisesRegex(ValueError, r"js/app\.js: missing artifact asset: js/missing\.js"):
                    package_site(self.source, self.root / f"site-{index}")

    def test_css_relative_url_is_checked(self):
        self.write("css/styles.css", ".icon { background: url(../icons/missing.svg); }")
        with self.assertRaisesRegex(ValueError, r"css/styles\.css: missing artifact asset: icons/missing\.svg"):
            package_site(self.source, self.root / "site")

    def test_copied_worker_comments_and_valid_urls(self):
        self.write("js/app.js", """// import './example.js';
            const example = "import('./example.js')";
            import './leaf.js';""")
        self.write("js/leaf.js", "export const leaf = 1;")
        self.write("css/styles.css", """/* background: url(../icons/example.svg); */
            .icon { background: url("../icons/mark.svg?rev=1"); }
            .inline { background: url("data:image/svg+xml,example's"); }""")
        self.add_worker()
        self.write("tests/fixture.js", "/* not hosted */")
        self.write("js/.local.js", "/* not hosted */")
        self.write("icons/.draft/mark.svg", "/* not hosted */")
        artifact = self.root / "site"
        package_site(self.source, artifact)
        self.assertEqual((artifact / "sw.js").read_bytes(), (self.source / "sw.js").read_bytes())
        self.assertFalse((artifact / "tests").exists())
        self.assertFalse((artifact / "js/.local.js").exists())
        self.assertFalse((artifact / "icons/.draft").exists())

    def test_precache_path_missing_from_artifact_fails(self):
        self.write("js/leaf.js", "export const leaf = 1;")
        self.add_worker()
        (self.source / "js/leaf.js").unlink()
        with self.assertRaises(subprocess.CalledProcessError):
            package_site(self.source, self.root / "site")

    def test_precache_content_changes_require_a_new_version(self):
        self.add_worker()
        self.write("js/app.js", "// Changed without updating the worker version.")
        with self.assertRaises(subprocess.CalledProcessError):
            package_site(self.source, self.root / "site")

    def test_worker_logic_changes_require_a_new_version(self):
        self.add_worker()
        worker = self.source / "sw.js"
        worker.write_text(worker.read_text(encoding="utf-8") + "// Changed worker logic.\n", encoding="utf-8")
        with self.assertRaises(subprocess.CalledProcessError):
            package_site(self.source, self.root / "site")


if __name__ == "__main__":
    unittest.main()
