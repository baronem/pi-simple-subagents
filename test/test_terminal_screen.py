import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from terminal_screen import TerminalScreen

GRAY = (80, 87, 91)


def frame(rows: list[str], clear: bool = True) -> bytes:
    """A representative Pi fullscreen frame (complete or changed rows only)."""
    out = ["\x1b[?2026h"]
    if clear:
        out.append("\x1b[2J")
    for index, row in enumerate(rows, 1):
        out.append(f"\x1b[{index};1H\x1b[2K{row}")
    out.append("\x1b[?25l\x1b[?2026l")
    return "".join(out).encode()


class TerminalScreenTests(unittest.TestCase):
    def test_diff_frame_preserves_unchanged_rows_and_erases_cleared_row(self):
        screen = TerminalScreen(6, 60)
        screen.feed(b"\x1b[?1049h\x1b[?7l")
        screen.feed(frame([
            "header",
            "  ● [deep] Review parser · thinking · 4s / 12s",
            "  ○ [quick] Check fixtures · read · 2s / 8s",
            "  ↳ 2 more active (4/6 shown)",
            "  ↳ 3 finished · notices pending",
            "footer",
        ]))
        before = screen.lines()
        self.assertEqual(before[0], "header")
        self.assertEqual(before[3], "  ↳ 2 more active (4/6 shown)")

        # Pi redraws only a changed row. Other rows remain on the terminal.
        screen.feed(
            "\x1b[?2026h\x1b[3;1H\x1b[2K  ○ [quick] Check settings · finished · 6s total\x1b[?25l\x1b[?2026l".encode()
        )
        after_change = screen.lines()
        self.assertEqual(after_change[0], before[0])
        self.assertEqual(after_change[2], "  ○ [quick] Check settings · finished · 6s total")
        self.assertEqual(after_change[4], before[4])
        self.assertEqual(after_change[5], "footer")

        # An erase-only differential update must actually remove the old row.
        screen.feed(b"\x1b[?2026h\x1b[3;1H\x1b[2K\x1b[?25l\x1b[?2026l")
        after_erase = screen.lines()
        self.assertEqual(after_erase[2], "")
        self.assertEqual(after_erase[0], before[0])
        self.assertEqual(after_erase[3], before[3])
        self.assertEqual(after_erase[5], "footer")

    def test_synchronized_redraw_is_not_complete_until_end_marker(self):
        screen = TerminalScreen(3, 20)
        screen.feed(frame(["stale row"]))
        self.assertTrue(screen.frame_complete)
        screen.feed(b"\x1b[?2026h\x1b[1;1H\x1b[2K")
        self.assertFalse(screen.frame_complete)
        screen.feed(b"repainted\x1b[?2026")
        self.assertFalse(screen.frame_complete)
        screen.feed(b"l")
        self.assertTrue(screen.frame_complete)
        self.assertEqual(screen.lines()[0], "repainted")

    def test_full_redraw_clears_old_cells_and_repaints_only_what_is_written(self):
        screen = TerminalScreen(3, 20)
        screen.feed(frame(["old row 1", "old row 2", "old row 3"]))
        screen.feed(b"\x1b[2J\x1b[1;1Hnew")
        self.assertEqual(screen.lines(), ["new", "", ""])

    def test_truecolor_is_stored_per_cell_and_reset_only_affects_new_writes(self):
        screen = TerminalScreen(3, 80)
        text = "  ↳ 3 finished · notices pending"
        screen.feed(f"\x1b[1;1H\x1b[38;2;80;87;91m{text}\x1b[39m".encode())
        self.assertEqual(screen.lines()[0], text)
        for col in range(len(text)):
            self.assertEqual(screen.foreground(0, col), GRAY, f"column {col}")
        self.assertIsNone(screen.foreground(0, len(text)))

        screen.feed(b"\x1b[2;1Hplain")
        self.assertIsNone(screen.foreground(1, 0))
        # A later SGR reset must not repaint already-written screen cells.
        screen.feed(b"\x1b[0m")
        self.assertEqual(screen.foreground(0, 0), GRAY)

    def test_basic_and_palette_colors_reset_to_default(self):
        screen = TerminalScreen(2, 30)
        screen.feed(b"\x1b[31mred\x1b[0mplain\x1b[38;5;244mgray256")
        self.assertEqual(screen.foreground(0, 0), (128, 0, 0))
        self.assertEqual(screen.foreground(0, 2), (128, 0, 0))
        self.assertIsNone(screen.foreground(0, 3))
        self.assertEqual(screen.foreground(0, 8), (128, 128, 128))

    def test_feed_can_split_utf8_and_controls_at_any_byte(self):
        full = TerminalScreen(3, 40)
        stream = (
            "\x1b[?7l\x1b[1;1H\x1b[2K"
            "\x1b[38;2;80;87;91m↳ 3 finished · notices pending\x1b[39m"
            "\x1b[2;1H● [quick] Fixture · bash · 1s / 2s"
            "\x1b[3;1Hplain"
        ).encode()
        full.feed(stream)
        expected_lines = full.lines()
        expected_gray = full.foreground(0, 0)

        for step in (1, 2, 5):
            split = TerminalScreen(3, 40)
            for offset in range(0, len(stream), step):
                split.feed(stream[offset : offset + step])
            self.assertEqual(split.lines(), expected_lines, f"chunk size {step}")
            self.assertEqual(split.foreground(0, 0), expected_gray, f"chunk size {step}")
            self.assertEqual(split.foreground(1, 0), None, f"chunk size {step}")

        # Split directly inside a UTF-8 code point and inside a CSI sequence.
        s = TerminalScreen(2, 20)
        encoded = "●".encode()
        s.feed(encoded[:1])
        self.assertEqual(s.lines(), ["", ""])
        s.feed(encoded[1:])
        self.assertEqual(s.lines()[0], "●")
        s.feed(b"\x1b[2;1H\x1b[38;2;")
        self.assertEqual(s.lines()[1], "")
        s.feed(b"80;87;91mGRAY\x1b[39m")
        self.assertEqual(s.lines()[1], "GRAY")
        self.assertEqual(s.foreground(1, 0), GRAY)

    def test_osc_apc_and_private_queries_do_not_become_text_or_swallow_rows(self):
        screen = TerminalScreen(3, 40)
        screen.feed(
            b"\x1b[?1049h\x1b[?7l\x1b]10;?\x07\x1b]11;?\x1b\\\x1b[c\x1b[>7u"
            b"\x1b[?25l\x1b[?2026h\x1b[1;1H\x1b[2K"
            b"\x1b]8;;https://example.test\x1b\\link\x1b]8;;\x1b\\"
            b"\x1b_pi:c\x07"
            b"\x1b[2;1H\x1b]0;title\x07second"
            b"\x1b[?2026l\x1b[0m"
        )
        self.assertEqual(screen.lines()[:2], ["link", "second"])

    def test_incomplete_and_malformed_input_raises_or_stays_pending(self):
        screen = TerminalScreen(2, 20)
        screen.feed(b"ok\x1b[38;2")
        self.assertEqual(screen.lines()[0], "ok")
        self.assertIsNone(screen.foreground(0, 0))
        screen.feed(b";80;87;91mG")
        self.assertEqual(screen.lines()[0], "okG")
        self.assertIsNone(screen.foreground(0, 0))
        self.assertEqual(screen.foreground(0, 2), GRAY)

        for bad in (b"\xff", b"\x1b[31\n", b"\x1b]0;bad\x1bX", b"\x1b[31?m"):
            fresh = TerminalScreen(2, 20)
            with self.assertRaises(ValueError, msg=repr(bad)):
                fresh.feed(bad)
            self.assertEqual(fresh.lines(), ["", ""], repr(bad))

    def test_resize_preserves_top_left_clips_right_bottom_and_grows_blank(self):
        screen = TerminalScreen(3, 8)
        screen.feed(frame(["abcdefgh", "ijklmnop", "qrstuvwx"]))
        screen.resize(2, 5)
        self.assertEqual((screen.rows, screen.cols), (2, 5))
        self.assertEqual(screen.lines(), ["abcde", "ijklm"])
        screen.feed(b"\x1b[1;5HX")
        self.assertEqual(screen.lines()[0], "abcdX")

        screen.resize(4, 10)
        self.assertEqual(screen.lines(), ["abcdX", "ijklm", "", ""])
        screen.feed(b"\x1b[4;10HZ")
        self.assertEqual(screen.lines()[3], "         Z")

        wide = TerminalScreen(1, 4)
        wide.feed("a界b".encode())
        self.assertEqual(wide.lines(), ["a界b"])
        wide.resize(1, 2)
        self.assertEqual(wide.lines(), ["a"])

    def test_cursor_movement_erasure_and_save_restore(self):
        screen = TerminalScreen(3, 12)
        screen.feed(b"\x1b[1;1Habcdef")
        screen.feed(b"\x1b[1;4H\bZ")
        self.assertEqual(screen.lines()[0], "abZdef")

        screen.feed(b"\x1b[2;3HXY\x1b[1G\x1b[2A\x1b[5C!")
        self.assertEqual(screen.lines()[0], "abZde!")
        self.assertEqual(screen.lines()[1], "  XY")
        screen.feed(b"\x1b[1;3H\x1b[0K")
        self.assertEqual(screen.lines()[0], "ab")
        screen.feed(b"\x1b[2;1H  XYZ")
        screen.feed(b"\x1b[2;3H\x1b[1K")
        self.assertEqual(screen.lines()[1], "   YZ")

        screen.feed(b"\x1b[3;1H\x1b7one\x1b[1;1Htwo\x1b8X")
        self.assertEqual(screen.lines()[2], "Xne")

    def test_autowrap_switch_scrolling_and_erase_display(self):
        screen = TerminalScreen(3, 4)
        screen.feed(b"12345")
        self.assertEqual(screen.lines(), ["1234", "5", ""])

        screen.feed(b"\x1b[?7l\x1b[2J\x1b[Habcdef")
        self.assertEqual(screen.lines(), ["abcf", "", ""])
        screen.feed(b"\x1b[?7h\x1b[2J\x1b[Habcdef")
        self.assertEqual(screen.lines(), ["abcd", "ef", ""])

        screen = TerminalScreen(2, 4)
        screen.feed(b"a\r\nb\r\nc")
        self.assertEqual(screen.lines(), ["b", "c"])

        screen = TerminalScreen(2, 5)
        screen.feed(b"\x1b[2J\x1b[1;1Habcde\x1b[2;1Hfghij\x1b[2;1H\x1b[1J")
        self.assertEqual(screen.lines(), ["", " ghij"])
        screen.feed(b"\x1b[1;3H\x1b[2J")
        self.assertEqual(screen.lines(), ["", ""])

    def test_wide_and_combining_characters_reconstruct_lines(self):
        screen = TerminalScreen(2, 10)
        screen.feed("a界e\u0301".encode())
        self.assertEqual(screen.lines()[0], "a界e\u0301")
        # Overwriting the second cell of a wide character clears its other half.
        screen.feed(b"\x1b[1;3HX")
        self.assertEqual(screen.lines()[0], "a Xe\u0301")

    def test_coordinate_validation_and_size_validation(self):
        screen = TerminalScreen(2, 4)
        self.assertEqual((screen.rows, screen.cols), (2, 4))
        with self.assertRaises(IndexError):
            screen.foreground(2, 0)
        with self.assertRaises(IndexError):
            screen.foreground(0, 4)
        with self.assertRaises(ValueError):
            TerminalScreen(0, 4)
        with self.assertRaises(ValueError):
            screen.resize(2, 0)
        with self.assertRaises(TypeError):
            screen.feed("text")  # type: ignore[arg-type]


if __name__ == "__main__":
    unittest.main()
