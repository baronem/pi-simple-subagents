"""Small terminal screen-state model for the real Pi PTY smoke tests.

This is deliberately not a general VT emulator. It models the screen state
needed to assert what the fullscreen TUI actually leaves visible: cursor
addressing and movement, line/screen erasure, SGR foreground colours, autowrap,
resizing, and the common private/string control sequences Pi emits. Styling is
tracked per cell so a later SGR reset does not erase the colour of text already
written. Escape sequences and UTF-8 input may be split across feed() calls.
Invalid or malformed input raises instead of being displayed as literal text.
"""

from __future__ import annotations

import codecs
import re
import unicodedata

_ESC = "\x1b"
_CSI_RE = re.compile(r"^[0-9:;]*$")
_PRIVATE_RE = re.compile(r"^[<=>?]")

# Standard xterm palette (the 16 ANSI colours).
_ANSI_COLORS = (
    (0, 0, 0),
    (128, 0, 0),
    (0, 128, 0),
    (128, 128, 0),
    (0, 0, 128),
    (128, 0, 128),
    (0, 128, 128),
    (192, 192, 192),
    (128, 128, 128),
    (255, 0, 0),
    (0, 255, 0),
    (255, 255, 0),
    (0, 0, 255),
    (255, 0, 255),
    (0, 255, 255),
    (255, 255, 255),
)
_CUBE_LEVELS = (0, 95, 135, 175, 215, 255)


def _char_width(ch: str) -> int:
    if not ch or unicodedata.combining(ch) or unicodedata.category(ch) in ("Mn", "Me", "Cf"):
        return 0
    return 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1


