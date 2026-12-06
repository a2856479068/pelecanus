from pathlib import Path
import re
import subprocess
import unittest
from urllib.parse import unquote


REPO_ROOT = Path(__file__).resolve().parents[1]

DEFAULT_MAX_CODE_LINES = 500
LEGACY_LINE_RATCHET = {
    "app/server.py": 2566,
    "app/web/app.js": 753,
    "tests/test_workflow.py": 720,
    "app/web/admin.js": 661,
}

NON_CODE_EXTS = {
    ".md",
    ".mdx",
    ".json",
    ".lock",
    ".yaml",
    ".yml",
    ".toml",
    ".svg",
    ".ico",
    ".png",
    ".gif",
    ".txt",
    ".csv",
}
NON_CODE_NAMES = {".gitignore", ".dockerignore", "LICENSE"}

FENCE_RE = re.compile(r"^\s*(`{3,}|~{3,})")
INLINE_CODE_RE = re.compile(r"`[^`]*`")
HEADING_RE = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")
MD_LINK_RE = re.compile(r"(?<!!)\[[^\]]*\]\(([^)]+)\)")
EXTERNAL_SCHEMES = ("http://", "https://", "mailto:", "tel:", "data:", "file://", "javascript:")


def git_repo_files(include_untracked: bool = True) -> list[str]:
    args = ["git", "-c", "core.quotePath=false", "ls-files", "-z"]
    if include_untracked:
        args.extend(["--cached", "--others", "--exclude-standard"])
    out = subprocess.check_output(args, cwd=str(REPO_ROOT)).decode("utf-8")
    paths = sorted(set(filter(None, out.split("\0"))))
    return [rel for rel in paths if (REPO_ROOT / rel).is_file()]


def gfm_slug(heading_text: str) -> str:
    text = INLINE_CODE_RE.sub(lambda m: m.group(0).strip("`"), heading_text)
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"[*_~]", "", text).strip().lower()
    cleaned = "".join(
        ch for ch in text if ch.isalnum() or ch in ("_", "-", " ")
    )
    return cleaned.replace(" ", "-")


def collect_markdown_slugs(md_path: Path) -> set[str]:
    slugs: set[str] = set()
    counts: dict[str, int] = {}
    in_fence = False
    for raw_line in md_path.read_text(encoding="utf-8").splitlines():
        if FENCE_RE.match(raw_line):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        match = HEADING_RE.match(raw_line)
        if not match:
            continue
        base = gfm_slug(match.group(2))
        if not base:
            continue
        seen = counts.get(base, 0)
        counts[base] = seen + 1
        slugs.add(base if seen == 0 else f"{base}-{seen}")
    return slugs


