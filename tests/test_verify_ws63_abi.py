"""Issue #19：[测试盲区] scripts/verify-ws63-abi.py 测试覆盖。

该脚本是发布前的 ABI 门禁：任何误判都会让不兼容的 RISC-V 归档进入 hb build，
但此前没有任何测试。这里分两层覆盖：

1. 单元层：以 importlib 载入脚本模块，monkeypatch 内部 ``cmd()``（封装 readelf/nm），
   不依赖真实 binutils，可在 macOS/Linux 上跑；
2. CLI 层：把伪造的 ``readelf``/``nm`` 放进临时 PATH，验证真实进程的退出码与输出文案。
"""
import importlib.util
import io
import pathlib
import re
import stat
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout

ROOT = pathlib.Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "verify-ws63-abi.py"

RISCV32_HEADER = """ELF Header:
  Class:                             ELF32
  Machine:                           RISC-V
"""
GOOD_FLAGS = "  Flags:                             0x0, RVC, soft-float ABI\n"
BAD_FLAGS = "  Flags:                             0x5, RVC, double-float ABI\n"


def load_module():
    spec = importlib.util.spec_from_file_location("verify_ws63_abi", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class ArchiveCases(unittest.TestCase):
    def setUp(self):
        self.module = load_module()
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.archive = pathlib.Path(self._tmp.name) / "libws63_native.a"
        self.archive.write_bytes(b"!<arch>\n")

    def patch_cmd(self, header=RISCV32_HEADER, symbols="pyoh_ws63_rust_entry\n"):
        def fake_cmd(*args):
            joined = " ".join(str(a) for a in args)
            if "readelf" in joined:
                return header
            if "nm" in joined:
                return symbols
            raise AssertionError(f"unexpected command: {joined}")
        self.module.cmd = fake_cmd

    def test_missing_archive_is_rejected(self):
        missing = pathlib.Path(self._tmp.name) / "nope.a"
        with self.assertRaisesRegex(ValueError, "Missing Rust archive"):
            self.module.check_archive(missing)

    def test_non_riscv_object_is_rejected(self):
        self.patch_cmd(header="ELF Header:\n  Class:  ELF32\n  Machine: Advanced Micro Devices X86-64\n")
        with self.assertRaisesRegex(ValueError, "32-bit RISC-V ELF"):
            self.module.check_archive(self.archive)

    def test_elf64_object_is_rejected(self):
        self.patch_cmd(header="ELF Header:\n  Class: ELF64\n  Machine: RISC-V\n")
        with self.assertRaisesRegex(ValueError, "32-bit RISC-V ELF"):
            self.module.check_archive(self.archive)

    def test_missing_flags_is_rejected(self):
        self.patch_cmd(header=RISCV32_HEADER)
        with self.assertRaisesRegex(ValueError, "No ELF flags"):
            self.module.check_archive(self.archive)

    def test_double_float_abi_is_rejected(self):
        self.patch_cmd(header=RISCV32_HEADER + BAD_FLAGS)
        with self.assertRaisesRegex(ValueError, "Unexpected Rust object ABI flags"):
            self.module.check_archive(self.archive)

    def test_missing_entry_symbol_is_rejected(self):
        self.patch_cmd(header=RISCV32_HEADER + GOOD_FLAGS, symbols="some_other_symbol\n")
        with self.assertRaisesRegex(ValueError, "entry symbol missing"):
            self.module.check_archive(self.archive)

    def test_soft_float_archive_passes_and_returns_flags(self):
        self.patch_cmd(header=RISCV32_HEADER + GOOD_FLAGS)
        flags = self.module.check_archive(self.archive)
        self.assertTrue(flags)
        self.assertTrue(all("soft-float ABI" in f or "0x0" in f for f in flags))


class SdkCompilerCases(unittest.TestCase):
    def setUp(self):
        self.module = load_module()
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.archive = pathlib.Path(self._tmp.name) / "libws63_native.a"
        self.archive.write_bytes(b"!<arch>\n")
        self.compiler = pathlib.Path(self._tmp.name) / "riscv32-linux-musl-gcc"
        self.compiler.write_text("#!/bin/sh\nexit 0\n")
        self.compiler.chmod(self.compiler.stat().st_mode | stat.S_IEXEC)

    def patch_cmd(self, rust_flags=GOOD_FLAGS, gcc_flags=GOOD_FLAGS, gcc_header=RISCV32_HEADER):
        def fake_cmd(*args):
            joined = " ".join(str(a) for a in args)
            if "readelf" not in joined:
                raise AssertionError(f"unexpected command: {joined}")
            if str(self.archive) in joined:
                return RISCV32_HEADER + rust_flags
            return gcc_header + gcc_flags
        self.module.cmd = fake_cmd

    def test_missing_compiler_is_rejected(self):
        missing = pathlib.Path(self._tmp.name) / "missing-gcc"
        with self.assertRaisesRegex(ValueError, "Missing SDK compiler"):
            self.module.check_sdk_compiler(missing, self.archive)

    def test_abi_mismatch_blocks_linking(self):
        self.patch_cmd(rust_flags=GOOD_FLAGS, gcc_flags=BAD_FLAGS)
        with self.assertRaisesRegex(ValueError, "DO NOT LINK"):
            self.module.check_sdk_compiler(self.compiler, self.archive)

    def test_matching_soft_float_abi_passes(self):
        self.patch_cmd()
        self.assertEqual(self.module.check_sdk_compiler(self.compiler, self.archive), "soft")

    def test_single_float_abi_reported(self):
        single = "  Flags:                             0x1, RVC, single-float ABI\n"
        self.patch_cmd(rust_flags=single, gcc_flags=single)
        self.assertEqual(self.module.check_sdk_compiler(self.compiler, self.archive), "single")

    def test_unknown_abi_flag_is_rejected(self):
        weird = "  Flags:                             0x7, RVC, quad-float ABI\n"
        self.patch_cmd(rust_flags=weird, gcc_flags=weird)
        with self.assertRaisesRegex(ValueError, "Unknown ABI flag"):
            self.module.check_sdk_compiler(self.compiler, self.archive)

    def test_non_riscv_compiler_object_is_rejected(self):
        self.patch_cmd(gcc_flags=GOOD_FLAGS, gcc_header="ELF Header:\n  Class: ELF32\n  Machine: X86-64\n")
        with self.assertRaisesRegex(ValueError, "not ELF32 RISC-V|DO NOT LINK|RISC-V"):
            self.module.check_sdk_compiler(self.compiler, self.archive)


class CliCases(unittest.TestCase):
    """真实进程层：把伪造的 readelf/nm 放到临时 PATH 前面。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = pathlib.Path(self._tmp.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.archive = self.root / "libws63_native.a"
        self.archive.write_bytes(b"!<arch>\n")

    def _fake_tool(self, name, stdout):
        tool = self.bin / name
        tool.write_text("#!/bin/sh\ncat <<'EOF'\n" + stdout + "EOF\n")
        tool.chmod(tool.stat().st_mode | stat.S_IEXEC)
        return tool

    def _run(self, *extra):
        env = {"PATH": f"{self.bin}:/usr/bin:/bin", "LANG": "C"}
        return subprocess.run(
            [sys.executable, str(SCRIPT), str(self.archive), *extra],
            capture_output=True, text=True, env=env,
        )

    def test_missing_archive_exits_nonzero_with_fail_line(self):
        missing = self.root / "absent.a"
        result = subprocess.run(
            [sys.executable, str(SCRIPT), str(missing)],
            capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn("FAIL:", result.stderr)
        self.assertIn("Missing Rust archive", result.stderr)

    def test_pass_without_sdk_cc_reports_unverified(self):
        self._fake_tool("readelf", RISCV32_HEADER + GOOD_FLAGS)
        self._fake_tool("nm", "pyoh_ws63_rust_entry\n")
        result = self._run()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("PASS: Rust object ELF32 RISC-V", result.stdout)
        self.assertIn("UNVERIFIED: SDK GCC object ABI was not compared", result.stdout)

    def test_bad_symbol_table_fails_the_gate(self):
        self._fake_tool("readelf", RISCV32_HEADER + GOOD_FLAGS)
        self._fake_tool("nm", "only_this_symbol\n")
        result = self._run()
        self.assertEqual(result.returncode, 1)
        self.assertIn("entry symbol missing", result.stderr)


if __name__ == "__main__":
    unittest.main()