def _xterm_color(index: int) -> tuple[int, int, int]:
    if index < 16:
        return _ANSI_COLORS[index]
    if index < 232:
        index -= 16
        return (
            _CUBE_LEVELS[index // 36],
            _CUBE_LEVELS[(index // 6) % 6],
            _CUBE_LEVELS[index % 6],
        )
    level = 8 + (index - 232) * 10
    return (level, level, level)


class _Cell:
    __slots__ = ("ch", "fg")

    def __init__(self, ch: str = " ", fg: tuple[int, int, int] | None = None):
        self.ch = ch
        self.fg = fg


class TerminalScreen:
    """Incremental screen-state model with zero-based row/column coordinates."""

    def __init__(self, rows: int, cols: int):
        self._validate_size(rows, cols)
        self.rows = rows
        self.cols = cols
        self._cells = self._blank_grid(rows, cols)
        self._row = 0
        self._col = 0
        self._fg: tuple[int, int, int] | None = None
        self._autowrap = True
        self._synchronized = False
        self._wrap_pending = False
        self._saved_cursor: tuple[int, int, tuple[int, int, int] | None] | None = None
        self._decoder = codecs.getincrementaldecoder("utf-8")(errors="strict")
        self._pending = ""

    @staticmethod
    def _validate_size(rows: int, cols: int) -> None:
        for name, value in (("rows", rows), ("cols", cols)):
            if isinstance(value, bool) or not isinstance(value, int) or value < 1:
                raise ValueError(f"{name} must be a positive integer")

    @staticmethod
    def _blank_grid(rows: int, cols: int) -> list[list[_Cell]]:
        return [[_Cell() for _ in range(cols)] for _ in range(rows)]

    def resize(self, rows: int, cols: int) -> None:
        self._validate_size(rows, cols)
        old_rows = self._cells[:rows]
        new_cells = []
        for row in old_rows:
            resized = row[:cols]
            if len(resized) < cols:
                resized.extend(_Cell() for _ in range(cols - len(resized)))
            new_cells.append(resized)
        while len(new_cells) < rows:
            new_cells.append([_Cell() for _ in range(cols)])
        self._cells = new_cells
        self.rows = rows
        self.cols = cols
        # A clipped wide character can leave only its leading or continuation half.
        for row in self._cells:
            if row[-1].ch == "":
                row[-1] = _Cell()
            elif _char_width(row[-1].ch) == 2:
                row[-1] = _Cell()
        self._row = min(self._row, rows - 1)
        self._col = min(self._col, cols - 1)
        self._wrap_pending = False

    @property
    def frame_complete(self) -> bool:
        """True when reading the grid won't expose a partial synchronized update."""
        return not (self._synchronized or self._pending or self._decoder.getstate()[0])

    def lines(self) -> list[str]:
        result = []
        for row in self._cells:
            text = "".join(cell.ch for cell in row).rstrip(" ")
            result.append(text)
        return result

    def foreground(self, row: int, col: int) -> tuple[int, int, int] | None:
        if (
            isinstance(row, bool)
            or isinstance(col, bool)
            or not isinstance(row, int)
            or not isinstance(col, int)
        ):
            raise TypeError("row and col must be integers")
        if not 0 <= row < self.rows or not 0 <= col < self.cols:
            raise IndexError(f"cell ({row}, {col}) is outside {self.rows}x{self.cols}")
        return self._cells[row][col].fg

    def feed(self, data: bytes) -> None:
        if not isinstance(data, (bytes, bytearray, memoryview)):
            raise TypeError("feed() requires bytes")
        try:
            text = self._decoder.decode(bytes(data), final=False)
        except UnicodeDecodeError as error:
            raise ValueError(f"invalid UTF-8 terminal output: {error}") from error
        self._pending += text
        self._parse_pending()

    # ----- rendering state -------------------------------------------------

    def _blank_cell(self, row: int, col: int) -> None:
        cell = self._cells[row][col]
        if cell.ch == "":  # continuation of a wide character to the left
            if col > 0 and _char_width(self._cells[row][col - 1].ch) == 2:
                self._cells[row][col - 1] = _Cell()
        elif _char_width(cell.ch) == 2 and col + 1 < self.cols:
            self._cells[row][col + 1] = _Cell()
        self._cells[row][col] = _Cell()

    def _erase(self, row: int, start: int, end: int) -> None:
        for col in range(max(0, start), min(self.cols, end)):
            self._blank_cell(row, col)

    def _erase_screen(self) -> None:
        self._cells = self._blank_grid(self.rows, self.cols)
        self._wrap_pending = False

    def _erase_line(self, mode: int) -> None:
        if mode == 0:
            self._erase(self._row, self._col, self.cols)
        elif mode == 1:
            self._erase(self._row, 0, self._col + 1)
        elif mode == 2:
            self._erase(self._row, 0, self.cols)
        self._wrap_pending = False

    def _erase_display(self, mode: int) -> None:
        if mode == 0:
            self._erase(self._row, self._col, self.cols)
            for row in range(self._row + 1, self.rows):
                self._erase(row, 0, self.cols)
        elif mode == 1:
            for row in range(0, self._row):
                self._erase(row, 0, self.cols)
            self._erase(self._row, 0, self._col + 1)
        elif mode == 2:
            self._erase_screen()
            return
        self._wrap_pending = False

    def _scroll_up(self, count: int) -> None:
        count = min(count, self.rows)
        if count <= 0:
            return
        self._cells = self._cells[count:] + self._blank_grid(count, self.cols)

    def _scroll_down(self, count: int) -> None:
        count = min(count, self.rows)
        if count <= 0:
            return
        self._cells = self._blank_grid(count, self.cols) + self._cells[: self.rows - count]

    def _line_feed(self) -> None:
        if self._row < self.rows - 1:
            self._row += 1
        else:
            self._scroll_up(1)
        self._wrap_pending = False

    def _reverse_index(self) -> None:
        if self._row > 0:
            self._row -= 1
        else:
            self._scroll_down(1)
        self._wrap_pending = False

    def _move_to(self, row: int, col: int) -> None:
        self._row = max(0, min(self.rows - 1, row))
        self._col = max(0, min(self.cols - 1, col))
        self._wrap_pending = False

    def _write_char(self, ch: str) -> None:
        width = _char_width(ch)
        if width == 0:
            # Combining marks attach to the preceding base character.
            col = self._col - 1 if not self._wrap_pending else self._col
            if col >= 0:
                cell = self._cells[self._row][col]
                if cell.ch == "" and col > 0:
                    self._cells[self._row][col - 1].ch += ch
                elif cell.ch != "":
                    cell.ch += ch
            return

        if self._wrap_pending:
            self._col = 0
            self._line_feed()
        if width == 2 and self._col + width > self.cols:
            if self._autowrap:
                self._col = 0
                self._line_feed()
            else:
                width = 1

        # Clear any wide-character halves covered by this write.
        self._blank_cell(self._row, self._col)
        if width == 2:
            self._blank_cell(self._row, self._col + 1)
            self._cells[self._row][self._col] = _Cell(ch, self._fg)
            self._cells[self._row][self._col + 1] = _Cell("", self._fg)
        else:
            self._cells[self._row][self._col] = _Cell(ch, self._fg)

        next_col = self._col + width
        if next_col < self.cols:
            self._col = next_col
        else:
            self._col = self.cols - 1
            self._wrap_pending = self._autowrap

    # ----- ANSI parsing ----------------------------------------------------

    def _parse_pending(self) -> None:
        text = self._pending
        i = 0
        length = len(text)
        while i < length:
            ch = text[i]
            if ch == _ESC:
                consumed = self._consume_escape(text, i)
                if consumed is None:
                    break
                i = consumed
                continue
            if ch == "\r":
                self._col = 0
                self._wrap_pending = False
            elif ch == "\n" or ch == "\v" or ch == "\f":
                self._line_feed()
            elif ch == "\b":
                self._col = max(0, self._col - 1)
                self._wrap_pending = False
            elif ch == "\t":
                self._col = min(self.cols - 1, (self._col // 8 + 1) * 8)
                self._wrap_pending = False
            elif ch == "\x07" or ch == "\x00" or ch == "\x0e" or ch == "\x0f":
                pass  # BEL, NUL, SO, SI
            elif ord(ch) < 0x20 or ord(ch) == 0x7F:
                pass
            elif ord(ch) < 0x7F or ord(ch) >= 0xA0:
                self._write_char(ch)
            i += 1
        self._pending = text[i:]

    def _consume_escape(self, text: str, start: int) -> int | None:
        if start + 1 >= len(text):
            return None
        second = text[start + 1]
        if second == "[":
            return self._consume_csi(text, start)
        if second in "]^_PX":
            return self._consume_string(text, start + 2)
        if second in "()*+#%":
            if start + 2 >= len(text):
                return None
            if ord(text[start + 2]) < 0x20 or ord(text[start + 2]) > 0x7E:
                raise ValueError(f"malformed {second!r} escape sequence")
            return start + 3
        if second == _ESC:
            raise ValueError("malformed escape sequence: ESC ESC")
        code = ord(second)
        if code < 0x20 or code > 0x7E:
            raise ValueError(f"malformed escape sequence: ESC {second!r}")
        if second == "7":
            self._saved_cursor = (self._row, self._col, self._fg)
        elif second == "8":
            if self._saved_cursor is not None:
                row, col, fg = self._saved_cursor
                self._fg = fg
                self._move_to(row, col)
        elif second == "D":
            self._line_feed()
        elif second == "E":
            self._col = 0
            self._line_feed()
        elif second == "M":
            self._reverse_index()
        elif second == "c":
            self._cells = self._blank_grid(self.rows, self.cols)
            self._fg = None
            self._autowrap = True
            self._synchronized = False
            self._wrap_pending = False
            self._saved_cursor = None
            self._move_to(0, 0)
        # Other two-byte sequences (keypad modes, single shifts, etc.) are no-ops.
        return start + 2

    def _consume_string(self, text: str, payload_start: int) -> int | None:
        """Skip OSC/DCS/APC/PM/SOS payloads terminated by BEL or ST."""
        i = payload_start
        length = len(text)
        while i < length:
            ch = text[i]
            if ch == "\x07":
                return i + 1
            if ch == _ESC:
                if i + 1 >= length:
                    return None
                if text[i + 1] == "\\":
                    return i + 2
                raise ValueError("malformed string control sequence: lone ESC in payload")
            i += 1
        return None

    def _consume_csi(self, text: str, start: int) -> int | None:
        i = start + 2
        length = len(text)
        while i < length and 0x30 <= ord(text[i]) <= 0x3F:
            i += 1
        params = text[start + 2 : i]
        while i < length and 0x20 <= ord(text[i]) <= 0x2F:
            i += 1
        intermediates = text[start + 2 + len(params) : i]
        if i >= length:
            return None
        final = text[i]
        if not 0x40 <= ord(final) <= 0x7E:
            raise ValueError(f"malformed CSI sequence ending in {final!r}")
        self._handle_csi(params, intermediates, final)
        return i + 1

    def _handle_csi(self, params: str, intermediates: str, final: str) -> None:
        if intermediates:
            return  # cursor-style/other intermediate sequences do not change cells
        private = _PRIVATE_RE.match(params)
        private_prefix = private.group(0) if private else ""
        raw = params[len(private_prefix) :]
        if not _CSI_RE.fullmatch(raw):
            raise ValueError(f"malformed CSI parameters: {params!r}")
        if private_prefix:
            if final in ("h", "l") and private_prefix == "?":
                for mode in self._numbers(raw):
                    if mode == 7:
                        self._autowrap = final == "h"
                        if not self._autowrap:
                            self._wrap_pending = False
                    elif mode == 2026:
                        self._synchronized = final == "h"
            return
        if final == "m":
            self._apply_sgr(raw)
            return
        if final in ("h", "l"):
            return  # non-private ANSI modes are not used by Pi; ignore valid modes
        values = self._numbers(raw)
        first = values[0] if values else 0

        if final in ("H", "f"):
            row = values[0] if len(values) > 0 and values[0] else 1
            col = values[1] if len(values) > 1 and values[1] else 1
            self._move_to(row - 1, col - 1)
        elif final == "A":
            self._move_to(self._row - max(1, first), self._col)
        elif final == "B":
            self._move_to(self._row + max(1, first), self._col)
        elif final == "C":
            self._move_to(self._row, self._col + max(1, first))
        elif final == "D":
            self._move_to(self._row, self._col - max(1, first))
        elif final == "E":
            self._move_to(self._row + max(1, first), 0)
        elif final == "F":
            self._move_to(self._row - max(1, first), 0)
        elif final in ("G", "`"):
            self._move_to(self._row, max(1, first) - 1)
        elif final == "d":
            self._move_to(max(1, first) - 1, self._col)
        elif final == "K":
            self._erase_line(first)
        elif final == "J":
            self._erase_display(first)
        elif final == "X":
            count = max(1, first) if values else 1
            self._erase(self._row, self._col, self._col + count)
        elif final == "P":
            count = min(max(1, first), self.cols - self._col)
            row = self._cells[self._row]
            del row[self._col : self._col + count]
            row.extend(_Cell() for _ in range(count))
        elif final == "@":
            count = min(max(1, first), self.cols - self._col)
            row = self._cells[self._row]
            for _ in range(count):
                row.insert(self._col, _Cell())
            del row[self.cols :]
        elif final == "S":
            self._scroll_up(max(1, first))
        elif final == "T":
            self._scroll_down(max(1, first))
        elif final == "L":
            count = min(max(1, first), self.rows - self._row)
            self._cells[self._row : self._row] = self._blank_grid(count, self.cols)
            del self._cells[self.rows :]
        elif final == "M":
            count = min(max(1, first), self.rows - self._row)
            del self._cells[self._row : self._row + count]
            self._cells.extend(self._blank_grid(count, self.cols))
        elif final == "s" and not raw:
            self._saved_cursor = (self._row, self._col, self._fg)
        elif final == "u" and not raw:
            if self._saved_cursor is not None:
                row, col, fg = self._saved_cursor
                self._fg = fg
                self._move_to(row, col)
        # Other valid CSI sequences (terminal queries, etc.) have no screen effect.

    @staticmethod
    def _numbers(raw: str) -> list[int]:
        if raw == "":
            return []
        return [int(part) if part else 0 for part in raw.split(";")]

    def _apply_sgr(self, raw: str) -> None:
        # Split both ";" and ":" so truecolor emitted either way parses the same.
        tokens: list[int | None] = []
        for component in raw.split(";") if raw else ["0"]:
            for part in component.split(":"):
                tokens.append(int(part) if part.isdigit() else None)
        i = 0
        while i < len(tokens):
            code = tokens[i]
            if code is None:
                code = 0
            if code == 0:
                self._fg = None
            elif 30 <= code <= 37:
                self._fg = _ANSI_COLORS[code - 30]
            elif 90 <= code <= 97:
                self._fg = _ANSI_COLORS[code - 90 + 8]
            elif code == 39:
                self._fg = None
            elif code in (38, 48):
                if i + 1 >= len(tokens):
                    raise ValueError("malformed SGR colour sequence")
                kind = tokens[i + 1]
                if kind == 2:
                    start = i + 2
                    if start < len(tokens) and tokens[start] is None:
                        start += 1  # optional colour-space id in colon form
                    if start + 2 >= len(tokens):
                        raise ValueError("malformed SGR truecolor sequence")
                    rgb = tokens[start : start + 3]
                    if any(part is None or not 0 <= part <= 255 for part in rgb):
                        raise ValueError("malformed SGR truecolor values")
                    if code == 38:
                        self._fg = (rgb[0], rgb[1], rgb[2])  # type: ignore[assignment]
                    i = start + 3
                    continue
                if kind == 5:
                    if i + 2 >= len(tokens):
                        raise ValueError("malformed SGR palette sequence")
                    index = tokens[i + 2]
                    if index is None or not 0 <= index <= 255:
                        raise ValueError("malformed SGR palette index")
                    if code == 38:
                        self._fg = _xterm_color(index)
                    i += 3
                    continue
                raise ValueError(f"unsupported SGR extended colour kind {kind!r}")
            i += 1