class RepoGovernanceTests(unittest.TestCase):
    def test_code_file_line_ratchet(self):
        repo_files = git_repo_files(include_untracked=True)
        repo_set = set(repo_files)
        missing_legacy = sorted(set(LEGACY_LINE_RATCHET) - repo_set)
        self.assertEqual(missing_legacy, [], f"棘轮基线包含不存在的文件: {missing_legacy}")

        violations: list[str] = []
        for rel in repo_files:
            name = Path(rel).name
            ext = Path(rel).suffix.lower()
            if name in NON_CODE_NAMES or ext in NON_CODE_EXTS:
                continue
            raw = (REPO_ROOT / rel).read_bytes()
            if b"\x00" in raw[:8192]:
                continue
            line_count = len(raw.decode("utf-8").splitlines())
            limit = LEGACY_LINE_RATCHET.get(rel, DEFAULT_MAX_CODE_LINES)
            if line_count > limit:
                violations.append(f"{rel}: {line_count} 行 > 上限 {limit} 行")

        self.assertEqual(violations, [], "代码文件超过行数棘轮上限:\n" + "\n".join(violations))

    def test_agents_and_claude_entry_files(self):
        agents_path = REPO_ROOT / "AGENTS.md"
        claude_path = REPO_ROOT / "CLAUDE.md"
        self.assertTrue(agents_path.is_file(), "缺少根目录 AGENTS.md")
        self.assertTrue(claude_path.is_file(), "缺少根目录 CLAUDE.md")

        agents_size = agents_path.stat().st_size
        self.assertLessEqual(agents_size, 10 * 1024, f"AGENTS.md 体积 {agents_size} B 超过 10 KB 上限")
        self.assertGreaterEqual(agents_size, 4 * 1024, f"AGENTS.md 体积 {agents_size} B 低于 4 KB 路由要求")

        agents_text = agents_path.read_text(encoding="utf-8")
        self.assertIn("## 开发约定（oil-dev）", agents_text)
        for required_key in ("快测：", "门禁：", "高风险：", "文件上限："):
            self.assertIn(required_key, agents_text)

        self.assertEqual(claude_path.read_text(encoding="utf-8").strip(), "@AGENTS.md")

    def test_gitignore_whitelist_allows_tracked_root_files(self):
        tracked = git_repo_files(include_untracked=True)
        root_files = [rel for rel in tracked if "/" not in rel]
        self.assertIn("AGENTS.md", root_files)
        self.assertIn("CLAUDE.md", root_files)

        payload = ("\0".join(tracked) + "\0").encode("utf-8")
        proc = subprocess.run(
            ["git", "-c", "core.quotePath=false", "check-ignore", "--no-index", "-z", "--stdin"],
            cwd=str(REPO_ROOT),
            input=payload,
            capture_output=True,
            check=False,
        )
        ignored = sorted(filter(None, proc.stdout.decode("utf-8", errors="replace").split("\0")))
        self.assertEqual(ignored, [], f".gitignore 白名单拦截了受跟踪文件: {ignored}")

    def test_markdown_relative_links_and_heading_anchors(self):
        md_files = [rel for rel in git_repo_files(include_untracked=True) if rel.lower().endswith(".md")]
        self.assertTrue(md_files, "未找到受跟踪的 Markdown 文件")

        slug_cache: dict[Path, set[str]] = {}
        broken: list[str] = []

        for rel in md_files:
            doc_path = (REPO_ROOT / rel).resolve()
            in_fence = False
            for line_no, raw_line in enumerate(doc_path.read_text(encoding="utf-8").splitlines(), start=1):
                if FENCE_RE.match(raw_line):
                    in_fence = not in_fence
                    continue
                if in_fence:
                    continue
                scan_line = INLINE_CODE_RE.sub("", raw_line)
                for match in MD_LINK_RE.finditer(scan_line):
                    raw_target = match.group(1).strip().split()[0].strip("<>")
                    if not raw_target or raw_target.startswith(EXTERNAL_SCHEMES):
                        continue

                    path_part, sep, fragment = raw_target.partition("#")
                    clean_path = unquote(path_part.split("?", 1)[0])
                    clean_frag = unquote(fragment).lower() if sep else ""

                    target_path = (doc_path.parent / clean_path).resolve() if clean_path else doc_path
                    if not target_path.exists():
                        broken.append(f"{rel}:{line_no} -> 目标路径不存在: {raw_target}")
                        continue
                    try:
                        target_path.relative_to(REPO_ROOT.resolve())
                    except ValueError:
                        broken.append(f"{rel}:{line_no} -> 链接越出仓库根目录: {raw_target}")
                        continue

                    if clean_frag and target_path.is_file() and target_path.suffix.lower() == ".md":
                        slugs = slug_cache.setdefault(target_path, collect_markdown_slugs(target_path))
                        if clean_frag not in slugs:
                            broken.append(f"{rel}:{line_no} -> 标题锚点不存在: {raw_target}")

        self.assertEqual(broken, [], "发现 Markdown 相对链接或锚点死链:\n" + "\n".join(broken))


if __name__ == "__main__":
    unittest.main()
